// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! Tier 3's map of your library: how each of its albums sounds, heard once
//! in the background (two of its songs, a third and two thirds of the way
//! in) and kept in `wrapped-soundmap.json`, under a kilobyte an album. With
//! it Deep Dive finds the albums in your library that sound closest to your
//! picks in a moment, where without it tier 2 goes through your artists'
//! names and has to know each one.
//!
//! The scan works from Wrapped's own copy of the library (wrapped.rs
//! `LibraryCopy`: its albums and their tracks) and hears each song from its
//! 30-second preview, or from your music folder when it's there (sound.rs).
//! Nothing is read from the Core for it. A first version read every album's
//! songs from the Core to hear your own files: that took three hours for
//! 4,000 albums instead of one, and each album left about 370 objects on
//! the link to the Core, which fills up after a hundred albums. An album
//! with no preview anywhere stays unheard; its artist is still offered to
//! tier 2 by name.
//!
//! Off until switched on (Wrapped's Settings, tier 3): hearing a whole
//! library takes about an hour and a half for 4,000 albums (measured: 48
//! albums in 70 s).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use roon_library::LibraryTrack;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::audio::ARTIST_DIMS;
use crate::discover::fold;
use crate::sound::{Hearing, Song, Sound};
use crate::wrapped::{now_ms, read_json, write_json, LibraryAlbum, LibraryCopy, WrappedSettings};

/// Maps made another way are dropped when this changes.
const VERSION: u32 = 1;
/// Songs heard of each album.
const SONGS_EACH: usize = 2;
/// Albums heard together.
const AT_ONCE: usize = 8;
/// The map is saved every so many albums.
const SAVE_EVERY: usize = 80;
/// An album none of whose songs could be heard is tried again after 30 days.
const RETRY_MS: i64 = 30 * 86_400_000;
/// A track shorter than this is an intro or an interlude: not one of the
/// songs heard, when the album has longer ones.
const SHORT_SECS: i32 = 75;
/// Deep Dive uses the map when it has gone through at least this share of
/// the library's albums, and hears up to this many missing ones first.
const COVERS: f32 = 0.8;
pub const CATCH_UP: usize = 40;

/// How an album sounds: its songs' artist parts together, packed like a
/// print's (512 signed bytes times `scale`, base64).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Heard {
    artist: String,
    title: String,
    sound: String,
    scale: f32,
    /// How many of its songs were heard (0: none could be).
    songs: u8,
    at: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Store {
    version: u32,
    /// By `key_of`.
    albums: HashMap<String, Heard>,
}

#[derive(Default)]
pub struct SoundMap {
    store: Mutex<Option<Store>>,
    running: AtomicBool,
    stop: AtomicBool,
    done: AtomicUsize,
    total: AtomicUsize,
    /// About how many seconds a running scan still takes (0: not known).
    left: AtomicU64,
    note: Mutex<String>,
}

/// The map as Wrapped's Settings shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapStatus {
    /// Switched on (Settings), and tier 3 is set up.
    pub on: bool,
    pub ready: bool,
    pub running: bool,
    /// While it runs: albums done and to do this time, and about how long
    /// the rest takes, in seconds.
    pub done: usize,
    pub total: usize,
    pub left_secs: Option<u64>,
    /// Albums in the library (Wrapped's copy of it), how many of them the
    /// map has gone through, and how many of those it could hear.
    pub library: usize,
    pub covered: usize,
    pub heard: usize,
    pub note: String,
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("wrapped-soundmap.json"))
}

/// An album's name in the map: Roon's own id for it, which stays; else its
/// artist and title.
fn key_of(album_id: Option<u64>, artist: &str, title: &str) -> String {
    match album_id {
        Some(id) => format!("id:{id}"),
        None => format!("{}|{}", fold(artist), fold(title)),
    }
}

fn key_of_album(album: &LibraryAlbum) -> String {
    key_of(album.album_id, &album.artist, &album.title)
}

