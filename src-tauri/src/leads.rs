// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! Deep Dive's leads: artists worth a look for a "new to you" playlist that
//! don't come from the language model's memory. Last.fm's neighbours of the
//! picked artists (tags.rs keeps them), and from MusicBrainz the other
//! bands of a picked band's members and the bands on the small labels that
//! released it. None of them says a band fits: tier 2 reads them as hints,
//! and tier 3 hears them before any gets on a list. What MusicBrainz said
//! of an artist is kept for 90 days in `wrapped-leads.json`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::discover::fold;
use crate::tags::Tags;
use crate::wrapped::{now_ms, read_json, write_json};

const KEEP_FOR_MS: i64 = 90 * 86_400_000;
/// A label with more releases than this isn't one scene (Nuclear Blast,
/// Relapse): its bands are no lead.
const LABEL_MOST: u64 = 1200;
/// Of a label's releases, this many are read (three pages, spread over
/// them), and of a band's members, this many.
const LABEL_PAGES: u64 = 3;
const MEMBERS_MOST: usize = 6;
/// The labels followed per artist: the ones most of its records came out on.
const LABELS_EACH: usize = 2;

/// Last.fm's neighbours of the picked artists, nearest first (a neighbour
/// of several picks before one of a single pick).
#[derive(Debug, Clone, Default)]
pub struct Similar {
    /// The ones new to the listener.
    pub fresh: Vec<String>,
    /// The ones they know: how deep their knowledge of the picks' kind
    /// goes, and names the model needn't offer.
    pub known: Vec<String>,
}

/// Last.fm's neighbours of the picked artists (250 each, as tags.rs keeps
/// them), sorted into new and known (`known`: folded names). Empty without
/// a Last.fm key.
pub async fn similar(app: &AppHandle, key: &str, pick_artists: &[String], known: &HashSet<String>, progress: &(dyn Fn(String) + Sync)) -> Similar {
    let picks: HashSet<String> = pick_artists.iter().map(|a| fold(a)).collect();
    let mut score: HashMap<String, (String, f64)> = HashMap::new();
    let mut asked: HashSet<String> = HashSet::new();
    for a in pick_artists {
        if !asked.insert(fold(a)) {
            continue;
        }
        progress(format!("Asking Last.fm about {a}..."));
        for (name, nearness) in app.state::<Tags>().lookup_similar(app, a, key).await {
            let k = fold(&name);
            if k.is_empty() || picks.contains(&k) {
                continue;
            }
            score.entry(k).or_insert((name, 0.0)).1 += nearness.max(0.01);
        }
    }
    let mut all: Vec<(String, String, f64)> = score.into_iter().map(|(k, (name, s))| (k, name, s)).collect();
    all.sort_by(|a, b| b.2.total_cmp(&a.2).then_with(|| a.1.cmp(&b.1)));
    let mut out = Similar::default();
    for (k, name, _) in all {
        if known.contains(&k) {
            out.known.push(name);
        } else {
            out.fresh.push(name);
        }
    }
    out
}

/// A band found around a picked artist, and how.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Lead {
    pub name: String,
    /// "shares a member with Bölzer", "on Iron Bonehead Productions, like Bölzer"
    pub why: String,
}

/// What MusicBrainz said of one artist.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Scene {
    leads: Vec<Lead>,
    fetched_at: i64,
    /// Nothing came (MusicBrainz was busy or unreachable): asked again
    /// sooner, after a day.
    failed: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Store {
    /// By the artist's name, folded.
    artists: HashMap<String, Scene>,
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("wrapped-leads.json"))
}

