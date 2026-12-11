//! The copy of the app's files that the LaunchAgent runs the server from.
//!
//! The LaunchAgent outlives the app window, so it cannot run from inside the
//! app bundle, which the system may move or replace. Each start copies the
//! server's files into the user data folder, as electron/main.js did.

use std::fs;
use std::io;
use std::path::Path;

/// Files the server cannot start without.
const REQUIRED_FILES: &[&str] = &[
    "server.js",
    "index.html",
    "skills.js",
    "mcp.js",
    "mode-state.js",
    "redact.js",
    "pi-paths.js",
    "data-dir.js",
    "plugins.js",
    "plugin-sources.js",
    "agent-skills.js",
    "slash_commands.js",
    "font_faces.css",
];
const OPTIONAL_FILES: &[&str] = &["package.json", "prompts.json"];
const REQUIRED_FOLDERS: &[&str] = &[
    "server",
    "skills",
    "assets",
    "node_modules",
    "library",
    "routes",
];
const OPTIONAL_FOLDERS: &[&str] = &["fonts", "security"];

pub fn sync_runtime_files(app_root: &Path, runtime_dir: &Path) -> io::Result<()> {
    if runtime_dir.exists() && !runtime_dir.is_dir() {
        let _ = fs::remove_file(runtime_dir);
    }
    fs::create_dir_all(runtime_dir)?;

    for name in REQUIRED_FILES {
        copy_file(&app_root.join(name), &runtime_dir.join(name), true)?;
    }
    for name in OPTIONAL_FILES {
        copy_file(&app_root.join(name), &runtime_dir.join(name), false)?;
    }
    for name in REQUIRED_FOLDERS {
        copy_folder(&app_root.join(name), &runtime_dir.join(name), true)?;
    }
    for name in OPTIONAL_FOLDERS {
        copy_folder(&app_root.join(name), &runtime_dir.join(name), false)?;
    }
    sync_shipped_node(&app_root.join("node"), &runtime_dir.join("node"))
}

/// The Node shipped in the app, for the LaunchAgent to run. It is large, so it
/// is copied only when the copy is missing or of another version:
/// dev/fetch-node.sh writes the version in `VERSION` beside it.
fn sync_shipped_node(source: &Path, target: &Path) -> io::Result<()> {
    if !source.is_dir() {
        return Ok(());
    }
    let version = |folder: &Path| fs::read_to_string(folder.join("VERSION")).ok();
    let shipped = version(source);
    if shipped.is_some() && shipped == version(target) {
        return Ok(());
    }
    copy_tree(source, target)
}

fn missing(source: &Path) -> io::Error {
    io::Error::new(
        io::ErrorKind::NotFound,
        format!("Required source missing: {}", source.display()),
    )
}

fn copy_file(source: &Path, target: &Path, required: bool) -> io::Result<()> {
    if !source.is_file() {
        return if required {
            Err(missing(source))
        } else {
            Ok(())
        };
    }
    let copied = (|| {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, target).map(|_| ())
    })();
    match copied {
        Err(error) if !required => {
            eprintln!(
                "Dive runtime sync skipped for {}: {error}",
                source.display()
            );
            Ok(())
        }
        other => other,
    }
}

fn copy_folder(source: &Path, target: &Path, required: bool) -> io::Result<()> {
    if !source.is_dir() {
        return if required {
            Err(missing(source))
        } else {
            Ok(())
        };
    }
    match copy_tree(source, target) {
        Err(error) if !required => {
            eprintln!(
                "Dive runtime sync skipped for {}: {error}",
                source.display()
            );
            Ok(())
        }
        other => other,
    }
}