fn pack(v: &[f32]) -> (String, f32) {
    let most = v.iter().fold(0f32, |m, x| m.max(x.abs())).max(1e-9);
    let scale = most / 127.0;
    let bytes: Vec<u8> = v.iter().map(|x| (x / scale).round().clamp(-127.0, 127.0) as i8 as u8).collect();
    (B64.encode(bytes), scale)
}

fn unpack(heard: &Heard) -> Option<Vec<f32>> {
    let bytes = B64.decode(&heard.sound).ok().filter(|b| b.len() == ARTIST_DIMS)?;
    let mut v: Vec<f32> = bytes.iter().map(|b| *b as i8 as f32 * heard.scale).collect();
    let length = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if !(length > 0.0) {
        return None;
    }
    v.iter_mut().for_each(|x| *x /= length);
    Some(v)
}

/// Which of an album's `n` songs are heard: a third and two thirds of the
/// way in (the one song of a single, both of a two-song record).
pub(crate) fn chosen(n: usize) -> Vec<usize> {
    match n {
        0 => Vec::new(),
        1 => vec![0],
        _ => {
            let mut out: Vec<usize> = (1..=SONGS_EACH).map(|i| (i * n / (SONGS_EACH + 1)).min(n - 1)).collect();
            out.dedup();
            out
        }
    }
}

/// The songs heard of an album, from its tracks in the library's copy: in
/// album order, the ones Roon can't play left out, and the short ones (an
/// intro, an interlude) when there are longer ones; of those, `chosen`.
fn songs_of(album: &LibraryAlbum, tracks: &[&LibraryTrack]) -> Vec<Song> {
    let mut list: Vec<&LibraryTrack> = tracks.iter().copied().filter(|t| !t.unavailable && !t.title.trim().is_empty()).collect();
    list.sort_by_key(|t| (t.media_number.unwrap_or(1), t.track_number.unwrap_or(0)));
    let long: Vec<&LibraryTrack> = list.iter().copied().filter(|t| t.length_seconds.is_none_or(|s| s >= SHORT_SECS)).collect();
    let list = if long.is_empty() { list } else { long };
    chosen(list.len())
        .into_iter()
        .map(|i| {
            let t = list[i];
            // (a compilation's song goes by its own artist: that's who the
            // preview is under)
            let various = album.artist.trim().is_empty() || album.artist.eq_ignore_ascii_case("various artists");
            let artist = if various || t.album_artist.trim().is_empty() { t.artist.clone() } else { t.album_artist.clone() };
            Song { artist, title: t.title.clone(), album: album.title.clone(), handle: None }
        })
        .collect()
}

impl SoundMap {
    fn with<R>(&self, app: &AppHandle, f: impl FnOnce(&mut Store) -> R) -> R {
        let mut guard = self.store.lock().unwrap();
        let store = guard.get_or_insert_with(|| {
            let mut s: Store = path(app).and_then(|p| read_json(&p)).unwrap_or_default();
            if s.version != VERSION {
                s = Store { version: VERSION, albums: HashMap::new() };
            }
            s
        });
        f(store)
    }

    fn save(&self, app: &AppHandle) {
        let Some(path) = path(app) else { return };
        let guard = self.store.lock().unwrap();
        if let Some(store) = guard.as_ref() {
            write_json(&path, store);
        }
    }
}

/// Whether the album still needs hearing.
fn wants(store: &Store, key: &str, now: i64) -> bool {
    match store.albums.get(key) {
        Some(h) => h.songs == 0 && now - h.at >= RETRY_MS,
        None => true,
    }
}

/// Switched on in Settings, with tier 3 set up.
pub fn enabled(app: &AppHandle) -> bool {
    WrappedSettings::load(app).sound_map && Sound::ready(app)
}

