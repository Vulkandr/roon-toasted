//! Artist tags from outside Roon, for Wrapped: Roon's own genres stop at
//! "Death Metal, Heavy Metal, Pop/Rock" for a band like Amon Amarth, while
//! Last.fm's listeners tag it "melodic death metal" and "viking metal", and
//! MusicBrainz knows where it is from and since when. One lookup per artist,
//! kept in `wrapped-tags.json` in the app's data folder for 90 days.
//!
//! Sources: Last.fm `artist.getTopTags` (needs the user's own API key, from
//! Wrapped's settings) and MusicBrainz `ws/2/artist` (no key; one request a
//! second, a User-Agent that names the app). Each tag is sorted into one of
//! three kinds, so the pages can offer "similar by genre / style / scene":
//! genre (the sound), style (the themes: viking, pagan, epic...), scene (a
//! country or city). Tags that say nothing about the music ("seen live",
//! "favorites") are dropped.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::wrapped::{read_json, write_json, HistoryArtist, LibraryCopy, Wrapped};
use tauri::Emitter;

const KEEP_FOR_MS: i64 = 90 * 86_400_000;
const USER_AGENT: &str = concat!("RoonToasted/", env!("CARGO_PKG_VERSION"), " (https://github.com/Vulkandr/roon-toasted)");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TagKind {
    Genre,
    Style,
    Scene,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    /// Last.fm's 0..100 weight (100 for the artist's top tag); 50 for a
    /// MusicBrainz tag.
    pub weight: u32,
    pub kind: TagKind,
}

/// What the outside knows about an artist.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistTags {
    pub name: String,
    pub tags: Vec<Tag>,
    pub mbid: Option<String>,
    pub country: Option<String>,
    pub area: Option<String>,
    pub begin_year: Option<u32>,
    pub fetched_at: i64,
    pub from_lastfm: bool,
    pub from_musicbrainz: bool,
    /// Why a source gave nothing, for the settings page.
    #[serde(default)]
    pub note: Option<String>,
}

/// What Last.fm's listeners call one album (its artist's tags are the
/// fallback when they are few).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumTags {
    pub artist: String,
    pub album: String,
    pub tags: Vec<Tag>,
    pub fetched_at: i64,
    pub from_lastfm: bool,
}

/// Last.fm's neighbours of an artist (artist.getSimilar), with its match
/// score 0..1 each.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarCache {
    pub names: Vec<(String, f64)>,
    pub fetched_at: i64,
    /// How many Last.fm was asked for (lists from before 250 were 60 deep
    /// and are fetched again).
    #[serde(default)]
    pub limit: u32,
}

/// How many neighbours to ask Last.fm for: the radio draws its artists from
/// them, and 60 left too few outside the library.
const SIMILAR_LIMIT: u32 = 250;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Store {
    /// Keyed by the artist's name, lower-cased.
    artists: HashMap<String, ArtistTags>,
    /// Keyed by "artist\u{0}album", lower-cased.
    albums: HashMap<String, AlbumTags>,
    /// Keyed by the artist's name, lower-cased.
    similar: HashMap<String, SimilarCache>,
    /// Artists the outside knows by another name than Roon's (Roon's
    /// "11th Hour" is the Dutch doom band "The 11th Hour"; plain "11th
    /// Hour" is a Belgian rapcore band): Roon's name, lower-cased, to the
    /// name to ask Last.fm and MusicBrainz for. An artist checked and
    /// left alone has its own name here. See `lookup_placed`.
    same_as: HashMap<String, String>,
}

#[derive(Default)]
pub struct Tags {
    store: Mutex<Option<Store>>,
    /// Serializes the lookups (MusicBrainz wants at most one a second).
    gate: tokio::sync::Mutex<Option<Instant>>,
    /// The "tag my artists" job (see `wrapped_tags_fill`).
    filling: std::sync::atomic::AtomicBool,
    stop_filling: std::sync::atomic::AtomicBool,
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("wrapped-tags.json"))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn key_of(name: &str) -> String {
    name.trim().to_lowercase()
}

impl Tags {
    fn with_store<T>(&self, app: &AppHandle, f: impl FnOnce(&mut Store) -> T) -> T {
        let mut guard = self.store.lock().unwrap();
        let store = guard.get_or_insert_with(|| path(app).and_then(|p| read_json(&p)).unwrap_or_default());
        f(store)
    }

    fn save(&self, app: &AppHandle) {
        let Some(path) = path(app) else { return };
        let guard = self.store.lock().unwrap();
        if let Some(store) = guard.as_ref() {
            write_json(&path, store);
        }
    }

    /// The name to ask the outside for (see `Store::same_as`).
    pub fn asked_as(&self, app: &AppHandle, name: &str) -> String {
        self.with_store(app, |s| s.same_as.get(&key_of(name)).cloned()).unwrap_or_else(|| name.trim().to_string())
    }

    /// `lookup`, checked against where Roon says the artist is from
    /// (`place`: a country, or a birthplace ending in one). When
    /// MusicBrainz found an artist of another country, it's a namesake:
    /// the name is tried with "The" in front (or without it), and that
    /// artist is kept in this one's place if its country is the right one.
    /// Checked once per artist.
    pub async fn lookup_placed(&self, app: &AppHandle, name: &str, lastfm_key: &str, place: &str) -> ArtistTags {
        let have = self.lookup(app, name, lastfm_key).await;
        let key = key_of(name);
        let (Some(want), Some(got)) = (country_code(place), have.country.clone()) else {
            return have;
        };
        if got == want || self.with_store(app, |s| s.same_as.contains_key(&key)) {
            return have;
        }
        let plain = name.trim();
        let other = match plain.get(..4) {
            Some(the) if the.eq_ignore_ascii_case("the ") => plain[4..].trim().to_string(),
            _ => format!("The {plain}"),
        };
        self.turn().await;
        let mut found = fetch(&other, lastfm_key).await;
        let right = found.country.as_deref() == Some(want.as_str());
        println!(
            "[tags] {plain}: Roon says {want}, the tags are of an artist from {got}; \"{other}\" is from {}: {}",
            found.country.as_deref().unwrap_or("nowhere known"),
            if right { "taken instead" } else { "left as it was" }
        );
        if !right {
            self.with_store(app, |s| {
                s.same_as.insert(key, plain.to_string());
            });
            self.save(app);
            return have;
        }
        found.name = plain.to_string();
        self.with_store(app, |s| {
            s.artists.insert(key.clone(), found.clone());
            // (its neighbours were the namesake's)
            s.similar.remove(&key);
            s.same_as.insert(key, other);
        });
        self.save(app);
        found
    }

    pub fn cached(&self, app: &AppHandle, name: &str) -> Option<ArtistTags> {
        self.with_store(app, |s| s.artists.get(&key_of(name)).cloned())
    }

    /// The artist's tags, fetched when missing or stale.
    pub async fn lookup(&self, app: &AppHandle, name: &str, lastfm_key: &str) -> ArtistTags {
        let name = name.trim();
        if let Some(have) = self.cached(app, name) {
            let fresh = now_ms() - have.fetched_at < KEEP_FOR_MS;
            // A lookup made without a Last.fm key is retried once there is one
            let complete = have.from_lastfm || lastfm_key.is_empty();
            if fresh && complete {
                return have;
            }
        }
        self.turn().await;
        let mut fetched = fetch(&self.asked_as(app, name), lastfm_key).await;
        fetched.name = name.to_string();
        self.with_store(app, |s| {
            s.artists.insert(key_of(name), fetched.clone());
        });
        self.save(app);
        fetched
    }

    pub fn count(&self, app: &AppHandle) -> usize {
        self.with_store(app, |s| s.artists.len())
    }

    /// Waits for the lookup gate (one outside request a second).
    pub(crate) async fn turn(&self) {
        let mut gate = self.gate.lock().await;
        if let Some(last) = *gate {
            let since = last.elapsed();
            if since < Duration::from_millis(1100) {
                tokio::time::sleep(Duration::from_millis(1100) - since).await;
            }
        }
        *gate = Some(Instant::now());
    }

