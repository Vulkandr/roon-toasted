//! Deep Dive: a playlist made to order, with tier 2. You pick up to five
//! songs, albums or artists (the brain buttons where the radio buttons
//! were) and say what you want; tier 2 talks it over with you (a few
//! questions, yours answered), finds artists in your library or new to you
//! (or both), and chooses and orders the songs from what Roon has of theirs. The result is a Roon playlist,
//! "🧠 <title>", and the last ones are kept in `wrapped-dive.json`.
//! Each build's notes go to `dive-log.txt` in the app data folder.
//!
//! How a playlist is made (`build`): artists are gathered wide (tier 2
//! asked from three angles, Last.fm's neighbours of the picks, and from
//! MusicBrainz the picks' label mates and their members' other bands),
//! the ones you know are taken out, and with tier 3 each one left is heard
//! by its two best-known songs before any more is spent on it (the gate:
//! what sounds nothing like the picks goes, the closest go on, the rest
//! wait in reserve). Then their albums, the songs on them (heard too), and
//! tier 2's choice among those. A list that comes out short is topped up
//! from the reserve; the candidates left over are kept as spares, for
//! swapping out a song that missed.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use roon_library::{LibraryClient, PlaylistCard, TopTrack};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::judge::{DiveReply, Llm};
use crate::library::Library;
use crate::wrapped::{read_json, write_json, LibraryCopy, WrappedSettings};

/// Something picked with a brain button.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DivePick {
    /// "song", "album" or "artist".
    pub kind: String,
    /// The song's, album's or artist's Roon handle (this session's).
    pub handle: String,
    /// The song's or album's title, or the artist's name.
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_handle: Option<String>,
    /// The artist's handle (an artist pick's own, an album's performer).
    pub artist_handle: Option<String>,
    /// For the page's pick cards, when the talk is taken up again.
    pub image_key: Option<String>,
}

/// One turn of the talk before building: `from` "listener" or "dive".
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiveTurn {
    pub from: String,
    pub text: String,
}

/// What the talk settled (tier 2's last reply).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DivePlan {
    pub summary: String,
    /// Smart Radio: songs as close to the picks as can be, nothing asked.
    pub smart: bool,
    pub source: String,
    pub count: usize,
    pub per_artist: usize,
    /// How it should sit against the picks, as the talk settled it: "close",
    /// "related" or "apart" (judge.rs `DiveReply::sound`; empty for a plan
    /// from before 1.8: related).
    pub sound: String,
    /// What they asked turns on what can be measured in a song.
    pub measures: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiveSong {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub year: Option<u32>,
    pub why: String,
    /// In your library already (else new to you).
    pub in_library: bool,
    /// How close it sounds to the picks (tier 3), when it was heard.
    pub sound: Option<f32>,
    /// Their thumb on it (Deep Dive's page): a hit, a miss, or none yet.
    pub liked: Option<bool>,
}

/// A Deep Dive made: its playlist's name, what was asked, its songs.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiveList {
    pub name: String,
    pub request: String,
    pub picks: Vec<String>,
    pub built_at: i64,
    pub playlist_id: Option<String>,
    pub songs: Vec<DiveSong>,
    /// What it was made from, for taking the talk up again ("Talk it over"):
    /// the picks, the talk and what it settled, and the Deep Dive it follows
    /// (its build time), if any.
    pub pick_list: Vec<DivePick>,
    pub talk: Vec<DiveTurn>,
    pub plan: DivePlan,
    pub follows: Option<i64>,
    /// The candidates that didn't get on, best first: what Swap puts in a
    /// miss's place.
    pub spares: Vec<DiveSong>,
    /// Songs swapped out: misses, for the next try.
    pub misses: Vec<DiveSong>,
    /// How many songs were asked for (0: made before 1.8), and why it has
    /// fewer, when it does.
    pub asked: usize,
    pub short: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Store {
    /// Newest first.
    dives: Vec<DiveList>,
}

/// A kept Deep Dive as the page shows it, with Roon's playlist while it's
/// still there.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiveCard {
    #[serde(flatten)]
    pub list: DiveList,
    pub playlist: Option<PlaylistCard>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiveStatus {
    pub dives: Vec<DiveCard>,
    pub building: bool,
}

/// How many Deep Dives the page keeps (12 until 1.8: with thumbs on their
/// songs and "Talk it over" going by them, an older one is worth more, and
/// a few test builds in a row had pushed four off the list).
const KEPT: usize = 24;
/// At most this many picks.
const PICKS_MAX: usize = 5;
/// The library's artists go to tier 2 this many at a time.
const LIBRARY_CHUNK: usize = 250;
/// Albums tier 2 may choose per artist, and artists per album-choosing call
/// (at most ALBUMS_LISTED of an artist's albums listed).
const ALBUMS_EACH: usize = 2;
const ARTISTS_PER_CALL: usize = 10;
const ALBUMS_LISTED: usize = 25;
/// Albums per song-choosing call, at most SONGS_LISTED songs of each.
const ALBUMS_PER_CALL: usize = 4;
const SONGS_LISTED: usize = 24;
/// Candidate songs chosen from in one go; more are narrowed down first.
const CHOOSE_AT_ONCE: usize = 100;
/// Leads offered to tier 2 as hints for new artists (Last.fm's neighbours
/// of the picks that are new to you, then the scene's), the artists you
/// know that are named to it as close to the picks (all of Last.fm's 250
/// neighbours you know, if it comes to that: with 50 of them named, 41 of
/// the 68 artists it suggested were still ones you knew), and the names
/// it's told to leave out (the last ones suggested).
const HINTS_MAX: usize = 100;
const KNOWN_CLOSE: usize = 250;
const LEAVE_OUT: usize = 320;
/// New artists are asked for wide: in parts that run side by side, each
/// from its own angle (judge.rs DIVE_NEW_ANGLES), this many artists a part
/// (one ask of fewer on Ollama and Gemini, which answer one at a time),
/// and asked again, three times at most, until enough are new to you.
/// No songs are asked for any more, only the artist, an album and a few
/// words: a part's answer stays short, where 50 artists with their songs
/// took Opus more than three minutes.
const NEW_EACH: usize = 40;
const NEW_EACH_ALONE: usize = 30;
const NEW_ROUNDS: usize = 3;
/// With tier 3's gate, half again as many new artists as wanted are looked
/// up and heard (POOL_MAX at most), each by GATE_SONGS of its best-known
/// songs; one whose songs all sound further from the picks than FAR is
/// another band by that name, or no fit. Three quarters of the pool at most
/// are tier 2's own suggestions: the leads fill the rest, and all that tier
/// 2 leaves open, so it's asked once (a second ask took two minutes of an
/// eleven-minute build, for artists the leads had as well).
const POOL_MAX: usize = 84;
const GATE_SONGS: usize = 2;
/// Of an album new to you, this many songs are heard at most (the ones
/// heard before count): previews come at a song or two a second whatever
/// is done, so every song heard is time, and one good song an album is
/// what's looked for.
const ALBUM_HEARD: usize = 5;
/// An artist neither of whose first songs could be heard gets its next
/// ones heard, this many (a first run left 12 of 83 artists unheard).
const GATE_MORE: usize = 3;
const FAR: f32 = 0.70;
/// MusicBrainz is given this long for the scene around the picks.
const SCENE_WAIT_SECS: u64 = 50;
/// A list shorter than nine tenths of what was asked is topped up from the
/// artists in reserve, this many times at most; spares kept with a list.
const TOP_UPS: usize = 2;
const SPARES: usize = 24;
/// How long one of Deep Dive's answers may take: its model may be a large
/// one that thinks at length.
const DIVE_WAIT_SECS: u64 = 420;

static BUILDING: AtomicBool = AtomicBool::new(false);
static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn note(line: String) {
    println!("[dive] {line}");
    LOG.lock().unwrap().push(line);
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The Deep Dives kept are a Roon profile's own, like its Discover lists
/// (`wrapped-dive-<profile id>.json`): the file of the profile in use, or
/// the one file of 1.5 and earlier while no profile is known yet.
fn store_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(match crate::discover::profile_in_use(app) {
        Some(id) => dir.join(format!("wrapped-dive-{id}.json")),
        None => dir.join("wrapped-dive.json"),
    })
}

fn load(app: &AppHandle) -> Store {
    store_path(app).map(|p| load_at(app, &p)).unwrap_or_default()
}

/// The Deep Dives in a profile's file. The account's first profile, with
/// none of its own yet, takes over the ones from before profiles (that
/// file is then kept aside under another name).
fn load_at(app: &AppHandle, path: &PathBuf) -> Store {
    let own: Option<Store> = read_json(path);
    if own.as_ref().is_none_or(|s| s.dives.is_empty()) {
        if let Ok(dir) = app.path().app_data_dir() {
            let old = dir.join("wrapped-dive.json");
            let (mine, first) = (crate::discover::profile_in_use(app), crate::wrapped::WrappedSettings::load_saved(app).first_profile);
            if old != *path && old.exists() && mine.is_some() && first.is_none_or(|first| Some(first) == mine) {
                if let Some(theirs) = read_json::<Store>(&old) {
                    println!("[dive] the Deep Dives from before profiles are the first profile's now");
                    write_json(path, &theirs);
                    let _ = std::fs::rename(&old, dir.join("wrapped-dive-before-profiles.json"));
                    return theirs;
                }
            }
        }
    }
    own.unwrap_or_default()
}

fn save(app: &AppHandle, store: &Store) {
    if let Some(p) = store_path(app) {
        write_json(&p, store);
    }
}

fn clip(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let cut: String = text.chars().take(max).collect();
    format!("{}...", cut.rsplit_once(' ').map(|(a, _)| a).unwrap_or(&cut))
}

/// The last brief (by picks and words): the talk asks for it every turn.
static BRIEF: Mutex<Option<(String, String)>> = Mutex::new(None);

/// The picks and the request as tier 2 reads them: each pick with what's
/// written about it (the album's tags, styles and review; the artist's tags
/// and bio), then their words.
async fn brief(app: &AppHandle, client: &LibraryClient, picks: &[DivePick], text: &str) -> String {
    let key = format!("{}|{}", serde_json::to_string(picks).unwrap_or_default(), text.trim());
    if let Some((k, b)) = BRIEF.lock().unwrap().as_ref() {
        if *k == key {
            return b.clone();
        }
    }
    let out = brief_fresh(app, client, picks, text).await;
    *BRIEF.lock().unwrap() = Some((key, out.clone()));
    out
}

async fn brief_fresh(app: &AppHandle, client: &LibraryClient, picks: &[DivePick], text: &str) -> String {
    let settings = WrappedSettings::load(app);
    let key = settings.lastfm_key.trim().to_string();
    let discogs = settings.discogs_token.trim().to_string();
    let mut out = String::new();
    if !picks.is_empty() {
        out.push_str("THEIR PICKS:\n");
    }
    for p in picks {
        match p.kind.as_str() {
            "artist" => {
                out.push_str(&format!("- The artist {}\n", p.title));
                let tags = app.state::<crate::tags::Tags>().lookup_quick(app, &p.title, &key).await.tags;
                if !tags.is_empty() {
                    out.push_str(&format!("  Tags: {}\n", tags.iter().take(8).map(|t| t.name.as_str()).collect::<Vec<_>>().join(", ")));
                }
                let bio = client.artist_bio(&p.handle).await.ok().flatten().unwrap_or_default();
                let bio = if bio.is_empty() {
                    let texts = app.state::<crate::sources::Sources>().artist(app, &p.title, &key, true).await;
                    if texts.lastfm.is_empty() {
                        texts.wikipedia
                    } else {
                        texts.lastfm
                    }
                } else {
                    bio
                };
                if !bio.is_empty() {
                    out.push_str(&format!("  About them: {}\n", clip(&bio, 500)));
                }
            }
            kind => {
                let (title, album) = if kind == "album" { (String::new(), p.title.clone()) } else { (p.title.clone(), p.album.clone()) };
                let album_handle = if kind == "album" { Some(p.handle.clone()) } else { p.album_handle.clone() };
                let a = crate::judge::album_brief(app, client, &key, &discogs, &p.artist, &album, None, album_handle.as_deref()).await;
                let year = client.album_card(album_handle.as_deref().unwrap_or("")).and_then(|c| c.year).map(|y| format!(", {y}")).unwrap_or_default();
                if kind == "album" {
                    out.push_str(&format!("- The album \"{album}\" by {}{year}\n", p.artist));
                } else {
                    out.push_str(&format!("- The song \"{title}\" by {}, from the album \"{album}\"{year}\n", p.artist));
                }
                if !a.tags.is_empty() {
                    out.push_str(&format!("  Album tags: {}\n", a.tags.iter().take(8).map(|t| t.name.as_str()).collect::<Vec<_>>().join(", ")));
                }
                if !a.styles.is_empty() {
                    out.push_str(&format!("  Styles: {}\n", a.styles.join(", ")));
                }
                let review = [&a.review, &a.lastfm, &a.wikipedia].into_iter().find(|t| !t.is_empty()).cloned().unwrap_or_default();
                if !review.is_empty() {
                    out.push_str(&format!("  About the album: {}\n", clip(&review, 600)));
                }
            }
        }
    }
    let text = text.trim();
    out.push_str(&format!(
        "\nWHAT THEY ASKED FOR: {}\n",
        if text.is_empty() { "nothing in words: music like their picks" } else { text }
    ));
    out
}

/// A Deep Dive made before (by its build time), when the talk is taken up
/// again about it.
fn made(app: &AppHandle, built_at: Option<i64>) -> Option<DiveList> {
    let at = built_at?;
    load(app).dives.into_iter().find(|d| d.built_at == at)
}

