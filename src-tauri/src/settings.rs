// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! App preferences, saved as JSON in the app data folder
//! (%APPDATA%\com.vulkan.roon-toasted\settings.json on Windows).
//!
//! Every field has a default, so a missing or older file still loads, and
//! new fields can be added later without breaking existing installs.
//!
//! Pages read them with `get_settings` and change them with
//! `update_settings({ changes: { someSetting: value } })`, which saves and then
//! fires a `settings-changed` event with the full, updated settings.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// What is kept about one Roon Core (by its id, `AppSettings::cores`), so that a setup with several
/// Cores has each one's own: where its Hearts & Library connection is, and the profile used on it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreNote {
    /// Its name and address when last connected (for the list in Settings).
    pub name: String,
    pub host: String,
    /// The port its Hearts & Library connection was found on (library.rs: 9332 as a rule, another of
    /// Roon's ports for a second Core on one machine). Tried first next time.
    pub library_port: Option<u16>,
    /// That port as typed in Settings > Roon Core > Advanced, for a Core the search for it can't find.
    /// Goes before the found one.
    pub library_port_typed: Option<u16>,
    /// The profile last used on this Core (its id): picked again when Toasted connects to it.
    pub profile: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// The Toaster: on, or off for people who only use the Wrapper (or
    /// just toasts and the widget). Off hides its tray entry and releases
    /// its hotkeys; anything that would open it opens the Wrapper instead
    /// (or Settings, with the Wrapper off too).
    pub toaster_enabled: bool,
    /// Where the Search hotkey and roon-toasted://search go when the
    /// Toaster and the Wrapper are both on: Roon's own search (through the
    /// Wrapper) or the Toaster's Search tab. With only one of them on, it's
    /// that one (`search_in_roon`).
    pub search_opens: SearchOpens,
    /// The zone the Toaster controls, when the user has picked one.
    /// Changed through `roon_select_zone`, not `update_settings`.
    pub selected_zone_id: Option<String>,
    /// How the Toaster window opens.
    pub toaster_window: ToasterWindow,
    /// The Toaster's size as the user sees it: 1.0 = 100% (the normal size,
    /// which is really `BASE_ZOOM`). Everything (text, spacing, art) scales
    /// together. Allowed range: `ZOOM_RANGE`.
    pub zoom: f64,
    /// Whether Ctrl + / Ctrl - / Ctrl + Enter / Ctrl + mouse wheel change the zoom.
    pub zoom_hotkeys: bool,
    /// Auto-Hide: whether the Toaster (and Settings) go back to the tray when
    /// another window is clicked.
    /// When off, it gets a taskbar button instead (see `apply_taskbar`).
    pub hide_on_blur: bool,
    /// The Toaster's colors: the default purple, taken from the album art,
    /// or the user's own accent (`toaster_accent`).
    pub toaster_colors: ToasterColors,
    /// The accent for Colors: Custom, as "#rrggbb". Kept when Colors is
    /// switched back, so Custom comes back with it.
    pub toaster_accent: String,
    /// Colors: Custom's background, as "#rrggbb"; None: tinted from the
    /// accent, the way album colors tint it.
    pub toaster_background: Option<String>,
    /// The profiles (by id) whose General settings are their own: Wrapped's
    /// Profile page, Settings: Custom. The others, and every profile to
    /// start with, follow the shared ones. Changed through
    /// `wrapped_profile_custom` (wrapped.rs), which also gives a profile
    /// its own copy the first time.
    pub custom_profiles: Vec<String>,
    /// A Custom profile's own colors, by profile id (its copy of the three
    /// settings above; kept when it goes back to Default, for the next
    /// time). `update_settings` writes here for the profile in use.
    pub profile_colors: std::collections::HashMap<String, ProfileColors>,
    /// The colors to show right now: the profile in use's own if it's
    /// Custom, else the three settings above. Worked out by `with_shown`
    /// every time the settings are handed out; what's saved of them is
    /// never read. Every window paints from these.
    pub shown_colors: ToasterColors,
    pub shown_accent: String,
    pub shown_background: Option<String>,
    /// Now Playing's Background: Custom images picked so far, newest first
    /// (background.rs). Changed through `wrapper_pick_background` and
    /// `wrapper_forget_background`, not `update_settings`.
    pub background_images: Vec<String>,
    /// General > Artists: show only a track's first artist (Main) instead of
    /// every artist Roon lists (All), everywhere (zones.rs).
    pub main_artist_only: bool,
    /// Whether the global hotkeys are on at all (off: both released, e.g. for
    /// people who only open the Toaster from the Stream Deck).
    pub hotkeys_enabled: bool,
    /// The Roon profile hearts, bans and history go to (its id; library.rs).
    /// None: the account's first. With several Cores, each keeps its own (`cores`), and this is the one
    /// of the Core in use.
    pub library_profile: Option<String>,
    /// Every Core Toasted has connected to, by its id: its Hearts & Library port and its profile.
    /// Changed by library.rs, not through `update_settings`.
    pub cores: std::collections::BTreeMap<String, CoreNote>,
    /// The keyboard's Play/Pause, Stop, Next and Previous keys control the
    /// selected Roon zone instead of other apps (mediakeys.rs).
    pub media_keys_playback: bool,
    /// Its Volume Up, Volume Down and Mute keys control the selected zone
    /// instead of the Windows volume.
    pub media_keys_volume: bool,
    /// Global hotkey that opens (or hides) the Toaster, e.g. "Ctrl+Alt+Z";
    /// None = off. Changed through `set_hotkey` (hotkeys.rs), not `update_settings`.
    pub hotkey_player: Option<String>,
    /// Global hotkey that opens the Toaster in search mode; None = off.
    pub hotkey_search: Option<String>,
    /// Whether a now-playing toast pops up when the track changes (see toast.rs).
    pub toasts_enabled: bool,
    /// Which corner of the screen toasts appear in.
    pub toast_position: ToastPosition,
    /// Which screen toasts appear on (an id from `list_monitors`, see
    /// monitors.rs); None = whichever is the main display.
    pub toast_monitor: Option<String>,
    /// Taskbar widget (experimental, see widget.rs): on or off.
    pub widget_enabled: bool,
    /// Which end of the taskbar the widget is measured from.
    pub widget_side: WidgetSide,
    /// Distance from that end, in logical pixels (`WIDGET_POSITION`).
    pub widget_position: u32,
    /// Width in logical pixels (`WIDGET_WIDTH`).
    pub widget_width: u32,
    /// Title and artist on one line (small taskbars) or two.
    pub widget_lines: WidgetLines,
    /// Start in the tray when signing in to Windows (see autostart.rs).
    pub start_with_windows: bool,
    /// General > Skip Stuck Songs: when Roon stops at a song's end and
    /// doesn't start the next one, go on to it (unstick.rs).
    pub skip_stuck: bool,
    /// How long a toast stays, in seconds (it waits while the mouse is on it).
    /// Allowed range: `TOAST_SECONDS`.
    pub toast_seconds: u32,
    /// Hearts and add-to-library on the Playing tab (experimental, see
    /// library.rs): on or off. Off hides the buttons entirely.
    pub library_controls: bool,
    /// What "add to library" adds: just the song, or its whole album.
    pub library_add_mode: roon_library::AddMode,
    /// The Ban button on the player (after Queue): bans the song that's
    /// playing for the Roon profile in use. Off unless switched on.
    pub ban_button: bool,
    /// Now Playing's links (the song's album and artist) open Wrapped's
    /// pages instead of Roon's. Off: Roon's own pages.
    pub player_links_wrapped: bool,
    /// A click on Now Playing's album art opens the playing album, as the
    /// album's name there does (and to where `player_links_wrapped` says).
    /// On unless switched off.
    pub art_opens_album: bool,
    /// Look for new releases on GitHub (update.rs); nothing installs without a click.
    pub check_for_updates: bool,
    /// A Roon Core address the user typed in (Settings > Roon Core > Manual),
    /// asked directly on every search. Changed through `roon_set_manual_core`.
    pub manual_core_host: Option<String>,
    /// The port to connect to directly when the Core at `manual_core_host`
    /// doesn't answer the search (its API port, 9330 unless changed in Roon).
    pub manual_core_port: u16,
    /// Where the paired Core was last seen. Asked directly on every search too,
    /// so finding it again doesn't depend on multicast. Set by roon.rs.
    pub last_core_host: Option<String>,
    /// The Wrapper's size as last left, in logical pixels (wrapper.rs puts
    /// it back; the window-state plugin's real-pixel size came out wrong on
    /// a screen with other scaling). Set by wrapper.rs.
    pub wrapper_size: Option<[f64; 2]>,
    /// The Wrapper (experimental, see wrapper.rs): Roon desktop inside a
    /// Toasted window. Off hides its tray entry and releases its hotkey.
    pub wrapper_enabled: bool,
    /// "Open at Launch" for the Wrapper: open it whenever the app starts
    /// (at sign-in, or by hand), and when it's started again while running.
    pub wrapper_at_launch: bool,
    /// "Remember Player": the Wrapper's Now Playing comes back as it was
    /// left (open or closed), even after a restart. Off, it's closed
    /// whenever the Wrapper opens, as in Roon itself.
    pub wrapper_remember_player: bool,
    /// "Open at Launch" for the Toaster, the same way. Takes over the
    /// Wrapper's earlier "Open at Sign-in" choice (`wrapperAtSignIn`), so a
    /// choice already made carries over.
    #[serde(alias = "wrapperAtSignIn")]
    pub toaster_at_launch: bool,
    /// Global hotkey that opens (or hides) the Wrapper; None = off. Only
    /// registered while the Wrapper is on. Changed through `set_hotkey`.
    pub hotkey_wrapper: Option<String>,
    /// The Wrapper's Now Playing layout (where its pieces sit, how big they
    /// are, which show): the page's own data, kept as it is (see
    /// wrapper.js, "stage").
    pub wrapper_stage: serde_json::Value,
    /// The app version that ran last. A different one at startup means the
    /// app was updated, and the Changelog opens (changelog.rs). Set there,
    /// not through `update_settings`.
    pub last_version: Option<String>,
    /// The "new" highlights in Settings that have been seen (hovered), by
    /// name (settings.js, `data-new`).
    pub seen_new: Vec<String>,
    /// The living queue (livequeue.rs): zones that take part carry on,
    /// when play is pressed on them, at the song and second the listener
    /// was at on another one. Off unless switched on.
    pub living_queue: bool,
    /// How each zone takes part in the living queue, by zone id:
    /// "mirrored" (its queue is kept on the playing song) or "hide" (left
    /// alone until play is pressed on it). A zone not listed takes no part.
    pub living_queue_zones: std::collections::BTreeMap<String, String>,
    /// The names those zones went by when last seen: a phone's zone is
    /// only there while its Roon app is open, and Settings still lists it.
    pub living_queue_names: std::collections::BTreeMap<String, String>,
    /// The music folder chosen on the Living Queue page, for when none of
    /// Roon's can be reached from here by itself: where the silent Living
    /// Queue track is put (silenttrack.rs).
    pub living_queue_folder: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            toaster_enabled: true,
            search_opens: SearchOpens::default(),
            selected_zone_id: None,
            toaster_window: ToasterWindow::default(),
            zoom: 1.0,
            zoom_hotkeys: true,
            hide_on_blur: true,
            main_artist_only: true,
            toaster_colors: ToasterColors::default(),
            toaster_accent: DEFAULT_ACCENT.into(),
            toaster_background: None,
            custom_profiles: Vec::new(),
            profile_colors: std::collections::HashMap::new(),
            shown_colors: ToasterColors::default(),
            shown_accent: DEFAULT_ACCENT.into(),
            shown_background: None,
            background_images: Vec::new(),
            hotkeys_enabled: true,
            library_profile: None,
            cores: Default::default(),
            media_keys_playback: true,
            media_keys_volume: false,
            hotkey_player: Some("Ctrl+Alt+Z".into()),
            hotkey_search: Some("Ctrl+Alt+S".into()),
            toasts_enabled: true,
            toast_position: ToastPosition::default(),
            toast_monitor: None,
            widget_enabled: false,
            widget_side: WidgetSide::default(),
            widget_position: 12,
            widget_width: 320,
            widget_lines: WidgetLines::default(),
            start_with_windows: true,
            skip_stuck: true,
            toast_seconds: 8,
            library_controls: true,
            library_add_mode: roon_library::AddMode::Track,
            ban_button: false,
            player_links_wrapped: false,
            art_opens_album: true,
            check_for_updates: true,
            manual_core_host: None,
            manual_core_port: DEFAULT_CORE_PORT,
            last_core_host: None,
            wrapper_size: None,
            wrapper_enabled: false,
            wrapper_at_launch: true,
            wrapper_remember_player: true,
            toaster_at_launch: false,
            hotkey_wrapper: Some("Ctrl+Alt+W".into()),
            wrapper_stage: serde_json::Value::Object(Default::default()),
            last_version: None,
            seen_new: Vec::new(),
            living_queue: false,
            living_queue_zones: Default::default(),
            living_queue_names: Default::default(),
            living_queue_folder: String::new(),
        }
    }
}

