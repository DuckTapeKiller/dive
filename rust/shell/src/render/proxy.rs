//! The proxy every request of a rendered page goes through.
//!
//! Electron cancelled requests to local addresses with a hook on each request.
//! The system web views offer no such hook, but they do take a proxy, and a
//! proxy sees every host a page asks for: the page itself, its scripts,
//! images and frames, and whatever its scripts fetch. This one applies
//! `policy` to each host, connects to the address the policy returned rather
//! than looking the name up again, and refuses the rest.
//!
//! It listens on loopback, on a port the system picks, for as long as the
//! render process lives, which is seconds.

use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Duration;

use super::policy::{Policy, Refusal};

const MAX_HEAD: usize = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Starts the proxy and returns the port it listens on.
pub fn start(policy: Arc<Policy>) -> io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    std::thread::spawn(move || {
        for client in listener.incoming().flatten() {
            let policy = Arc::clone(&policy);
            std::thread::spawn(move || {
                let _ = serve(client, &policy);
            });
        }
    });
    Ok(port)
}

/// What the first line of a request asks for.
#[derive(Debug, PartialEq)]
pub enum Target {
    /// `CONNECT host:port`: a tunnel, which is how HTTPS arrives.
    Tunnel { host: String, port: u16 },
    /// A plain HTTP request for `http://host[:port]/path`.
    Plain {
        host: String,
        port: u16,
        /// The request line to send on, naming the path instead of the URL.
        line: String,
    },
}

fn split_host_port(authority: &str, default_port: u16) -> Option<(String, u16)> {
    // An IPv6 address is in brackets, with the port after them.
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(port) => port.parse().ok()?,
            None if after.is_empty() => default_port,
            None => return None,
        };
        return Some((host.to_string(), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => Some((host.to_string(), port.parse().ok()?)),
        None => Some((authority.to_string(), default_port)),
    }
}

pub fn parse_request_line(line: &str) -> Option<Target> {
    let mut parts = line.split(' ');
    let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !version.starts_with("HTTP/") {
        return None;
    }
    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = split_host_port(target, 443)?;
        return Some(Target::Tunnel { host, port });
    }
    let rest = target
        .get(..7)
        .filter(|scheme| scheme.eq_ignore_ascii_case("http://"))
        .map(|_| &target[7..])?;
    let (authority, path) = match rest.find(['/', '?']) {
        Some(index) if rest.as_bytes()[index] == b'/' => {
            (&rest[..index], rest[index..].to_string())
        }
        Some(index) => (&rest[..index], format!("/{}", &rest[index..])),
        None => (rest, "/".to_string()),
    };
    // Credentials in a URL are not part of the host.
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let (host, port) = split_host_port(authority, 80)?;
    Some(Target::Plain {
        host,
        port,
        line: format!("{method} {path} {version}"),
    })
}

/// The headers to send on for a plain request: the proxy's own are dropped
/// and the connection is closed after one answer, so the next request comes
/// back here to be checked instead of riding on a connection already open.
fn forwarded_headers(headers: &str) -> String {
    let mut kept = String::new();
    for header in headers.split("\r\n").filter(|header| !header.is_empty()) {
        let name = header.split(':').next().unwrap_or("").trim();
        if name.eq_ignore_ascii_case("proxy-connection")
            || name.eq_ignore_ascii_case("proxy-authorization")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("keep-alive")
        {
            continue;
        }
        kept.push_str(header);
        kept.push_str("\r\n");
    }
    kept.push_str("Connection: close\r\n");
    kept
}

fn refuse(client: &mut TcpStream, status: &str) -> io::Result<()> {
    client.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
    )
}