    /// An album's own tags, fetched when missing or stale.
    pub async fn lookup_album(&self, app: &AppHandle, artist: &str, album: &str, lastfm_key: &str) -> AlbumTags {
        let key = format!("{}\u{0}{}", key_of(artist), key_of(album));
        if let Some(have) = self.with_store(app, |s| s.albums.get(&key).cloned()) {
            if now_ms() - have.fetched_at < KEEP_FOR_MS && (have.from_lastfm || lastfm_key.is_empty()) {
                return have;
            }
        }
        let mut out = AlbumTags { artist: artist.to_string(), album: album.to_string(), fetched_at: now_ms(), ..Default::default() };
        if !lastfm_key.is_empty() {
            self.turn().await;
            if let Ok(client) = client() {
                if let Ok(tags) = lastfm_album_top_tags(&client, artist, album, lastfm_key).await {
                    out.from_lastfm = true;
                    out.tags = tags;
                }
            }
        }
        self.with_store(app, |s| {
            s.albums.insert(key, out.clone());
        });
        self.save(app);
        out
    }

    /// Last.fm's neighbours of an artist, fetched when missing or stale
    /// (empty without a key).
    pub async fn lookup_similar(&self, app: &AppHandle, name: &str, lastfm_key: &str) -> Vec<(String, f64)> {
        if lastfm_key.is_empty() {
            return Vec::new();
        }
        let key = key_of(name);
        if let Some(have) = self.with_store(app, |s| s.similar.get(&key).cloned()) {
            if now_ms() - have.fetched_at < KEEP_FOR_MS && have.limit >= SIMILAR_LIMIT {
                return have.names;
            }
        }
        self.turn().await;
        let names = match client() {
            Ok(client) => lastfm_similar(&client, &self.asked_as(app, name), lastfm_key).await.unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        self.with_store(app, |s| {
            s.similar.insert(key, SimilarCache { names: names.clone(), fetched_at: now_ms(), limit: SIMILAR_LIMIT });
        });
        self.save(app);
        names
    }

    /// The artist's tags, Last.fm's only when they're missing or stale (one
    /// request, not two: for checking many artists in a row, as the weekly
    /// lists do). A full `lookup` later fills in MusicBrainz.
    pub async fn lookup_quick(&self, app: &AppHandle, name: &str, lastfm_key: &str) -> ArtistTags {
        let name = name.trim();
        if let Some(have) = self.cached(app, name) {
            if now_ms() - have.fetched_at < KEEP_FOR_MS && (have.from_lastfm || lastfm_key.is_empty()) {
                return have;
            }
        }
        if lastfm_key.is_empty() {
            return ArtistTags { name: name.to_string(), ..Default::default() };
        }
        self.turn().await;
        let mut out = ArtistTags { name: name.to_string(), fetched_at: now_ms(), ..Default::default() };
        match client() {
            Ok(client) => match lastfm_top_tags(&client, &self.asked_as(app, name), lastfm_key).await {
                Ok(tags) => {
                    out.from_lastfm = true;
                    out.tags = tags;
                }
                Err(e) => out.note = Some(format!("Last.fm: {e}")),
            },
            Err(e) => out.note = Some(e),
        }
        self.with_store(app, |s| {
            s.artists.insert(key_of(name), out.clone());
        });
        self.save(app);
        out
    }

    /// Everything tagged so far, for the similarity scores.
    fn all_artists(&self, app: &AppHandle) -> Vec<ArtistTags> {
        self.with_store(app, |s| s.artists.values().cloned().collect())
    }
}

pub(crate) fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())
}

async fn fetch(name: &str, lastfm_key: &str) -> ArtistTags {
    let mut out = ArtistTags { name: name.to_string(), fetched_at: now_ms(), ..Default::default() };
    let mut notes = Vec::new();
    let client = match client() {
        Ok(c) => c,
        Err(e) => {
            out.note = Some(e);
            return out;
        }
    };
    if !lastfm_key.is_empty() {
        match lastfm_top_tags(&client, name, lastfm_key).await {
            Ok(tags) => {
                out.from_lastfm = true;
                out.tags = tags;
            }
            Err(e) => notes.push(format!("Last.fm: {e}")),
        }
    }
    match musicbrainz(&client, name).await {
        Ok(mb) => {
            out.from_musicbrainz = true;
            out.mbid = mb.mbid;
            out.country = mb.country;
            out.area = mb.area;
            out.begin_year = mb.begin_year;
            for tag in mb.tags {
                if !out.tags.iter().any(|t| t.name == tag.name) {
                    out.tags.push(tag);
                }
            }
        }
        Err(e) => notes.push(format!("MusicBrainz: {e}")),
    }
    // A country tag from the artist's own country, so "scene" works even
    // when nobody tagged it
    if let Some(country) = out.country.as_deref().and_then(country_name) {
        if !out.tags.iter().any(|t| t.kind == TagKind::Scene) {
            out.tags.push(Tag { name: country.to_string(), weight: 40, kind: TagKind::Scene });
        }
    }
    out.tags.sort_by(|a, b| b.weight.cmp(&a.weight));
    if !notes.is_empty() {
        out.note = Some(notes.join("; "));
    }
    out
}

// ----- Last.fm -----

#[derive(Deserialize)]
struct LastfmTopTags {
    toptags: Option<LastfmTags>,
    error: Option<i32>,
    message: Option<String>,
}
#[derive(Deserialize)]
struct LastfmTags {
    tag: Vec<LastfmTag>,
}
#[derive(Deserialize)]
struct LastfmTag {
    name: String,
    count: u32,
}

async fn lastfm_top_tags(client: &reqwest::Client, name: &str, key: &str) -> Result<Vec<Tag>, String> {
    let res = client
        .get("https://ws.audioscrobbler.com/2.0/")
        .query(&[("method", "artist.gettoptags"), ("artist", name), ("api_key", key), ("format", "json"), ("autocorrect", "1")])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let body: LastfmTopTags = res.json().await.map_err(|e| e.to_string())?;
    if let Some(code) = body.error {
        crate::lastfm::answered(key, code as i64, body.message.as_deref().unwrap_or(""));
        return Err(body.message.unwrap_or_else(|| format!("error {code}")));
    }
    let tags = body.toptags.map(|t| t.tag).unwrap_or_default();
    Ok(tags
        .into_iter()
        .filter(|t| t.count >= 5)
        .filter_map(|t| classify(&t.name).map(|(name, kind)| Tag { name, weight: t.count.min(100), kind }))
        .take(12)
        .collect())
}