/// The Deep Dive the talk is about, as tier 2 reads it.
fn last_try(list: &DiveList) -> String {
    let mut out = format!("\nTHE LAST TRY, made for this request (\"{}\"); they've listened to it:\n", list.name);
    for (n, s) in list.songs.iter().enumerate() {
        let year = s.year.map(|y| format!(", {y}")).unwrap_or_default();
        let whence = if s.in_library { "in their library" } else { "new to them" };
        let why = if s.why.is_empty() { String::new() } else { format!(": {}", s.why) };
        let thumb = match s.liked {
            Some(true) => " [a hit]",
            Some(false) => " [a miss]",
            None => "",
        };
        out.push_str(&format!("{}. {} - {} ({}{year}) [{whence}]{thumb}{why}\n", n + 1, s.artist, s.title, s.album));
    }
    if !list.misses.is_empty() {
        out.push_str(&format!("Misses they swapped out of it: {}\n", list.misses.iter().map(|s| format!("{} - {} ({})", s.artist, s.title, s.album)).collect::<Vec<_>>().join("; ")));
    }
    let (hits, misses) = (list.songs.iter().filter(|s| s.liked == Some(true)).count(), list.songs.iter().filter(|s| s.liked == Some(false)).count() + list.misses.len());
    if hits + misses > 0 {
        out.push_str(&format!("(They marked {hits} of its songs as hits and {misses} as misses themselves; the rest they haven't marked.)\n"));
    }
    out
}

/// Tier 2 for Deep Dive: its service, with Deep Dive's own model when one
/// is set (Wrapped's Settings).
pub(crate) fn llm_or_err(app: &AppHandle) -> Result<Llm, String> {
    let settings = WrappedSettings::load(app);
    let mut llm = Llm::from_settings(&settings).ok_or_else(|| "Deep Dive needs tier 2, a language model (Wrapped's Settings).".to_string())?;
    if !settings.dive_model.trim().is_empty() {
        llm.model = settings.dive_model.trim().to_string();
    }
    llm.wait_secs = DIVE_WAIT_SECS;
    Ok(llm)
}

/// Library artists whose music can answer a request, named by tier 2
/// (`names`, in parts of LIBRARY_CHUNK, all at once online): their
/// indexes, best first, the parts taken in turns. For Library
/// Rediscover's Fine Tuning as well as Deep Dive.
pub(crate) async fn library_artists_for(llm: &Llm, brief: &str, names: &[String], want: usize, progress: &impl Fn(String)) -> Vec<usize> {
    library_artists_ranked(llm, brief, names, want, false, progress).await
}

/// `library_artists_for`; `by_sound`: the names are the ones tier 3 found
/// closest to the picks, closest first (soundmap.rs). Tier 2 gives each
/// artist it chooses a fit from 1 to 5, and the parts are merged by it: the
/// best fits of all go on, wherever in the alphabet they sit. (Before, the
/// parts took turns, so a part with nothing good got as many places as one
/// full of fits.)
pub(crate) async fn library_artists_ranked(llm: &Llm, brief: &str, names: &[String], want: usize, by_sound: bool, progress: &impl Fn(String)) -> Vec<usize> {
    let at_once = if llm.provider == "ollama" { 1 } else { 3 };
    let chunks: Vec<Vec<String>> = names.chunks(LIBRARY_CHUNK).map(|c| c.to_vec()).collect();
    let jobs: Vec<Job<Result<Vec<(usize, u8)>, String>>> = chunks
        .iter()
        .map(|part| {
            let (llm, brief, part) = (llm.clone(), brief.to_string(), part.clone());
            Box::pin(async move { crate::judge::dive_library_artists(&llm, &brief, &part, want, by_sound).await }) as Job<_>
        })
        .collect();
    let label = if by_sound { "Going through the artists that sound closest" } else { "Going through your library's artists" };
    let answers = run_all(at_once, jobs, &|done, total| progress(if total > 1 { format!("{label}... {done} of {total}") } else { format!("{label}...") })).await;
    // (index, fit, its place in its part's answer)
    let mut chosen: Vec<(usize, u8, usize)> = Vec::new();
    for (n, answer) in answers.into_iter().enumerate() {
        match answer {
            Some(Ok(list)) => chosen.extend(list.into_iter().enumerate().map(|(at, (i, fit))| (n * LIBRARY_CHUNK + i, fit, at))),
            Some(Err(e)) => note(format!("library part {} not read: {e}", n + 1)),
            None => note(format!("library part {} not read", n + 1)),
        }
    }
    merge_by_fit(chosen, want)
}

/// The parts' choices as one list: the best fits first, and among the same
/// fit the ones their part named earlier.
fn merge_by_fit(mut chosen: Vec<(usize, u8, usize)>, want: usize) -> Vec<usize> {
    chosen.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    let mut picked: Vec<usize> = Vec::new();
    for (i, _, _) in chosen {
        if picked.len() < want && !picked.contains(&i) {
            picked.push(i);
        }
    }
    picked
}

type Job<T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send>>;

/// Runs the jobs `limit` at a time; the results in the jobs' order (None
/// for one that panicked), `tick(done, total)` after each.
async fn run_all<T: Send + 'static>(limit: usize, jobs: Vec<Job<T>>, tick: &impl Fn(usize, usize)) -> Vec<Option<T>> {
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(limit.max(1)));
    let total = jobs.len();
    let mut set = tokio::task::JoinSet::new();
    for (i, job) in jobs.into_iter().enumerate() {
        let gate = gate.clone();
        set.spawn(async move {
            let _turn = gate.acquire_owned().await;
            (i, job.await)
        });
    }
    let mut out: Vec<Option<T>> = (0..total).map(|_| None).collect();
    let mut done = 0;
    while let Some(finished) = set.join_next().await {
        if let Ok((i, value)) = finished {
            out[i] = Some(value);
        }
        done += 1;
        tick(done, total);
    }
    out
}

/// "7:12"
fn length(seconds: Option<i32>) -> String {
    seconds.map(|s| format!("{}:{:02}", s / 60, s % 60)).unwrap_or_default()
}

/// Titles compared loosely (case, accents left as they are, spacing).
fn same_title(a: &str, b: &str) -> bool {
    let plain = |t: &str| t.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    plain(a) == plain(b)
}

/// Ollama started for the job when Wrapped runs it.
async fn ollama_for(app: &AppHandle, llm: &Llm) -> Result<Option<crate::ollama::Lease>, String> {
    if llm.provider != "ollama" {
        return Ok(None);
    }
    crate::ollama::lease(app).await.map(|(held, _)| Some(held))
}

/// The picks with handles that are this link's. A Deep Dive taken up again
/// ("Talk it over") carries the handles of the session it was made in,
/// which name nothing now, or something else: its albums and artists then
/// couldn't be heard by tier 3, and Roon's own review of a picked album
/// wasn't read. A pick whose handle no longer names it is found again by
/// its names (one search); one that isn't found stays as it is (what's
/// written about it by name still counts).
async fn refresh_picks(client: &LibraryClient, picks: Vec<DivePick>) -> Vec<DivePick> {
    let fold = crate::discover::fold;
    let mut out = Vec::with_capacity(picks.len());
    for mut p in picks {
        let valid = match p.kind.as_str() {
            "artist" => client.artist_card(&p.handle).is_some_and(|c| fold(&c.name) == fold(&p.title)),
            "album" => client.album_card(&p.handle).is_some_and(|c| fold(&c.title) == fold(&p.title)),
            // (a song: its album's handle is of the same session as its own)
            _ => p.album_handle.as_deref().is_some_and(|h| client.album_card(h).is_some_and(|c| fold(&c.title) == fold(&p.album))),
        };
        if !valid {
            let query = if p.kind == "artist" { p.title.clone() } else { format!("{} {}", p.artist, p.title) };
            let mut found = false;
            if let Ok(hits) = client.search(&query, 12).await {
                match p.kind.as_str() {
                    "artist" => {
                        if let Some(a) = hits.artists.iter().find(|a| fold(&a.name) == fold(&p.title)) {
                            p.handle = a.handle.clone();
                            p.artist_handle = Some(a.handle.clone());
                            found = true;
                        }
                    }
                    "album" => {
                        if let Some(a) = hits.albums.iter().find(|a| fold(&a.title) == fold(&p.title) && fold(&a.artist).contains(&fold(&p.artist))) {
                            p.handle = a.handle.clone();
                            p.album_handle = Some(a.handle.clone());
                            p.artist_handle = a.performer_handle.clone();
                            found = true;
                        }
                    }
                    _ => {
                        let artist = fold(&p.artist);
                        let mut fits: Vec<&roon_library::TrackHit> = hits.tracks.iter().filter(|t| same_title(&t.title, &p.title) && fold(&t.artist).contains(&artist)).collect();
                        fits.sort_by_key(|t| fold(&t.album) != fold(&p.album));
                        if let Some(t) = fits.first() {
                            p.handle = t.handle.clone();
                            p.album_handle = t.album_handle.clone();
                            p.artist_handle = None;
                            found = true;
                        }
                    }
                }
            }
            println!("[dive] the pick {} ({}) is from an earlier session: {}", p.title, p.kind, if found { "found again in Roon" } else { "not found again, so it goes by its name only" });
        }
        out.push(p);
    }
    out
}

/// Tier 2's next turn in the talk before building (`source`: where the
/// songs come from, "library", "new" or "both", chosen on the page;
/// `history`: the turns so far, oldest first; empty for its opening
/// question).
#[tauri::command]
pub async fn wrapped_dive_chat(app: AppHandle, picks: Vec<DivePick>, text: String, source: String, history: Vec<DiveTurn>, follows: Option<i64>, mode: Option<String>) -> Result<DiveReply, String> {
    let llm = llm_or_err(&app)?;
    let client = app.state::<Library>().client().ok_or("Not connected to the Roon Core's library yet.")?;
    let _ollama = ollama_for(&app, &llm).await?;
    let picks = refresh_picks(&client, picks.into_iter().take(PICKS_MAX).collect()).await;
    let mut brief = brief(&app, &client, &picks, &text).await;
    if let Some(list) = made(&app, follows) {
        brief.push_str(&last_try(&list));
    }
    // (a breakdown they read first isn't one of the questions asked: it goes
    // with what tier 2 knows)
    for t in history.iter().filter(|t| t.from == "breakdown" && !t.text.trim().is_empty()) {
        brief.push_str(&format!(
            "\nYOUR BREAKDOWN OF THEIR PICKS (they asked for it first and have read it; don't repeat it. Build on it: your first question should be about which of the things it names they want more of, or less of. A paragraph of it that starts with [!] is one they marked as mattering most to them: lean on those first, in what you ask and in what you choose, without dropping the rest. With none marked, all of it matters to them alike.):\n{}\n",
            t.text.trim()
        ));
    }
    let talk: Vec<(bool, String)> = history.into_iter().filter(|t| t.from != "breakdown" && !t.text.trim().is_empty()).map(|t| (t.from == "listener", t.text)).collect();
    crate::judge::dive_chat(&llm, &brief, &source, &talk, mode.as_deref().unwrap_or("deeper")).await
}

/// A Breakdown: what the picks are about, in words, before anything is
/// asked or made. `heard`: tier 3 listened to the picks for it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiveBreakdown {
    pub text: String,
    pub heard: bool,
}

/// Breakdown: tier 2 puts into words what one pick is about, or what
/// several share beyond their genre, from what's written about them and,
/// with tier 3, from what listening to them found. The page shows it as the
/// talk's first message; "wrapped-dive-breakdown" events say what it's on.
#[tauri::command]
pub async fn wrapped_dive_breakdown(app: AppHandle, picks: Vec<DivePick>, text: String) -> Result<DiveBreakdown, String> {
    let llm = llm_or_err(&app)?;
    let client = app.state::<Library>().client().ok_or("Not connected to the Roon Core's library yet.")?;
    let picks = refresh_picks(&client, picks.into_iter().take(PICKS_MAX).collect()).await;
    if picks.is_empty() {
        return Err("Pick a song, an album or an artist to break down.".into());
    }
    let progress = {
        let app = app.clone();
        move |text: String| {
            let _ = app.emit("wrapped-dive-breakdown", serde_json::json!({ "text": text }));
        }
    };
    progress("Reading up on your picks...".into());
    let brief = brief(&app, &client, &picks, &text).await;
    let heard = if crate::sound::Sound::ready(&app) { heard_picks(&app, &client, &picks, &progress).await } else { None };
    progress("Putting it into words...".into());
    let _ollama = ollama_for(&app, &llm).await?;
    let text = crate::judge::dive_breakdown(&llm, &brief, heard.as_deref(), picks.len()).await?;
    Ok(DiveBreakdown { text, heard: heard.is_some() })
}

/// The pick as a breakdown names it.
fn pick_label(p: &DivePick) -> String {
    match p.kind.as_str() {
        "artist" => format!("the artist {}", p.title),
        "album" => format!("the album \"{}\" by {}", p.title, p.artist),
        _ => format!("the song \"{}\" by {}", p.title, p.artist),
    }
}

