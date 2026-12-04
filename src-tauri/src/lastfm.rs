//! How Toasted asks Last.fm: with whose key, and through which door.
//!
//! Since 2026-12-01 Last.fm answers everything Toasted asks (scrobble
//! history, tags, similar artists, top tracks, bios) only for a key on a
//! Pro account. So Toasted has access of its own: a small relay
//! (`relay/` in this repo, at toasted-api.vulkandr.com) that holds a key
//! and passes on the seven calls made here. No key is in Toasted itself.
//!
//! The order, while "Use Last.fm" is on (Wrapped's Settings, Advanced):
//!   1. the user's own key, when one is set and Last.fm takes it;
//!   2. else Toasted's own access, through the relay.
//! A user's key that Last.fm turns away falls back to the relay; Settings
//! say so under the key. With "Use Last.fm" off nothing is asked at all,
//! as it was without a key before there was a relay.
//!
//! Every call goes through `get`, and every read of "the key" through
//! `key`, which gives `SHARED` for the relay: the rest of Toasted only
//! ever needs to know whether there's a key (Last.fm can be asked) or not.
//!
//! Marks are kept while Toasted runs. A refused own key is tried again
//! after a day, at a start, and when it's saved again.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::wrapped::WrappedSettings;

/// What `key` gives for Toasted's own access. Never sent anywhere: `get`
/// asks the relay instead, which adds the real key.
pub const SHARED: &str = "(toasted's own access)";

const LASTFM: &str = "https://ws.audioscrobbler.com/2.0/";

/// The relay, and the backup that is asked when it doesn't answer (none
/// yet: the slot is here so one can be added without changing the rest).
const RELAYS: [&str; 2] = ["https://toasted-api.vulkandr.com/lastfm", ""];

struct Refused {
    key: String,
    at: Instant,
    message: String,
}

static REFUSED: Mutex<Option<Refused>> = Mutex::new(None);
/// Toasted's own access: Last.fm turned the relay's key away (until then nothing is asked through it).
static SHARED_REFUSED: Mutex<Option<Instant>> = Mutex::new(None);
/// The relay didn't answer: until then calls fail at once instead of each waiting for it.
static RELAY_DOWN_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);

/// How long a refused key of the user's is left alone before it's tried once more.
const ASK_AGAIN_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// The same for the relay's key (that one is mended on the server, so sooner).
const SHARED_AGAIN_AFTER: Duration = Duration::from_secs(60 * 60);
/// How long a relay that didn't answer is left alone.
const RELAY_REST: Duration = Duration::from_secs(60);

/// The relay's addresses in the order they're asked. A dev build can point
/// at a relay run by hand: TOASTED_LASTFM_RELAY=http://127.0.0.1:8787/lastfm
fn relays() -> Vec<String> {
    #[cfg(debug_assertions)]
    if let Ok(dev) = std::env::var("TOASTED_LASTFM_RELAY") {
        if !dev.trim().is_empty() {
            return vec![dev.trim().to_string()];
        }
    }
    RELAYS.iter().filter(|r| !r.is_empty()).map(|r| r.to_string()).collect()
}

/// The user's own key, when one is set and Last.fm hasn't turned it away.
fn own_key(settings: &WrappedSettings) -> Option<String> {
    // (a dev build can be made to pass over the user's key, to try the relay: TOASTED_LASTFM_FORCE_SHARED=1)
    #[cfg(debug_assertions)]
    if std::env::var("TOASTED_LASTFM_FORCE_SHARED").is_ok_and(|v| v == "1") {
        return None;
    }
    let key = settings.lastfm_key.trim().to_string();
    if key.is_empty() {
        return None;
    }
    let mut refused = REFUSED.lock().unwrap();
    match refused.as_ref() {
        Some(r) if r.key == key && r.at.elapsed() < ASK_AGAIN_AFTER => None,
        Some(_) => {
            *refused = None;
            Some(key)
        }
        None => Some(key),
    }
}

fn shared_usable() -> bool {
    let mut refused = SHARED_REFUSED.lock().unwrap();
    match *refused {
        Some(at) if at.elapsed() < SHARED_AGAIN_AFTER => false,
        Some(_) => {
            *refused = None;
            true
        }
        None => true,
    }
}

/// What to ask Last.fm with: the user's own key, `SHARED` for Toasted's
/// own access, or nothing when Last.fm isn't to be asked (switched off, or
/// neither works right now). Pass it to `get`.
pub fn key(app: &AppHandle) -> String {
    let settings = WrappedSettings::load(app);
    if !settings.lastfm_on {
        return String::new();
    }
    if let Some(own) = own_key(&settings) {
        return own;
    }
    if shared_usable() {
        SHARED.to_string()
    } else {
        String::new()
    }
}