/// An artist's most played songs on Last.fm, best first (just their
/// titles): the artist page's Popular. Empty without a key, or when
/// Last.fm can't be reached or doesn't know the artist.
pub async fn lastfm_top_tracks(app: &AppHandle, name: &str) -> Vec<String> {
    let key = crate::lastfm::key(app);
    if key.is_empty() || name.trim().is_empty() {
        return Vec::new();
    }
    let Ok(client) = client() else { return Vec::new() };
    // (by the name the outside knows the artist by)
    let name = app.state::<Tags>().asked_as(app, name);
    let res = client
        .get("https://ws.audioscrobbler.com/2.0/")
        .query(&[("method", "artist.gettoptracks"), ("artist", name.as_str()), ("api_key", key.as_str()), ("format", "json"), ("autocorrect", "1"), ("limit", "100")])
        .send()
        .await;
    let Ok(res) = res else { return Vec::new() };
    let Ok(body) = res.json::<serde_json::Value>().await else { return Vec::new() };
    if let Some(code) = body["error"].as_i64() {
        crate::lastfm::answered(&key, code, body["message"].as_str().unwrap_or(""));
        return Vec::new();
    }
    body["toptracks"]["track"]
        .as_array()
        .map(|tracks| tracks.iter().filter_map(|t| t["name"].as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

async fn lastfm_album_top_tags(client: &reqwest::Client, artist: &str, album: &str, key: &str) -> Result<Vec<Tag>, String> {
    let res = client
        .get("https://ws.audioscrobbler.com/2.0/")
        .query(&[
            ("method", "album.gettoptags"),
            ("artist", artist),
            ("album", album),
            ("api_key", key),
            ("format", "json"),
            ("autocorrect", "1"),
        ])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let body: LastfmTopTags = res.json().await.map_err(|e| e.to_string())?;
    if let Some(code) = body.error {
        crate::lastfm::answered(key, code as i64, body.message.as_deref().unwrap_or(""));
        return Err(body.message.unwrap_or_else(|| format!("error {code}")));
    }
    let tags = body.toptags.map(|t| t.tag).unwrap_or_default();
    Ok(tags
        .into_iter()
        .filter(|t| t.count >= 5)
        .filter_map(|t| classify(&t.name).map(|(name, kind)| Tag { name, weight: t.count.min(100), kind }))
        .take(12)
        .collect())
}

#[derive(Deserialize)]
struct LastfmSimilar {
    similarartists: Option<LastfmSimilarList>,
    error: Option<i32>,
    message: Option<String>,
}
#[derive(Deserialize)]
struct LastfmSimilarList {
    artist: Vec<LastfmSimilarArtist>,
}
#[derive(Deserialize)]
struct LastfmSimilarArtist {
    name: String,
    #[serde(rename = "match")]
    score: Option<String>,
}

async fn lastfm_similar(client: &reqwest::Client, name: &str, key: &str) -> Result<Vec<(String, f64)>, String> {
    let res = client
        .get("https://ws.audioscrobbler.com/2.0/")
        .query(&[("method", "artist.getsimilar"), ("artist", name), ("api_key", key), ("format", "json"), ("autocorrect", "1"), ("limit", &SIMILAR_LIMIT.to_string())])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let body: LastfmSimilar = res.json().await.map_err(|e| e.to_string())?;
    if let Some(code) = body.error {
        crate::lastfm::answered(key, code as i64, body.message.as_deref().unwrap_or(""));
        return Err(body.message.unwrap_or_else(|| format!("error {code}")));
    }
    Ok(body
        .similarartists
        .map(|l| l.artist)
        .unwrap_or_default()
        .into_iter()
        .map(|a| (a.name, a.score.and_then(|m| m.parse().ok()).unwrap_or(0.0)))
        .collect())
}

// ----- MusicBrainz -----

#[derive(Default)]
struct MbArtist {
    mbid: Option<String>,
    country: Option<String>,
    area: Option<String>,
    begin_year: Option<u32>,
    tags: Vec<Tag>,
}

#[derive(Deserialize)]
struct MbSearch {
    artists: Vec<MbArtistJson>,
}
#[derive(Deserialize)]
struct MbArtistJson {
    id: String,
    name: String,
    score: Option<u32>,
    country: Option<String>,
    area: Option<MbArea>,
    #[serde(rename = "begin-area")]
    begin_area: Option<MbArea>,
    #[serde(rename = "life-span")]
    life_span: Option<MbLifeSpan>,
    tags: Option<Vec<MbTag>>,
}
#[derive(Deserialize)]
struct MbArea {
    name: String,
}
#[derive(Deserialize)]
struct MbLifeSpan {
    begin: Option<String>,
}
#[derive(Deserialize)]
struct MbTag {
    name: String,
    count: Option<i32>,
}

async fn musicbrainz(client: &reqwest::Client, name: &str) -> Result<MbArtist, String> {
    let query = format!("artist:\"{}\"", name.replace('"', ""));
    let res = client
        .get("https://musicbrainz.org/ws/2/artist/")
        .query(&[("query", query.as_str()), ("fmt", "json"), ("limit", "3")])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("status {}", res.status()));
    }
    let body: MbSearch = res.json().await.map_err(|e| e.to_string())?;
    let wanted = key_of(name);
    let best = body
        .artists
        .into_iter()
        .filter(|a| a.score.unwrap_or(0) >= 80)
        .max_by_key(|a| (key_of(&a.name) == wanted, a.score.unwrap_or(0)))
        .ok_or_else(|| "no match".to_string())?;
    let begin_year = best.life_span.as_ref().and_then(|l| l.begin.as_deref()).and_then(|b| b.get(0..4)?.parse().ok());
    let area = best.begin_area.map(|a| a.name).or_else(|| best.area.map(|a| a.name));
    let tags = best
        .tags
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t.count.unwrap_or(0) > 0)
        .filter_map(|t| classify(&t.name).map(|(name, kind)| Tag { name, weight: 50, kind }))
        .take(8)
        .collect();
    Ok(MbArtist { mbid: Some(best.id), country: best.country, area, begin_year, tags })
}

// ----- Sorting tags into genre, style and scene -----

/// Tags about themes, mood and image rather than sound, taken whole.
const STYLE_TAGS: &[&str] = &[
    "viking", "pagan", "epic", "satanic", "occult", "christian", "fantasy", "medieval", "pirate", "horror", "gore",
    "political", "atmospheric", "melancholic", "melancholy", "dark", "brutal", "raw", "cold", "trve", "kvlt",
    "cinematic", "chill", "party", "summer", "winter", "christmas", "instrumental", "female vocalists",
    "female fronted", "male vocalists", "acoustic", "live", "cover", "covers", "soundtrack", "80s", "90s", "00s",
    "70s", "60s", "oldies", "classic", "retro", "underground", "mainstream", "cult", "heavy", "fast", "slow",
    "beautiful", "sad", "happy", "angry", "relaxing", "energetic", "mellow", "anime", "video game", "lyrics",
    "guitar", "guitar virtuoso", "shred", "growl", "clean vocals", "harsh vocals", "screamo vocals",
];

/// Themes that make "<theme> metal" or "<theme> rock" a style rather than
/// a genre (viking metal is a theme on melodic death metal).
const STYLE_THEMES: &[&str] = &[
    "viking", "pagan", "pirate", "war", "battle", "epic", "fantasy", "medieval", "horror", "christian", "satanic",
    "occult", "political", "anime", "christmas", "party", "comedy", "nerd", "geek", "cowboy", "space",
];

/// Tags that say nothing about the music.
const JUNK: &[&str] = &[
    "seen live", "favorites", "favourites", "favorite", "favourite", "awesome", "love", "loved", "best", "good",
    "great", "my favorite", "all", "music", "albums i own", "under 2000 listeners", "check out", "spotify",
    "bands", "artists", "band", "male", "female", "singer", "songwriter", "legend", "legends", "rip", "overrated",
    "shit", "crap", "fuck", "number", "numbers", "misc", "other", "unknown", "test",
    // (tags media managers put on whole libraries)
    "lidarr", "beets", "plex", "jellyfin", "itunes", "musicbee", "foobar2000", "spotify playlist",
];

/// Country and city tags: the scene.
const SCENES: &[&str] = &[
    "swedish", "sweden", "finnish", "finland", "norwegian", "norway", "danish", "denmark", "icelandic", "iceland",
    "german", "germany", "british", "uk", "english", "england", "scottish", "scotland", "irish", "ireland", "welsh",
    "american", "usa", "us", "canadian", "canada", "australian", "australia", "japanese", "japan", "french", "france",
    "dutch", "netherlands", "belgian", "belgium", "polish", "poland", "russian", "russia", "ukrainian", "italian",
    "italy", "spanish", "spain", "portuguese", "portugal", "brazilian", "brazil", "mexican", "argentinian",
    "chilean", "greek", "greece", "turkish", "czech", "austrian", "austria", "swiss", "switzerland", "hungarian",
    "romanian", "estonian", "latvian", "lithuanian", "chinese", "korean", "k-pop", "j-pop", "indian", "israeli",
    "south african", "new zealand", "gothenburg", "stockholm", "oslo", "bergen", "helsinki", "tampere", "berlin",
    "hamburg", "london", "manchester", "birmingham", "seattle", "bay area", "florida", "new york", "los angeles",
    "chicago", "texas", "detroit", "philadelphia", "boston", "atlanta", "nashville", "portland", "scandinavian",
    "nordic", "european", "latin", "balkan", "celtic", "nwobhm", "nwoahm", "new wave of british heavy metal",
];

fn classify(raw: &str) -> Option<(String, TagKind)> {
    let name = raw.trim().to_lowercase();
    if name.is_empty() || name.len() > 40 || JUNK.contains(&name.as_str()) {
        return None;
    }
    if name.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if SCENES.contains(&name.as_str()) {
        return Some((name, TagKind::Scene));
    }
    if STYLE_TAGS.contains(&name.as_str()) {
        return Some((name, TagKind::Style));
    }
    // "viking lyrics", "war themes": about the words, not the sound
    if name.ends_with(" lyrics") || name.ends_with(" themes") {
        return Some((name, TagKind::Style));
    }
    for suffix in [" metal", " rock", " punk"] {
        if let Some(theme) = name.strip_suffix(suffix) {
            if STYLE_THEMES.contains(&theme) {
                return Some((name, TagKind::Style));
            }
        }
    }
    Some((name, TagKind::Genre))
}

