//! Getting Dive's local server up before the window opens.
//!
//! The server is still the Node program in the repository's root. On macOS it
//! normally runs under a LaunchAgent, so the web interface keeps answering
//! after the window is closed; everywhere else, and whenever the LaunchAgent
//! cannot be used, this shell starts it as a child process and stops it on
//! quit.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::paths;

/// The server this shell started itself, if it did.
#[derive(Default)]
pub struct ServerChild(pub Mutex<Option<Child>>);

impl ServerChild {
    pub fn stop(&self) {
        if let Ok(mut slot) = self.0.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

const DEFAULT_PORT: u16 = 8080;

/// What JavaScript's `Number.parseInt(value, 10)` makes of a settings value.
fn parse_int(value: &serde_json::Value) -> Option<i64> {
    match value {
        serde_json::Value::Number(number) => {
            let float = number.as_f64()?;
            float.is_finite().then(|| float.trunc() as i64)
        }
        serde_json::Value::String(text) => {
            let text = text.trim_start();
            let (sign, digits) = match text.strip_prefix('-') {
                Some(rest) => (-1, rest),
                None => (1, text.strip_prefix('+').unwrap_or(text)),
            };
            let end = digits
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(digits.len());
            digits[..end].parse::<i64>().ok().map(|n| sign * n)
        }
        _ => None,
    }
}

/// The port the server is set to listen on: `serverPort` in pi-settings.json,
/// or 8080.
pub fn configured_port(data_dir: &Path) -> u16 {
    std::fs::read_to_string(data_dir.join("pi-settings.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|settings| settings.get("serverPort").and_then(parse_int))
        .filter(|port| (1024..=65535).contains(port))
        .map(|port| port as u16)
        .unwrap_or(DEFAULT_PORT)
}

fn node_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

/// The newest Node that nvm has installed, if any.
fn newest_nvm_node(home: &Path) -> Option<PathBuf> {
    let versions = home.join(".nvm").join("versions").join("node");
    let mut found: Vec<(Vec<u64>, PathBuf)> = std::fs::read_dir(versions)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let version: Vec<u64> = name
                .trim_start_matches('v')
                .split('.')
                .map(|part| part.parse().ok())
                .collect::<Option<_>>()?;
            let node = entry.path().join("bin").join(node_name());
            node.is_file().then_some((version, node))
        })
        .collect();
    found.sort();
    found.pop().map(|(_, node)| node)
}

/// The Node that runs the server, and whether it is the one shipped in the app.
#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub path: PathBuf,
    pub bundled: bool,
}

/// Where a Node shipped with the app sits: in `node`, beside the app's files.
fn bundled_node(resources: &Path) -> Option<PathBuf> {
    [
        resources.join("node").join("bin").join(node_name()),
        resources.join("node").join(node_name()),
    ]
    .into_iter()
    .find(|candidate| candidate.is_file())
}

/// The Node that runs the server: `PI_CHAT_NODE_PATH`, then the Node shipped
/// inside the app, then the first on `PATH`, then the usual install folders.
///
/// The shipped Node comes before the machine's own so that every installation
/// runs the version the app was tested with. The search past `PATH` is for a
/// build without one: an app opened from the Finder gets a short `PATH` that
/// leaves out Homebrew and the version managers.
pub fn find_node(app_root: Option<&Path>) -> Option<Node> {
    find_node_among(
        std::env::var_os("PI_CHAT_NODE_PATH").map(PathBuf::from),
        app_root,
        std::env::var_os("PATH"),
        &paths::home_dir(),
    )
}

fn find_node_among(
    explicit: Option<PathBuf>,
    resource_dir: Option<&Path>,
    path: Option<std::ffi::OsString>,
    home: &Path,
) -> Option<Node> {
    let installed = |path: PathBuf| Node {
        path,
        bundled: false,
    };
    if let Some(explicit) = explicit.filter(|path| path.is_file()) {
        return Some(installed(explicit));
    }
    if let Some(path) = resource_dir.and_then(bundled_node) {
        return Some(Node {
            path,
            bundled: true,
        });
    }
    if let Some(path) = path {
        for folder in std::env::split_paths(&path) {
            let candidate = folder.join(node_name());
            if candidate.is_file() {
                return Some(installed(candidate));
            }
        }
    }
    if cfg!(windows) {
        return None;
    }
    let usual = [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".volta").join("bin"),
        home.join(".local").join("bin"),
        PathBuf::from("/usr/bin"),
    ];
    usual
        .iter()
        .map(|folder| folder.join(node_name()))
        .find(|candidate| candidate.is_file())
        .or_else(|| newest_nvm_node(home))
        .map(installed)
}