/// What tier 3 hears in the picks, for a breakdown: each pick's strongest
/// styles (over its songs), how alike its own songs are when it has
/// several, and how close the picks sound to each other. None when nothing
/// could be heard.
async fn heard_picks(app: &AppHandle, client: &LibraryClient, picks: &[DivePick], progress: &(impl Fn(String) + Sync)) -> Option<String> {
    use crate::sound::{Print, Song, Sound};
    let sound = app.state::<Sound>();
    let lists = songs_of_picks(client, picks).await;
    let all: Vec<Song> = lists.iter().flatten().cloned().collect();
    if all.is_empty() {
        return None;
    }
    let tick = |done: usize, total: usize| {
        if total > 0 {
            progress(format!("Listening to your picks... {done} of {total}"));
        }
    };
    let prints = sound.prints(app, &all, &tick).await.ok()?;
    let names = sound.names(app).unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    let mut refs: Vec<(usize, Vec<f32>)> = Vec::new();
    let mut at = 0;
    for (i, (p, list)) in picks.iter().zip(&lists).enumerate() {
        let heard: Vec<&Print> = prints[at..at + list.len()].iter().flatten().collect();
        at += list.len();
        if heard.is_empty() {
            continue;
        }
        // (its styles: its songs' together)
        let mut styles = vec![0f32; heard[0].styles.len()];
        for h in &heard {
            for (m, v) in styles.iter_mut().zip(&h.styles) {
                *m += v / heard.len() as f32;
            }
        }
        let together = Print { artist: Vec::new(), styles, from: String::new(), measures: None };
        let files = heard.iter().filter(|h| crate::sound::own_file(&h.from)).count();
        let from = if files == heard.len() {
            "the whole files"
        } else if files == 0 {
            "30-second previews"
        } else {
            "some whole files, some 30-second previews"
        };
        let mut line = format!("- {}: sounds most like {} ({} song{} heard, from {from})", pick_label(p), together.top_styles(&names, 5).join(", "), heard.len(), if heard.len() == 1 { "" } else { "s" });
        if heard.len() > 1 {
            let mut sum = 0f32;
            let mut pairs = 0;
            for a in 0..heard.len() {
                for b in a + 1..heard.len() {
                    sum += heard[a].closeness(heard[b]);
                    pairs += 1;
                }
            }
            line.push_str(&format!("; its own songs to each other: closeness {:.2}", sum / pairs as f32));
        }
        lines.push(line);
        if let Some(v) = crate::sound::average(&heard) {
            refs.push((i, v));
        }
    }
    if lines.is_empty() {
        return None;
    }
    for a in 0..refs.len() {
        for b in a + 1..refs.len() {
            lines.push(format!("- {} and {}: closeness {:.2}", pick_label(&picks[refs[a].0]), pick_label(&picks[refs[b].0]), crate::sound::dot(&refs[a].1, &refs[b].1)));
        }
    }
    Some(lines.join("\n"))
}

/// What Smart Radio asks for, in place of a talk.
const SMART_RADIO: &str = "Smart Radio: nothing asked beyond their picks. Find the songs that sound as close as possible to the picks themselves: the same kind of sound (guitars, vocals, pace, production, mood), feel and era, the way a good radio station follows what's playing. Be strict: leave out songs that only share fans or a broad genre with the picks.";

#[tauri::command]
pub fn wrapped_dive_status(app: AppHandle) -> DiveStatus {
    status(&app)
}

fn status(app: &AppHandle) -> DiveStatus {
    let playlists = app.state::<Library>().client().and_then(|c| c.playlists().ok()).unwrap_or_default();
    let dives = load(app)
        .dives
        .into_iter()
        .map(|list| {
            let playlist = playlists.iter().find(|p| list.playlist_id.is_some() && p.playlist_id == list.playlist_id).cloned();
            DiveCard { list, playlist }
        })
        .collect();
    DiveStatus { dives, building: BUILDING.load(Ordering::SeqCst) }
}

/// Forgets a Deep Dive (by when it was built); Roon's playlist stays.
#[tauri::command]
pub fn wrapped_dive_forget(app: AppHandle, built_at: i64) -> DiveStatus {
    let mut store = load(&app);
    store.dives.retain(|d| d.built_at != built_at);
    save(&app, &store);
    status(&app)
}

/// Builds a Deep Dive (progress as "wrapped-dive" events: `{ text }`)
/// from the picks, the words and what the talk settled (`plan`: the
/// summary, `source` "library", "new" or "both", `count` songs, `perArtist`
/// songs by any one artist at most; `history`: the talk itself; `follows`:
/// the Deep Dive the talk was about, when it was taken up again).
#[tauri::command]
pub async fn wrapped_dive_build(app: AppHandle, picks: Vec<DivePick>, text: String, plan: DivePlan, history: Vec<DiveTurn>, follows: Option<i64>) -> Result<DiveStatus, String> {
    if BUILDING.swap(true, Ordering::SeqCst) {
        return Err("A Deep Dive is being made already.".into());
    }
    LOG.lock().unwrap().clear();
    let progress = {
        let app = app.clone();
        move |text: String| {
            let _ = app.emit("wrapped-dive", serde_json::json!({ "text": text }));
        }
    };
    let started = std::time::Instant::now();
    // (the Deep Dive is kept with the profile it was asked on, whichever
    // is picked while it's being made)
    let kept_at = store_path(&app);
    let before = made(&app, follows);
    let result = build(&app, picks, &text, &plan, &history, before.as_ref(), &progress).await;
    match &result {
        Ok(list) => note(format!("made \"{}\": {} songs in {} s", list.name, list.songs.len(), started.elapsed().as_secs())),
        Err(e) => note(format!("failed: {e}")),
    }
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::write(dir.join("dive-log.txt"), LOG.lock().unwrap().join("\n"));
    }
    BUILDING.store(false, Ordering::SeqCst);
    let list = result?;
    if let Some(path) = kept_at {
        let mut store = load_at(&app, &path);
        store.dives.insert(0, list);
        store.dives.truncate(KEPT);
        write_json(&path, &store);
    }
    Ok(status(&app))
}

/// An artist in the running, from the library or new to you.
struct Artist {
    name: String,
    handle: String,
    in_library: bool,
    /// New ones: why it's in the running (tier 2's reason, or the lead it
    /// came from) and the album tier 2 named for it.
    note: String,
    album_hint: String,
    /// Roon's best-known songs of the artist (the gate hears the first of
    /// them), their titles lower-cased, and whether they've been asked for.
    top: Vec<TopTrack>,
    popular: HashSet<String>,
    looked: bool,
    /// Its albums to choose from (`albums_to_choose`).
    albums: Vec<roon_library::ArtistAlbum>,
    /// How close its best-known songs sound to the picks, when the gate
    /// heard them.
    gate: Option<f32>,
}

impl Artist {
    fn new(name: String, handle: String, in_library: bool) -> Artist {
        Artist { name, handle, in_library, note: String::new(), album_hint: String::new(), top: Vec::new(), popular: HashSet::new(), looked: false, albums: Vec::new(), gate: None }
    }

    fn set_top(&mut self, top: Vec<TopTrack>) {
        self.popular = top.iter().take(10).map(|t| t.title.to_lowercase()).collect();
        self.top = top;
        self.looked = true;
    }
}

/// An album chosen for an artist, with its songs, what's written about it
/// and, with tier 3, what listening to each song found.
struct Album {
    artist: usize,
    album: roon_library::ArtistAlbum,
    songs: Vec<TopTrack>,
    about: crate::judge::AlbumBrief,
    /// By song (empty without tier 3; None for a song not heard).
    sound: Vec<Option<SongSound>>,
    /// What listening found in each song, as tier 2 reads it (`notes_for`).
    notes: Vec<String>,
}

/// What tier 3 heard in a song.
#[derive(Debug, Clone, Default)]
struct SongSound {
    /// How close it sounds to the picks (the average over the picks heard,
    /// and the last try's hits, when there are any).
    close: Option<f32>,
    /// Its three strongest styles ("Black Metal").
    styles: Vec<String>,
    /// With a last try that has hits and misses: how much more it sounds
    /// like the hits than like the misses (below 0: more like the misses).
    lean: Option<f32>,
    /// Its pace, bass, brightness and swing (audio.rs).
    measures: Option<crate::audio::Measures>,
}

impl Album {
    /// The album as tier 2 reads it when choosing its songs.
    fn block(&self, artist: &Artist) -> String {
        let a = &self.album;
        let year = a.year.map(|y| format!(" ({y})")).unwrap_or_default();
        let whence = if artist.in_library { "in their library" } else { "new to them" };
        let mut out = format!("{} - \"{}\"{year} [{whence}]\n", artist.name, a.title);
        if !artist.note.is_empty() {
            out.push_str(&format!("Why the artist was suggested: {}\n", artist.note));
        }
        if !self.about.tags.is_empty() {
            out.push_str(&format!("Tags: {}\n", self.about.tags.iter().take(8).map(|t| t.name.as_str()).collect::<Vec<_>>().join(", ")));
        }
        if !self.about.styles.is_empty() {
            out.push_str(&format!("Styles: {}\n", self.about.styles.join(", ")));
        }
        let about = [&self.about.review, &self.about.lastfm, &self.about.wikipedia].into_iter().find(|t| !t.is_empty()).cloned().unwrap_or_default();
        if !about.is_empty() {
            out.push_str(&format!("About it: {}\n", clip(&about, 1200)));
        }
        out.push_str("Songs:\n");
        for (n, t) in self.songs.iter().enumerate() {
            let popular = if artist.popular.contains(&t.title.to_lowercase()) { " popular" } else { "" };
            out.push_str(&format!("{}. {} ({}){popular}{}\n", n + 1, t.title, length(t.length_seconds), self.heard(n)));
        }
        out
    }

    /// What listening found in song `n`, for tier 2 ("; sound 0.90 (84%);
    /// styles Black Metal, Viking Metal"), or nothing.
    fn heard(&self, n: usize) -> &str {
        self.notes.get(n).map(|s| s.as_str()).unwrap_or("")
    }

    fn close(&self, n: usize) -> Option<f32> {
        self.sound.get(n).and_then(|s| s.as_ref()).and_then(|s| s.close)
    }
}

/// How the playlist should sit against the picks (the talk's `sound`).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Mode {
    /// The sound of the picks themselves: tier 3's closeness ranks.
    Close,
    /// The picks are where it starts: closeness counts along with tier 2's
    /// own order, and only what sounds nothing like them goes.
    Related,
    /// Something the picks don't sound like, or no picks: closeness to
    /// them isn't asked.
    Apart,
}

/// What tier 3 compares the songs against in a build.
struct Ear {
    /// Each pick's sound (its songs together); with a last try that has
    /// hits, their sound together too.
    refs: Vec<Vec<f32>>,
    /// The last try's hits and misses, each together (thumbs and swaps).
    hits: Option<Vec<f32>>,
    misses: Option<Vec<f32>>,
    /// The picks' own measures (their songs' averaged).
    measures: Option<crate::audio::Measures>,
}

impl Ear {
    /// There's something to compare against.
    fn guided(&self) -> bool {
        !self.refs.is_empty()
    }

    fn close(&self, artist: &[f32]) -> Option<f32> {
        (!self.refs.is_empty()).then(|| self.refs.iter().map(|r| crate::sound::dot(artist, r)).sum::<f32>() / self.refs.len() as f32)
    }

    fn sound(&self, p: &crate::sound::Print, names: &[String]) -> SongSound {
        let lean = match (&self.hits, &self.misses) {
            (Some(h), Some(m)) => Some(crate::sound::dot(&p.artist, h) - crate::sound::dot(&p.artist, m)),
            _ => None,
        };
        SongSound { close: self.close(&p.artist), styles: p.top_styles(names, 3), lean, measures: p.measures }
    }
}

/// The picks' songs, for tier 3 to hear: a song itself, an album's proper
/// songs (the first 12), an artist's five best-known.
async fn songs_of_picks(client: &LibraryClient, picks: &[DivePick]) -> Vec<Vec<crate::sound::Song>> {
    use crate::sound::Song;
    let mut pick_songs: Vec<Vec<Song>> = Vec::new();
    for p in picks {
        let list: Vec<Song> = match p.kind.as_str() {
            "song" => vec![Song { artist: p.artist.clone(), title: p.title.clone(), album: p.album.clone(), handle: Some(p.handle.clone()) }],
            "album" => match client.artist_album(&p.handle) {
                Some(album) => client
                    .album_songs(&album)
                    .await
                    .into_iter()
                    .take(12)
                    .map(|t| Song { artist: p.artist.clone(), title: t.title, album: p.title.clone(), handle: Some(t.handle) })
                    .collect(),
                None => Vec::new(),
            },
            _ => client
                .top_tracks(&p.handle)
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|t| !t.live)
                .take(5)
                .map(|t| Song { artist: p.title.clone(), title: t.title, album: t.album, handle: Some(t.handle) })
                .collect(),
        };
        pick_songs.push(list);
    }
    pick_songs
}

type Say<'a> = &'a (dyn Fn(String) + Sync);

/// Tier 3's ear for a build: the picks heard (a song itself, an album's
/// proper songs, an artist's five best-known), and, when a Deep Dive is
/// taken up again, the songs of the last try that were marked as hits and
/// as misses (their prints are kept from when it was made).
async fn ear_for(app: &AppHandle, client: &LibraryClient, picks: &[DivePick], before: Option<&DiveList>, how: crate::sound::Hearing, say: Say<'_>) -> Ear {
    use crate::sound::{Print, Song, Sound};
    let sound = app.state::<Sound>();
    let mut ear = Ear { refs: Vec::new(), hits: None, misses: None, measures: None };
    let pick_songs = songs_of_picks(client, picks).await;
    let all: Vec<Song> = pick_songs.iter().flatten().cloned().collect();
    if !all.is_empty() {
        say("Listening to your picks...".into());
        let tick = |done: usize, total: usize| {
            if total > 0 {
                say(format!("Listening to your picks... {done} of {total}"));
            }
        };
        match sound.prints_how(app, &all, how, &tick).await {
            Ok(prints) => {
                let mut at = 0;
                let mut measured: Vec<crate::audio::Measures> = Vec::new();
                for (p, list) in picks.iter().zip(&pick_songs) {
                    let heard: Vec<&Print> = prints[at..at + list.len()].iter().flatten().collect();
                    at += list.len();
                    measured.extend(heard.iter().filter_map(|h| h.measures));
                    match crate::sound::average(&heard) {
                        Some(v) => ear.refs.push(v),
                        None => note(format!("tier 3 couldn't hear the pick {} ({})", p.title, p.kind)),
                    }
                }
                if !measured.is_empty() {
                    let n = measured.len() as f32;
                    ear.measures = Some(crate::audio::Measures {
                        pace: measured.iter().map(|m| m.pace).sum::<f32>() / n,
                        bass: measured.iter().map(|m| m.bass).sum::<f32>() / n,
                        bright: measured.iter().map(|m| m.bright).sum::<f32>() / n,
                        swing: measured.iter().map(|m| m.swing).sum::<f32>() / n,
                    });
                }
            }
            Err(e) => note(format!("tier 3 didn't hear the picks: {e}")),
        }
    }
    if let Some(list) = before {
        let kept = |songs: Vec<&DiveSong>| -> Vec<Print> { songs.into_iter().filter_map(|s| sound.print_kept(app, &s.artist, &s.title)).collect() };
        let hits = kept(list.songs.iter().filter(|s| s.liked == Some(true)).collect());
        let misses = kept(list.songs.iter().filter(|s| s.liked == Some(false)).chain(list.misses.iter()).collect());
        ear.hits = crate::sound::average(&hits.iter().collect::<Vec<_>>());
        ear.misses = crate::sound::average(&misses.iter().collect::<Vec<_>>());
        // (the hits are the surest guide to what they want: they count
        // like a pick)
        if let Some(h) = &ear.hits {
            ear.refs.push(h.clone());
        }
        if !hits.is_empty() || !misses.is_empty() {
            note(format!("the last try's thumbs: {} hits and {} misses heard before", hits.len(), misses.len()));
        }
    }
    note(format!("tier 3 compares against {} of {} picks{}", ear.refs.len() - ear.hits.is_some() as usize, picks.len(), if ear.hits.is_some() { " and the last try's hits" } else { "" }));
    ear
}