/// Words in a genre tag that say how it sounds or feels rather than which
/// family it belongs to: "atmospheric black metal" is atmospheric, "melodic
/// death metal" melodic. Style compares these too, since few artists carry
/// theme tags of their own (about one in six in a big library).
const QUALIFIERS: &[&str] = &[
    "atmospheric", "melodic", "depressive", "gothic", "symphonic", "progressive", "epic", "folk", "pagan", "viking",
    "dark", "melancholic", "technical", "brutal", "blackened", "funeral", "psychedelic", "ambient", "industrial",
    "avant-garde", "experimental", "raw", "post", "cinematic", "orchestral", "acoustic", "instrumental", "occult",
    "dreamy", "shoegaze", "space", "cosmic", "medieval", "celtic", "nordic", "oriental", "tribal", "suicidal", "sludgy",
    "groovy", "chaotic", "dissonant", "mathy", "neoclassical", "operatic", "theatrical", "horror",
];

/// The theme word of a style tag ("viking metal", "viking lyrics" and
/// "viking" are all "viking"), so they match each other.
fn theme_word(name: &str) -> &str {
    for suffix in [" metal", " rock", " punk", " lyrics", " themes"] {
        if let Some(theme) = name.strip_suffix(suffix) {
            if STYLE_THEMES.contains(&theme) || name.ends_with(" lyrics") || name.ends_with(" themes") {
                return theme;
            }
        }
    }
    name
}

/// What Style compares for an artist or album: its style tags by theme word,
/// any tag about lyrics or themes, and the qualifying words of its genre
/// tags at a little over half their weight. One entry per word, the
/// strongest kept.
fn style_features(tags: &[Tag]) -> Vec<Tag> {
    let mut out: Vec<Tag> = Vec::new();
    let mut add = |name: &str, weight: u32| {
        if let Some(have) = out.iter_mut().find(|t| t.name == name) {
            have.weight = have.weight.max(weight);
        } else {
            out.push(Tag { name: name.to_string(), weight, kind: TagKind::Style });
        }
    };
    for t in tags {
        let lyrics = t.name.ends_with(" lyrics") || t.name.ends_with(" themes");
        if t.kind == TagKind::Style || lyrics {
            add(theme_word(&t.name), t.weight);
        } else if t.kind == TagKind::Genre {
            for word in t.name.split([' ', '-']) {
                if QUALIFIERS.contains(&word) {
                    add(word, t.weight * 6 / 10);
                }
            }
        }
    }
    out
}

/// The ISO code of a country as Roon names it ("Netherlands", or the end
/// of a birthplace: "Escatawpa, Mississippi, USA"), for telling namesakes
/// apart (`lookup_placed`). None for a country not listed: no check then.
fn country_code(place: &str) -> Option<String> {
    let last = place.rsplit(',').next()?.trim();
    if last.len() == 2 && last.chars().all(|c| c.is_ascii_alphabetic()) && last != "UK" && last != "US" {
        return Some(last.to_ascii_uppercase());
    }
    Some(
        match last.to_lowercase().as_str() {
            "sweden" => "SE",
            "finland" => "FI",
            "norway" => "NO",
            "denmark" => "DK",
            "iceland" => "IS",
            "germany" => "DE",
            "uk" | "united kingdom" | "great britain" | "england" | "scotland" | "wales" | "northern ireland" => "GB",
            "ireland" => "IE",
            "us" | "usa" | "united states" | "united states of america" => "US",
            "canada" => "CA",
            "australia" => "AU",
            "new zealand" => "NZ",
            "japan" => "JP",
            "france" => "FR",
            "netherlands" | "the netherlands" | "holland" => "NL",
            "belgium" => "BE",
            "poland" => "PL",
            "russia" | "russian federation" => "RU",
            "ukraine" => "UA",
            "italy" => "IT",
            "spain" => "ES",
            "portugal" => "PT",
            "brazil" => "BR",
            "mexico" => "MX",
            "argentina" => "AR",
            "chile" => "CL",
            "greece" => "GR",
            "turkey" | "türkiye" => "TR",
            "czechia" | "czech republic" => "CZ",
            "austria" => "AT",
            "switzerland" => "CH",
            "hungary" => "HU",
            "romania" => "RO",
            "estonia" => "EE",
            "latvia" => "LV",
            "lithuania" => "LT",
            "china" => "CN",
            "south korea" | "korea" => "KR",
            "india" => "IN",
            "israel" => "IL",
            "south africa" => "ZA",
            _ => return None,
        }
        .to_string(),
    )
}

/// A country's name for its ISO code, for the scene tag.
fn country_name(code: &str) -> Option<&'static str> {
    Some(match code {
        "SE" => "swedish",
        "FI" => "finnish",
        "NO" => "norwegian",
        "DK" => "danish",
        "IS" => "icelandic",
        "DE" => "german",
        "GB" => "british",
        "IE" => "irish",
        "US" => "american",
        "CA" => "canadian",
        "AU" => "australian",
        "NZ" => "new zealand",
        "JP" => "japanese",
        "FR" => "french",
        "NL" => "dutch",
        "BE" => "belgian",
        "PL" => "polish",
        "RU" => "russian",
        "UA" => "ukrainian",
        "IT" => "italian",
        "ES" => "spanish",
        "PT" => "portuguese",
        "BR" => "brazilian",
        "MX" => "mexican",
        "AR" => "argentinian",
        "CL" => "chilean",
        "GR" => "greek",
        "TR" => "turkish",
        "CZ" => "czech",
        "AT" => "austrian",
        "CH" => "swiss",
        "HU" => "hungarian",
        "RO" => "romanian",
        "EE" => "estonian",
        "LV" => "latvian",
        "LT" => "lithuanian",
        "CN" => "chinese",
        "KR" => "korean",
        "IN" => "indian",
        "IL" => "israeli",
        "ZA" => "south african",
        _ => return None,
    })
}

// ----- Commands -----

/// What the outside says about an artist (cached; fetched when missing).
#[tauri::command]
pub async fn wrapped_artist_tags(app: AppHandle, name: String, place: Option<String>) -> Result<ArtistTags, String> {
    if name.trim().is_empty() {
        return Err("No artist name.".into());
    }
    let key = crate::lastfm::key(&app);
    let tags = app.state::<Tags>();
    // (`place`: where Roon says the artist is from, on their page; a
    // namesake from elsewhere is put right there)
    Ok(match place.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(place) => tags.lookup_placed(&app, &name, &key, place).await,
        None => tags.lookup(&app, &name, &key).await,
    })
}

/// An album's tags (its artist's when Last.fm has fewer than three for it).
#[tauri::command]
pub async fn wrapped_album_tags(app: AppHandle, artist: String, album: String) -> Result<AlbumTags, String> {
    if artist.trim().is_empty() || album.trim().is_empty() {
        return Err("No album.".into());
    }
    let key = crate::lastfm::key(&app);
    let tags = app.state::<Tags>();
    let mut own = tags.lookup_album(&app, &artist, &album, &key).await;
    if own.tags.len() < 3 {
        let of_artist = tags.lookup(&app, &artist, &key).await;
        for tag in of_artist.tags {
            if !own.tags.iter().any(|t| t.name == tag.name) {
                own.tags.push(tag);
            }
        }
    }
    Ok(own)
}

/// How many artists are in the tag cache.
// ----- Your library by our genres (the Genres page) -----

/// A tag's membership: an artist's tag counts when it is among the
/// artist's top tags of its kind and weighted at least this much (Last.fm's
/// top tag is 100).
const MEMBER_WEIGHT: u32 = 30;
const MEMBER_TOP: usize = 5;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenreRow {
    pub name: String,
    pub kind: TagKind,
    /// Its library artists, its sub-genres' included.
    pub artists: usize,
    /// Those artists' albums, as Roon counts them.
    pub albums: u32,
    /// The genre it's a kind of, by name ("death metal" for "melodic death
    /// metal"), when that one is a genre here too.
    pub parent: Option<String>,
    /// How many genres here are kinds of it directly.
    pub subgenres: usize,
    /// A library artist's picture to stand for the genre.
    pub image_key: Option<String>,
    /// Pictures to try for it, best first (its strongest artists'): some of
    /// Roon's artist pictures don't load, so the page goes down the list.
    pub image_keys: Vec<String>,
    /// A few of its artists, best known first.
    pub examples: Vec<String>,
}