/// Copies a folder over whatever is at `target`, file by file. Links are
/// copied as links, as Node's `cpSync` does.
fn copy_tree(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            copy_link(&from, &to)?;
        } else if kind.is_dir() {
            copy_tree(&from, &to)?;
        } else {
            if to.is_dir() {
                fs::remove_dir_all(&to)?;
            }
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn copy_link(from: &Path, to: &Path) -> io::Result<()> {
    let destination = fs::read_link(from)?;
    if to.symlink_metadata().is_ok() {
        if to.is_dir() && !to.is_symlink() {
            fs::remove_dir_all(to)?;
        } else {
            fs::remove_file(to)?;
        }
    }
    std::os::unix::fs::symlink(destination, to)
}

#[cfg(not(unix))]
fn copy_link(from: &Path, to: &Path) -> io::Result<()> {
    // Windows needs a privilege to make links; copy what the link points to.
    if from.is_dir() {
        copy_tree(from, to)
    } else {
        fs::copy(from, to).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dive-shell-sync-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_app(root: &Path) {
        for name in REQUIRED_FILES {
            fs::write(root.join(name), format!("// {name}")).unwrap();
        }
        for name in REQUIRED_FOLDERS {
            fs::create_dir_all(root.join(name).join("inner")).unwrap();
            fs::write(root.join(name).join("inner").join("file.txt"), *name).unwrap();
        }
    }

    #[test]
    fn copies_every_required_file_and_folder() {
        let base = scratch("copies");
        let (app, runtime) = (base.join("app"), base.join("runtime"));
        fs::create_dir_all(&app).unwrap();
        fake_app(&app);
        fs::write(app.join("prompts.json"), "[]").unwrap();

        sync_runtime_files(&app, &runtime).unwrap();

        for name in REQUIRED_FILES {
            assert!(runtime.join(name).is_file(), "{name} was not copied");
        }
        for name in REQUIRED_FOLDERS {
            assert_eq!(
                fs::read_to_string(runtime.join(name).join("inner").join("file.txt")).unwrap(),
                *name
            );
        }
        assert!(runtime.join("prompts.json").is_file());
        assert!(!runtime.join("package.json").exists());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_second_sync_overwrites_the_first() {
        let base = scratch("overwrites");
        let (app, runtime) = (base.join("app"), base.join("runtime"));
        fs::create_dir_all(&app).unwrap();
        fake_app(&app);
        sync_runtime_files(&app, &runtime).unwrap();
        fs::write(app.join("server.js"), "// newer").unwrap();
        sync_runtime_files(&app, &runtime).unwrap();
        assert_eq!(
            fs::read_to_string(runtime.join("server.js")).unwrap(),
            "// newer"
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_missing_required_file_stops_the_sync() {
        let base = scratch("missing");
        let (app, runtime) = (base.join("app"), base.join("runtime"));
        fs::create_dir_all(&app).unwrap();
        fake_app(&app);
        fs::remove_file(app.join("server.js")).unwrap();
        let error = sync_runtime_files(&app, &runtime).unwrap_err();
        assert!(error.to_string().contains("Required source missing"));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_shipped_node_is_copied_once_per_version() {
        let base = scratch("node");
        let (app, runtime) = (base.join("app"), base.join("runtime"));
        fs::create_dir_all(app.join("node").join("bin")).unwrap();
        fake_app(&app);
        fs::write(app.join("node").join("VERSION"), "26.15.0 darwin-arm64\n").unwrap();
        fs::write(app.join("node").join("bin").join("node"), "first").unwrap();
        let copy = runtime.join("node").join("bin").join("node");

        sync_runtime_files(&app, &runtime).unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), "first");

        // Same version: the copy is left alone, whatever it holds.
        fs::write(&copy, "untouched").unwrap();
        sync_runtime_files(&app, &runtime).unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), "untouched");

        // Another version: copied again.
        fs::write(app.join("node").join("VERSION"), "26.16.0 darwin-arm64\n").unwrap();
        fs::write(app.join("node").join("bin").join("node"), "second").unwrap();
        sync_runtime_files(&app, &runtime).unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), "second");
        fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn links_are_copied_as_links() {
        let base = scratch("links");
        let (app, runtime) = (base.join("app"), base.join("runtime"));
        fs::create_dir_all(&app).unwrap();
        fake_app(&app);
        std::os::unix::fs::symlink("inner/file.txt", app.join("node_modules").join("link"))
            .unwrap();
        sync_runtime_files(&app, &runtime).unwrap();
        sync_runtime_files(&app, &runtime).unwrap();
        let link = runtime.join("node_modules").join("link");
        assert!(link.is_symlink());
        assert_eq!(
            fs::read_link(&link).unwrap(),
            PathBuf::from("inner/file.txt")
        );
        fs::remove_dir_all(&base).unwrap();
    }
}