/// Songs heard for a build (the kept ones at once): what tier 3 found in
/// each, in their order (None: not heard).
async fn hear(app: &AppHandle, ear: &Ear, songs: &[crate::sound::Song], how: crate::sound::Hearing, label: &str, say: Say<'_>) -> Vec<Option<SongSound>> {
    let sound = app.state::<crate::sound::Sound>();
    let tick = |done: usize, total: usize| {
        if total > 0 {
            say(format!("{label}... {done} of {total}"));
        }
    };
    match sound.prints_how(app, songs, how, &tick).await {
        Ok(prints) => {
            let names = sound.names(app).unwrap_or_default();
            prints.iter().map(|p| p.as_ref().map(|p| ear.sound(p, &names))).collect()
        }
        Err(e) => {
            note(format!("tier 3 didn't listen: {e}"));
            songs.iter().map(|_| None).collect()
        }
    }
}

/// Where `v` stands in a sorted list, from 1 (among the least) to 10
/// (among the most).
fn place(sorted: &[f32], v: f32) -> usize {
    if sorted.is_empty() {
        return 1;
    }
    1 + (sorted.partition_point(|x| *x < v) * 10 / sorted.len()).min(9)
}

/// What listening found in every song heard for a build, put for tier 2,
/// album by album, song by song: its closeness to the picks and the share
/// of the songs heard that it's closer than (inside one kind of music the
/// closeness numbers bunch up: seven in ten songs of a build were between
/// 0.80 and 0.93, so where a song stands among the others says more than
/// its number), its styles, whether it leans to the last try's hits or
/// misses (the nearest and furthest quarter), and with `measured` its pace,
/// bass, brightness and swing from 1 to 10 among the songs heard. Also the
/// picks' own measures on those scales, for the brief.
fn notes_for(sounds: &[&[Option<SongSound>]], ear: &Ear, measured: bool) -> (Vec<Vec<String>>, Option<String>) {
    let all = || sounds.iter().flat_map(|s| s.iter()).flatten();
    let sorted = |pick: &dyn Fn(&SongSound) -> Option<f32>| -> Vec<f32> {
        let mut list: Vec<f32> = all().filter_map(pick).collect();
        list.sort_by(|a, b| a.total_cmp(b));
        list
    };
    let closes = sorted(&|s| s.close);
    let leans = sorted(&|s| s.lean);
    let (low, high) = if leans.len() >= 8 { (leans[leans.len() / 4], leans[leans.len() * 3 / 4]) } else { (f32::MIN, f32::MAX) };
    let scales = if measured {
        Some([sorted(&|s| s.measures.map(|m| m.pace)), sorted(&|s| s.measures.map(|m| m.bass)), sorted(&|s| s.measures.map(|m| m.bright)), sorted(&|s| s.measures.map(|m| m.swing))])
    } else {
        None
    };
    let measures_of = |m: &crate::audio::Measures| -> Option<String> {
        let s = scales.as_ref().filter(|s| s[0].len() >= 5)?;
        Some(format!("pace {}, bass {}, bright {}, swing {}", place(&s[0], m.pace), place(&s[1], m.bass), place(&s[2], m.bright), place(&s[3], m.swing)))
    };
    let notes = sounds
        .iter()
        .map(|album| {
            album
                .iter()
                .map(|s| {
                    let Some(s) = s else { return String::new() };
                    let mut out = String::new();
                    if let Some(close) = s.close {
                        let share = closes.partition_point(|x| *x < close) * 100 / closes.len().max(1);
                        out.push_str(&format!("; sound {close:.2} ({share}%)"));
                    }
                    if !s.styles.is_empty() {
                        out.push_str(&format!("; styles {}", s.styles.join(", ")));
                    }
                    match s.lean {
                        Some(lean) if lean >= high => out.push_str("; nearer the hits"),
                        Some(lean) if lean <= low => out.push_str("; nearer the misses"),
                        _ => {}
                    }
                    if let Some(m) = s.measures.as_ref().and_then(&measures_of) {
                        out.push_str(&format!("; {m}"));
                    }
                    out
                })
                .collect()
        })
        .collect();
    (notes, ear.measures.as_ref().and_then(&measures_of))
}

/// A new artist put forward: by tier 2 (its place in tier 2's order, 0 the
/// best, to 1), or a lead it didn't name itself.
struct Put {
    artist: String,
    album: String,
    why: String,
    rank: Option<f32>,
}

/// A build as it goes: what's settled at its start, and the artists, the
/// albums chosen of theirs and the candidate songs so far. `take_on` works
/// through more artists, so a list that comes out short can be topped up.
struct Run<'a> {
    app: &'a AppHandle,
    client: LibraryClient,
    llm: Llm,
    brief: String,
    key: String,
    discogs: String,
    /// The picks' Roon genres, and the genres asked for so far.
    like: HashSet<String>,
    genre_cache: std::collections::HashMap<String, Vec<String>>,
    /// Songs that stay out: the picked ones, and the last try's.
    picked_songs: Vec<(String, String, String)>,
    ear: Option<Ear>,
    how: crate::sound::Hearing,
    mode: Mode,
    count: usize,
    per_artist: usize,
    songs_each: usize,
    at_once: usize,
    /// The library by sound (soundmap.rs), when it's used.
    near: Option<crate::soundmap::Near>,
    artists: Vec<Artist>,
    albums: Vec<Album>,
    /// (album, song, why)
    cands: Vec<(usize, usize, String)>,
    /// The picks' own measures among the songs heard, for the choosers.
    picks_measured: Option<String>,
    say: Say<'a>,
}