/// An artist of a genre: the library's artist and how strongly the tag
/// applies.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenreArtist {
    pub name: String,
    pub performer_id: Option<u64>,
    pub image_key: Option<String>,
    pub image_keys: Vec<String>,
    pub sort_key: Option<String>,
    pub album_count: Option<i32>,
    pub weight: u32,
}

/// The tags an artist belongs to: its top tags of each kind, weighted
/// enough (see `MEMBER_WEIGHT`).
fn memberships(tags: &[Tag]) -> Vec<(String, TagKind, u32)> {
    let mut out = Vec::new();
    for kind in [TagKind::Genre, TagKind::Style, TagKind::Scene] {
        let mut mine: Vec<&Tag> = tags.iter().filter(|t| t.kind == kind && t.weight >= MEMBER_WEIGHT).collect();
        mine.sort_by(|a, b| b.weight.cmp(&a.weight));
        out.extend(mine.into_iter().take(MEMBER_TOP).map(|t| (t.name.clone(), kind, t.weight)));
    }
    out
}

/// Well-known tags whose names don't say what they're a kind of (child,
/// parent), for Wrapped's genre tree. The rest go by their names (see
/// `parent_name`).
const GENRE_PARENTS: &[(&str, &str)] = &[
    // metal
    ("metalcore", "metal"),
    ("deathcore", "metalcore"),
    ("mathcore", "metalcore"),
    ("djent", "progressive metal"),
    ("grindcore", "metal"),
    ("deathgrind", "grindcore"),
    ("goregrind", "grindcore"),
    ("powerviolence", "grindcore"),
    ("sludge", "doom metal"),
    ("doom", "doom metal"),
    ("thrash", "thrash metal"),
    ("death", "death metal"),
    ("blackgaze", "black metal"),
    ("nwobhm", "heavy metal"),
    ("crossover", "thrash metal"),
    // punk, hardcore and rock
    ("hardcore", "punk"),
    ("screamo", "hardcore"),
    ("crust", "punk"),
    ("emo", "punk"),
    ("punk", "rock"),
    ("grunge", "rock"),
    ("alternative", "rock"),
    ("indie", "alternative"),
    ("shoegaze", "alternative"),
    ("new wave", "rock"),
    ("darkwave", "new wave"),
    ("dark wave", "new wave"),
    ("coldwave", "new wave"),
    ("psychedelic", "rock"),
    ("heavy psych", "psychedelic"),
    ("stoner", "rock"),
    ("garage", "rock"),
    ("progressive", "rock"),
    ("britpop", "rock"),
    // electronic
    ("synthwave", "electronic"),
    ("darksynth", "synthwave"),
    ("retrowave", "synthwave"),
    ("outrun", "synthwave"),
    ("chillwave", "electronic"),
    ("vaporwave", "electronic"),
    ("synthpop", "electronic"),
    ("electro", "electronic"),
    ("electronica", "electronic"),
    ("industrial", "electronic"),
    ("ebm", "industrial"),
    ("house", "electronic"),
    ("techno", "electronic"),
    ("trance", "electronic"),
    ("ambient", "electronic"),
    ("downtempo", "electronic"),
    ("trip-hop", "electronic"),
    ("trip hop", "electronic"),
    ("dubstep", "electronic"),
    ("drum and bass", "electronic"),
    ("drum n bass", "electronic"),
    ("dnb", "drum and bass"),
    ("jungle", "drum and bass"),
    ("idm", "electronic"),
    ("glitch", "idm"),
    ("breakbeat", "electronic"),
    ("dance", "electronic"),
    ("edm", "electronic"),
    ("disco", "dance"),
    ("noise", "experimental"),
    ("power electronics", "noise"),
    ("drone", "experimental"),
    ("avant-garde", "experimental"),
    // pop, hip hop, r&b
    ("k-pop", "pop"),
    ("j-pop", "pop"),
    ("hip-hop", "hip hop"),
    ("rap", "hip hop"),
    ("trap", "hip hop"),
    ("grime", "hip hop"),
    ("soul", "r&b"),
    ("funk", "r&b"),
    ("rnb", "r&b"),
    // jazz, blues, folk, country, reggae
    ("fusion", "jazz"),
    ("bebop", "jazz"),
    ("swing", "jazz"),
    ("neofolk", "folk"),
    ("singer-songwriter", "folk"),
    ("americana", "country"),
    ("bluegrass", "country"),
    ("dub", "reggae"),
    ("ska", "reggae"),
    // classical and soundtracks
    ("baroque", "classical"),
    ("opera", "classical"),
    ("neoclassical", "classical"),
    ("score", "soundtrack"),
    ("video game music", "soundtrack"),
    ("vgm", "video game music"),
    ("game music", "video game music"),
    ("orchestral", "classical"),
    ("classical guitar", "classical"),
    // (more seen in real libraries)
    ("rapcore", "metal"),
    ("death 'n' roll", "death metal"),
    ("death n roll", "death metal"),
    ("cybergrind", "grindcore"),
    ("emo violence", "hardcore"),
    ("neocrust", "crust"),
    ("neue deutsche härte", "industrial metal"),
    ("rock and roll", "rock"),
    ("rock brazil", "rock"),
    ("jam band", "rock"),
    ("fuzz", "stoner rock"),
    ("gothic", "rock"),
    ("slowcore", "alternative"),
    ("crossover prog", "progressive rock"),
    ("neo-psychedelia", "psychedelic"),
    ("psytrance", "trance"),
    ("chiptune", "electronic"),
    ("electronic music", "electronic"),
    ("electropop", "synthpop"),
    ("electroclash", "electro"),
    ("aggrotech", "industrial"),
    ("cyberpunk", "industrial"),
    ("harsh noise wall", "noise"),
    ("ambient noise wall", "noise"),
    ("breaks", "breakbeat"),
    ("breakcore", "electronic"),
    ("big beat", "electronic"),
    ("frenchcore", "electronic"),
    ("acid", "electronic"),
];

/// The genre a tag is a kind of: Wrapped's list of well-known ones first,
/// else by its name, its first word (or what's before a hyphen) dropped:
/// "melodic death metal" is a kind of "death metal", "post-metal" of
/// "metal". (The name can be no genre at all, like "hop" from "hip hop";
/// only names that are genres here count.)
fn parent_name(tag: &str) -> Option<String> {
    if let Some((_, parent)) = GENRE_PARENTS.iter().find(|(child, _)| *child == tag) {
        return Some(parent.to_string());
    }
    let cut = tag.find([' ', '-'])?;
    let rest = tag[cut + 1..].trim();
    (!rest.is_empty()).then(|| rest.to_string())
}

/// What a tag is a kind of, nearest first, through every level
/// ("melodic death metal": "death metal", "metal").
fn ancestors(tag: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut at = tag.to_string();
    while let Some(parent) = parent_name(&at) {
        if parent == tag || out.contains(&parent) || out.len() >= 10 {
            break;
        }
        out.push(parent.clone());
        at = parent;
    }
    out
}

/// Whether `tag` is a kind of `parent`, at any level (see `ancestors`).
fn is_kind_of(tag: &str, parent: &str) -> bool {
    ancestors(tag).iter().any(|a| a == parent)
}