fn connect(addresses: &[SocketAddr]) -> io::Result<TcpStream> {
    let mut last = io::Error::new(io::ErrorKind::NotFound, "no address");
    for address in addresses {
        match TcpStream::connect_timeout(address, CONNECT_TIMEOUT) {
            Ok(stream) => return Ok(stream),
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Copies both ways until either side is done.
fn relay(client: TcpStream, upstream: TcpStream) -> io::Result<()> {
    client.set_read_timeout(Some(IDLE_TIMEOUT))?;
    upstream.set_read_timeout(Some(IDLE_TIMEOUT))?;
    let (mut client_in, mut upstream_out) = (client.try_clone()?, upstream.try_clone()?);
    let up = std::thread::spawn(move || {
        let _ = io::copy(&mut client_in, &mut upstream_out);
        let _ = upstream_out.shutdown(Shutdown::Write);
    });
    let (mut upstream_in, mut client_out) = (upstream, client);
    let _ = io::copy(&mut upstream_in, &mut client_out);
    let _ = client_out.shutdown(Shutdown::Write);
    let _ = up.join();
    Ok(())
}

fn serve(mut client: TcpStream, policy: &Policy) -> io::Result<()> {
    client.set_read_timeout(Some(IDLE_TIMEOUT))?;

    // The request head, and whatever of the body arrived with it.
    let mut received = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(index) = received.windows(4).position(|window| window == b"\r\n\r\n") {
            break index;
        }
        if received.len() > MAX_HEAD {
            return refuse(&mut client, "431 Request Header Fields Too Large");
        }
        match client.read(&mut chunk)? {
            0 => return Ok(()),
            read => received.extend_from_slice(&chunk[..read]),
        }
    };
    let head = String::from_utf8_lossy(&received[..head_end]).into_owned();
    let body_start = received[head_end + 4..].to_vec();
    let (request_line, headers) = head.split_once("\r\n").unwrap_or((&head, ""));

    let Some(target) = parse_request_line(request_line) else {
        return refuse(&mut client, "400 Bad Request");
    };
    let (host, port) = match &target {
        Target::Tunnel { host, port } | Target::Plain { host, port, .. } => (host.as_str(), *port),
    };
    let addresses = match policy.resolve(host, port) {
        Ok(addresses) => addresses,
        Err(Refusal::Private) => {
            if cfg!(feature = "selfcheck") {
                eprintln!("[dive] render: refused {host}:{port}");
            }
            return refuse(&mut client, "403 Forbidden");
        }
        Err(Refusal::Unresolved) => return refuse(&mut client, "502 Bad Gateway"),
    };
    let Ok(mut upstream) = connect(&addresses) else {
        return refuse(&mut client, "502 Bad Gateway");
    };

    match target {
        Target::Tunnel { .. } => {
            client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")?;
        }
        Target::Plain { line, .. } => {
            upstream
                .write_all(format!("{line}\r\n{}\r\n", forwarded_headers(headers)).as_bytes())?;
        }
    }
    upstream.write_all(&body_start)?;
    relay(client, upstream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tunnel_names_its_host_and_port() {
        assert_eq!(
            parse_request_line("CONNECT example.com:443 HTTP/1.1"),
            Some(Target::Tunnel {
                host: "example.com".to_string(),
                port: 443
            })
        );
        assert_eq!(
            parse_request_line("CONNECT [::1]:8443 HTTP/1.1"),
            Some(Target::Tunnel {
                host: "::1".to_string(),
                port: 8443
            })
        );
    }

    #[test]
    fn a_plain_request_is_sent_on_by_its_path() {
        assert_eq!(
            parse_request_line("GET http://example.com/a/b?c=d HTTP/1.1"),
            Some(Target::Plain {
                host: "example.com".to_string(),
                port: 80,
                line: "GET /a/b?c=d HTTP/1.1".to_string()
            })
        );
        assert_eq!(
            parse_request_line("POST http://user:secret@127.0.0.1:8080 HTTP/1.1"),
            Some(Target::Plain {
                host: "127.0.0.1".to_string(),
                port: 8080,
                line: "POST / HTTP/1.1".to_string()
            })
        );
        assert_eq!(
            parse_request_line("GET http://example.com?q=1 HTTP/1.1"),
            Some(Target::Plain {
                host: "example.com".to_string(),
                port: 80,
                line: "GET /?q=1 HTTP/1.1".to_string()
            })
        );
    }

    #[test]
    fn anything_else_is_not_a_proxy_request() {
        assert_eq!(parse_request_line("GET /only/a/path HTTP/1.1"), None);
        assert_eq!(parse_request_line("GET ftp://example.com/ HTTP/1.1"), None);
        assert_eq!(parse_request_line("nonsense"), None);
        assert_eq!(
            parse_request_line("CONNECT example.com:notaport HTTP/1.1"),
            None
        );
    }

    #[test]
    fn the_proxys_own_headers_are_not_sent_on() {
        let sent = forwarded_headers(
            "Host: example.com\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nAccept: */*",
        );
        assert_eq!(
            sent,
            "Host: example.com\r\nAccept: */*\r\nConnection: close\r\n"
        );
    }

    /// A server on loopback that answers one request with `body`.
    fn one_answer(body: &'static str) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut seen = [0u8; 2048];
                let _ = stream.read(&mut seen);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        port
    }

    fn through_proxy(proxy: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", proxy)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        answer
    }

    #[test]
    fn an_allowed_request_is_sent_on_and_its_answer_comes_back() {
        let local = one_answer("hello from the page");
        let pair = format!("127.0.0.1:{local}");
        let proxy = start(Arc::new(Policy::allowing(&[&pair]))).unwrap();
        let plain = through_proxy(
            proxy,
            &format!("GET http://127.0.0.1:{local}/x HTTP/1.1\r\nHost: 127.0.0.1:{local}\r\n\r\n"),
        );
        assert!(plain.starts_with("HTTP/1.1 200"), "{plain}");
        assert!(plain.ends_with("hello from the page"));

        // A tunnel is opened first, then carries whatever is sent through it.
        let mut stream = TcpStream::connect(("127.0.0.1", proxy)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .write_all(format!("CONNECT 127.0.0.1:{local} HTTP/1.1\r\n\r\n").as_bytes())
            .unwrap();
        let mut opened = [0u8; 39];
        stream.read_exact(&mut opened).unwrap();
        assert_eq!(&opened[..], b"HTTP/1.1 200 Connection established\r\n\r\n");
        stream
            .write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
            .unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        assert!(answer.ends_with("hello from the page"), "{answer}");
    }

    #[test]
    fn a_request_to_this_machine_is_refused_and_never_arrives() {
        let local = one_answer("secret");
        let proxy = start(Arc::new(Policy::default())).unwrap();
        let plain = through_proxy(
            proxy,
            &format!("GET http://127.0.0.1:{local}/ HTTP/1.1\r\nHost: 127.0.0.1:{local}\r\n\r\n"),
        );
        assert!(plain.starts_with("HTTP/1.1 403"), "{plain}");
        assert!(!plain.contains("secret"));
        let tunnel = through_proxy(
            proxy,
            &format!("CONNECT localhost:{local} HTTP/1.1\r\nHost: localhost:{local}\r\n\r\n"),
        );
        assert!(tunnel.starts_with("HTTP/1.1 403"), "{tunnel}");
    }
}