/// The scene around the picked artists, from MusicBrainz: the other bands
/// of each one's members, then the bands on the labels most of its records
/// came out on (small labels only). One request a second (tags.rs' gate),
/// so an artist not asked about before takes ten seconds or so; `spare`:
/// how long this may take in all, after which what's found so far is
/// what's given (the rest is found, and kept, next time).
pub async fn scene(app: &AppHandle, key: &str, pick_artists: &[String], spare: std::time::Duration) -> Vec<Lead> {
    let started = std::time::Instant::now();
    let mut store: Store = path(app).and_then(|p| read_json(&p)).unwrap_or_default();
    let mut out: Vec<Lead> = Vec::new();
    let mut seen: HashSet<String> = pick_artists.iter().map(|a| fold(a)).collect();
    let mut asked: HashSet<String> = HashSet::new();
    for artist in pick_artists {
        let k = fold(artist);
        if k.is_empty() || !asked.insert(k.clone()) {
            continue;
        }
        let have = store.artists.get(&k).filter(|s| now_ms() - s.fetched_at < if s.failed { 86_400_000 } else { KEEP_FOR_MS }).cloned();
        let scene = match have {
            Some(scene) => scene,
            None => {
                let left = spare.saturating_sub(started.elapsed());
                if left.as_secs() < 5 {
                    println!("[leads] {artist}: no time left to ask MusicBrainz; next time");
                    continue;
                }
                let scene = match tokio::time::timeout(left, around(app, key, artist)).await {
                    Ok(Ok(leads)) => Scene { leads, fetched_at: now_ms(), failed: false },
                    Ok(Err(e)) => {
                        println!("[leads] {artist}: MusicBrainz gave nothing ({e})");
                        Scene { leads: Vec::new(), fetched_at: now_ms(), failed: true }
                    }
                    Err(_) => {
                        println!("[leads] {artist}: MusicBrainz took too long; next time");
                        continue;
                    }
                };
                store.artists.insert(k, scene.clone());
                if let Some(p) = path(app) {
                    write_json(&p, &store);
                }
                scene
            }
        };
        for lead in scene.leads {
            if seen.insert(fold(&lead.name)) {
                out.push(lead);
            }
        }
    }
    out
}

/// One call to MusicBrainz (JSON), at tags.rs' pace; asked once more after
/// a few seconds when it says it's busy.
async fn mb(app: &AppHandle, client: &reqwest::Client, url: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    for attempt in 0..2 {
        app.state::<Tags>().turn().await;
        let res = client.get(url).query(query).query(&[("fmt", "json")]).send().await.map_err(|e| e.to_string())?;
        let busy = res.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE || res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS;
        if busy && attempt == 0 {
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
            continue;
        }
        if !res.status().is_success() {
            return Err(format!("status {}", res.status()));
        }
        return res.json().await.map_err(|e| e.to_string());
    }
    Err("busy".into())
}