impl Run<'_> {
    /// The brief as the song choosers read it.
    fn brief_now(&self) -> String {
        match &self.picks_measured {
            Some(m) => format!("{}THEIR PICKS MEASURED (1 to 10 among the songs heard for this playlist): {m}\n", self.brief),
            None => self.brief.clone(),
        }
    }

    /// Works through the artists from `first` on: their albums, tier 2's
    /// choice of them (and tier 3's, between two), the songs on those, what's
    /// written about each album and how each song sounds, then tier 2's
    /// choice of songs on each. How many candidate songs that added.
    async fn take_on(&mut self, first: usize) -> usize {
        let say = self.say;
        let before = self.cands.len();
        // 2. Their albums: each artist's albums (the library's for a library
        // artist) and best-known songs, then tier 2 chooses the albums
        let jobs: Vec<Job<(Vec<roon_library::ArtistAlbum>, Option<Vec<TopTrack>>)>> = self.artists[first..]
            .iter()
            .map(|a| {
                // (the gate has looked up some of these already)
                let (client, handle, in_library, looked, have) = (self.client.clone(), a.handle.clone(), a.in_library, a.looked, a.albums.clone());
                Box::pin(async move {
                    let albums = if have.is_empty() { client.albums_to_choose(&handle, in_library).await } else { have };
                    let top = if looked { None } else { Some(client.top_tracks(&handle).await.unwrap_or_default()) };
                    (albums, top)
                }) as Job<_>
            })
            .collect();
        let looked = run_all(6, jobs, &|done, total| say(format!("Looking through the artists' albums... {done} of {total}"))).await;
        for (a, found) in self.artists[first..].iter_mut().zip(looked) {
            if let Some((albums, top)) = found {
                a.albums = albums.into_iter().take(ALBUMS_LISTED).collect();
                if let Some(top) = top {
                    a.set_top(top);
                }
            }
        }
        for a in self.artists[first..].iter().filter(|a| a.albums.is_empty()) {
            note(format!("left out {}: no albums of theirs in Roon{}", a.name, if a.in_library { " in your library" } else { "" }));
        }
        // (a new artist the gate didn't hear, whose albums don't include the
        // one tier 2 named and whose Roon genres share nothing with the
        // picks', is someone else by that name: a hip hop "Mgla" for the
        // black metal Mgła)
        for i in first..self.artists.len() {
            let a = &self.artists[i];
            if a.in_library || a.gate.is_some() || a.album_hint.is_empty() || a.albums.is_empty() || self.like.is_empty() || named(a) {
                continue;
            }
            // (no genres in Roon at all: no telling, so it stays; Cult of
            // Fire's Indian-script album title isn't Roon's English one)
            let handle = a.handle.clone();
            let genres = crate::discover::genres_of(&self.client, &mut self.genre_cache, &handle).await;
            if genres.is_empty() || genres.iter().any(|g| self.like.contains(g)) {
                continue;
            }
            let a = &mut self.artists[i];
            note(format!(
                "left out {}: not the one tier 2 meant (no {} among its albums: {}; its genres: {})",
                a.name,
                a.album_hint,
                a.albums.iter().take(4).map(|al| al.title.as_str()).collect::<Vec<_>>().join(", "),
                genres.join(", ")
            ));
            a.albums.clear();
        }
        // (one album only: it goes on as it is, unless it's a new artist's
        // and not the album tier 2 named. Then tier 2 looks at it like the
        // rest, and can say it's another act by that name: before, a
        // namesake with a single album was never checked)
        let mut picked_albums: Vec<(usize, usize)> = Vec::new();
        let mut to_choose: Vec<usize> = Vec::new();
        for i in first..self.artists.len() {
            let a = &self.artists[i];
            match a.albums.len() {
                0 => {}
                1 if a.in_library || a.album_hint.is_empty() || named(a) || a.gate.is_some() => picked_albums.push((i, 0)),
                _ => to_choose.push(i),
            }
        }
        let batches: Vec<Vec<usize>> = to_choose.chunks(ARTISTS_PER_CALL).map(|c| c.to_vec()).collect();
        let jobs: Vec<Job<Result<Vec<(usize, Vec<usize>)>, String>>> = batches
            .iter()
            .map(|batch| {
                let entries: Vec<crate::judge::DiveArtistAlbums> = batch
                    .iter()
                    .map(|i| {
                        let a = &self.artists[*i];
                        let note = if a.in_library {
                            String::new()
                        } else if a.album_hint.is_empty() {
                            a.note.clone()
                        } else {
                            format!("suggested for {}: {}", a.album_hint, a.note)
                        };
                        crate::judge::DiveArtistAlbums {
                            artist: a.name.clone(),
                            note,
                            albums: a
                                .albums
                                .iter()
                                .map(|al| {
                                    let year = al.year.map(|y| format!(" ({y})")).unwrap_or_default();
                                    // (how close the album sounds, where the library's map has it)
                                    let sounds = self.near.as_ref().and_then(|n| n.albums.get(&(crate::discover::fold(&a.name), crate::discover::fold(&al.title)))).map(|c| format!("; sounds {c:.2}")).unwrap_or_default();
                                    format!("{}{year}{sounds}", al.title)
                                })
                                .collect(),
                        }
                    })
                    .collect();
                let (llm, brief) = (self.llm.clone(), self.brief.clone());
                Box::pin(async move { crate::judge::dive_albums(&llm, &brief, &entries, ALBUMS_EACH).await }) as Job<_>
            })
            .collect();
        let answers = run_all(self.at_once, jobs, &|done, total| say(format!("Choosing their albums... {done} of {total}"))).await;
        for (batch, answer) in batches.iter().zip(answers) {
            match answer {
                Some(Ok(list)) => {
                    for (n, albums) in list {
                        picked_albums.extend(albums.into_iter().map(|m| (batch[n], m)));
                    }
                    // (an artist left out: none of its albums fits)
                }
                other => {
                    note(format!("albums not chosen for {} artists ({}); their likeliest album goes on", batch.len(), match other {
                        Some(Err(e)) => e,
                        _ => "no answer".into(),
                    }));
                    for &i in batch {
                        let a = &self.artists[i];
                        let hinted = a.albums.iter().position(|al| !a.album_hint.is_empty() && same_title(&al.title, &a.album_hint));
                        let best = hinted.unwrap_or_else(|| {
                            let mut order: Vec<usize> = (0..a.albums.len()).collect();
                            order.sort_by(|x, y| a.albums[*y].popularity.unwrap_or(0.0).total_cmp(&a.albums[*x].popularity.unwrap_or(0.0)));
                            order[0]
                        });
                        picked_albums.push((i, best));
                    }
                }
            }
        }
        for i in first..self.artists.len() {
            let a = &self.artists[i];
            if !a.albums.is_empty() && !picked_albums.iter().any(|(x, _)| *x == i) {
                note(format!("left out {}: none of its albums fits", a.name));
            }
        }
        if picked_albums.is_empty() {
            return 0;
        }

        // 3. The songs: each chosen album's songs
        let jobs: Vec<Job<Vec<TopTrack>>> = picked_albums
            .iter()
            .map(|&(i, m)| {
                let client = self.client.clone();
                let (album, in_library) = (self.artists[i].albums[m].clone(), self.artists[i].in_library);
                Box::pin(async move {
                    let mut songs = client.album_songs(&album).await;
                    if in_library && songs.iter().any(|t| t.in_library) {
                        songs.retain(|t| t.in_library);
                    }
                    songs
                }) as Job<_>
            })
            .collect();
        let listed = run_all(6, jobs, &|done, total| say(format!("Listing the albums' songs... {done} of {total}"))).await;
        let mut found: Vec<(usize, roon_library::ArtistAlbum, Vec<TopTrack>)> = Vec::new();
        for (&(i, m), songs) in picked_albums.iter().zip(listed) {
            let Some(mut songs) = songs else { continue };
            let album = self.artists[i].albums[m].clone();
            let fold = crate::discover::fold;
            let artist = fold(&self.artists[i].name);
            songs.retain(|t| !self.picked_songs.iter().any(|(a, album_title, title)| same_title(title, &t.title) && (artist == *a || t.album.to_lowercase() == *album_title)));
            songs.truncate(SONGS_LISTED);
            if songs.is_empty() {
                note(format!("left out {} - {}: Roon has no songs of it", self.artists[i].name, album.title));
                continue;
            }
            found.push((i, album, songs));
        }
        let song_of = |artists: &[Artist], i: usize, album: &roon_library::ArtistAlbum, t: &TopTrack| crate::sound::Song {
            artist: artists[i].name.clone(),
            title: t.title.clone(),
            album: album.title.clone(),
            // (an album in your library may be on disk: its files are heard)
            handle: album.in_library.then(|| t.handle.clone()),
        };
        // Tier 3, between an artist's two albums: two songs of each are
        // heard, and the album that sounds closer goes on (with one song
        // an artist wanted, one album is enough to find it on). Tier 2
        // chose them from memory, by title and year; this is by ear.
        if let Some(ear) = self.ear.as_ref().filter(|e| e.guided() && self.mode != Mode::Apart && self.per_artist == 1) {
            let mut samples: Vec<crate::sound::Song> = Vec::new();
            let mut spans: Vec<(usize, usize, usize)> = Vec::new();
            for (n, (i, album, songs)) in found.iter().enumerate() {
                if found.iter().filter(|(j, _, _)| j == i).count() < 2 {
                    continue;
                }
                let from = samples.len();
                samples.extend(crate::soundmap::chosen(songs.len()).into_iter().map(|at| song_of(&self.artists, *i, album, &songs[at])));
                spans.push((n, from, samples.len()));
            }
            if !samples.is_empty() {
                let heard = hear(self.app, ear, &samples, self.how, "Hearing two songs of each album", say).await;
                let score = |n: usize| -> Option<f32> {
                    let (_, from, to) = spans.iter().find(|(x, _, _)| *x == n)?;
                    let closes: Vec<f32> = heard[*from..*to].iter().flatten().filter_map(|s| s.close).collect();
                    (!closes.is_empty()).then(|| closes.iter().sum::<f32>() / closes.len() as f32)
                };
                let mut drop: HashSet<usize> = HashSet::new();
                let artists: HashSet<usize> = spans.iter().map(|(n, _, _)| found[*n].0).collect();
                for i in artists {
                    let scored: Vec<(usize, f32)> = (0..found.len()).filter(|n| found[*n].0 == i).filter_map(|n| score(n).map(|s| (n, s))).collect();
                    // (both heard: the closer one stays)
                    if scored.len() < 2 || scored.len() < found.iter().filter(|(j, _, _)| *j == i).count() {
                        continue;
                    }
                    let best = scored.iter().copied().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
                    for (n, s) in scored.iter().filter(|(n, _)| *n != best.0) {
                        note(format!("by ear, of {}: \"{}\" ({:.2}) over \"{}\" ({s:.2})", self.artists[i].name, found[best.0].1.title, best.1, found[*n].1.title));
                        drop.insert(*n);
                    }
                }
                let mut n = 0;
                found.retain(|_| {
                    n += 1;
                    !drop.contains(&(n - 1))
                });
            }
        }
        let from = self.albums.len();
        for (i, album, songs) in found {
            note(format!("album of {}: {}", self.artists[i].name, album.title));
            self.albums.push(Album { artist: i, album, songs, about: Default::default(), sound: Vec::new(), notes: Vec::new() });
        }
        // What's written about each album (Roon's review, Last.fm,
        // Wikipedia, Discogs) and, with tier 3, how each song sounds, side
        // by side
        let jobs: Vec<Job<crate::judge::AlbumBrief>> = self.albums[from..]
            .iter()
            .map(|al| {
                let (app, client, key, discogs) = (self.app.clone(), self.client.clone(), self.key.clone(), self.discogs.clone());
                let (name, album) = (self.artists[al.artist].name.clone(), al.album.clone());
                Box::pin(async move { crate::judge::album_brief(&app, &client, &key, &discogs, &name, &album.title, album.year, Some(&album.handle)).await }) as Job<_>
            })
            .collect();
        // Which songs of each album are heard: all of a library album
        // (your files, kept from then on), and ALBUM_HEARD of an album new
        // to you: the ones heard before, the two the albums were compared
        // by, its best-known ones, then others spread over it
        let to_hear: Vec<Vec<usize>> = self.albums[from..]
            .iter()
            .map(|al| {
                let n = al.songs.len();
                if al.album.in_library || n <= ALBUM_HEARD || self.ear.is_none() {
                    return (0..n).collect();
                }
                let artist = &self.artists[al.artist];
                let sound = self.app.state::<crate::sound::Sound>();
                let mut idx: Vec<usize> = (0..n).filter(|i| sound.print_kept(self.app, &artist.name, &al.songs[*i].title).is_some()).collect();
                let spread = (0..ALBUM_HEARD).map(|k| (k * n / ALBUM_HEARD + n / (2 * ALBUM_HEARD)).min(n - 1));
                let popular = (0..n).filter(|i| artist.popular.contains(&al.songs[*i].title.to_lowercase()));
                for i in crate::soundmap::chosen(n).into_iter().chain(popular).chain(spread).chain(0..n) {
                    if idx.len() >= ALBUM_HEARD {
                        break;
                    }
                    if !idx.contains(&i) {
                        idx.push(i);
                    }
                }
                idx.sort_unstable();
                idx
            })
            .collect();
        let songs: Vec<crate::sound::Song> = self.albums[from..].iter().zip(&to_hear).flat_map(|(al, idx)| idx.iter().map(|i| song_of(&self.artists, al.artist, &al.album, &al.songs[*i]))).collect();
        let hearing = self.ear.is_some();
        // (while tier 3 listens, its progress is the one shown)
        let reading_tick = |done: usize, total: usize| {
            if !hearing {
                say(format!("Reading the albums... {done} of {total}"));
            }
        };
        let started = std::time::Instant::now();
        let (abouts, sounds) = tokio::join!(run_all(4, jobs, &reading_tick), async {
            match &self.ear {
                Some(ear) => Some(hear(self.app, ear, &songs, self.how, "Listening to the songs", say).await),
                None => None,
            }
        });
        for (album, about) in self.albums[from..].iter_mut().zip(abouts) {
            album.about = about.unwrap_or_default();
        }
        if let Some(sounds) = sounds {
            let heard = sounds.iter().flatten().count();
            let mut at = 0;
            for (album, idx) in self.albums[from..].iter_mut().zip(&to_hear) {
                album.sound = vec![None; album.songs.len()];
                for (k, i) in idx.iter().enumerate() {
                    album.sound[*i] = sounds[at + k].clone();
                }
                at += idx.len();
            }
            // (the log: each album's songs, closest first)
            for album in &self.albums[from..] {
                let mut order: Vec<(f32, &str)> = album.songs.iter().enumerate().filter_map(|(n, t)| Some((album.close(n)?, t.title.as_str()))).collect();
                order.sort_by(|a, b| b.0.total_cmp(&a.0));
                if !order.is_empty() {
                    note(format!("sound of {} - {}: {}", self.artists[album.artist].name, album.album.title, order.iter().map(|(c, t)| format!("{t} {c:.2}")).collect::<Vec<_>>().join(", ")));
                }
            }
            note(format!("tier 3 heard {heard} of {} songs in {} s", songs.len(), started.elapsed().as_secs()));
            // (every song's standing among all heard so far, the earlier
            // albums' too)
            if let Some(ear) = &self.ear {
                let all: Vec<&[Option<SongSound>]> = self.albums.iter().map(|a| a.sound.as_slice()).collect();
                let (notes, picks) = notes_for(&all, ear, self.how.measures);
                for (album, notes) in self.albums.iter_mut().zip(notes) {
                    album.notes = notes;
                }
                self.picks_measured = picks;
            }
        }
        // Tier 2 chooses the songs on each album
        let all: Vec<usize> = (from..self.albums.len()).collect();
        let batches: Vec<Vec<usize>> = all.chunks(ALBUMS_PER_CALL).map(|c| c.to_vec()).collect();
        let brief = self.brief_now();
        let jobs: Vec<Job<Result<Vec<(usize, usize, String)>, String>>> = batches
            .iter()
            .map(|batch| {
                let blocks: Vec<String> = batch.iter().map(|b| self.albums[*b].block(&self.artists[self.albums[*b].artist])).collect();
                let counts: Vec<usize> = batch.iter().map(|b| self.albums[*b].songs.len()).collect();
                let (llm, brief, each) = (self.llm.clone(), brief.clone(), self.songs_each);
                Box::pin(async move { crate::judge::dive_album_songs(&llm, &brief, &blocks, &counts, each).await }) as Job<_>
            })
            .collect();
        let answers = run_all(self.at_once, jobs, &|done, total| say(format!("Choosing songs on the albums... {done} of {total}"))).await;
        for (batch, answer) in batches.iter().zip(answers) {
            match answer {
                Some(Ok(list)) => self.cands.extend(list.into_iter().map(|(n, m, why)| (batch[n], m, why))),
                other => {
                    note(format!("songs not chosen on {} albums ({}); their best-known songs go on", batch.len(), match other {
                        Some(Err(e)) => e,
                        _ => "no answer".into(),
                    }));
                    for &b in batch {
                        let album = &self.albums[b];
                        let artist = &self.artists[album.artist];
                        let mut order: Vec<usize> = (0..album.songs.len()).collect();
                        order.sort_by_key(|n| !artist.popular.contains(&album.songs[*n].title.to_lowercase()));
                        self.cands.extend(order.into_iter().take(self.songs_each).map(|n| (b, n, String::new())));
                    }
                }
            }
        }
        for b in from..self.albums.len() {
            let album = &self.albums[b];
            let chosen: Vec<String> = self.cands.iter().filter(|(x, _, _)| *x == b).map(|(_, m, why)| format!("{} ({why})", album.songs[*m].title)).collect();
            note(format!("songs on {} - {}: {}", self.artists[album.artist].name, album.album.title, if chosen.is_empty() { "none fit".to_string() } else { chosen.join("; ") }));
        }
        self.cands.len() - before
    }

    /// 4. The playlist: tier 2 chooses among all the candidates and puts
    /// them in order. Its title, and the songs as (album, song, why).
    async fn choose(&self) -> Result<(String, Vec<(usize, usize, String)>), String> {
        let say = self.say;
        let close = |c: &(usize, usize, String)| self.albums[c.0].close(c.1);
        // (the closest first when the picks' own sound is wanted, so the
        // chooser meets them in that order; a song not heard after them)
        let mut order: Vec<usize> = (0..self.cands.len()).collect();
        if self.mode == Mode::Close {
            order.sort_by(|a, b| close(&self.cands[*b]).unwrap_or(-1.0).total_cmp(&close(&self.cands[*a]).unwrap_or(-1.0)));
        }
        let lines: Vec<String> = order
            .iter()
            .map(|c| {
                let (b, m, why) = &self.cands[*c];
                let album = &self.albums[*b];
                let artist = &self.artists[album.artist];
                let t = &album.songs[*m];
                let year = t.year.map(|y| format!(", {y}")).unwrap_or_default();
                let whence = if artist.in_library { "in their library" } else { "new to them" };
                let why = if why.is_empty() { String::new() } else { format!(": {why}") };
                format!("{} - {} ({}{year}, {}) [{whence}]{why}{}", artist.name, t.title, t.album, length(t.length_seconds), album.heard(*m))
            })
            .collect();
        note(format!("{} candidate songs from {} albums of {} artists", lines.len(), self.albums.len(), self.artists.len()));
        if lines.is_empty() {
            return Err("Tier 2 found no songs on those albums that fit. Try other words, or another Where from.".into());
        }
        let brief = self.brief_now();
        // (many candidates: each part narrowed down first, then the final pick)
        let mut pool: Vec<usize> = (0..lines.len()).collect();
        if pool.len() > CHOOSE_AT_ONCE {
            let parts: Vec<Vec<usize>> = pool.chunks(CHOOSE_AT_ONCE).map(|c| c.to_vec()).collect();
            let jobs: Vec<Job<Result<(String, Vec<(usize, String)>), String>>> = parts
                .iter()
                .map(|part| {
                    let part_lines: Vec<String> = part.iter().map(|i| lines[*i].clone()).collect();
                    let (llm, brief, want, per_artist) = (self.llm.clone(), brief.clone(), self.count.min(part.len()), self.per_artist);
                    Box::pin(async move { crate::judge::dive_choose(&llm, &brief, &part_lines, want, per_artist).await }) as Job<_>
                })
                .collect();
            let answers = run_all(self.at_once, jobs, &|done, total| say(format!("Choosing the songs... part {done} of {total}"))).await;
            let mut kept: Vec<usize> = Vec::new();
            for (n, (part, answer)) in parts.iter().zip(answers).enumerate() {
                match answer {
                    Some(Ok((_, chosen))) => kept.extend(chosen.into_iter().map(|(i, _)| part[i])),
                    _ => {
                        note(format!("part {} not narrowed down; all of it goes on", n + 1));
                        kept.extend(part.iter().copied());
                    }
                }
            }
            pool = kept;
        }
        say("Choosing the songs and their order...".into());
        let pool_lines: Vec<String> = pool.iter().map(|i| lines[*i].clone()).collect();
        let (title, chosen) = crate::judge::dive_choose(&self.llm, &brief, &pool_lines, self.count, self.per_artist).await?;
        // (the limits kept, whatever the answer)
        let mut per: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
        let mut songs: Vec<(usize, usize, String)> = Vec::new();
        for (i, why) in chosen {
            let (b, m, _) = &self.cands[order[pool[i]]];
            let n = per.entry(self.albums[*b].artist).or_default();
            if *n >= self.per_artist || songs.len() >= self.count {
                continue;
            }
            *n += 1;
            songs.push((*b, *m, why));
        }
        // (songs this profile has banned stay off the Deep Dive)
        let picked: Vec<String> = songs.iter().map(|(b, m, _)| self.albums[*b].songs[*m].handle.clone()).collect();
        let banned = self.client.banned_among(&picked, None);
        if !banned.is_empty() {
            note(format!("{} banned songs left out", banned.len()));
            songs.retain(|(b, m, _)| !banned.contains(&self.albums[*b].songs[*m].handle));
        }
        Ok((title, songs))
    }

    fn song(&self, b: usize, m: usize, why: &str) -> DiveSong {
        let t = &self.albums[b].songs[m];
        let artist = &self.artists[self.albums[b].artist];
        DiveSong { title: t.title.clone(), artist: artist.name.clone(), album: t.album.clone(), year: t.year, why: why.to_string(), in_library: artist.in_library, sound: self.albums[b].close(m), liked: None }
    }
}

