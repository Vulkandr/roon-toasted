//! The Last.fm API key in use, and whether Last.fm still takes it.
//!
//! From 2026-12-01 Last.fm answers everything Toasted asks (scrobble
//! history, tags, similar artists, top tracks, bios) only for a key on a
//! Pro account. A key it turns away is treated as no key at all from then
//! on: nothing is asked with it, so tags settle on MusicBrainz alone and
//! the scrobble read rests, as they do without a key. Wrapped's Settings
//! say so in one line under the key.
//!
//! The mark is kept while Toasted runs. It goes when the key is changed or
//! saved again, and by itself after a day (and at each start), so a key
//! that works again, say after subscribing, is picked up without a click.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::AppHandle;

use crate::wrapped::WrappedSettings;

struct Refused {
    key: String,
    at: Instant,
    message: String,
}

static REFUSED: Mutex<Option<Refused>> = Mutex::new(None);

/// How long a refused key is left alone before it's tried once more.
const ASK_AGAIN_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// The key to ask Last.fm with: the one in Wrapped's Settings, or nothing
/// when none is set or Last.fm turned it away.
pub fn key(app: &AppHandle) -> String {
    let key = WrappedSettings::load(app).lastfm_key.trim().to_string();
    if key.is_empty() {
        return key;
    }
    let mut refused = REFUSED.lock().unwrap();
    match refused.as_ref() {
        Some(r) if r.key == key && r.at.elapsed() < ASK_AGAIN_AFTER => String::new(),
        Some(_) => {
            *refused = None;
            key
        }
        None => key,
    }
}

/// An error Last.fm gave to a call made with `key`: when it means the key
/// itself isn't taken, the key is marked and left alone from here on.
pub fn answered(key: &str, code: i64, message: &str) {
    if key.is_empty() {
        return;
    }
    if !is_refusal(code, message) {
        // (6 not found or a bad parameter, 8 operation failed, 11 offline,
        // 16 temporarily unavailable, 17 the user's plays are private, 29
        // too many requests: nothing about the key. Anything else is worth
        // a line, since the code for "needs Pro" isn't known yet.)
        if !matches!(code, 6 | 8 | 11 | 16 | 17 | 29) {
            println!("[lastfm] error {code}: {message}");
        }
        return;
    }
    let mut refused = REFUSED.lock().unwrap();
    if refused.as_ref().is_some_and(|r| r.key == key) {
        return;
    }
    println!("[lastfm] the key isn't accepted (error {code}: {message}); Last.fm is left alone until the key changes, for a day at most");
    *refused = Some(Refused { key: key.to_string(), at: Instant::now(), message: message.to_string() });
}

/// Last.fm's codes 10 (invalid API key) and 26 (suspended API key), or an
/// answer that speaks of Pro or a subscription, whatever its code.
fn is_refusal(code: i64, message: &str) -> bool {
    let m = message.to_lowercase();
    matches!(code, 10 | 26) || m.contains("subscri") || m.contains("last.fm pro") || m.contains("pro account") || m.contains("requires pro")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyState {
    /// Last.fm turned the key in Settings away
    refused: bool,
    /// What it said
    message: String,
}

/// For Wrapped's Settings: whether the key there was turned away. `clear`
/// forgets that first (the key was saved again), so it's tried anew.
#[tauri::command]
pub fn lastfm_key_state(app: AppHandle, clear: Option<bool>) -> KeyState {
    if clear == Some(true) {
        *REFUSED.lock().unwrap() = None;
    }
    // (lets a mark of another key, or one a day old, go)
    let usable = !key(&app).is_empty();
    let refused = REFUSED.lock().unwrap();
    match refused.as_ref() {
        Some(r) if !usable => KeyState { refused: true, message: r.message.clone() },
        _ => KeyState { refused: false, message: String::new() },
    }
}
