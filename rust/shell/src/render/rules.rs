//! Blocking rules for the addresses the proxy never sees.
//!
//! The macOS web view sends a page's requests through the proxy with one
//! exception: this machine itself, written as `localhost`, `127.x.x.x` or
//! `[::1]`, is connected to directly. Those are exactly the addresses a page
//! must not reach, so they are refused inside the web view instead, by a
//! content rule list that is installed before the page is loaded. A name that
//! only resolves to this machine is not an exception: it goes to the proxy,
//! which looks it up and refuses it.
//!
//! The rules are WebKit content-blocker rules. Their patterns have no "or", so
//! there is one rule per way of writing the address.

use std::sync::mpsc::Sender;

use tauri::WebviewWindow;

/// Any scheme (http, https, ws, wss), then optional credentials.
const BEFORE_HOST: &str = "^[a-z]+://([^/@]*@)?";

/// One pattern per spelling of "this machine". Each ends where the host ends:
/// at the port or the path.
const LOCAL_HOSTS: &[&str] = &[
    // localhost and anything under it, with or without the root dot
    r"localhost\.?[:/]",
    r"[^/:@]*\.localhost\.?[:/]",
    // the whole 127.0.0.0/8 block
    r"127\.[0-9]+\.[0-9]+\.[0-9]+[:/]",
    // 0.0.0.0, which reaches local services too
    r"0\.0\.0\.0[:/]",
    // ::1 and ::, however many zeros are written out
    r"\[[0:]*:0*1\][:/]",
    r"\[[0:]*\][:/]",
    // an IPv4 address carried in an IPv6 one
    r"\[[0:]*:ffff:[0-9a-f.:]+\][:/]",
];

/// The rule list as WebKit reads it. `exceptions` are `host:port` pairs let
/// through after all, for tests; there are none outside a `selfcheck` build.
pub fn rule_list(exceptions: &[String]) -> String {
    let mut rules: Vec<serde_json::Value> = LOCAL_HOSTS
        .iter()
        .map(|host| {
            serde_json::json!({
                "trigger": { "url-filter": format!("{BEFORE_HOST}{host}") },
                "action": { "type": "block" },
            })
        })
        .collect();
    for pair in exceptions {
        let escaped: String = pair
            .chars()
            .flat_map(|c| {
                if c.is_ascii_alphanumeric() || c == ':' {
                    vec![c]
                } else {
                    vec!['\\', c]
                }
            })
            .collect();
        rules.push(serde_json::json!({
            "trigger": { "url-filter": format!("{BEFORE_HOST}{escaped}/") },
            "action": { "type": "ignore-previous-rules" },
        }));
    }
    serde_json::Value::Array(rules).to_string()
}

/// Compiles the rules and attaches them to the window's web view, then
/// reports on `done`. The page must not be loaded before this has succeeded.
#[cfg(target_os = "macos")]
pub fn install(window: &WebviewWindow, rules: String, done: Sender<Result<(), String>>) {
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::{WKContentRuleList, WKContentRuleListStore, WKWebView};

    let failed = done.clone();
    let asked = window.with_webview(move |webview| {
        let Some(main_thread) = MainThreadMarker::new() else {
            let _ = done.send(Err("not on the main thread".to_string()));
            return;
        };
        // SAFETY: on macOS `inner()` is the WKWebView this window owns, which
        // outlives this call, and Tauri runs this closure on the main thread.
        let view: &WKWebView = unsafe { &*(webview.inner() as *const WKWebView) };
        // SAFETY: plain getters on a live view, on the main thread.
        let controller = unsafe { view.configuration().userContentController() };
        // SAFETY: the marker proves this is the main thread.
        let Some(store) = (unsafe { WKContentRuleListStore::defaultStore(main_thread) }) else {
            let _ = done.send(Err("the rule store is not available".to_string()));
            return;
        };
        let handler = RcBlock::new(move |list: *mut WKContentRuleList, error: *mut NSError| {
            // SAFETY: WebKit passes a valid list, or null with an error.
            let outcome = match unsafe { list.as_ref() } {
                Some(list) => {
                    // SAFETY: called on the main thread, where WebKit runs
                    // this handler, with a list it has just compiled.
                    unsafe { controller.addContentRuleList(list) };
                    Ok(())
                }
                // SAFETY: as above, the error is valid or null.
                None => Err(unsafe { error.as_ref() }
                    .map(|error| error.localizedDescription().to_string())
                    .unwrap_or_else(|| "the rules did not compile".to_string())),
            };
            let _ = done.send(outcome);
        });
        // SAFETY: valid strings and a block of the signature WebKit documents.
        unsafe {
            store.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
                Some(&NSString::from_str("dive-render-local-addresses")),
                Some(&NSString::from_str(&rules)),
                Some(&handler),
            );
        }
    });
    if let Err(error) = asked {
        let _ = failed.send(Err(error.to_string()));
    }
}

#[cfg(not(target_os = "macos"))]
pub fn install(_window: &WebviewWindow, _rules: String, done: Sender<Result<(), String>>) {
    let _ = done.send(Err("not available on this system".to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(exceptions: &[String]) -> Vec<serde_json::Value> {
        serde_json::from_str(&rule_list(exceptions)).unwrap()
    }

    #[test]
    fn every_spelling_of_this_machine_has_a_blocking_rule() {
        let list = rules(&[]);
        assert_eq!(list.len(), LOCAL_HOSTS.len());
        for rule in &list {
            assert_eq!(rule["action"]["type"], "block");
            let filter = rule["trigger"]["url-filter"].as_str().unwrap();
            assert!(filter.starts_with("^[a-z]+://"));
            // The patterns WebKit compiles have no alternation.
            assert!(!filter.contains('|'), "{filter}");
        }
    }

    #[test]
    fn a_test_exception_comes_last_and_names_one_address() {
        let list = rules(&["127.0.0.1:9100".to_string()]);
        let last = list.last().unwrap();
        assert_eq!(last["action"]["type"], "ignore-previous-rules");
        assert_eq!(
            last["trigger"]["url-filter"],
            r"^[a-z]+://([^/@]*@)?127\.0\.0\.1:9100/"
        );
    }
}