/// The bands around one artist: its members' other bands first, then its
/// labels' other bands, the ones with most releases there first.
async fn around(app: &AppHandle, key: &str, artist: &str) -> Result<Vec<Lead>, String> {
    let mbid = app.state::<Tags>().lookup(app, artist, key).await.mbid.ok_or("MusicBrainz doesn't know the artist")?;
    let client = crate::tags::client()?;
    let own = fold(artist);
    let mut out: Vec<Lead> = Vec::new();
    let mut seen: HashSet<String> = HashSet::from([own.clone()]);
    // Its members (a band), or its bands (a person)
    let me = mb(app, &client, &format!("https://musicbrainz.org/ws/2/artist/{mbid}"), &[("inc", "artist-rels")]).await?;
    let mut people: Vec<(String, String)> = Vec::new();
    for (name, id, forward) in members_of(&me) {
        if forward {
            if seen.insert(fold(&name)) {
                out.push(Lead { name, why: format!("{artist} plays in it too") });
            }
        } else if !people.iter().any(|(_, p)| *p == id) {
            people.push((name, id));
        }
    }
    for (person, id) in people.into_iter().take(MEMBERS_MOST) {
        let Ok(them) = mb(app, &client, &format!("https://musicbrainz.org/ws/2/artist/{id}"), &[("inc", "artist-rels")]).await else {
            continue;
        };
        for (band, _, forward) in members_of(&them) {
            if forward && seen.insert(fold(&band)) {
                out.push(Lead { name: band, why: format!("{person} of {artist} plays in it") });
            }
        }
    }
    // The labels most of its records came out on
    let releases = mb(app, &client, "https://musicbrainz.org/ws/2/release", &[("artist", mbid.as_str()), ("inc", "labels"), ("limit", "100")]).await?;
    let mut labels: Vec<(String, String, usize)> = Vec::new();
    for release in releases["releases"].as_array().into_iter().flatten() {
        for info in release["label-info"].as_array().into_iter().flatten() {
            let (Some(id), Some(name)) = (info["label"]["id"].as_str(), info["label"]["name"].as_str()) else {
                continue;
            };
            if name.starts_with('[') || name.to_lowercase().contains("not on label") || name.to_lowercase().contains("self-released") {
                continue;
            }
            match labels.iter_mut().find(|l| l.0 == id) {
                Some(l) => l.2 += 1,
                None => labels.push((id.to_string(), name.to_string(), 1)),
            }
        }
    }
    labels.sort_by(|a, b| b.2.cmp(&a.2));
    for (id, label, _) in labels.into_iter().take(LABELS_EACH) {
        let mut bands: Vec<(String, usize)> = Vec::new();
        let mut offset = 0u64;
        for page in 0..LABEL_PAGES {
            let at = offset.to_string();
            let Ok(list) = mb(app, &client, "https://musicbrainz.org/ws/2/release", &[("label", id.as_str()), ("inc", "artist-credits"), ("limit", "100"), ("offset", at.as_str())]).await else {
                break;
            };
            let count = list["release-count"].as_u64().unwrap_or(0);
            if count > LABEL_MOST {
                println!("[leads] {label}: {count} releases, too many to be one scene");
                bands.clear();
                break;
            }
            for release in list["releases"].as_array().into_iter().flatten() {
                for credit in release["artist-credit"].as_array().into_iter().flatten() {
                    let name = credit["artist"]["name"].as_str().or_else(|| credit["name"].as_str()).unwrap_or("").trim();
                    if name.is_empty() || name.eq_ignore_ascii_case("various artists") {
                        continue;
                    }
                    match bands.iter_mut().find(|b| fold(&b.0) == fold(name)) {
                        Some(b) => b.1 += 1,
                        None => bands.push((name.to_string(), 1)),
                    }
                }
            }
            // (the pages spread over the label's releases)
            let step = (count / LABEL_PAGES).max(100);
            offset = (page + 1) * step;
            if offset >= count {
                break;
            }
        }
        bands.sort_by(|a, b| b.1.cmp(&a.1));
        for (band, _) in bands {
            if seen.insert(fold(&band)) {
                out.push(Lead { name: band, why: format!("on {label}, like {artist}") });
            }
        }
    }
    Ok(out)
}

/// The "member of band" links of an artist as MusicBrainz gives it: (the
/// other's name, its id, forward). Forward: the artist asked about is the
/// member and the other the band; else the other is a member of it.
fn members_of(artist: &Value) -> Vec<(String, String, bool)> {
    artist["relations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["type"].as_str() == Some("member of band"))
        .filter_map(|r| {
            let name = r["artist"]["name"].as_str()?.trim().to_string();
            let id = r["artist"]["id"].as_str()?.to_string();
            (!name.is_empty()).then(|| (name, id, r["direction"].as_str() == Some("forward")))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn members_read_from_musicbrainz() {
        // (a band's page: its members, each instrument its own link)
        let band = serde_json::json!({ "type": "Group", "relations": [
            { "type": "founder", "direction": "backward", "artist": { "name": "A Person", "id": "p1" } },
            { "type": "member of band", "direction": "backward", "artist": { "name": "A Person", "id": "p1" } },
            { "type": "member of band", "direction": "backward", "artist": { "name": "A Person", "id": "p1" } },
            { "type": "member of band", "direction": "backward", "artist": { "name": "Another", "id": "p2" } },
        ]});
        let got = members_of(&band);
        assert_eq!(got.len(), 3);
        assert!(got.iter().all(|(_, _, forward)| !forward));
        // (a person's page: the bands they play in)
        let person = serde_json::json!({ "relations": [
            { "type": "member of band", "direction": "forward", "artist": { "name": "Witchrist", "id": "b1" } },
            { "type": "parent", "direction": "backward", "artist": { "name": "Someone", "id": "x" } },
        ]});
        assert_eq!(members_of(&person), vec![("Witchrist".to_string(), "b1".to_string(), true)]);
        assert!(members_of(&serde_json::json!({ "error": "busy" })).is_empty());
    }
}
