//! `Dive --render-page`: renders one web page in a hidden window and prints
//! it as a single line of JSON on standard output, then exits.
//!
//! The server asks for this (skills/render-page.js) when a plain fetch finds
//! no readable text, because the page builds its text with JavaScript. The
//! address arrives in `DIVE_RENDER_URL` and the time allowed, in milliseconds,
//! in `DIVE_RENDER_TIMEOUT_MS`. The answer is `{ok: true, url, title, text,
//! html}` or `{ok: false, error}`, as electron/render-page.js gave it.
//!
//! The page is untrusted, so the window is locked down: hidden, with a
//! throwaway store that is gone when the process ends, no way to call into
//! this program, no pop-ups and no downloads, and every request it makes sent
//! through `proxy`, which refuses this machine and the local network. The
//! few addresses the web view would reach without the proxy are refused by
//! `rules`.
//!
//! Only macOS has this mode so far: the proxy and the rules are checked
//! against its web view, and the others have their own exceptions to find.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

mod policy;
mod proxy;
mod rules;

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use policy::{Policy, Refusal, BLOCK_MESSAGE};

const DEFAULT_BUDGET_MS: u64 = 25_000;
const SETTLE: Duration = Duration::from_secs(6);

#[derive(Serialize)]
#[serde(untagged)]
enum Answer {
    Page {
        ok: bool,
        url: String,
        title: String,
        text: String,
        html: String,
    },
    Failure {
        ok: bool,
        error: String,
    },
}

fn failure(error: impl Into<String>) -> Answer {
    Answer::Failure {
        ok: false,
        error: error.into(),
    }
}

static FINISHED: AtomicBool = AtomicBool::new(false);

/// Prints the one line and ends the process. Only the first call counts: the
/// time limit and the reader race to it.
fn finish(answer: Answer) -> ! {
    if FINISHED.swap(true, Ordering::SeqCst) {
        // Another thread is already printing; let it end the process.
        loop {
            std::thread::park();
        }
    }
    let line = serde_json::to_string(&answer)
        .unwrap_or_else(|_| r#"{"ok":false,"error":"the page could not be written out"}"#.into());
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
    std::process::exit(0);
}

/// The time allowed for the whole render: what the server asked for, kept
/// between 5 and 60 seconds.
fn budget() -> Duration {
    let asked = std::env::var("DIVE_RENDER_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map_or(DEFAULT_BUDGET_MS, |value| value as u64);
    Duration::from_millis(asked.clamp(5_000, 60_000))
}

/// A browser's user agent, so that sites which serve a stripped page to
/// anything else serve the real one. On macOS the web view is Safari's
/// engine, and names the Safari installed beside it.
#[cfg(target_os = "macos")]
fn browser_user_agent() -> Option<String> {
    let version = std::process::Command::new("/usr/bin/defaults")
        .args([
            "read",
            "/Applications/Safari.app/Contents/Info",
            "CFBundleShortVersionString",
        ])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|version| {
            !version.is_empty() && version.chars().all(|c| c.is_ascii_digit() || c == '.')
        })
        .unwrap_or_else(|| "18.0".to_string());
    Some(format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{version} Safari/605.1.15"
    ))
}

#[cfg(not(target_os = "macos"))]
fn browser_user_agent() -> Option<String> {
    None
}

/// Runs a script in the page and waits for its result, which arrives as JSON.
fn evaluate(window: &WebviewWindow, script: &str, patience: Duration) -> Option<String> {
    let (sender, receiver) = mpsc::channel();
    window
        .eval_with_callback(script, move |result| {
            let _ = sender.send(result);
        })
        .ok()?;
    receiver.recv_timeout(patience).ok()
}

const TEXT_LENGTH: &str = "document.body ? document.body.innerText.length : 0";