fn status(app: &AppHandle) -> MapStatus {
    let map = app.state::<SoundMap>();
    let now = now_ms();
    let albums = app.state::<LibraryCopy>().albums(app);
    let note = map.note.lock().unwrap().clone();
    let running = map.running.load(Ordering::SeqCst);
    let (covered, heard) = map.with(app, |s| {
        let mut covered = 0;
        let mut heard = 0;
        for album in &albums {
            let key = key_of_album(album);
            if !wants(s, &key, now) {
                covered += 1;
            }
            if s.albums.get(&key).is_some_and(|h| h.songs > 0) {
                heard += 1;
            }
        }
        (covered, heard)
    });
    MapStatus {
        on: WrappedSettings::load(app).sound_map,
        ready: Sound::ready(app),
        running,
        done: map.done.load(Ordering::SeqCst),
        total: map.total.load(Ordering::SeqCst),
        left_secs: Some(map.left.load(Ordering::SeqCst)).filter(|s| *s > 0 && running),
        library: albums.len(),
        covered,
        heard,
        note,
    }
}

fn report(app: &AppHandle) {
    let _ = app.emit("soundmap", status(app));
}

/// The map's state, and how much of the library it covers.
#[tauri::command]
pub fn soundmap_status(app: AppHandle) -> MapStatus {
    status(&app)
}

/// Starts hearing the library's albums the map doesn't have yet, in the
/// background (`stop`: stops it after the albums it's on). Progress as
/// "soundmap" events.
#[tauri::command]
pub fn soundmap_scan(app: AppHandle, stop: Option<bool>) -> Result<MapStatus, String> {
    let map = app.state::<SoundMap>();
    if stop == Some(true) {
        map.stop.store(true, Ordering::SeqCst);
        return Ok(status(&app));
    }
    if !Sound::ready(&app) {
        return Err("Tier 3 isn't set up: its models download from Wrapped's Settings.".into());
    }
    if map.running.swap(true, Ordering::SeqCst) {
        return Ok(status(&app));
    }
    map.stop.store(false, Ordering::SeqCst);
    map.done.store(0, Ordering::SeqCst);
    map.total.store(0, Ordering::SeqCst);
    map.left.store(0, Ordering::SeqCst);
    *map.note.lock().unwrap() = String::new();
    let task = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = scan(&task, None, &|_| {}).await;
        let map = task.state::<SoundMap>();
        *map.note.lock().unwrap() = match result {
            Ok(n) if map.stop.load(Ordering::SeqCst) => format!("Stopped after {n} albums. The rest are heard when you start it again."),
            Ok(0) => "Every album has been gone through.".into(),
            Ok(n) => format!("Went through {n} albums."),
            Err(e) => e,
        };
        map.running.store(false, Ordering::SeqCst);
        map.left.store(0, Ordering::SeqCst);
        report(&task);
    });
    Ok(status(&app))
}

