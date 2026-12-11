//! Where Dive keeps things on this machine.

use std::path::{Path, PathBuf};

/// The user's home folder.
pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Dive's data folder, and whether `DIVE_DATA_DIR` moved it away from `~/dive`.
/// The same decision data-dir.js makes for the server.
pub struct DataDir {
    pub path: PathBuf,
    pub overridden: bool,
}

pub fn data_dir() -> DataDir {
    let default = home_dir().join("dive");
    match std::env::var("DIVE_DATA_DIR") {
        Ok(value) if !value.trim().is_empty() => {
            let path =
                std::path::absolute(value.trim()).unwrap_or_else(|_| PathBuf::from(value.trim()));
            let overridden = path != default;
            DataDir { path, overridden }
        }
        _ => DataDir {
            path: default,
            overridden: false,
        },
    }
}

/// The folder Electron called `userData`. The LaunchAgent runs the server from
/// a copy kept here, and writes its logs here, so the name stays as it was.
pub fn user_data_dir() -> PathBuf {
    let home = home_dir();
    if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("dive-desktop")
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("dive-desktop")
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("dive-desktop")
    }
}

fn has_server(folder: &Path) -> bool {
    folder.join("server.js").is_file()
}

/// The folder that holds server.js and the rest of the app's files:
/// `DIVE_APP_ROOT` when set, the bundle's resources in a packaged app, and the
/// repository in a development build.
pub fn app_root(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("DIVE_APP_ROOT").map(PathBuf::from) {
        if has_server(&root) {
            return Some(root);
        }
    }
    if let Some(resources) = resource_dir {
        // A packaged app keeps them in `app` under its resources.
        for root in [resources.join("app"), resources.to_path_buf()] {
            if has_server(&root) {
                return Some(root);
            }
        }
    }
    development_root()
}

#[cfg(debug_assertions)]
fn development_root() -> Option<PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    has_server(&root)
        .then(|| root.canonicalize().ok())
        .flatten()
}

#[cfg(not(debug_assertions))]
fn development_root() -> Option<PathBuf> {
    None
}