/// The page as a reader sees it. `innerText` follows the layout, so
/// neighbouring blocks stay separate words; menus, banners and footers are
/// hidden first, since `innerText` skips what is not displayed. Both texts are
/// cut to 4 MiB of characters here, where a character means what it does to
/// the page.
const READ_PAGE: &str = r#"
(() => {
  try {
    const MAX = 4 * 1024 * 1024;
    const html = document.documentElement ? document.documentElement.outerHTML : "";
    for (const el of document.querySelectorAll(
      "nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo], [role=complementary]",
    )) el.style.display = "none";
    const root = document.querySelector("main, article, [role=main]") || document.body;
    return JSON.stringify({
      url: location.href,
      title: document.title,
      text: String((root ? root.innerText : "") || "").slice(0, MAX),
      html: String(html || "").slice(0, MAX),
    });
  } catch (error) {
    return JSON.stringify({ error: String((error && error.message) || error) });
  }
})()
"#;

/// Waits for the page, lets its scripts finish writing, reads it and ends
/// the process with the answer.
fn read_page(window: WebviewWindow, loaded: mpsc::Receiver<()>, load_patience: Duration) -> ! {
    // A page that keeps loading sub-resources never reports that it has
    // finished, although its document is usable: read it anyway.
    let _ = loaded.recv_timeout(load_patience);

    // Script-built pages keep adding text after the load event. Wait until
    // the amount of text stops changing, or for SETTLE at most.
    let settle_by = Instant::now() + SETTLE;
    let mut previous: i64 = -1;
    let mut stable = 0;
    while Instant::now() < settle_by && stable < 2 {
        std::thread::sleep(Duration::from_millis(500));
        let length = evaluate(&window, TEXT_LENGTH, Duration::from_secs(2))
            .and_then(|result| result.trim().parse::<f64>().ok())
            .map_or(previous, |length| length as i64);
        stable = if length == previous && length > 0 {
            stable + 1
        } else {
            0
        };
        previous = length;
    }

    let page = evaluate(&window, READ_PAGE, Duration::from_secs(5))
        .and_then(|result| serde_json::from_str::<String>(&result).ok())
        .and_then(|inner| serde_json::from_str::<serde_json::Value>(&inner).ok());
    let Some(page) = page else {
        finish(failure("could not read the page: the page did not answer"));
    };
    if let Some(error) = page.get("error").and_then(|error| error.as_str()) {
        finish(failure(format!("could not read the page: {error}")));
    }
    let field = |name: &str| {
        page.get(name)
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string()
    };
    if field("url").is_empty() || field("url") == "about:blank" {
        finish(failure("could not load the page"));
    }
    finish(Answer::Page {
        ok: true,
        url: field("url"),
        title: field("title"),
        text: field("text"),
        html: field("html"),
    });
}

/// What a top-level navigation may be: a web page, or content the page made
/// itself. Never a file or another program's scheme.
fn navigation_allowed(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "about" | "data" | "blob")
}