/// Hears the library's albums the map doesn't have (at most `most` of
/// them when given: Deep Dive's catch-up), a few at a time; how many it
/// went through. A scan of the whole library stops when `SoundMap::stop`
/// is set. `say`: how far it is, for the caller's own progress line.
pub async fn scan(app: &AppHandle, most: Option<usize>, say: &(dyn Fn(String) + Sync)) -> Result<usize, String> {
    let map = app.state::<SoundMap>();
    let sound = app.state::<Sound>();
    let whole = most.is_none();
    let copy = app.state::<LibraryCopy>();
    let albums = copy.albums(app);
    if albums.is_empty() {
        return Err("Wrapped hasn't read your library yet: Rescan under Your Music in Wrapped's Settings.".into());
    }
    let tracks = copy.tracks(app);
    // (each album's tracks: by Roon's id for the album, else by its names)
    let mut by_album: HashMap<String, Vec<&LibraryTrack>> = HashMap::new();
    for t in &tracks {
        let artist = if t.album_artist.trim().is_empty() { &t.artist } else { &t.album_artist };
        by_album.entry(key_of(t.album_id, artist, &t.album)).or_default().push(t);
    }
    let now = now_ms();
    let mut todo: Vec<&LibraryAlbum> = map.with(app, |s| albums.iter().filter(|a| wants(s, &key_of_album(a), now)).collect());
    if let Some(most) = most {
        todo.truncate(most);
    }
    let total = todo.len();
    if whole {
        map.total.store(total, Ordering::SeqCst);
        report(app);
    }
    println!("[soundmap] {total} of the library's {} albums to hear", albums.len());
    let started = std::time::Instant::now();
    let mut done = 0;
    let mut unsaved = 0;
    let (mut with_sound, mut without) = (0, 0);
    while done < total {
        if whole && map.stop.load(Ordering::SeqCst) {
            break;
        }
        let end = (done + AT_ONCE).min(total);
        let batch = &todo[done..end];
        let mut songs: Vec<Song> = Vec::new();
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for album in batch {
            let from = songs.len();
            if let Some(list) = by_album.get(&key_of_album(album)) {
                songs.extend(songs_of(album, list));
            }
            spans.push((from, songs.len()));
        }
        // (nothing kept of the songs themselves: the album's sound is what
        // the map holds)
        let prints = sound.prints_how(app, &songs, Hearing { measures: false, passing: true }, &|_, _| {}).await?;
        let at = now_ms();
        map.with(app, |s| {
            for (album, (from, to)) in batch.iter().zip(&spans) {
                let heard: Vec<&crate::sound::Print> = prints[*from..*to].iter().flatten().collect();
                let (sound, scale) = crate::sound::average(&heard).map(|v| pack(&v)).unwrap_or_default();
                if heard.is_empty() {
                    without += 1;
                } else {
                    with_sound += 1;
                }
                s.albums.insert(key_of_album(album), Heard { artist: album.artist.clone(), title: album.title.clone(), sound, scale, songs: heard.len() as u8, at });
            }
        });
        done = end;
        unsaved += batch.len();
        if unsaved >= SAVE_EVERY {
            map.save(app);
            unsaved = 0;
        }
        if whole {
            map.done.store(done, Ordering::SeqCst);
            // (how long the rest takes at the pace so far)
            let left = started.elapsed().as_secs_f64() / done as f64 * (total - done) as f64;
            map.left.store(if done >= 24 { left as u64 } else { 0 }, Ordering::SeqCst);
            report(app);
        }
        say(format!("{done} of {total}"));
    }
    map.save(app);
    println!("[soundmap] {done} albums gone through in {} s: {with_sound} heard, {without} with nothing to hear", started.elapsed().as_secs());
    Ok(done)
}

/// How close the library's albums sound to the picks, for Deep Dive.
pub struct Near {
    /// The library's album artists, the one with the closest album first:
    /// (name, its closest album's closeness).
    pub artists: Vec<(String, f32)>,
    /// Each heard album's closeness, by (artist, title), both folded.
    pub albums: HashMap<(String, String), f32>,
    /// Artists with an album the map hasn't heard (not gone through yet,
    /// or nothing of it could be heard): they're not left out for it.
    pub unheard: Vec<String>,
}