/// Every genre, style and scene the library's artists belong to, biggest
/// first (artists without tags yet aren't counted; Settings tags them). A
/// genre needs two artists of its own; its counts take in its sub-genres'
/// artists too (see `is_kind_of`), like Roon's genres do.
#[tauri::command]
pub fn wrapped_genres(app: AppHandle) -> Vec<GenreRow> {
    let library = app.state::<crate::wrapped::LibraryCopy>().artists(&app);
    let tags = app.state::<Tags>();
    // Each artist's tags, then the genres with two artists of their own
    let member: Vec<Vec<(String, TagKind, u32)>> = tags.with_store(&app, |s| {
        library.iter().map(|artist| s.artists.get(&key_of(&artist.name)).map(|have| memberships(&have.tags)).unwrap_or_default()).collect()
    });
    let mut rows: HashMap<(String, TagKind), GenreRow> = HashMap::new();
    for (i, tags) in member.iter().enumerate() {
        for (name, kind, _) in tags {
            let row = rows.entry((name.clone(), *kind)).or_insert_with(|| GenreRow {
                name: name.clone(),
                kind: *kind,
                artists: 0,
                albums: 0,
                parent: None,
                subgenres: 0,
                image_key: None,
                image_keys: Vec::new(),
                examples: Vec::new(),
            });
            row.artists += 1;
            if row.image_key.is_none() {
                row.image_key = library[i].image_key.clone();
            }
            if row.examples.len() < 3 {
                row.examples.push(library[i].name.clone());
            }
        }
    }
    let mut rows: Vec<GenreRow> = rows.into_values().filter(|r| r.artists >= 2).collect();
    // Who's a kind of whom: the nearest genre here it's a kind of
    let names: std::collections::HashSet<(String, TagKind)> = rows.iter().map(|r| (r.name.clone(), r.kind)).collect();
    for row in &mut rows {
        row.parent = ancestors(&row.name).into_iter().find(|a| names.contains(&(a.clone(), row.kind)));
    }
    // (every tag's ancestors, worked out once)
    let mut lineage: HashMap<String, Vec<String>> = HashMap::new();
    for tags in &member {
        for (name, _, _) in tags {
            lineage.entry(name.clone()).or_insert_with(|| ancestors(name));
        }
    }
    let kind_of = |tag: &str, parent: &str| lineage.get(tag).is_some_and(|up| up.iter().any(|a| a == parent));
    let parents: Vec<(String, TagKind)> = rows.iter().filter_map(|r| r.parent.clone().map(|p| (p, r.kind))).collect();
    // Counts with the sub-genres' artists, each artist once
    for row in &mut rows {
        row.subgenres = parents.iter().filter(|(p, k)| *k == row.kind && *p == row.name).count();
        let mut artists = 0;
        let mut albums = 0u32;
        let mut pictures: Vec<(u32, &str)> = Vec::new();
        for (i, tags) in member.iter().enumerate() {
            let weight = tags.iter().filter(|(n, k, _)| *k == row.kind && (*n == row.name || kind_of(n, &row.name))).map(|(_, _, w)| *w).max();
            if let Some(weight) = weight {
                artists += 1;
                albums += library[i].album_count.unwrap_or(0).max(0) as u32;
                // (photos rather than logos for a genre: each artist's photo,
                // its last picture, first; the page asks in plain sizes,
                // which give a photo too)
                let keys = &library[i].image_keys;
                if let Some(key) = keys.last().or(library[i].image_key.as_ref()) {
                    pictures.push((weight * 2 + 1, key));
                }
                for key in keys.iter().rev().skip(1) {
                    pictures.push((weight * 2, key));
                }
            }
        }
        row.artists = artists;
        row.albums = albums;
        // (the strongest artists' pictures first, a few to fall back on)
        pictures.sort_by(|a, b| b.0.cmp(&a.0));
        row.image_keys = pictures.iter().map(|(_, key)| key.to_string()).fold(Vec::new(), |mut keys, key| {
            if keys.len() < 8 && !keys.contains(&key) {
                keys.push(key);
            }
            keys
        });
        if let Some(first) = row.image_keys.first() {
            row.image_key = Some(first.clone());
        }
    }
    rows.sort_by(|a, b| b.artists.cmp(&a.artists).then_with(|| a.name.cmp(&b.name)));
    rows
}

/// The library's artists of one tag, its sub-genres' included (see
/// `is_kind_of`), the tag's weight on them first.
#[tauri::command]
pub fn wrapped_genre_artists(app: AppHandle, name: String) -> Vec<GenreArtist> {
    let want = key_of(&name);
    let library = app.state::<crate::wrapped::LibraryCopy>().artists(&app);
    let tags = app.state::<Tags>();
    let mut out: Vec<GenreArtist> = tags.with_store(&app, |s| {
        library
            .iter()
            .filter_map(|artist| {
                let have = s.artists.get(&key_of(&artist.name))?;
                let weight = memberships(&have.tags).into_iter().filter(|(n, _, _)| *n == want || is_kind_of(n, &want)).map(|(_, _, w)| w).max()?;
                Some(GenreArtist {
                    name: artist.name.clone(),
                    performer_id: artist.performer_id,
                    image_key: artist.image_key.clone(),
                    image_keys: artist.image_keys.clone(),
                    sort_key: artist.sort_key.clone(),
                    album_count: artist.album_count,
                    weight,
                })
            })
            .collect()
    });
    out.sort_by(|a, b| b.weight.cmp(&a.weight).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

#[tauri::command]
pub fn wrapped_tags_count(app: AppHandle) -> usize {
    app.state::<Tags>().count(&app)
}

/// The tag cache against the history: how many of the artists you have
/// played are tagged, and whether the job is running.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillStatus {
    pub tagged: usize,
    pub artists: usize,
    pub filling: bool,
    /// Whether the library's artists have been read (Library / Discover
    /// need them).
    pub library: bool,
}

/// Every artist Wrapped knows: the history's (most played first), then
/// the library's that were never played (most albums first).
fn known_artists(app: &AppHandle) -> Vec<HistoryArtist> {
    let mut out = app.state::<Wrapped>().artists(app);
    let mut seen: std::collections::HashSet<String> = out.iter().map(|a| key_of(&a.name)).collect();
    let mut library = app.state::<LibraryCopy>().artists(app);
    library.sort_by(|a, b| b.album_count.unwrap_or(0).cmp(&a.album_count.unwrap_or(0)));
    for a in library {
        if seen.insert(key_of(&a.name)) {
            out.push(HistoryArtist { name: a.name, plays: 0, performer_id: a.performer_id, album_id: None, image_key: a.image_key, last_played: 0 });
        }
    }
    out
}

fn fill_status(app: &AppHandle) -> FillStatus {
    let tags = app.state::<Tags>();
    let artists = known_artists(app);
    let tagged = tags.with_store(app, |s| artists.iter().filter(|a| s.artists.contains_key(&key_of(&a.name))).count());
    let library = !app.state::<LibraryCopy>().artists(app).is_empty();
    FillStatus { tagged, artists: artists.len(), filling: tags.filling.load(std::sync::atomic::Ordering::SeqCst), library }
}

#[tauri::command]
pub fn wrapped_tags_status(app: AppHandle) -> FillStatus {
    fill_status(&app)
}

/// Tags every artist in the history copy, most played first, one lookup a
/// second in the background; "wrapped-tags" events carry the progress.
/// `stop` ends a running job.
#[tauri::command]
pub fn wrapped_tags_fill(app: AppHandle, stop: Option<bool>) -> FillStatus {
    use std::sync::atomic::Ordering;
    let tags = app.state::<Tags>();
    if stop.unwrap_or(false) {
        tags.stop_filling.store(true, Ordering::SeqCst);
        return fill_status(&app);
    }
    if tags.filling.swap(true, Ordering::SeqCst) {
        return fill_status(&app);
    }
    tags.stop_filling.store(false, Ordering::SeqCst);
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let tags = app2.state::<Tags>();
        let key = crate::lastfm::key(&app2);
        let artists = known_artists(&app2);
        let total = artists.len();
        let mut done = 0;
        for artist in artists {
            if tags.stop_filling.load(Ordering::SeqCst) {
                break;
            }
            let have = tags.cached(&app2, &artist.name).is_some_and(|t| t.from_lastfm || key.is_empty());
            if !have {
                tags.lookup(&app2, &artist.name, &key).await;
            }
            done += 1;
            if done % 5 == 0 || !have {
                let _ = app2.emit("wrapped-tags", serde_json::json!({ "done": done, "total": total, "finished": false }));
            }
        }
        tags.filling.store(false, Ordering::SeqCst);
        let _ = app2.emit("wrapped-tags", serde_json::json!({ "done": done, "total": total, "finished": true }));
    });
    fill_status(&app)
}

