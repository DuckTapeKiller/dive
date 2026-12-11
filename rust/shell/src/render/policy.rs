//! Which addresses a rendered page may reach: the public internet, and never
//! this machine or the local network. The same rules as `isBlockedIp` in
//! skills/sandbox.js and `hostIsPrivate` in electron/render-page.js: a page
//! must not be able to reach Dive, a llama.cpp router or anything else
//! listening here.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};

pub const BLOCK_MESSAGE: &str = "Access to local or private network addresses is not allowed.";

fn in_range(address: Ipv4Addr, base: [u8; 4], bits: u32) -> bool {
    let shift = 32 - bits;
    u32::from(address) >> shift == u32::from(Ipv4Addr::from(base)) >> shift
}

/// Loopback, link-local (which includes the cloud metadata address), the
/// private ranges, carrier-grade NAT and "this network".
pub fn is_blocked_ipv4(address: Ipv4Addr) -> bool {
    in_range(address, [0, 0, 0, 0], 8)
        || in_range(address, [10, 0, 0, 0], 8)
        || in_range(address, [100, 64, 0, 0], 10)
        || in_range(address, [127, 0, 0, 0], 8)
        || in_range(address, [169, 254, 0, 0], 16)
        || in_range(address, [172, 16, 0, 0], 12)
        || in_range(address, [192, 168, 0, 0], 16)
}

/// Loopback and unspecified, unique local (fc00::/7), link-local (fe80::/10),
/// and an IPv4 address carried inside an IPv6 one when that address is blocked.
pub fn is_blocked_ipv6(address: Ipv6Addr) -> bool {
    if address.is_loopback() || address.is_unspecified() {
        return true;
    }
    if let Some(inner) = address.to_ipv4() {
        return is_blocked_ipv4(inner);
    }
    let first = address.segments()[0];
    first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
}

pub fn is_blocked_ip(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_blocked_ipv4(address),
        IpAddr::V6(address) => is_blocked_ipv6(address),
    }
}

/// A host name as the rules read it: lower case, without the brackets an IPv6
/// address wears in a URL.
fn bare_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase()
}

/// Names that are local whatever they resolve to.
fn is_local_name(host: &str) -> bool {
    host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
}

#[derive(Debug, PartialEq)]
pub enum Refusal {
    /// This machine or the local network.
    Private,
    /// The name did not resolve to any address.
    Unresolved,
}

/// The rules, with the exceptions a test needs.
#[derive(Default)]
pub struct Policy {
    /// `host:port` pairs let through although they are local, so that tests
    /// can serve their own pages. Always empty outside the `selfcheck` build.
    allowed_for_tests: Vec<String>,
}

impl Policy {
    /// The rules with `host:port` pairs let through, for tests.
    #[cfg(test)]
    pub fn allowing(pairs: &[&str]) -> Self {
        Policy {
            allowed_for_tests: pairs.iter().map(|pair| pair.to_string()).collect(),
        }
    }

    /// The `host:port` pairs let through for tests; empty in a released build.
    pub fn test_exceptions(&self) -> &[String] {
        &self.allowed_for_tests
    }

    pub fn from_environment() -> Self {
        Policy {
            allowed_for_tests: test_exceptions(),
        }
    }

    /// The addresses to connect to for `host:port`, or why not. A name is
    /// refused when any address it resolves to is local, and the caller
    /// connects to the addresses returned here, not to the name again, so a
    /// name cannot answer differently a second time.
    pub fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, Refusal> {
        let host = bare_host(host);
        let excepted = self
            .allowed_for_tests
            .iter()
            .any(|pair| pair == &format!("{host}:{port}"));
        if !excepted && is_local_name(&host) {
            return Err(Refusal::Private);
        }
        let addresses: Vec<SocketAddr> = match host.parse::<IpAddr>() {
            Ok(literal) => vec![SocketAddr::new(literal, port)],
            Err(_) => (host.as_str(), port)
                .to_socket_addrs()
                .map(Iterator::collect)
                .unwrap_or_default(),
        };
        if addresses.is_empty() {
            return Err(Refusal::Unresolved);
        }
        if !excepted && addresses.iter().any(|address| is_blocked_ip(address.ip())) {
            return Err(Refusal::Private);
        }
        Ok(addresses)
    }
}

#[cfg(feature = "selfcheck")]
fn test_exceptions() -> Vec<String> {
    std::env::var("DIVE_RENDER_TEST_ALLOW")
        .map(|list| {
            list.split(',')
                .map(|pair| pair.trim().to_ascii_lowercase())
                .filter(|pair| !pair.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(not(feature = "selfcheck"))]
fn test_exceptions() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v4(text: &str) -> bool {
        is_blocked_ipv4(text.parse().unwrap())
    }

    fn v6(text: &str) -> bool {
        is_blocked_ipv6(text.parse().unwrap())
    }

    #[test]
    fn local_and_private_ipv4_is_blocked() {
        for address in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.8.9.10",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
        ] {
            assert!(v4(address), "{address} should be blocked");
        }
    }

    #[test]
    fn public_ipv4_is_allowed() {
        for address in [
            "1.1.1.1",
            "9.255.255.255",
            "11.0.0.1",
            "100.63.255.255",
            "100.128.0.1",
            "126.255.255.255",
            "128.0.0.1",
            "169.253.255.255",
            "172.15.255.255",
            "172.32.0.1",
            "192.167.255.255",
            "192.169.0.1",
            "203.0.113.7",
        ] {
            assert!(!v4(address), "{address} should be allowed");
        }
    }

    #[test]
    fn local_ipv6_is_blocked() {
        for address in [
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "febf::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.5",
            "::ffff:192.168.0.1",
        ] {
            assert!(v6(address), "{address} should be blocked");
        }
    }

    #[test]
    fn public_ipv6_is_allowed() {
        for address in [
            "2001:4860:4860::8888",
            "2606:4700::1111",
            "fec0::1",
            "::ffff:8.8.8.8",
        ] {
            assert!(!v6(address), "{address} should be allowed");
        }
    }

    #[test]
    fn local_names_are_refused_without_being_looked_up() {
        let policy = Policy::default();
        for host in [
            "localhost",
            "LOCALHOST",
            "api.localhost",
            "printer.local",
            "db.internal",
            "",
        ] {
            assert_eq!(policy.resolve(host, 80), Err(Refusal::Private), "{host}");
        }
    }

    #[test]
    fn literal_addresses_follow_the_ranges() {
        let policy = Policy::default();
        assert_eq!(policy.resolve("127.0.0.1", 8080), Err(Refusal::Private));
        assert_eq!(policy.resolve("[::1]", 8080), Err(Refusal::Private));
        assert_eq!(policy.resolve("192.168.1.10", 80), Err(Refusal::Private));
        assert_eq!(
            policy.resolve("203.0.113.7", 443),
            Ok(vec!["203.0.113.7:443".parse().unwrap()])
        );
    }

    #[test]
    fn a_test_exception_names_one_host_and_port() {
        let policy = Policy {
            allowed_for_tests: vec!["127.0.0.1:9100".to_string()],
        };
        assert!(policy.resolve("127.0.0.1", 9100).is_ok());
        assert_eq!(policy.resolve("127.0.0.1", 9101), Err(Refusal::Private));
        assert_eq!(policy.resolve("localhost", 9100), Err(Refusal::Private));
    }
}