/// One call to Last.fm with `key` (from `key()`), answered as JSON: its
/// answer, or its error object (`error` and `message`), which callers read
/// as they did before. `params` are the call's own (method, artist, ...);
/// the key and the format are added here.
pub async fn get(client: &reqwest::Client, key: &str, params: &[(&str, &str)]) -> Result<Value, String> {
    if key.is_empty() {
        return Err("Last.fm isn't in use.".into());
    }
    let body = if key == SHARED { through_relay(client, params).await? } else { direct(client, key, params).await? };
    if let Some(code) = body["error"].as_i64() {
        let message = body["message"].as_str().unwrap_or("");
        answered(key, code, message);
        // (the user's own key was turned away: this same call is asked again through Toasted's own access,
        // so the page that found the key refused isn't left without its answer)
        if key != SHARED && is_refusal(code, message) && shared_usable() {
            if let Ok(again) = through_relay(client, params).await {
                if let Some(code) = again["error"].as_i64() {
                    answered(SHARED, code, again["message"].as_str().unwrap_or(""));
                }
                return Ok(again);
            }
        }
    }
    Ok(body)
}

async fn direct(client: &reqwest::Client, key: &str, params: &[(&str, &str)]) -> Result<Value, String> {
    let res = client.get(LASTFM).query(params).query(&[("api_key", key), ("format", "json")]).send().await.map_err(|e| format!("Last.fm couldn't be reached: {e}"))?;
    res.json().await.map_err(|e| format!("Last.fm's answer couldn't be read: {e}"))
}

async fn through_relay(client: &reqwest::Client, params: &[(&str, &str)]) -> Result<Value, String> {
    if RELAY_DOWN_UNTIL.lock().unwrap().is_some_and(|until| Instant::now() < until) {
        return Err("Toasted's Last.fm access isn't answering right now.".into());
    }
    let mut last = String::from("no address");
    for base in relays() {
        match client.get(&base).query(params).send().await {
            Ok(res) => {
                let status = res.status();
                match res.json::<Value>().await {
                    // (the relay's own trouble, or Cloudflare's page for a tunnel that's down: on to the backup.
                    // 429 is the relay holding this address back, an answer like any other.)
                    Ok(body) if !status.is_server_error() => {
                        *RELAY_DOWN_UNTIL.lock().unwrap() = None;
                        return Ok(body);
                    }
                    Ok(body) => last = format!("{status}: {}", body["message"].as_str().unwrap_or("")),
                    Err(_) => last = format!("{status}"),
                }
            }
            Err(e) => last = e.to_string(),
        }
    }
    println!("[lastfm] Toasted's own access didn't answer ({last}); left alone for a minute");
    *RELAY_DOWN_UNTIL.lock().unwrap() = Some(Instant::now() + RELAY_REST);
    Err(format!("Toasted's Last.fm access couldn't be reached: {last}"))
}

/// An error Last.fm gave to a call made with `key`: when it means the key
/// itself isn't taken, the key is marked and left alone from here on.
fn answered(key: &str, code: i64, message: &str) {
    if !is_refusal(code, message) {
        // (6 not found or a bad parameter, 8 operation failed, 11 offline,
        // 16 temporarily unavailable, 17 the user's plays are private, 29
        // too many requests: nothing about the key. Anything else is worth
        // a line, since Last.fm may add codes of its own.)
        if !matches!(code, 6 | 8 | 11 | 16 | 17 | 29) {
            println!("[lastfm] error {code}: {message}");
        }
        return;
    }
    if key == SHARED {
        let mut refused = SHARED_REFUSED.lock().unwrap();
        if refused.is_none() {
            println!("[lastfm] Toasted's own access was turned away by Last.fm (error {code}: {message}); left alone for an hour");
            *refused = Some(Instant::now());
        }
        return;
    }
    let mut refused = REFUSED.lock().unwrap();
    if refused.as_ref().is_some_and(|r| r.key == key) {
        return;
    }
    println!("[lastfm] your own key isn't accepted (error {code}: {message}); Toasted's own access is used instead, and the key is tried again after a day");
    *refused = Some(Refused { key: key.to_string(), at: Instant::now(), message: message.to_string() });
}

/// Last.fm's codes 10 (invalid API key), 26 (suspended API key) and 33
/// ("Pro Required", what a key without Pro gets since 2026-12-01), or an
/// answer that speaks of Pro or a subscription, whatever its code.
fn is_refusal(code: i64, message: &str) -> bool {
    let m = message.to_lowercase();
    matches!(code, 10 | 26 | 33) || m.contains("subscri") || m.contains("last.fm pro") || m.contains("pro account") || m.contains("requires pro")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyState {
    /// What Last.fm is asked with right now: "own" (the user's key),
    /// "shared" (Toasted's own access) or "none"
    using: &'static str,
    /// Last.fm turned the user's own key away
    refused: bool,
    /// What it said
    message: String,
}

/// For Wrapped's Settings: what's in use, and whether the user's key was
/// turned away. `clear` forgets that first (the key was saved again), so
/// it's tried anew.
#[tauri::command]
pub fn lastfm_key_state(app: AppHandle, clear: Option<bool>) -> KeyState {
    if clear == Some(true) {
        *REFUSED.lock().unwrap() = None;
    }
    let using = match key(&app).as_str() {
        "" => "none",
        SHARED => "shared",
        _ => "own",
    };
    let own = WrappedSettings::load(&app).lastfm_key.trim().to_string();
    let refused = REFUSED.lock().unwrap();
    match refused.as_ref() {
        Some(r) if !own.is_empty() && r.key == own => KeyState { using, refused: true, message: r.message.clone() },
        _ => KeyState { using, refused: false, message: String::new() },
    }
}