/// Whether anything answers HTTP on the port. The server checks the Host
/// header, so it names the port it is asked on.
fn answers(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let patience = Duration::from_millis(1500);
    let Ok(mut stream) = TcpStream::connect_timeout(&address, patience) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(patience));
    let _ = stream.set_write_timeout(Some(patience));
    let request =
        format!("GET /api/models HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut start = [0u8; 5];
    matches!(stream.read(&mut start), Ok(read) if read == start.len() && &start == b"HTTP/")
}

pub fn wait_for_server(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if answers(port) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// What the server needs to know to ask this shell to render a page (see
/// skills/render-page.js): the program to start and its arguments. The names
/// are the ones the server already reads.
fn render_env() -> Vec<(String, String)> {
    // Only macOS has a render mode so far (see render/mod.rs).
    if !cfg!(target_os = "macos") {
        return Vec::new();
    }
    let Ok(program) = std::env::current_exe() else {
        // Without these the server reports rendering as unavailable.
        return Vec::new();
    };
    vec![
        (
            "DIVE_ELECTRON_BINARY".to_string(),
            program.to_string_lossy().into_owned(),
        ),
        (
            "DIVE_RENDER_ARGS".to_string(),
            r#"["--render-page"]"#.to_string(),
        ),
    ]
}

fn start_child(node: &Path, app_root: &Path, port: u16) -> std::io::Result<Child> {
    let mut command = Command::new(node);
    command
        .arg(app_root.join("server.js"))
        .current_dir(app_root)
        .env("PORT", port.to_string())
        .envs(render_env())
        .stdin(Stdio::null());
    if cfg!(debug_assertions) {
        // A development run shows the server's log beside the shell's own.
        command.stdout(Stdio::inherit()).stderr(Stdio::inherit());
    } else {
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn()
}

/// The LaunchAgent serves the default data folder on the configured port and
/// belongs to the installed app. A run with its own data folder must not
/// rewrite it, and neither may a development build unless told to.
#[cfg(target_os = "macos")]
fn may_use_launch_agent(data: &paths::DataDir) -> bool {
    if data.overridden {
        return false;
    }
    !cfg!(debug_assertions)
        || std::env::var_os("DIVE_SHELL_ALLOW_LAUNCHAGENT").is_some_and(|v| v == "1")
}

#[cfg(target_os = "macos")]
fn start_under_launch_agent(node: &Node, app_root: &Path, port: u16) -> Result<(), String> {
    use crate::{launch_agent, runtime_sync};

    let user_data = paths::user_data_dir();
    let runtime_dir = user_data.join("runtime");
    std::fs::create_dir_all(&user_data).map_err(|error| error.to_string())?;
    runtime_sync::sync_runtime_files(app_root, &runtime_dir).map_err(|error| error.to_string())?;
    // The agent outlives the window, so it must not run a Node that sits
    // inside the app, which the system may move or replace. It runs the copy
    // the sync has just put beside the server.
    let agent_node = if node.bundled {
        bundled_node(&runtime_dir).unwrap_or_else(|| node.path.clone())
    } else {
        node.path.clone()
    };
    let plist = launch_agent::build_plist(&launch_agent::LaunchPlist {
        node: &agent_node,
        runtime_dir: &runtime_dir,
        logs_dir: &user_data,
        port,
        extra_env: &render_env(),
    });
    launch_agent::install_or_refresh(&plist).map_err(|error| error.to_string())
}

/// Starts the server, or finds it already running, and returns its port.
pub fn boot(resource_dir: Option<&Path>, child: &ServerChild) -> Result<u16, String> {
    let data = paths::data_dir();
    let port = configured_port(&data.path);
    let app_root = paths::app_root(resource_dir)
        .ok_or_else(|| "Dive's server files were not found beside the app.".to_string())?;
    // The shipped Node sits beside the app's files, in `node`.
    let node = find_node(Some(&app_root));

    #[cfg(target_os = "macos")]
    if may_use_launch_agent(&data) {
        if let Some(node) = &node {
            match start_under_launch_agent(node, &app_root, port) {
                Ok(()) if wait_for_server(port, Duration::from_secs(6)) => return Ok(port),
                Ok(()) => eprintln!("[dive] local server did not respond on port {port}"),
                Err(error) => eprintln!("[dive] the LaunchAgent could not be set up: {error}"),
            }
        }
    }

    let node = node.ok_or_else(|| {
        "Node.js was not found. Install Node.js 20 or later, or set PI_CHAT_NODE_PATH to its path."
            .to_string()
    })?;
    let started = start_child(&node.path, &app_root, port)
        .map_err(|error| format!("The local server could not be started: {error}"))?;
    if let Ok(mut slot) = child.0.lock() {
        *slot = Some(started);
    }
    if wait_for_server(port, Duration::from_secs(15)) {
        Ok(port)
    } else {
        child.stop();
        Err("Timed out waiting for local server.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn port_from(settings: &str) -> u16 {
        let dir = std::env::temp_dir().join(format!(
            "dive-shell-port-{}-{}",
            std::process::id(),
            settings.len()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("pi-settings.json"), settings).unwrap();
        let port = configured_port(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        port
    }

    #[test]
    fn the_port_comes_from_pi_settings() {
        assert_eq!(port_from(r#"{"serverPort":8097}"#), 8097);
        assert_eq!(port_from(r#"{"serverPort":"9000"}"#), 9000);
        assert_eq!(port_from(r#"{"serverPort":" 9001abc"}"#), 9001);
        assert_eq!(port_from(r#"{"serverPort":8098.9}"#), 8098);
    }

    #[test]
    fn anything_else_means_8080() {
        assert_eq!(port_from(r#"{"serverPort":80}"#), 8080);
        assert_eq!(port_from(r#"{"serverPort":70000}"#), 8080);
        assert_eq!(port_from(r#"{"serverPort":"abc"}"#), 8080);
        assert_eq!(port_from(r#"{"other":1}"#), 8080);
        assert_eq!(port_from("not json at all"), 8080);
        assert_eq!(configured_port(Path::new("/no/such/folder")), 8080);
    }

    #[test]
    fn parse_int_follows_javascript() {
        assert_eq!(parse_int(&json!("-12px")), Some(-12));
        assert_eq!(parse_int(&json!("+7")), Some(7));
        assert_eq!(parse_int(&json!("")), None);
        assert_eq!(parse_int(&json!(null)), None);
        assert_eq!(parse_int(&json!(true)), None);
    }

    fn folder_with_node(name: &str, inside: &[&str]) -> PathBuf {
        let mut dir =
            std::env::temp_dir().join(format!("dive-shell-node-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.clone();
        for part in inside {
            dir = dir.join(part);
        }
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(node_name()), "").unwrap();
        root
    }

    #[test]
    fn the_shipped_node_comes_before_the_machines_own() {
        let resources = folder_with_node("shipped", &["node", "bin"]);
        let on_path = folder_with_node("on-path", &[]);
        let found = find_node_among(
            None,
            Some(&resources),
            Some(on_path.clone().into_os_string()),
            Path::new("/no/such/home"),
        )
        .unwrap();
        assert!(found.bundled);
        assert_eq!(
            found.path,
            resources.join("node").join("bin").join(node_name())
        );

        let without = find_node_among(
            None,
            None,
            Some(on_path.clone().into_os_string()),
            Path::new("/no/such/home"),
        )
        .unwrap();
        assert!(!without.bundled);
        assert_eq!(without.path, on_path.join(node_name()));
        std::fs::remove_dir_all(&resources).unwrap();
        std::fs::remove_dir_all(&on_path).unwrap();
    }

    #[test]
    fn an_explicit_node_comes_before_the_shipped_one() {
        let resources = folder_with_node("shipped-2", &["node", "bin"]);
        let explicit = folder_with_node("explicit", &[]);
        let chosen = explicit.join(node_name());
        let found = find_node_among(
            Some(chosen.clone()),
            Some(&resources),
            None,
            Path::new("/no/such/home"),
        )
        .unwrap();
        assert_eq!(
            found,
            Node {
                path: chosen,
                bundled: false
            }
        );

        // A path that names nothing is ignored, not trusted.
        let missing = explicit.join("not-there");
        let fallback = find_node_among(
            Some(missing),
            Some(&resources),
            None,
            Path::new("/no/such/home"),
        )
        .unwrap();
        assert!(fallback.bundled);
        std::fs::remove_dir_all(&resources).unwrap();
        std::fs::remove_dir_all(&explicit).unwrap();
    }

    #[test]
    fn nothing_answers_on_a_closed_port() {
        assert!(!wait_for_server(9, Duration::from_millis(100)));
    }
}
