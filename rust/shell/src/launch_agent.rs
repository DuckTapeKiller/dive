//! The LaunchAgent that keeps Dive's server running on macOS, so the web
//! interface answers on its port whether or not the app window is open.
//!
//! Same label, same file and the same `launchctl` steps as electron/main.js,
//! so this shell takes over an existing installation without leaving a second
//! agent behind.

use std::fs;
use std::io;
use std::path::Path;
use std::process::Command;

use crate::paths;

pub const SERVER_LABEL: &str = "com.dive.server";
const LEGACY_SERVER_LABELS: &[&str] = &["com.antifaz.server", "com.ollamapichat.server"];

fn xml_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub struct LaunchPlist<'a> {
    pub node: &'a Path,
    pub runtime_dir: &'a Path,
    pub logs_dir: &'a Path,
    pub port: u16,
    /// Further environment for the server, after `PORT`.
    pub extra_env: &'a [(String, String)],
}

pub fn build_plist(plist: &LaunchPlist) -> String {
    let text = |path: &Path| xml_text(&path.to_string_lossy());
    let mut environment = format!("    <key>PORT</key>\n    <string>{}</string>\n", plist.port);
    for (key, value) in plist.extra_env {
        environment.push_str(&format!(
            "    <key>{}</key>\n    <string>{}</string>\n",
            xml_text(key),
            xml_text(value)
        ));
    }
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{node}</string>
    <string>{server}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>{runtime}</string>
  <key>EnvironmentVariables</key>
  <dict>
{environment}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{out_log}</string>
  <key>StandardErrorPath</key>
  <string>{err_log}</string>
</dict>
</plist>
"#,
        label = SERVER_LABEL,
        node = text(plist.node),
        server = text(&plist.runtime_dir.join("server.js")),
        runtime = text(plist.runtime_dir),
        out_log = text(&plist.logs_dir.join("launchagent.out.log")),
        err_log = text(&plist.logs_dir.join("launchagent.err.log")),
    )
}

/// `launchctl`, with its failures ignored: most of these steps fail harmlessly
/// when there is nothing loaded yet to remove.
fn launchctl(args: &[&str]) {
    let _ = Command::new("/bin/launchctl").args(args).output();
}

/// Writes the agent's file and (re)starts it, removing the agents that earlier
/// names of the app installed.
pub fn install_or_refresh(plist_text: &str) -> io::Result<()> {
    let agents_dir = paths::home_dir().join("Library").join("LaunchAgents");
    fs::create_dir_all(&agents_dir)?;
    let plist_path = agents_dir.join(format!("{SERVER_LABEL}.plist"));
    fs::write(&plist_path, plist_text)?;

    // SAFETY: getuid takes no arguments, cannot fail and touches no memory.
    let domain = format!("gui/{}", unsafe { libc::getuid() });
    let plist = plist_path.to_string_lossy().into_owned();

    for legacy in LEGACY_SERVER_LABELS {
        let legacy_path = agents_dir.join(format!("{legacy}.plist"));
        launchctl(&["bootout", &domain, &legacy_path.to_string_lossy()]);
        launchctl(&["bootout", &format!("{domain}/{legacy}")]);
        let _ = fs::remove_file(&legacy_path);
    }
    launchctl(&["bootout", &domain, &plist]);
    launchctl(&["bootstrap", &domain, &plist]);
    launchctl(&["enable", &format!("{domain}/{SERVER_LABEL}")]);
    launchctl(&["kickstart", "-k", &format!("{domain}/{SERVER_LABEL}")]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_agent_file_matches_the_one_electron_wrote() {
        let plist = build_plist(&LaunchPlist {
            node: Path::new("/opt/node/bin/node"),
            runtime_dir: Path::new("/data/runtime"),
            logs_dir: Path::new("/data"),
            port: 8080,
            extra_env: &[
                (
                    "DIVE_ELECTRON_BINARY".to_string(),
                    "/Apps/Dive & Co/Dive".to_string(),
                ),
                (
                    "DIVE_RENDER_ARGS".to_string(),
                    r#"["--render-page"]"#.to_string(),
                ),
            ],
        });
        let expected = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.dive.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node/bin/node</string>
    <string>/data/runtime/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/data/runtime</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>8080</string>
    <key>DIVE_ELECTRON_BINARY</key>
    <string>/Apps/Dive &amp; Co/Dive</string>
    <key>DIVE_RENDER_ARGS</key>
    <string>["--render-page"]</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/data/launchagent.out.log</string>
  <key>StandardErrorPath</key>
  <string>/data/launchagent.err.log</string>
</dict>
</plist>
"#;
        assert_eq!(plist, expected);
    }

    #[test]
    fn with_nothing_extra_only_the_port_is_set() {
        let plist = build_plist(&LaunchPlist {
            node: Path::new("/n"),
            runtime_dir: Path::new("/r"),
            logs_dir: Path::new("/l"),
            port: 9001,
            extra_env: &[],
        });
        assert!(
            plist.contains("  <dict>\n    <key>PORT</key>\n    <string>9001</string>\n  </dict>\n")
        );
    }
}