/// The port a Roon Core's API listens on unless changed in Roon.
pub const DEFAULT_CORE_PORT: u16 = 9330;

/// What the app calls 100%: the Toaster is designed at this real zoom, so the
/// user's 100% is 110% underneath (picked by Vulk as the ideal size).
pub const BASE_ZOOM: f64 = 1.1;

/// Smallest and largest zoom, as the user sees it.
pub const ZOOM_RANGE: std::ops::RangeInclusive<f64> = 0.5..=1.8;

/// How far the taskbar widget can be from its end of the taskbar, and how
/// wide it can be (logical pixels).
pub const WIDGET_POSITION: std::ops::RangeInclusive<u32> = 0..=2000;
pub const WIDGET_WIDTH: std::ops::RangeInclusive<u32> = 160..=700;

/// Shortest and longest a toast can stay, in seconds.
pub const TOAST_SECONDS: std::ops::RangeInclusive<u32> = 2..=30;

/// Applies the saved zoom to the Toaster and the toast, so the toast's text
/// is the same size as the Toaster's (at page load and when it changes).
pub fn apply_zoom(app: &AppHandle) {
    let zoom = get_settings(app.clone()).zoom * BASE_ZOOM;
    for label in [crate::TOASTER_WINDOW, crate::toast::TOAST_WINDOW] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_zoom(zoom);
        }
    }
}