/// The library by how close each album sounds to `refs` (the picks' sounds;
/// an album's closeness is its average over them). None when the map is
/// off, or has gone through less than COVERS of the library after hearing
/// up to CATCH_UP albums it lacked (`say`: that hearing's progress).
pub async fn near(app: &AppHandle, refs: &[Vec<f32>], say: &(dyn Fn(String) + Sync)) -> Option<Near> {
    if refs.is_empty() || !enabled(app) {
        return None;
    }
    let map = app.state::<SoundMap>();
    let albums = app.state::<LibraryCopy>().albums(app);
    let now = now_ms();
    let lacking = map.with(app, |s| albums.iter().filter(|a| wants(s, &key_of_album(a), now)).count());
    if lacking > 0 && lacking <= CATCH_UP && !map.running.load(Ordering::SeqCst) {
        say(format!("Hearing {lacking} albums new to your library..."));
        if let Err(e) = scan(app, Some(CATCH_UP), &|at| say(format!("Hearing albums new to your library... {at}"))).await {
            println!("[soundmap] the catch-up stopped: {e}");
        }
    }
    let various = |artist: &str| matches!(artist, "" | "variousartists");
    let mut closeness: HashMap<(String, String), f32> = HashMap::new();
    let mut best: HashMap<String, (String, f32)> = HashMap::new();
    let mut unheard: Vec<String> = Vec::new();
    let mut seen_unheard: std::collections::HashSet<String> = std::collections::HashSet::new();
    let (mut covered, mut counted) = (0, 0);
    map.with(app, |s| {
        for album in &albums {
            let artist = fold(&album.artist);
            if various(&artist) {
                continue;
            }
            counted += 1;
            let entry = s.albums.get(&key_of_album(album));
            if entry.is_some() {
                covered += 1;
            }
            match entry.and_then(unpack) {
                Some(v) => {
                    let close = refs.iter().map(|r| crate::sound::dot(&v, r)).sum::<f32>() / refs.len() as f32;
                    closeness.insert((artist.clone(), fold(&album.title)), close);
                    let top = best.entry(artist).or_insert((album.artist.clone(), close));
                    if close > top.1 {
                        top.1 = close;
                    }
                }
                None => {
                    if seen_unheard.insert(artist) {
                        unheard.push(album.artist.clone());
                    }
                }
            }
        }
    });
    if counted == 0 || (covered as f32) < counted as f32 * COVERS {
        println!("[soundmap] the map has gone through {covered} of {counted} albums: not enough to go by");
        return None;
    }
    // (an artist with a heard album isn't "unheard" for another one)
    unheard.retain(|a| !best.contains_key(&fold(a)));
    let mut artists: Vec<(String, f32)> = best.into_values().collect();
    artists.sort_by(|a, b| b.1.total_cmp(&a.1));
    Some(Near { artists, albums: closeness, unheard })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn songs_chosen_a_third_and_two_thirds_in() {
        assert!(chosen(0).is_empty());
        assert_eq!(chosen(1), vec![0]);
        assert_eq!(chosen(2), vec![0, 1]);
        assert_eq!(chosen(3), vec![1, 2]);
        assert_eq!(chosen(9), vec![3, 6]);
        assert_eq!(chosen(12), vec![4, 8]);
    }

    #[test]
    fn an_albums_sound_packs_small_and_comes_back() {
        let mut v: Vec<f32> = (0..ARTIST_DIMS).map(|i| ((i * 37 % 101) as f32 - 50.0) / 50.0).collect();
        let length = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        v.iter_mut().for_each(|x| *x /= length);
        let (sound, scale) = pack(&v);
        assert!(sound.len() < 700);
        let back = unpack(&Heard { sound, scale, ..Default::default() }).unwrap();
        assert!(crate::sound::dot(&v, &back) > 0.999);
        assert!(unpack(&Heard::default()).is_none());
    }

    #[test]
    fn an_album_wants_hearing_until_its_gone_through() {
        let mut store = Store::default();
        let now = 1_700_000_000_000;
        assert!(wants(&store, "id:1", now));
        store.albums.insert("id:1".into(), Heard { songs: 2, at: now, ..Default::default() });
        assert!(!wants(&store, "id:1", now + RETRY_MS * 2));
        // (nothing of it could be heard: again after a month)
        store.albums.insert("id:2".into(), Heard { songs: 0, at: now, ..Default::default() });
        assert!(!wants(&store, "id:2", now + 1000));
        assert!(wants(&store, "id:2", now + RETRY_MS));
        assert_eq!(key_of(None, "Bölzer", "Hero"), "bolzer|hero");
        assert_eq!(key_of(Some(7), "Bölzer", "Hero"), "id:7");
    }
}