/// The album tier 2 named for a new artist is among its albums in Roon.
fn named(a: &Artist) -> bool {
    let fold = crate::discover::fold;
    let hint = fold(&a.album_hint);
    !hint.is_empty()
        && a.albums.iter().any(|al| {
            let t = fold(&al.title);
            !t.is_empty() && (t == hint || t.contains(&hint) || hint.contains(&t))
        })
}

/// The lists taken in turns: the first of each, then the second of each.
fn in_turns<T>(lists: Vec<Vec<T>>) -> Vec<T> {
    let mut lists: Vec<std::vec::IntoIter<T>> = lists.into_iter().map(|l| l.into_iter()).collect();
    let mut out = Vec::new();
    loop {
        let before = out.len();
        for list in lists.iter_mut() {
            out.extend(list.next());
        }
        if out.len() == before {
            return out;
        }
    }
}

async fn build(app: &AppHandle, picks: Vec<DivePick>, text: &str, plan: &DivePlan, history: &[DiveTurn], before: Option<&DiveList>, progress: &(impl Fn(String) + Sync)) -> Result<DiveList, String> {
    let say: Say = progress;
    // (the handles found here are saved as a playlist at the end: no
    // planned reconnect of the link meanwhile)
    let _hold = crate::library::hold_link();
    let llm = llm_or_err(app)?;
    let client = app.state::<Library>().client().ok_or("Not connected to the Roon Core's library yet.")?;
    let picks = refresh_picks(&client, picks.into_iter().take(PICKS_MAX).collect()).await;
    if picks.is_empty() && (plan.smart || text.trim().is_empty()) {
        return Err(if plan.smart { "Pick a song, album or artist for Smart Radio first." } else { "Pick something, or say what the playlist should be." }.into());
    }
    let count = if plan.count == 0 { 30 } else { plan.count.clamp(10, 60) };
    let per_artist = plan.per_artist.clamp(1, 3);
    let source = plan.source.as_str();
    let (from_library, from_new) = match source {
        "library" => (true, false),
        "new" => (false, true),
        _ => (true, true),
    };
    // (how it should sit against the picks: Smart Radio is their sound;
    // with nothing picked there's nothing to be close to)
    let mode = if picks.is_empty() {
        Mode::Apart
    } else if plan.smart {
        Mode::Close
    } else {
        match plan.sound.as_str() {
            "close" => Mode::Close,
            "apart" => Mode::Apart,
            _ => Mode::Related,
        }
    };
    say("Starting...".into());
    let _ollama = ollama_for(app, &llm).await?;
    // (Ollama answers one at a time; the online services several)
    let at_once = if llm.provider == "ollama" { 1 } else { 3 };
    note(format!("Deep Dive ({} {}): {} ({}), picks: {}", llm.provider, llm.model, text.trim(), source, picks.iter().map(|p| format!("{} {} by {}", p.kind, p.title, p.artist)).collect::<Vec<_>>().join("; ")));
    say("Reading up on your picks...".into());
    let mut brief = brief(app, &client, &picks, text).await;
    // (what the talk settled, and the talk itself in their words; Smart
    // Radio's own words instead)
    if plan.smart {
        brief.push_str(&format!("WHAT THEY WANT: {SMART_RADIO}\n"));
        note("Smart Radio".to_string());
    } else if !plan.summary.trim().is_empty() {
        brief.push_str(&format!("WHAT YOU SETTLED WITH THEM: {}\n", plan.summary.trim()));
        note(format!("settled: {}", plan.summary.trim()));
    }
    let said: Vec<String> = history
        .iter()
        .filter(|t| !t.text.trim().is_empty())
        .map(|t| match t.from.as_str() {
            "breakdown" => format!("Your breakdown of their picks, which they read first. A paragraph of it that starts with [!] is one they marked as mattering most to them: lean on those first, in what you ask and in what you choose, without dropping the rest. With none marked, all of it matters to them alike. {}", clip(&t.text, 6000)),
            "listener" => format!("Listener: {}", clip(&t.text, 400)),
            _ => format!("You: {}", clip(&t.text, 400)),
        })
        .collect();
    if !said.is_empty() {
        brief.push_str(&format!("THE TALK:\n{}\n", said.join("\n")));
        for line in &said {
            note(format!("    {line}"));
        }
    }
    brief.push_str(&format!(
        "WHERE FROM: {}\n",
        match (from_library, from_new) {
            (true, false) => "their own library",
            (false, true) => "music new to them",
            _ => "a mix of their own library and music new to them",
        }
    ));
    // (a Deep Dive taken up again: the last one, with what they said of it
    // in the talk and their thumbs on its songs; its songs don't come back)
    if let Some(list) = before {
        brief.push_str(&last_try(list));
        brief.push_str("Their verdict on the last try is in the talk and in the marks on its songs: the songs that hit the mark are the surest guide to what they want, the misses show what to stay away from.\n");
        note(format!("follows \"{}\" ({} songs)", list.name, list.songs.len()));
    }
    let settings = WrappedSettings::load(app);
    let key = settings.lastfm_key.trim().to_string();
    let discogs = settings.discogs_token.trim().to_string();
    let fold = crate::discover::fold;
    // The picks' artists (as the new artists' "not these", and their Roon
    // genres for telling a name's right artist in Roon); the picked songs
    // themselves stay out, and so do the last try's
    let pick_artists: Vec<String> = picks.iter().map(|p| if p.kind == "artist" { p.title.clone() } else { p.artist.clone() }).filter(|a| !a.is_empty()).collect();
    let mut picked_songs: Vec<(String, String, String)> = picks.iter().filter(|p| p.kind == "song").map(|p| (fold(&p.artist), p.album.to_lowercase(), p.title.clone())).collect();
    if let Some(list) = before {
        picked_songs.extend(list.songs.iter().chain(&list.misses).map(|s| (fold(&s.artist), s.album.to_lowercase(), s.title.clone())));
    }
    let mut genre_cache = std::collections::HashMap::new();
    let mut like: HashSet<String> = HashSet::new();
    let mut looked: HashSet<String> = HashSet::new();
    for p in &picks {
        let handle = match (&p.artist_handle, p.kind.as_str()) {
            (Some(h), _) => Some(h.clone()),
            // (a song's artist: found by name)
            (None, "song") if looked.insert(fold(&p.artist)) => crate::discover::find_by_name(&client, &mut genre_cache, &p.artist, &HashSet::new()).await,
            _ => None,
        };
        if let Some(h) = handle {
            like.extend(crate::discover::genres_of(&client, &mut genre_cache, &h).await);
        }
    }
    if !like.is_empty() {
        note(format!("the picks' genres in Roon: {}", like.iter().cloned().collect::<Vec<_>>().join(", ")));
    }
    // Tier 3, when it's set up and Deep Dive's switch for it is on: the
    // picks heard first
    let hearing = crate::sound::Sound::ready(app) && settings.dive_tier3;
    let how = crate::sound::Hearing { measures: plan.measures && hearing, passing: false };
    let ear = if hearing { Some(ear_for(app, &client, &picks, before, how, say).await) } else { None };
    // (the gate: new artists heard by their best-known songs before any
    // more is spent on them, when there's something to compare them to
    // and the playlist is meant to be near it)
    let gating = mode != Mode::Apart && ear.as_ref().is_some_and(|e| e.guided());
    note(format!("the playlist against the picks: {mode:?}; tier 3 {}; measures {}", if !hearing { "off" } else if gating && from_new { "listens, and gates the new artists" } else { "listens" }, if how.measures { "taken" } else { "not asked for" }));
    // (artists wanted: enough for tier 2 to choose from, about one and a
    // half per song, or one and three quarters when the gate has picked
    // them by ear and one album of each goes on: 40 such artists gave 26
    // songs for a list of 30, and each top-up after that took two minutes;
    // half each from the library and new when it's both. More wait in
    // reserve for a list that comes out short all the same)
    let mut artists_wanted = if gating { (count * 7).div_ceil(4 * per_artist) } else { count * 3 / 2 / per_artist }.clamp(10, 64);
    if from_library && from_new {
        artists_wanted = artists_wanted.div_ceil(2);
    }
    let songs_each = (per_artist + 1).min(3);
    let no_progress = |_: usize, _: usize| {};
    say("Reading your library...".into());
    let library_cards = client.library_artists(&no_progress).await.ok();
    let mut run = Run {
        app,
        client: client.clone(),
        llm: llm.clone(),
        brief,
        key: key.clone(),
        discogs,
        like,
        genre_cache,
        picked_songs,
        ear,
        how,
        mode,
        count,
        per_artist,
        songs_each,
        at_once,
        near: None,
        artists: Vec::new(),
        albums: Vec::new(),
        cands: Vec::new(),
        picks_measured: None,
        say,
    };
    let mut reserve_library: Vec<Artist> = Vec::new();
    let mut reserve_new: Vec<Artist> = Vec::new();

    // 1. The artists: tier 2 picks your library's and suggests new ones
    if from_library {
        let cards: Vec<roon_library::ArtistCard> = library_cards.clone().unwrap_or_default().into_iter().filter(|c| !c.name.is_empty() && !c.name.eq_ignore_ascii_case("various artists")).collect();
        if cards.is_empty() {
            note("the library's artists couldn't be read".into());
        }
        // (half again as many as wanted: the rest wait in reserve)
        let want = artists_wanted + artists_wanted / 2;
        // With the library's sound map and picks to go by: the artists
        // whose albums sound closest, for tier 2 to choose among (plus the
        // ones with an album the map hasn't heard, so nothing new to the
        // library is passed over)
        if let Some(ear) = run.ear.as_ref().filter(|e| e.guided() && mode != Mode::Apart) {
            run.near = crate::soundmap::near(app, &ear.refs, &|s| say(s)).await;
        }
        let picked: Vec<usize> = match &run.near {
            Some(near) => {
                let by_name: std::collections::HashMap<String, usize> = cards.iter().enumerate().map(|(i, c)| (fold(&c.name), i)).collect();
                let most = (want * 3).clamp(60, 200);
                let mut shortlist: Vec<usize> = Vec::new();
                for name in near.artists.iter().map(|(n, _)| n).take(most).chain(near.unheard.iter().take(50)) {
                    if let Some(i) = by_name.get(&fold(name)) {
                        if !shortlist.contains(i) {
                            shortlist.push(*i);
                        }
                    }
                }
                note(format!(
                    "library, by sound: the {} artists whose albums sound closest ({} to {}), and {} with an album not heard yet",
                    near.artists.len().min(most),
                    near.artists.first().map(|a| format!("{:.2}", a.1)).unwrap_or_default(),
                    near.artists.get(most.min(near.artists.len()).saturating_sub(1)).map(|a| format!("{:.2}", a.1)).unwrap_or_default(),
                    near.unheard.len().min(50)
                ));
                let names: Vec<String> = shortlist.iter().map(|i| cards[*i].name.clone()).collect();
                library_artists_ranked(&llm, &run.brief, &names, want, true, &|s| say(s)).await.into_iter().map(|n| shortlist[n]).collect()
            }
            None => {
                let names: Vec<String> = cards.iter().map(|a| a.name.clone()).collect();
                library_artists_ranked(&llm, &run.brief, &names, want, false, &|s| say(s)).await
            }
        };
        note(format!("library: {} of {} artists chosen: {}", picked.len(), cards.len(), picked.iter().map(|i| cards[*i].name.as_str()).collect::<Vec<_>>().join(", ")));
        for (n, i) in picked.into_iter().enumerate() {
            let a = Artist::new(cards[i].name.clone(), cards[i].handle.clone(), true);
            if n < artists_wanted {
                run.artists.push(a);
            } else {
                reserve_library.push(a);
            }
        }
    }

    if from_new {
        let played = crate::discover::played_artists(app);
        let favorites: Vec<String> = played.iter().take(150).map(|(n, _)| n.clone()).collect();
        // (names compared folded: "Mgla" is the Mgła you know)
        let mut known: HashSet<String> = played.iter().map(|(n, _)| fold(n)).collect();
        match &library_cards {
            Some(cards) => known.extend(cards.iter().map(|c| fold(&c.name))),
            None => known.extend(app.state::<LibraryCopy>().names(app).iter().map(|n| fold(n))),
        }
        known.extend(crate::discover::turned_down(app).iter().map(|n| fold(n)));
        known.extend(pick_artists.iter().map(|a| fold(a)));
        // Leads from outside tier 2's memory. Last.fm's neighbours of the
        // picked artists, sorted into the ones new to you (hints for tier
        // 2) and the ones you know (told to it, so it doesn't spend its
        // answer on them: of 135 artists it named in one build, 94 were
        // known already). Before, the first 20 neighbours were taken and
        // then the known ones removed, which left 6 of 40.
        let leads_on = settings.dive_leads;
        let similar = crate::leads::similar(app, &key, &pick_artists, &known, say).await;
        if !similar.fresh.is_empty() || !similar.known.is_empty() {
            note(format!("Last.fm's neighbours of the picks: {} new to you, {} you know", similar.fresh.len(), similar.known.len()));
        }
        // (a model on this PC reads slower, and has less room: fewer names)
        let local = llm.provider == "ollama";
        let known_close: Vec<String> = if leads_on { similar.known.iter().take(if local { KNOWN_CLOSE / 3 } else { KNOWN_CLOSE }).cloned().collect() } else { Vec::new() };
        // (and the scene around them, from MusicBrainz, asked meanwhile:
        // the bands on their small labels, their members' other bands)
        let scene = (leads_on && !pick_artists.is_empty()).then(|| {
            let (app, key, artists) = (app.clone(), key.clone(), pick_artists.clone());
            tauri::async_runtime::spawn(async move { crate::leads::scene(&app, &key, &artists, std::time::Duration::from_secs(SCENE_WAIT_SECS)).await })
        });
        let mut scene_leads: Vec<crate::leads::Lead> = Vec::new();
        let mut scene = scene;
        // Tier 2, asked wide: about NEW_EACH artists from each of three
        // angles side by side (one ask on Ollama and Gemini), again while
        // too few are new to you, leaving out everything named so far
        let alone = matches!(llm.provider.as_str(), "ollama" | "gemini");
        let pool_target = if gating { (artists_wanted + artists_wanted / 2).min(POOL_MAX) } else { artists_wanted + artists_wanted / 2 };
        // (the leads tier 2 didn't name get a hearing too, with the gate.
        // For Smart Radio, which goes by sound alone, a quarter of the pool
        // is kept for them. A request in words is tier 2's to read: its own
        // suggestions come first, and leads only fill what it leaves open.
        // In one such build 22 of 26 leads that the gate had let through,
        // some ahead of everything else, were then turned down by tier 2 at
        // their albums: they sounded like the picks and were what the
        // listener had asked to stay away from. None of its own 27 were.)
        let leads_heard = gating && leads_on;
        let own_most = if leads_heard && plan.smart { pool_target * 3 / 4 } else { pool_target };
        let mut leave_out: Vec<String> = pick_artists.clone();
        let mut suggested: HashSet<String> = HashSet::new();
        let mut put: Vec<Put> = Vec::new();
        for pass in 0..NEW_ROUNDS {
            // (asked again, a minute and a half each time, only while too
            // much is missing. Smart Radio: a quarter or more of the pool,
            // counting the leads that will be heard. A request in words,
            // with leads to fall back on: while tier 2's own are under
            // three fifths of the artists wanted. Else: a quarter or more
            // of the pool)
            let enough = if leads_heard && plan.smart {
                (put.len().min(own_most) + similar.fresh.len() + scene_leads.len()) * 4 >= pool_target * 3
            } else if leads_heard {
                put.len() * 5 >= artists_wanted * 3
            } else {
                put.len() * 4 >= pool_target * 3
            };
            if pass > 0 && enough {
                break;
            }
            let label = if pass == 0 { "Asking for artists new to you".to_string() } else { format!("{} new artists so far: asking for more", put.len()) };
            say(format!("{label}..."));
            // (hints: the leads not named yet)
            let hints: Vec<String> = similar
                .fresh
                .iter()
                .cloned()
                .chain(scene_leads.iter().map(|l| l.name.clone()))
                .filter(|n| !suggested.contains(&fold(n)))
                .take(if leads_on { HINTS_MAX } else { 50 })
                .collect();
            let skip: Vec<String> = leave_out.iter().rev().take(if local { LEAVE_OUT / 2 } else { LEAVE_OUT }).rev().cloned().collect();
            let angles: Vec<&str> = if alone { vec![""] } else { crate::judge::DIVE_NEW_ANGLES.to_vec() };
            // (twice what the pool still lacks, over the parts: about half of
            // what tier 2 names is new to a listener who knows the field. A
            // short list doesn't wait for 120 names)
            let lacking = own_most.saturating_sub(put.len()) * 2;
            let each = if alone { lacking.clamp(12, NEW_EACH_ALONE) } else { lacking.div_ceil(angles.len()).clamp(14, NEW_EACH) };
            let jobs: Vec<Job<Result<Vec<crate::judge::DiveNew>, String>>> = angles
                .iter()
                .map(|angle| {
                    let (llm, brief, favorites, known_close, skip, hints, angle) = (llm.clone(), run.brief.clone(), favorites.clone(), known_close.clone(), skip.clone(), hints.clone(), angle.to_string());
                    Box::pin(async move { crate::judge::dive_new_artists(&llm, &brief, &favorites, &known_close, &skip, &hints, each, &angle).await }) as Job<_>
                })
                .collect();
            let answers = run_all(if alone { 1 } else { angles.len() }, jobs, &|done, total| {
                if total > 1 {
                    say(format!("{label}... {done} of {total} parts"));
                }
            })
            .await;
            let which = ["", ", second ask", ", third ask"][pass.min(2)];
            let mut lists: Vec<Vec<crate::judge::DiveNew>> = Vec::new();
            for (n, answer) in answers.into_iter().enumerate() {
                let part = if angles.len() > 1 { format!(" (part {}{which})", n + 1) } else if pass > 0 { format!(" ({})", &which[2..]) } else { String::new() };
                match answer {
                    Some(Ok(list)) => {
                        note(format!("tier 2 suggested {} new artists{part}", list.len()));
                        lists.push(list);
                    }
                    Some(Err(e)) => note(format!("tier 2 couldn't suggest new artists{part}: {e}")),
                    None => note(format!("tier 2 couldn't suggest new artists{part}")),
                }
            }
            // (the best of each part in turns, as each lists its best first)
            let merged = in_turns(lists);
            let total = merged.len().max(1) as f32;
            let (mut fresh, mut knew) = (0, Vec::new());
            for (n, s) in merged.into_iter().enumerate() {
                let k = fold(&s.artist);
                // (named by two parts: once is enough)
                if k.is_empty() || !suggested.insert(k.clone()) {
                    continue;
                }
                leave_out.push(s.artist.clone());
                if known.contains(&k) || run.artists.iter().chain(&reserve_library).any(|a| fold(&a.name) == k) {
                    knew.push(s.artist);
                    continue;
                }
                fresh += 1;
                // (a later ask's best come after an earlier ask's)
                put.push(Put { artist: s.artist, album: s.album, why: s.why, rank: Some((pass as f32 + n as f32 / total) / NEW_ROUNDS as f32) });
            }
            note(format!("of those, {fresh} are new to you; known already: {}", if knew.is_empty() { "none".to_string() } else { knew.join(", ") }));
            // (the scene, once MusicBrainz has answered: hints for a next
            // ask, and leads to hear)
            if let Some(task) = scene.take() {
                say("Looking around the picks' labels and members...".into());
                match task.await {
                    Ok(list) => {
                        scene_leads = list.into_iter().filter(|l| !known.contains(&fold(&l.name))).collect();
                        if !scene_leads.is_empty() {
                            note(format!("the scene around the picks (MusicBrainz), {} new to you: {}", scene_leads.len(), scene_leads.iter().take(40).map(|l| format!("{} ({})", l.name, l.why)).collect::<Vec<_>>().join("; ")));
                        }
                    }
                    Err(e) => note(format!("the scene around the picks wasn't found: {e}")),
                }
            }
            if fresh < 4 {
                break;
            }
        }
        // (tier 2's own, its best first: as many as the pool takes. Then
        // the leads it didn't name, to fill the pool: Last.fm's nearest two
        // for each of the scene's. The gate hears them all, and tells)
        put.truncate(own_most);
        let own = put.len();
        if leads_heard {
            let mut lastfm = similar.fresh.iter().filter(|n| !suggested.contains(&fold(n))).map(|n| (n.clone(), "shares listeners with their picks".to_string()));
            let mut scene = scene_leads.iter().filter(|l| !suggested.contains(&fold(&l.name))).map(|l| (l.name.clone(), l.why.clone()));
            let mut seen: HashSet<String> = HashSet::new();
            let mut turn = 0;
            while put.len() < pool_target {
                turn += 1;
                // (every third from the scene, while both have some)
                let next = if turn % 3 == 0 { scene.next().or_else(|| lastfm.next()) } else { lastfm.next().or_else(|| scene.next()) };
                let Some((name, why)) = next else { break };
                if seen.insert(fold(&name)) {
                    put.push(Put { artist: name, album: String::new(), why, rank: None });
                }
            }
            note(format!("the pool to hear: {own} of tier 2's own and {} leads it didn't name", put.len() - own));
        }
        // Found in Roon, six at a time
        let jobs: Vec<Job<Option<String>>> = put
            .iter()
            .map(|p| {
                let (client, name, like) = (client.clone(), p.artist.clone(), run.like.clone());
                Box::pin(async move { crate::discover::find_by_name(&client, &mut std::collections::HashMap::new(), &name, &like).await }) as Job<_>
            })
            .collect();
        let handles = run_all(6, jobs, &|done, total| say(format!("Finding the new artists in Roon... {done} of {total}"))).await;
        let mut found: Vec<(Artist, Option<f32>)> = Vec::new();
        let mut missing: Vec<String> = Vec::new();
        for (p, handle) in put.into_iter().zip(handles) {
            match handle.flatten() {
                Some(h) => {
                    let mut a = Artist::new(p.artist, h, false);
                    a.note = p.why;
                    a.album_hint = p.album;
                    found.push((a, p.rank));
                }
                None => missing.push(p.artist),
            }
        }
        if !missing.is_empty() {
            note(format!("not in Roon: {}", missing.join(", ")));
        }
        // The gate: each one's best-known songs heard against the picks
        if let Some(ear) = run.ear.as_ref().filter(|_| gating && !found.is_empty()) {
            let started = std::time::Instant::now();
            let jobs: Vec<Job<Vec<TopTrack>>> = found
                .iter()
                .map(|(a, _)| {
                    let (client, handle) = (client.clone(), a.handle.clone());
                    Box::pin(async move { client.top_tracks(&handle).await.unwrap_or_default() }) as Job<_>
                })
                .collect();
            let tops = run_all(6, jobs, &|done, total| say(format!("Looking up the new artists' best-known songs... {done} of {total}"))).await;
            for ((a, _), top) in found.iter_mut().zip(tops) {
                a.set_top(top.unwrap_or_default());
            }
            // Roon has no best-known songs for many lesser-known artists (a
            // third of them, in one run, which left them unheard): two songs
            // of the album tier 2 named for them, or of their newest, instead
            let lacking: Vec<usize> = (0..found.len()).filter(|n| !found[*n].0.top.iter().any(|t| !t.live && !t.compilation)).collect();
            let jobs: Vec<Job<(Vec<roon_library::ArtistAlbum>, Vec<TopTrack>)>> = lacking
                .iter()
                .map(|n| {
                    let (client, handle, hint) = (client.clone(), found[*n].0.handle.clone(), fold(&found[*n].0.album_hint));
                    Box::pin(async move {
                        let albums = client.albums_to_choose(&handle, false).await;
                        let at = albums.iter().position(|al| !hint.is_empty() && crate::discover::fold(&al.title).contains(&hint)).unwrap_or(0);
                        let songs = match albums.get(at) {
                            Some(album) => client.album_songs(album).await,
                            None => Vec::new(),
                        };
                        (albums, songs)
                    }) as Job<_>
                })
                .collect();
            let looked_up = run_all(6, jobs, &|done, total| say(format!("Looking up songs of the lesser-known ones... {done} of {total}"))).await;
            let mut from_album: std::collections::HashMap<usize, Vec<TopTrack>> = std::collections::HashMap::new();
            for (n, got) in lacking.iter().zip(looked_up) {
                if let Some((albums, songs)) = got {
                    found[*n].0.albums = albums.into_iter().take(ALBUMS_LISTED).collect();
                    from_album.insert(*n, crate::soundmap::chosen(songs.len()).into_iter().map(|i| songs[i].clone()).collect());
                }
            }
            if !lacking.is_empty() {
                note(format!("{} of the {} have no best-known songs in Roon: two songs of an album of theirs are heard instead", lacking.len(), found.len()));
            }
            let song_of = |a: &Artist, t: &TopTrack| crate::sound::Song { artist: a.name.clone(), title: t.title.clone(), album: t.album.clone(), handle: None };
            let mut songs: Vec<crate::sound::Song> = Vec::new();
            let mut spans: Vec<(usize, usize)> = Vec::new();
            for (n, (a, _)) in found.iter().enumerate() {
                let from = songs.len();
                match from_album.get(&n) {
                    Some(list) => songs.extend(list.iter().map(|t| song_of(a, t))),
                    None => songs.extend(a.top.iter().filter(|t| !t.live && !t.compilation).take(GATE_SONGS).map(|t| song_of(a, t))),
                }
                spans.push((from, songs.len()));
            }
            let heard = hear(app, ear, &songs, how, "Listening to the new artists", say).await;
            for ((a, _), (from, to)) in found.iter_mut().zip(&spans) {
                a.gate = heard[*from..*to].iter().flatten().filter_map(|s| s.close).max_by(|x, y| x.total_cmp(y));
            }
            // (the ones not heard: their next best-known songs, once)
            let mut more: Vec<crate::sound::Song> = Vec::new();
            let mut more_spans: Vec<(usize, usize, usize)> = Vec::new();
            for (n, (a, _)) in found.iter().enumerate().filter(|(_, (a, _))| a.gate.is_none()) {
                let from = more.len();
                more.extend(a.top.iter().filter(|t| !t.live && !t.compilation).skip(GATE_SONGS).take(GATE_MORE).map(|t| crate::sound::Song { artist: a.name.clone(), title: t.title.clone(), album: t.album.clone(), handle: None }));
                if more.len() > from {
                    more_spans.push((n, from, more.len()));
                }
            }
            if !more.is_empty() {
                let heard = hear(app, ear, &more, how, "Listening again to the ones not heard", say).await;
                for (n, from, to) in more_spans {
                    found[n].0.gate = heard[from..to].iter().flatten().filter_map(|s| s.close).max_by(|x, y| x.total_cmp(y));
                }
                songs.extend(more);
            }
            // (what sounds nothing like the picks goes: another band by
            // that name, or no fit)
            let far: Vec<String> = found.iter().filter(|(a, _)| a.gate.is_some_and(|g| g < FAR)).map(|(a, _)| format!("{} ({:.2})", a.name, a.gate.unwrap_or(0.0))).collect();
            if !far.is_empty() {
                note(format!("left out, they sound nothing like the picks (another band by that name, or no fit): {}", far.join(", ")));
            }
            found.retain(|(a, _)| a.gate.is_none_or(|g| g >= FAR));
            // The order they go on in. The picks' own sound wanted: the
            // closest first, the ones not heard after them. Else closeness
            // and tier 2's order count the same. Leads tier 2 didn't name
            // come after its own, except for Smart Radio (see `own_most`).
            let mut by_sound: Vec<usize> = (0..found.len()).collect();
            by_sound.sort_by(|a, b| found[*b].0.gate.unwrap_or(-1.0).total_cmp(&found[*a].0.gate.unwrap_or(-1.0)));
            let n = found.len().max(1) as f32;
            let mut score = vec![0f32; found.len()];
            for (at, i) in by_sound.iter().enumerate() {
                let heard_rank = if found[*i].0.gate.is_some() { at as f32 / n } else { 0.75 };
                let lead = if found[*i].1.is_none() && !plan.smart { 2.0 } else { 0.0 };
                score[*i] = lead
                    + match mode {
                        Mode::Close => heard_rank + if found[*i].0.gate.is_some() { 0.0 } else { 1.0 },
                        _ => heard_rank + found[*i].1.unwrap_or(0.75),
                    };
            }
            let mut order: Vec<usize> = (0..found.len()).collect();
            order.sort_by(|a, b| score[*a].total_cmp(&score[*b]));
            let mut slots: Vec<Option<(Artist, Option<f32>)>> = found.into_iter().map(Some).collect();
            found = order.into_iter().filter_map(|i| slots[i].take()).collect();
            let heard_n = found.iter().filter(|(a, _)| a.gate.is_some()).count();
            note(format!(
                "the gate: {} of {} new artists heard ({} songs) in {} s; in order: {}",
                heard_n,
                found.len() + far.len(),
                songs.len(),
                started.elapsed().as_secs(),
                found.iter().map(|(a, _)| a.gate.map(|g| format!("{} {g:.2}", a.name)).unwrap_or_else(|| format!("{} not heard", a.name))).collect::<Vec<_>>().join(", ")
            ));
        }
        for (n, (a, _)) in found.into_iter().enumerate() {
            if n < artists_wanted {
                note(format!("new: {}{}: {}", a.name, if a.album_hint.is_empty() { String::new() } else { format!(" ({})", a.album_hint) }, a.note));
                run.artists.push(a);
            } else {
                reserve_new.push(a);
            }
        }
    }
    if run.artists.is_empty() {
        return Err("No artists turned up for this. Try other words, or another Where from.".into());
    }
    let mut reserve: Vec<Artist> = in_turns(vec![reserve_library, reserve_new]);
    if !reserve.is_empty() {
        note(format!("in reserve: {}", reserve.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ")));
    }

    // 2 to 4. Their albums, the songs on them, and tier 2's choice among
    // those; then, while the list is short, the same for artists from the
    // reserve
    run.take_on(0).await;
    if run.cands.is_empty() && reserve.is_empty() {
        return Err(if run.albums.is_empty() { "None of the artists' albums fit. Try other words, or another Where from." } else { "Tier 2 found no songs on those albums that fit. Try other words, or another Where from." }.into());
    }
    let (mut title, mut songs) = if run.cands.is_empty() { (String::new(), Vec::new()) } else { run.choose().await? };
    let mut rounds = 0;
    while settings.dive_topup && songs.len() * 10 < count * 9 && !reserve.is_empty() && rounds < TOP_UPS {
        rounds += 1;
        let n = ((count - songs.len()) * 2).clamp(4, 16).min(reserve.len());
        note(format!("{} of {count} songs so far: {n} more artists from the reserve", songs.len()));
        say(format!("{} songs fit so far: looking at {n} more artists...", songs.len()));
        let first = run.artists.len();
        run.artists.extend(reserve.drain(..n));
        if run.take_on(first).await == 0 {
            continue;
        }
        let (again, more) = run.choose().await?;
        if more.len() >= songs.len() {
            if !again.trim().is_empty() {
                title = again;
            }
            songs = more;
        }
    }
    if songs.is_empty() {
        return Err("Tier 2 found nothing among the candidates that fits. Try other words, or another Where from.".into());
    }
    note("the playlist:".into());
    for (b, m, why) in &songs {
        let t = &run.albums[*b].songs[*m];
        note(format!("{} - {} ({}): {why}{}", run.artists[run.albums[*b].artist].name, t.title, t.album, run.albums[*b].heard(*m)));
    }
    // (why it's short, when it is)
    let short = if songs.len() < count {
        let text = format!("{} of the {count} songs asked for: nothing else among {} artists fit.", songs.len(), run.artists.len());
        note(text.clone());
        text
    } else {
        String::new()
    };
    // The candidates that didn't get on, as spares: the closest first when
    // they were heard, artists already on the list last
    let on: HashSet<usize> = songs.iter().map(|(b, _, _)| run.albums[*b].artist).collect();
    let mut left: Vec<&(usize, usize, String)> = run.cands.iter().filter(|c| !songs.iter().any(|s| s.0 == c.0 && s.1 == c.1)).collect();
    left.sort_by(|a, b| {
        let key = |c: &(usize, usize, String)| (on.contains(&run.albums[c.0].artist), -run.albums[c.0].close(c.1).unwrap_or(0.0));
        let (ka, kb) = (key(a), key(b));
        ka.0.cmp(&kb.0).then(ka.1.total_cmp(&kb.1))
    });
    let spares: Vec<DiveSong> = left.into_iter().take(SPARES).map(|(b, m, why)| run.song(*b, *m, why)).collect();
    let title = if title.trim().is_empty() { clip(text, 40) } else { title };
    let title = if title.trim().is_empty() { "Deep Dive".to_string() } else { title };
    let name = format!("🧠 {}", title.trim());
    say("Saving the playlist...".into());
    let handles: Vec<String> = songs.iter().map(|(b, m, _)| run.albums[*b].songs[*m].handle.clone()).collect();
    let card = client.create_playlist_described(&name, &clip(text, 200), &handles).await.map_err(|e| format!("Roon didn't save the playlist: {e}"))?;
    Ok(DiveList {
        name,
        request: text.trim().to_string(),
        picks: picks.iter().map(|p| if p.kind == "artist" { p.title.clone() } else { format!("{} by {}", p.title, p.artist) }).collect(),
        built_at: now_ms(),
        playlist_id: card.playlist_id,
        songs: songs.iter().map(|(b, m, why)| run.song(*b, *m, why)).collect(),
        pick_list: picks.clone(),
        talk: history.to_vec(),
        plan: plan.clone(),
        follows: before.map(|b| b.built_at),
        spares,
        misses: Vec::new(),
        asked: count,
        short,
    })
}

/// A thumb on a song of a kept Deep Dive (`liked`: a hit, a miss, or taken
/// back). The next try goes by them (`last_try`, `ear_for`).
#[tauri::command]
pub fn wrapped_dive_rate(app: AppHandle, built_at: i64, artist: String, title: String, liked: Option<bool>) -> DiveStatus {
    if let Some(path) = store_path(&app) {
        let mut store = load_at(&app, &path);
        if let Some(song) = store.dives.iter_mut().find(|d| d.built_at == built_at).and_then(|d| d.songs.iter_mut().find(|s| s.artist == artist && s.title == title)) {
            song.liked = liked;
            write_json(&path, &store);
        }
    }
    status(&app)
}

/// A spare song as Roon has it now (handles are a session's): found by a
/// search for its artist and title, the one from its album first.
async fn find_song(client: &LibraryClient, song: &DiveSong) -> Option<String> {
    let fold = crate::discover::fold;
    let hits = client.search(&format!("{} {}", song.artist, song.title), 12).await.ok()?;
    let artist = fold(&song.artist);
    let mut fits: Vec<&roon_library::TrackHit> = hits.tracks.iter().filter(|t| same_title(&t.title, &song.title) && (fold(&t.artist) == artist || fold(&t.artist).contains(&artist))).collect();
    fits.sort_by_key(|t| fold(&t.album) != fold(&song.album));
    fits.first().map(|t| t.handle.clone())
}

/// Swap: a song of a kept Deep Dive that missed is taken off it, in Roon's
/// playlist too, and the best spare goes on at the end (by an artist not on
/// the list, when there is one). The song taken off counts as a miss for
/// the next try.
#[tauri::command]
pub async fn wrapped_dive_swap(app: AppHandle, built_at: i64, artist: String, title: String) -> Result<DiveStatus, String> {
    let fold = crate::discover::fold;
    let path = store_path(&app).ok_or("No app data folder.")?;
    let mut store = load_at(&app, &path);
    let dive = store.dives.iter_mut().find(|d| d.built_at == built_at).ok_or("That Deep Dive isn't kept any more.")?;
    let at = dive.songs.iter().position(|s| s.artist == artist && s.title == title).ok_or("That song isn't on it any more.")?;
    if dive.spares.is_empty() {
        return Err("It has no spare songs left.".into());
    }
    let client = app.state::<Library>().client().ok_or("Not connected to the Roon Core's library yet.")?;
    let _hold = crate::library::hold_link();
    let playlist = client.playlists().ok().and_then(|all| all.into_iter().find(|p| dive.playlist_id.is_some() && p.playlist_id == dive.playlist_id)).ok_or("Its playlist isn't in Roon any more.")?;
    let on: HashSet<String> = dive.songs.iter().enumerate().filter(|(i, _)| *i != at).map(|(_, s)| fold(&s.artist)).collect();
    let mut order: Vec<usize> = (0..dive.spares.len()).collect();
    order.sort_by_key(|i| on.contains(&fold(&dive.spares[*i].artist)));
    let mut found = None;
    for i in order.into_iter().take(8) {
        if let Some(handle) = find_song(&client, &dive.spares[i]).await {
            found = Some((i, handle));
            break;
        }
    }
    let (spare, handle) = found.ok_or("None of its spare songs could be found in Roon.")?;
    let entries = client.playlist_tracks(&playlist.handle).await.map_err(|e| format!("Roon didn't give the playlist's songs: {e}"))?;
    let old = entries.iter().find(|e| same_title(&e.entry.track.title, &title) && fold(&e.entry.track.artist).contains(&fold(&artist))).map(|e| e.item_handle.clone());
    client.add_to_playlist(&playlist.handle, &[handle]).await.map_err(|e| format!("Roon didn't add the spare song: {e}"))?;
    if let Some(item) = old {
        client.remove_playlist_items(&playlist.handle, &[item]).await.map_err(|e| format!("The spare song is on, but Roon didn't take the other off: {e}"))?;
    }
    let mut gone = dive.songs.remove(at);
    gone.liked = Some(false);
    dive.misses.push(gone);
    let new = dive.spares.remove(spare);
    dive.songs.push(new);
    write_json(&path, &store);
    Ok(status(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_parts_merge_by_fit() {
        // (part 1 named artists 3 and 7 as fits of 5 and 2; part 2 named
        // 250 and 260 as 4 and 5: the fives first, each part's own order
        // kept among equals)
        let chosen = vec![(3, 5, 0), (7, 2, 1), (250, 4, 0), (260, 5, 1)];
        assert_eq!(merge_by_fit(chosen.clone(), 10), vec![3, 260, 250, 7]);
        assert_eq!(merge_by_fit(chosen, 2), vec![3, 260]);
        // (named twice: once)
        assert_eq!(merge_by_fit(vec![(1, 3, 0), (1, 5, 1)], 5), vec![1]);
    }

    #[test]
    fn songs_stand_among_the_candidates() {
        let song = |close: f32| Some(SongSound { close: Some(close), styles: vec!["Black Metal".into()], lean: None, measures: None });
        let album = vec![song(0.80), song(0.90), None, song(0.85)];
        let ear = Ear { refs: vec![vec![1.0]], hits: None, misses: None, measures: None };
        let (notes, picks) = notes_for(&[album.as_slice()], &ear, false);
        assert!(picks.is_none());
        // (the closest of three is closer than two thirds of them; a song
        // not heard says nothing)
        assert_eq!(notes[0][1], "; sound 0.90 (66%); styles Black Metal");
        assert_eq!(notes[0][0], "; sound 0.80 (0%); styles Black Metal");
        assert_eq!(notes[0][2], "");
    }

    #[test]
    fn measures_are_placed_one_to_ten() {
        let list: Vec<f32> = (1..=20).map(|i| i as f32).collect();
        assert_eq!(place(&list, 1.0), 1);
        assert_eq!(place(&list, 10.5), 6);
        assert_eq!(place(&list, 20.0), 10);
        assert_eq!(place(&list, 99.0), 10);
        assert_eq!(place(&[], 5.0), 1);
    }

    #[test]
    fn the_last_try_carries_their_thumbs() {
        let song = |title: &str, liked: Option<bool>| DiveSong { title: title.into(), artist: "A".into(), album: "B".into(), liked, ..Default::default() };
        let list = DiveList { name: "x".into(), songs: vec![song("One", Some(true)), song("Two", Some(false)), song("Three", None)], misses: vec![song("Gone", Some(false))], ..Default::default() };
        let text = last_try(&list);
        assert!(text.contains("1. A - One (B) [new to them] [a hit]"));
        assert!(text.contains("2. A - Two (B) [new to them] [a miss]"));
        assert!(text.contains("3. A - Three (B) [new to them]\n"));
        assert!(text.contains("Misses they swapped out of it: A - Gone (B)"));
        assert!(text.contains("1 of its songs as hits and 2 as misses"));
    }
}
