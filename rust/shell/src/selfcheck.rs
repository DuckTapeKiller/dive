//! A development aid, compiled only with `--features selfcheck`. No released
//! build contains it.
//!
//! The shell cannot be checked from outside without screen-recording
//! permission, so it reports on itself: a few seconds after the window is
//! made it writes what the window and the page look like from the inside
//! (`DIVE_SHELL_REPORT=<file.json>`) and a picture of the page as the web view
//! drew it (`DIVE_SHELL_SNAPSHOT=<file.png>`, macOS). `DIVE_SHELL_CHECK_DELAY`
//! sets the wait in seconds, and `DIVE_SHELL_CHECK_SCRIPT` names a file of
//! JavaScript to run in the page first, to open a panel before the picture.

use std::path::PathBuf;
use std::time::Duration;

use tauri::WebviewWindow;

/// Facts about the page, as a JSON string.
const PROBE: &str = r#"
(() => {
  try {
    const bar = document.getElementById("windowDragBar");
    return JSON.stringify({
      userAgent: navigator.userAgent,
      location: location.href,
      title: document.title,
      readyState: document.readyState,
      dragBarMarked: !!(bar && bar.hasAttribute("data-tauri-drag-region")),
      dragBarHeight: bar ? bar.getBoundingClientRect().height : null,
      ipcAvailable: typeof window.__TAURI_INTERNALS__ === "object",
      tauriGlobal: typeof window.__TAURI__,
      scripts: document.scripts.length,
      stylesheets: document.styleSheets.length,
      bodyTextLength: document.body ? document.body.innerText.length : 0,
      viewport: [innerWidth, innerHeight],
      fonts: document.fonts ? document.fonts.status : null,
      bodyFont: document.body ? getComputedStyle(document.body).fontFamily : null,
    });
  } catch (error) {
    return JSON.stringify({ error: String(error) });
  }
})()
"#;

pub fn schedule(window: &WebviewWindow) {
    let report = std::env::var_os("DIVE_SHELL_REPORT").map(PathBuf::from);
    let snapshot = std::env::var_os("DIVE_SHELL_SNAPSHOT").map(PathBuf::from);
    if report.is_none() && snapshot.is_none() {
        return;
    }
    let delay = std::env::var("DIVE_SHELL_CHECK_DELAY")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(6);
    let script = std::env::var_os("DIVE_SHELL_CHECK_SCRIPT")
        .and_then(|path| std::fs::read_to_string(path).ok());
    let window = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(delay));
        if let Some(script) = script {
            let _ = window.eval(script);
            std::thread::sleep(Duration::from_secs(2));
        }
        if let Some(path) = report {
            write_report(&window, path);
        }
        if let Some(path) = snapshot {
            take_snapshot(&window, path);
        }
    });
}

fn write_report(window: &WebviewWindow, path: PathBuf) {
    let size = window.inner_size().ok();
    let facts = serde_json::json!({
        "visible": window.is_visible().ok(),
        "minimized": window.is_minimized().ok(),
        "focused": window.is_focused().ok(),
        "title": window.title().ok(),
        "url": window.url().ok().map(|url| url.to_string()),
        "innerSize": size.map(|size| [size.width, size.height]),
        "scaleFactor": window.scale_factor().ok(),
        "devtoolsOpen": window.is_devtools_open(),
    });
    let fallback = facts.clone();
    let fallback_path = path.clone();
    let asked = window.eval_with_callback(PROBE, move |result| {
        // The result arrives as JSON; the probe itself returned a JSON string.
        let page = serde_json::from_str::<String>(&result)
            .ok()
            .and_then(|inner| serde_json::from_str::<serde_json::Value>(&inner).ok())
            .unwrap_or_else(|| serde_json::json!({ "unreadable": result }));
        let report = serde_json::json!({ "window": facts, "page": page });
        let _ = std::fs::write(
            &path,
            serde_json::to_string_pretty(&report).unwrap_or_default(),
        );
    });
    if asked.is_err() {
        let report = serde_json::json!({ "window": fallback, "page": null });
        let _ = std::fs::write(
            fallback_path,
            serde_json::to_string_pretty(&report).unwrap_or_default(),
        );
    }
}

#[cfg(target_os = "macos")]
fn take_snapshot(window: &WebviewWindow, path: PathBuf) {
    use block2::RcBlock;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;

    let result = window.with_webview(move |webview| {
        // SAFETY: on macOS `inner()` is the WKWebView this window owns, which
        // outlives this call, and Tauri runs this closure on the main thread.
        let view: &WKWebView = unsafe { &*(webview.inner() as *const WKWebView) };
        let handler = RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            // SAFETY: WebKit passes either a valid image or null.
            let Some(image) = (unsafe { image.as_ref() }) else {
                eprintln!("[dive] selfcheck: the web view returned no snapshot");
                return;
            };
            let png = image
                .TIFFRepresentation()
                .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
                .and_then(|rep| {
                    // SAFETY: an empty properties dictionary is valid for PNG.
                    unsafe {
                        rep.representationUsingType_properties(
                            NSBitmapImageFileType::PNG,
                            &NSDictionary::new(),
                        )
                    }
                });
            match png {
                Some(data) => {
                    if let Err(error) = std::fs::write(&path, data.to_vec()) {
                        eprintln!("[dive] selfcheck: could not write the snapshot: {error}");
                    }
                }
                None => eprintln!("[dive] selfcheck: the snapshot could not be made into a PNG"),
            }
        });
        // SAFETY: called on the main thread with a live view and a block of
        // the signature WebKit documents.
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &handler) };
    });
    if let Err(error) = result {
        eprintln!("[dive] selfcheck: could not reach the web view: {error}");
    }
}

#[cfg(not(target_os = "macos"))]
fn take_snapshot(_window: &WebviewWindow, _path: PathBuf) {
    eprintln!("[dive] selfcheck: snapshots are only made on macOS");
}