/// After the library or the history was read (wrapped.rs): the artists
/// that came with it and have no tags yet get theirs, in the background,
/// so nobody has to come back for "Tag my artists".
pub fn fill_missing(app: &AppHandle) {
    let status = fill_status(app);
    if status.tagged < status.artists && !status.filling {
        println!("[tags] {} artists without tags: tagging them", status.artists - status.tagged);
        wrapped_tags_fill(app.clone(), None);
    }
}

// ----- Similar artists by the tags -----

/// One artist like another (see `wrapped_similar`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarRow {
    pub name: String,
    pub score: f64,
    /// The tags they share (or the year, for Era).
    pub why: Vec<String>,
    pub performer_id: Option<u64>,
    pub album_id: Option<u64>,
    pub image_key: Option<String>,
    pub plays: u32,
    pub in_library: bool,
}

/// How alike two artists sound by their tags: the cosine of their genre and
/// style tag weights, 0 (nothing shared) to 1 (the same tags in the same
/// proportions). "Melodic death metal, viking metal" against "metalcore,
/// melodic death metal" is about 0.36; against "melodic death metal" alone
/// about 0.7. Media-manager junk doesn't count.
pub fn sound_match(a: &[Tag], b: &[Tag]) -> f64 {
    fn vector(tags: &[Tag]) -> HashMap<&str, f64> {
        tags.iter()
            .filter(|t| matches!(t.kind, TagKind::Genre | TagKind::Style) && !JUNK.contains(&t.name.as_str()))
            .map(|t| (t.name.as_str(), t.weight as f64))
            .collect()
    }
    let (u, v) = (vector(a), vector(b));
    let dot: f64 = u.iter().filter_map(|(k, x)| v.get(k).map(|y| x * y)).sum();
    let norm = |w: &HashMap<&str, f64>| w.values().map(|x| x * x).sum::<f64>().sqrt();
    let (nu, nv) = (norm(&u), norm(&v));
    if nu == 0.0 || nv == 0.0 {
        0.0
    } else {
        dot / (nu * nv)
    }
}

fn overlap(a: &[Tag], b: &[Tag], kind: TagKind) -> (f64, Vec<String>) {
    // (tags cached before a word joined JUNK don't count either)
    let counts = |t: &&Tag| t.kind == kind && !JUNK.contains(&t.name.as_str());
    let total: u32 = a.iter().filter(counts).map(|t| t.weight).sum();
    if total == 0 {
        return (0.0, Vec::new());
    }
    let mut shared = 0u32;
    let mut why = Vec::new();
    for t in a.iter().filter(counts) {
        if let Some(o) = b.iter().find(|o| o.kind == kind && o.name == t.name) {
            shared += t.weight.min(o.weight);
            why.push(t.name.clone());
        }
    }
    (shared as f64 / total as f64, why)
}

/// What `wrapped_similar` answers: the rows so far, and how many Discover
/// neighbours are still being tagged (more rows follow as "wrapped-similar"
/// events carrying the same `key`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarAnswer {
    pub key: String,
    pub rows: Vec<SimilarRow>,
    pub pending: usize,
    /// The subject itself has nothing to compare by (no style words, no
    /// scene, no known start year).
    pub subject_empty: bool,
    /// The rows are Last.fm's neighbours (the radio's pool), not tag matches.
    pub by_listeners: bool,
}

/// Everything a ranking needs, so it can be redone as tags arrive.
struct SimilarQuery {
    me: String,
    /// Genre and Style together (the radio's seeds): artists that share
    /// both, by the two scores added; genre alone for a subject without
    /// style words.
    blend: bool,
    /// The radio's pool: the subject's Last.fm neighbours (listeners'
    /// overlap, which tells heavy from soft and nu-metal from sludge far
    /// better than shared tags), ordered by that match first and the tags
    /// second. Tag-only rows only when Last.fm has no neighbours for it.
    neighbours_only: bool,
    neighbours: Vec<(String, f64)>,
    subject_tags: Vec<Tag>,
    /// The subject's style words (see `style_features`).
    subject_style: Vec<Tag>,
    subject_year: Option<u32>,
    kind: Option<TagKind>,
    discover: bool,
    matches: HashMap<String, f64>,
    limit: usize,
}

/// How a candidate's tags compare with the subject's by the chosen measure:
/// the score and the shared words, or None when they share nothing.
fn tag_score(q: &SimilarQuery, c: &ArtistTags) -> Option<(f64, Vec<String>)> {
    let found = match q.kind {
        _ if q.blend => {
            let (genre, mut why) = overlap(&q.subject_tags, &c.tags, TagKind::Genre);
            if genre == 0.0 {
                return None;
            }
            if q.subject_style.is_empty() {
                (genre, why)
            } else {
                let (style, words) = overlap(&q.subject_style, &style_features(&c.tags), TagKind::Style);
                if style == 0.0 {
                    return None;
                }
                let mut both = words;
                both.append(&mut why);
                (genre + style, both)
            }
        }
        Some(TagKind::Scene) => {
            let (scene, mut why) = overlap(&q.subject_tags, &c.tags, TagKind::Scene);
            if scene == 0.0 {
                return None;
            }
            let (genre, shared) = overlap(&q.subject_tags, &c.tags, TagKind::Genre);
            why.extend(shared);
            (scene * 0.3 + genre, why)
        }
        Some(TagKind::Style) => {
            // Shared style words first; how much of the genre they
            // share orders the many that share one word ("melodic")
            let (style, mut why) = overlap(&q.subject_style, &style_features(&c.tags), TagKind::Style);
            if style == 0.0 {
                return None;
            }
            let (genre, shared) = overlap(&q.subject_tags, &c.tags, TagKind::Genre);
            why.extend(shared);
            (style + genre * 0.5, why)
        }
        Some(kind) => {
            let (score, why) = overlap(&q.subject_tags, &c.tags, kind);
            if score == 0.0 {
                return None;
            }
            (score, why)
        }
        None => {
            let (year, mine) = (c.begin_year?, q.subject_year?);
            let gap = year.abs_diff(mine);
            if gap > 6 {
                return None;
            }
            let (genre, mut why) = overlap(&q.subject_tags, &c.tags, TagKind::Genre);
            if genre == 0.0 {
                return None;
            }
            why.insert(0, format!("formed {year}"));
            (genre + (6 - gap) as f64 / 6.0, why)
        }
    };
    Some(found)
}

fn rank_similar(app: &AppHandle, q: &SimilarQuery) -> Vec<SimilarRow> {
    let mut rows = rank_similar_all(app, q);
    // (the ban list stays out of the radio too)
    let down = crate::discover::turned_down(app);
    rows.retain(|r| !down.contains(&r.name.to_lowercase()));
    rows
}

fn rank_similar_all(app: &AppHandle, q: &SimilarQuery) -> Vec<SimilarRow> {
    let tags = app.state::<Tags>();
    let history: HashMap<String, HistoryArtist> = known_artists(app).into_iter().map(|a| (key_of(&a.name), a)).collect();
    let in_library = app.state::<LibraryCopy>().names(app);
    let row = |name: &str, score: f64, why: Vec<String>| {
        let k = key_of(name);
        let h = history.get(&k);
        SimilarRow {
            name: name.to_string(),
            score,
            why,
            performer_id: h.and_then(|h| h.performer_id),
            album_id: h.and_then(|h| h.album_id),
            image_key: h.and_then(|h| h.image_key.clone()),
            plays: h.map(|h| h.plays).unwrap_or(0),
            in_library: in_library.contains(&k),
        }
    };
    let mut rows: Vec<SimilarRow> = if q.neighbours_only && !q.neighbours.is_empty() {
        // Last.fm's neighbours in scope, by their match; the tags (when
        // tagged) order those with close matches and say why
        let tagged: HashMap<String, ArtistTags> = tags.all_artists(app).into_iter().map(|a| (key_of(&a.name), a)).collect();
        let mut seen = HashSet::new();
        q.neighbours
            .iter()
            .filter(|(name, _)| key_of(name) != q.me && seen.insert(key_of(name)))
            .filter(|(name, _)| in_library.contains(&key_of(name)) != q.discover)
            .map(|(name, m)| {
                let found = tagged.get(&key_of(name)).and_then(|c| tag_score(q, c));
                let (tag, words) = found.unwrap_or((0.0, Vec::new()));
                let mut why = vec![format!("{}% match", (m * 100.0).round() as u32)];
                why.extend(words);
                row(name, m * 1.5 + tag * 0.5, why)
            })
            .collect()
    } else {
        tags.all_artists(app)
            .into_iter()
            .filter(|c| key_of(&c.name) != q.me)
            .filter(|c| in_library.contains(&key_of(&c.name)) != q.discover)
            .filter_map(|c| {
                let (score, mut why) = tag_score(q, &c)?;
                let m = q.matches.get(&key_of(&c.name)).copied();
                if let Some(m) = m {
                    why.insert(0, format!("{}% match", (m * 100.0).round() as u32));
                }
                Some(row(&c.name, score + m.unwrap_or(0.0) * 0.6, why))
            })
            .collect()
    };
    rows.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then(b.plays.cmp(&a.plays)));
    rows.truncate(q.limit);
    rows
}