pub fn run(context: tauri::Context) {
    if !cfg!(target_os = "macos") {
        finish(failure(
            "page rendering is not available on this system yet",
        ));
    }
    let target = std::env::var("DIVE_RENDER_URL").unwrap_or_default();
    let budget = budget();

    let url = match target.parse::<Url>() {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url,
        _ => finish(failure("DIVE_RENDER_URL must be an http(s) URL")),
    };
    let policy = Arc::new(Policy::from_environment());
    let host = url.host_str().unwrap_or_default().to_string();
    let port = url.port_or_known_default().unwrap_or(80);
    // Refused here before anything is started; the proxy and the rules check
    // again, and check every other request the page makes.
    if policy.resolve(&host, port) == Err(Refusal::Private) {
        finish(failure(BLOCK_MESSAGE));
    }
    let proxy_port = match proxy::start(Arc::clone(&policy)) {
        Ok(port) => port,
        Err(error) => finish(failure(format!("could not start: {error}"))),
    };
    let proxy_url: Url = format!("http://127.0.0.1:{proxy_port}")
        .parse()
        .expect("a loopback address is a valid URL");
    let local_rules = rules::rule_list(policy.test_exceptions());

    std::thread::spawn(move || {
        std::thread::sleep(budget);
        finish(failure(format!(
            "no page within {}s",
            budget.as_millis() as f64 / 1000.0
        )));
    });

    let app = tauri::Builder::default()
        .setup(move |app| {
            // No Dock icon and no menu bar: nothing of this run is to be seen.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // The window starts empty. The page is loaded only once the rules
            // are in place, and only that load counts as "loaded".
            let navigating = Arc::new(AtomicBool::new(false));
            let seen = Arc::clone(&navigating);
            let (loaded_tx, loaded_rx) = mpsc::channel();
            let blank: Url = "about:blank".parse().expect("about:blank is a valid URL");
            let mut builder = WebviewWindowBuilder::new(app, "render", WebviewUrl::External(blank))
                .title("")
                .inner_size(1280.0, 900.0)
                .visible(false)
                .focused(false)
                .incognito(true)
                .proxy_url(proxy_url)
                .on_navigation(navigation_allowed)
                .on_new_window(|_url, _features| NewWindowResponse::Deny)
                .on_download(|_webview, _event| false)
                .on_page_load(move |_window, payload| {
                    if payload.event() == PageLoadEvent::Finished
                        && seen.load(Ordering::SeqCst)
                        && payload.url().scheme() != "about"
                    {
                        let _ = loaded_tx.send(());
                    }
                });
            if let Some(user_agent) = browser_user_agent() {
                builder = builder.user_agent(&user_agent);
            }
            let window = builder.build()?;

            // Leave room after the wait for settling and reading.
            let load_patience = budget
                .saturating_sub(SETTLE + Duration::from_secs(3))
                .max(Duration::from_secs(2));
            std::thread::spawn(move || {
                let (installed_tx, installed_rx) = mpsc::channel();
                rules::install(&window, local_rules, installed_tx);
                match installed_rx.recv_timeout(Duration::from_secs(5)) {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => finish(failure(format!(
                        "could not start: the local-address rules were refused: {error}"
                    ))),
                    Err(_) => finish(failure(
                        "could not start: the local-address rules were not installed in time",
                    )),
                }
                navigating.store(true, Ordering::SeqCst);
                if let Err(error) = window.navigate(url) {
                    finish(failure(format!("could not load the page: {error}")));
                }
                read_page(window, loaded_rx, load_patience)
            });
            Ok(())
        })
        .build(context);
    let app = match app {
        Ok(app) => app,
        Err(error) => finish(failure(format!("could not start: {error}"))),
    };
    app.run(|_app, event| {
        // The hidden window is not the end of the run: stay up until
        // `finish` ends the process.
        if let RunEvent::ExitRequested { api, .. } = event {
            api.prevent_exit();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_may_only_go_to_web_addresses_or_its_own_content() {
        let allowed = |text: &str| navigation_allowed(&text.parse().unwrap());
        assert!(allowed("https://example.com/a"));
        assert!(allowed("http://example.com/"));
        assert!(allowed("about:blank"));
        assert!(allowed("data:text/html,hello"));
        assert!(!allowed("file:///etc/passwd"));
        assert!(!allowed("ftp://example.com/"));
        assert!(!allowed("x-apple-something://open"));
    }

    #[test]
    fn answers_are_written_as_the_server_reads_them() {
        let page = serde_json::to_string(&Answer::Page {
            ok: true,
            url: "https://example.com/".into(),
            title: "T".into(),
            text: "text".into(),
            html: "<html></html>".into(),
        })
        .unwrap();
        assert_eq!(
            page,
            r#"{"ok":true,"url":"https://example.com/","title":"T","text":"text","html":"<html></html>"}"#
        );
        assert_eq!(
            serde_json::to_string(&failure("no page within 25s")).unwrap(),
            r#"{"ok":false,"error":"no page within 25s"}"#
        );
    }
}
