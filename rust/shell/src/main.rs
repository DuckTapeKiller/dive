//! Dive's desktop shell.
//!
//! It does what electron/main.js did: makes sure the local server is running,
//! then opens one window on it. Links that ask for a new window go to the
//! user's browser, downloads go straight to the Downloads folder, and a second
//! launch brings the first window forward instead of opening another.
//!
//! The interface itself is the page the server serves. It is not part of this
//! program and gets no access to it beyond the two requests in
//! capabilities/main.json.

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod downloads;
#[cfg(target_os = "macos")]
mod launch_agent;
mod paths;
#[cfg(target_os = "macos")]
mod runtime_sync;
#[cfg(feature = "selfcheck")]
mod selfcheck;
mod server;

use std::time::Duration;

use tauri::webview::{Color, DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

use server::ServerChild;

const MAIN_WINDOW: &str = "main";

/// Runs in the interface before its own scripts.
///
/// - Electron dragged the window by any element styled `-webkit-app-region:
///   drag`; the system web views ignore that property, so the interface's drag
///   bar is marked the way this shell understands.
/// - F12, or Cmd/Ctrl+Alt+I, toggles the developer tools, as before.
const INTERFACE_HOOKS: &str = r#"
(() => {
  if (location.hostname !== "127.0.0.1" && location.hostname !== "localhost") return;
  const markDragBar = () => {
    const bar = document.getElementById("windowDragBar");
    if (bar) bar.setAttribute("data-tauri-drag-region", "");
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", markDragBar, { once: true });
  } else {
    markDragBar();
  }
  window.addEventListener(
    "keydown",
    (event) => {
      const wantsDevTools =
        event.key === "F12" ||
        (event.code === "KeyI" && event.altKey && (event.metaKey || event.ctrlKey));
      if (!wantsDevTools) return;
      event.preventDefault();
      window.__TAURI_INTERNALS__?.invoke("toggle_devtools");
    },
    true,
  );
})();
"#;

#[tauri::command]
fn toggle_devtools(window: tauri::WebviewWindow) {
    if window.is_devtools_open() {
        window.close_devtools();
    } else {
        window.open_devtools();
    }
}

/// Hands a link to the user's own browser or mail program. Nothing else a page
/// might name (a file, another program's scheme) is opened.
fn open_outside(app: &AppHandle, url: &Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    if let Err(error) = app.opener().open_url(url.as_str(), None::<&str>) {
        eprintln!("[dive] could not open {url}: {error}");
    }
}

fn create_main_window(app: &AppHandle, port: u16) -> tauri::Result<()> {
    let url: Url = format!("http://127.0.0.1:{port}")
        .parse()
        .expect("a loopback address is a valid URL");
    let opener = app.clone();
    let downloads_dir = app.path().download_dir().ok();

    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::External(url))
        .title("Dive")
        .inner_size(1320.0, 860.0)
        .min_inner_size(720.0, 480.0)
        .background_color(Color(0x1f, 0x1f, 0x1f, 0xff))
        .visible(false)
        .initialization_script(INTERFACE_HOOKS)
        .on_new_window(move |url, _features| {
            open_outside(&opener, &url);
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            if let DownloadEvent::Requested { destination, .. } = event {
                if let Some(directory) = &downloads_dir {
                    let suggested = destination
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    if std::fs::create_dir_all(directory).is_ok() {
                        *destination = downloads::unique_download_path(directory, &suggested);
                    }
                }
            }
            true
        })
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = window.show();
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let window = builder.build()?;
    #[cfg(feature = "selfcheck")]
    selfcheck::schedule(&window);

    // The window appears once the page has loaded. If the page never finishes
    // loading, an invisible app is worse than an empty window.
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(4));
        let _ = window.show();
    });
    Ok(())
}

fn fail(app: &AppHandle, message: &str) {
    eprintln!("[dive] {message}");
    let exiting = app.clone();
    app.dialog()
        .message(message)
        .title("Dive Startup Error")
        .kind(MessageDialogKind::Error)
        .show(move |_| exiting.exit(1));
}

/// A terminated shell must not leave the server it started running with no
/// window: being asked to stop is treated as quitting, which stops that server
/// on the way out.
#[cfg(unix)]
fn quit_when_told_to_stop(app: AppHandle) {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    use signal_hook::iterator::Signals;

    if let Ok(mut signals) = Signals::new([SIGHUP, SIGINT, SIGTERM]) {
        std::thread::spawn(move || {
            if signals.forever().next().is_some() {
                app.exit(0);
            }
        });
    }
}

#[cfg(not(unix))]
fn quit_when_told_to_stop(_app: AppHandle) {}

/// Off the main thread: waiting for the server can take seconds.
fn start(app: AppHandle) {
    let resources = app.path().resource_dir().ok();
    match server::boot(resources.as_deref(), &app.state::<ServerChild>()) {
        Ok(port) => {
            let on_main = app.clone();
            let queued = app.run_on_main_thread(move || {
                if let Err(error) = create_main_window(&on_main, port) {
                    fail(&on_main, &error.to_string());
                }
            });
            if let Err(error) = queued {
                fail(&app, &error.to_string());
            }
        }
        Err(message) => fail(&app, &message),
    }
}

fn main() {
    // `--render-page` is the server asking for one web page to be rendered
    // (see skills/render-page.js). It must be answered before anything below
    // runs: no single-instance lock, no LaunchAgent, no window. This shell has
    // no render mode yet and does not tell the server it has one, so this
    // answer is only for a caller that asks anyway.
    if std::env::args().any(|arg| arg == "--render-page") {
        println!(r#"{{"ok":false,"error":"This build of Dive cannot render pages yet."}}"#);
        return;
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerChild::default())
        .invoke_handler(tauri::generate_handler![toggle_devtools])
        .setup(|app| {
            quit_when_told_to_stop(app.handle().clone());
            let handle = app.handle().clone();
            std::thread::spawn(move || start(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the shell could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<ServerChild>().stop();
        }
    });
}