/// Artists like `artist` by one of the tag kinds ("genre", "style",
/// "scene") or by "era" (formed within six years, sharing a genre).
/// Library: among the tagged artists in the library. Discover: Last.fm's
/// neighbours of the artist that aren't in the library (the best-matched
/// twenty tagged in the background, the ranking sent again every five as
/// "wrapped-similar" events), beside anything else tagged and not in the
/// library. `album` names an album whose own tags stand in for the
/// artist's.
#[tauri::command]
pub async fn wrapped_similar(
    app: AppHandle,
    artist: String,
    album: Option<String>,
    by: String,
    scope: Option<String>,
    limit: Option<usize>,
    neighbours_only: Option<bool>,
) -> Result<SimilarAnswer, String> {
    let neighbours_only = neighbours_only.unwrap_or(false);
    let key = crate::lastfm::key(&app);
    let tags = app.state::<Tags>();
    let subject = tags.lookup(&app, &artist, &key).await;
    let mut subject_tags = subject.tags.clone();
    if let Some(album) = album.as_deref().filter(|a| !a.trim().is_empty()) {
        let own = tags.lookup_album(&app, &artist, album, &key).await;
        if own.tags.len() >= 3 {
            // The album's sound; for each kind of tag the album has none of
            // (Last.fm's album tags are mostly genres), the artist's
            subject_tags = own.tags;
            for kind in [TagKind::Genre, TagKind::Style, TagKind::Scene] {
                if !subject_tags.iter().any(|t| t.kind == kind) {
                    subject_tags.extend(subject.tags.iter().filter(|t| t.kind == kind).cloned());
                }
            }
            // The artist's themes go with every album
            let artist_style: Vec<Tag> = subject.tags.iter().filter(|t| t.kind == TagKind::Style && !subject_tags.iter().any(|o| o.name == t.name)).cloned().collect();
            subject_tags.extend(artist_style);
        }
    }
    let subject_style = style_features(&subject_tags);
    let blend = by == "blend";
    let kind = match by.as_str() {
        "genre" | "blend" => Some(TagKind::Genre),
        "style" => Some(TagKind::Style),
        "scene" => Some(TagKind::Scene),
        "era" => None,
        other => return Err(format!("Unknown similarity: {other}")),
    };
    let discover = scope.as_deref() == Some("discover");
    let me = key_of(&artist);
    let mut matches: HashMap<String, f64> = HashMap::new();
    let mut pending: Vec<String> = Vec::new();
    let neighbours = if neighbours_only { tags.lookup_similar(&app, &artist, &key).await } else { Vec::new() };
    if discover && !(neighbours_only && !neighbours.is_empty()) {
        let in_library = app.state::<LibraryCopy>().names(&app);
        for (name, score) in tags.lookup_similar(&app, &artist, &key).await {
            let k = key_of(&name);
            if k == me || in_library.contains(&k) {
                continue;
            }
            matches.insert(k, score);
            let tagged = tags.cached(&app, &name).is_some_and(|t| t.from_lastfm || key.is_empty());
            if !tagged && pending.len() < 20 {
                pending.push(name);
            }
        }
    }
    // Whether the subject has anything to compare by this measure at all
    let subject_empty = match kind {
        Some(TagKind::Style) => subject_style.is_empty(),
        Some(k) => !subject_tags.iter().any(|t| t.kind == k),
        None => subject.begin_year.is_none(),
    };
    let by_listeners = neighbours_only && !neighbours.is_empty();
    // (Last.fm's neighbours don't need the subject's own tags)
    let subject_empty = subject_empty && !by_listeners;
    let query = SimilarQuery {
        me,
        blend,
        neighbours_only,
        neighbours,
        subject_tags,
        subject_style,
        subject_year: subject.begin_year,
        kind,
        discover,
        matches,
        limit: limit.unwrap_or(30),
    };
    let answer_key = format!(
        "{}|{}|{}|{}|{}",
        key_of(&artist),
        album.as_deref().map(key_of).unwrap_or_default(),
        by,
        if discover { "discover" } else { "library" },
        neighbours_only
    );
    let rows = rank_similar(&app, &query);
    let still = pending.len();
    if still > 0 {
        // Tag the neighbours in the background; every five, rank again
        let app2 = app.clone();
        let answer_key2 = answer_key.clone();
        tauri::async_runtime::spawn(async move {
            let tags = app2.state::<Tags>();
            let total = pending.len();
            for (i, name) in pending.into_iter().enumerate() {
                tags.lookup(&app2, &name, &key).await;
                let left = total - i - 1;
                if left == 0 || (i + 1) % 5 == 0 {
                    let rows = rank_similar(&app2, &query);
                    let _ = app2.emit("wrapped-similar", SimilarAnswer { key: answer_key2.clone(), rows, pending: left, subject_empty, by_listeners });
                }
            }
        });
    }
    Ok(SimilarAnswer { key: answer_key, rows, pending: still, subject_empty, by_listeners })
}

#[cfg(test)]
mod tests {
    #[test]
    fn kinds_of_by_name() {
        use super::is_kind_of;
        assert!(is_kind_of("melodic death metal", "death metal"));
        assert!(is_kind_of("melodic death metal", "metal"));
        assert!(is_kind_of("post-metal", "metal"));
        assert!(is_kind_of("metalcore", "metal"));
        assert!(is_kind_of("deathcore", "metal"));
        assert!(is_kind_of("death doom", "metal"));
        assert!(is_kind_of("darksynth", "electronic"));
        assert!(!is_kind_of("metal", "rock"));
        assert!(!is_kind_of("metal", "metal"));
        assert!(!is_kind_of("gothic metal", "c metal"));
        assert!(!is_kind_of("folk", "k"));
    }

    use super::*;

    #[test]
    fn style_words() {
        let t = |name: &str, weight: u32, kind: TagKind| Tag { name: name.into(), weight, kind };
        let amon = [
            t("melodic death metal", 100, TagKind::Genre),
            t("viking metal", 70, TagKind::Style),
            t("viking lyrics", 50, TagKind::Genre),
            t("viking", 50, TagKind::Style),
        ];
        let f = style_features(&amon);
        assert!(f.iter().any(|x| x.name == "viking" && x.weight == 70));
        assert!(f.iter().any(|x| x.name == "melodic" && x.weight == 60));
        let ash = [t("atmospheric black metal", 98, TagKind::Genre), t("post-black metal", 20, TagKind::Genre)];
        let f = style_features(&ash);
        assert!(f.iter().any(|x| x.name == "atmospheric"));
        assert!(f.iter().any(|x| x.name == "post"));
    }

    #[test]
    fn sorts_tags() {
        assert_eq!(classify("Melodic Death Metal"), Some(("melodic death metal".into(), TagKind::Genre)));
        assert_eq!(classify("viking metal"), Some(("viking metal".into(), TagKind::Style)));
        assert_eq!(classify("swedish"), Some(("swedish".into(), TagKind::Scene)));
        assert_eq!(classify("swedish death metal"), Some(("swedish death metal".into(), TagKind::Genre)));
        assert_eq!(classify("epic"), Some(("epic".into(), TagKind::Style)));
        assert_eq!(classify("atmospheric black metal"), Some(("atmospheric black metal".into(), TagKind::Genre)));
        assert_eq!(classify("war metal"), Some(("war metal".into(), TagKind::Style)));
        assert_eq!(classify("viking lyrics"), Some(("viking lyrics".into(), TagKind::Style)));
        assert_eq!(classify("seen live"), None);
        assert_eq!(classify("2008"), None);
    }
}