/// Gives the Toaster and Settings taskbar buttons (and places in Alt+Tab)
/// when "Auto-Hide" is off: they then stay open behind other windows,
/// and without a button there'd be no way back except the tray or a hotkey.
/// With the setting on they live in the tray only (applied at startup and
/// when it changes).
/// Auto-Hide as it actually acts: the setting must be on, and a Roon Core must
/// be paired. Until then the Toaster and Settings stay put and keep their
/// taskbar buttons, so setting up the Core (which means switching to Roon's own
/// window and back) never makes them vanish. `roon.rs` calls `apply_taskbar`
/// again when a Core gets paired.
pub fn auto_hide_active(app: &AppHandle) -> bool {
    get_settings(app.clone()).hide_on_blur
        && app
            .try_state::<crate::roon::Roon>()
            .is_some_and(|roon| roon.status().paired_core_id.is_some())
}

pub fn apply_taskbar(app: &AppHandle) {
    let in_tray_only = auto_hide_active(app);
    for label in [crate::TOASTER_WINDOW, crate::SETTINGS_WINDOW] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_skip_taskbar(in_tray_only);
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToasterWindow {
    /// Always open at the default size, centered.
    #[default]
    Default,
    /// Reopen at the size, position and maximized state it was last left in.
    Remember,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchOpens {
    /// The Toaster's Search tab, ready to type.
    #[default]
    Toaster,
    /// Roon's own search, in the Wrapper.
    Roon,
}

/// Whether Search goes to Roon: the Wrapper is on, and either the Toaster
/// is off or Search is set to Roon.
pub fn search_in_roon(settings: &AppSettings) -> bool {
    settings.wrapper_enabled && (!settings.toaster_enabled || settings.search_opens == SearchOpens::Roon)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToasterColors {
    /// The purple theme.
    #[default]
    Default,
    /// Accent and background tint from the album that's playing.
    Album,
    /// The user's own accent (`toaster_accent`).
    Custom,
}

/// A profile's own colors (see `AppSettings::profile_colors`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileColors {
    pub colors: ToasterColors,
    /// Custom's accent, as "#rrggbb".
    pub accent: String,
    /// Custom's background; None: tinted from the accent.
    #[serde(default)]
    pub background: Option<String>,
}

/// The profile in use (library.rs says which), if its General settings are
/// its own (Custom).
pub fn custom_profile(app: &AppHandle, settings: &AppSettings) -> Option<String> {
    crate::library::profile_id(app, settings).filter(|id| settings.custom_profiles.contains(id))
}

/// Fills in the colors to show: the own colors of the profile in use, if
/// it's Custom, else the shared ones.
pub fn with_shown(app: &AppHandle, mut settings: AppSettings) -> AppSettings {
    let own = custom_profile(app, &settings).and_then(|id| settings.profile_colors.get(&id).cloned());
    match own {
        Some(own) => {
            settings.shown_colors = own.colors;
            settings.shown_accent = own.accent;
            settings.shown_background = own.background;
        }
        None => {
            settings.shown_colors = settings.toaster_colors;
            settings.shown_accent = settings.toaster_accent.clone();
            settings.shown_background = settings.toaster_background.clone();
        }
    }
    settings
}

/// Tells every window the settings again (the colors to show changed
/// without a setting changing: another profile is in use).
pub fn announce(app: &AppHandle) {
    let _ = app.emit("settings-changed", get_settings(app.clone()));
}

/// The app's own purple, the custom accent's starting point.
pub const DEFAULT_ACCENT: &str = "#7b5fc7";

/// A color as "#rrggbb" (what the color pickers send).
pub fn is_hex_color(text: &str) -> bool {
    text.len() == 7 && text.starts_with('#') && text[1..].chars().all(|c| c.is_ascii_hexdigit())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToastPosition {
    TopLeft,
    TopRight,
    BottomLeft,
    /// Where Windows shows its own notifications.
    #[default]
    BottomRight,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WidgetSide {
    #[default]
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WidgetLines {
    One,
    #[default]
    Two,
}

pub fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("settings.json"))
}

pub fn load(path: &Path) -> AppSettings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

/// Keeps the music folder chosen on the Living Queue page.
pub(crate) fn set_living_queue_folder(app: &AppHandle, folder: String) -> Result<(), String> {
    let path = path(app).ok_or("Couldn't find the app data folder.")?;
    let mut settings = load(&path);
    settings.living_queue_folder = folder;
    save(&path, &settings)
}

/// Current settings (defaults for anything never changed).
#[tauri::command]
pub fn get_settings(app: AppHandle) -> AppSettings {
    let settings = path(&app).map(|p| load(&p)).unwrap_or_default();
    with_shown(&app, settings)
}

/// Changes one or more settings, e.g. `{ toasterWindow: "remember" }`.
/// Unknown names or wrong value types are refused, so a typo can't silently
/// do nothing. Returns the full updated settings.
///
/// The three colors are among the General settings a profile can have of
/// its own: while the profile in use is Custom, a change to them goes to
/// its copy, unless `shared` asks for the shared ones (Wrapped's General
/// page, Edit Default).
#[tauri::command]
pub fn update_settings(app: AppHandle, changes: serde_json::Value, shared: Option<bool>) -> Result<AppSettings, String> {
    let path = path(&app).ok_or("Couldn't find the app data folder.")?;
    let Some(changes) = changes.as_object() else {
        return Err("Settings changes must be an object.".into());
    };

    let before = load(&path);
    let own = if shared == Some(true) { None } else { custom_profile(&app, &before) };
    let mut current = serde_json::to_value(&before).map_err(|e| e.to_string())?;
    let fields = current.as_object_mut().expect("settings serialize to an object");
    for (name, value) in changes {
        // (a color, for a Custom profile: into its own copy)
        let part = match name.as_str() {
            "toasterColors" => Some("colors"),
            "toasterAccent" => Some("accent"),
            "toasterBackground" => Some("background"),
            _ => None,
        };
        if let (Some(id), Some(part)) = (&own, part) {
            let all = fields.entry("profileColors").or_insert_with(|| serde_json::json!({}));
            let Some(all) = all.as_object_mut() else {
                return Err("The profiles' colors are damaged.".into());
            };
            let copy = all.entry(id.clone()).or_insert_with(|| {
                serde_json::json!({ "colors": before.toaster_colors, "accent": before.toaster_accent, "background": before.toaster_background })
            });
            copy[part] = value.clone();
            continue;
        }
        if name == "selectedZoneId" {
            return Err("Use roon_select_zone to change the zone.".into());
        }
        if name == "manualCoreHost" || name == "manualCorePort" || name == "lastCoreHost" {
            return Err("Use roon_set_manual_core to change the Core address.".into());
        }
        if name == "hotkeyPlayer" || name == "hotkeySearch" || name == "hotkeyWrapper" {
            return Err("Use set_hotkey to change a hotkey.".into());
        }
        if name == "backgroundImages" {
            return Err("Use the background window to pick or forget an image.".into());
        }
        if name == "lastVersion" {
            return Err("The last version is set by the app itself.".into());
        }
        if !fields.contains_key(name) {
            return Err(format!("Unknown setting: {name}"));
        }
        fields.insert(name.clone(), value.clone());
    }

    let updated: AppSettings =
        serde_json::from_value(current).map_err(|e| format!("Invalid setting value: {e}"))?;
    let updated = with_shown(&app, updated);
    if updated.profile_colors.values().any(|c| !is_hex_color(&c.accent) || c.background.as_deref().is_some_and(|b| !is_hex_color(b))) {
        return Err("A profile's colors must be colors like #7b5fc7.".into());
    }
    if !ZOOM_RANGE.contains(&updated.zoom) {
        return Err(format!(
            "Zoom must be between {} and {}.",
            ZOOM_RANGE.start(),
            ZOOM_RANGE.end()
        ));
    }
    if !TOAST_SECONDS.contains(&updated.toast_seconds) {
        return Err(format!(
            "Toasts must stay between {} and {} seconds.",
            TOAST_SECONDS.start(),
            TOAST_SECONDS.end()
        ));
    }
    if !is_hex_color(&updated.toaster_accent) {
        return Err("The accent must be a color like #7b5fc7.".into());
    }
    if updated.toaster_background.as_deref().is_some_and(|c| !is_hex_color(c)) {
        return Err("The background must be a color like #1b1b1f.".into());
    }
    if !WIDGET_POSITION.contains(&updated.widget_position) || !WIDGET_WIDTH.contains(&updated.widget_width)
    {
        return Err("The widget's position or width is out of range.".into());
    }
    save(&path, &updated)?;
    crate::unstick::set_enabled(updated.skip_stuck);
    crate::livequeue::set_config(&updated);
    if updated.start_with_windows != before.start_with_windows {
        crate::autostart::apply(&app);
    }
    if crate::widget::settings_changed(&before, &updated) {
        crate::widget::refresh(&app);
    }
    if updated.zoom != before.zoom {
        apply_zoom(&app);
    }
    if updated.main_artist_only != before.main_artist_only {
        crate::zones::set_main_artist_only(&app, updated.main_artist_only);
    }
    if updated.hide_on_blur != before.hide_on_blur {
        apply_taskbar(&app);
    }
    if updated.hotkeys_enabled != before.hotkeys_enabled
        || updated.wrapper_enabled != before.wrapper_enabled
        || updated.toaster_enabled != before.toaster_enabled
        || updated.media_keys_playback != before.media_keys_playback
        || updated.media_keys_volume != before.media_keys_volume
    {
        crate::hotkeys::register_saved(&app);
    }
    if before.toaster_enabled && !updated.toaster_enabled {
        crate::hide_toaster(&app);
    }
    // Turning toasts off also takes down one that's showing
    if before.toasts_enabled && !updated.toasts_enabled {
        crate::toast::toast_hide(app.clone());
    }
    crate::wrapper::settings_changed(&app, &before, &updated);
    crate::library::settings_changed(&app, &before, &updated);
    crate::update::settings_changed(&app, &before, &updated);
    crate::tray::sync(&app, &updated);
    let _ = app.emit("settings-changed", &updated);
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_colors() {
        assert!(is_hex_color("#7b5fc7"));
        assert!(is_hex_color("#ABCDEF"));
        assert!(!is_hex_color("7b5fc7"));
        assert!(!is_hex_color("#7b5fc"));
        assert!(!is_hex_color("#7b5fcz"));
        assert!(!is_hex_color("#7b5fc7ff"));
    }
}
