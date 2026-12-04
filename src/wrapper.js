// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// The Wrapper's page. Tells wrapper.rs where the hole is (and which of our
// menus and panels sit over it) whenever that changes, and runs the player
// bar under it: what's playing in the Toaster's zone, hearts, transport,
// progress, queue, zone picker and volume. Same Rust commands and events as
// the Toaster. Now Playing (the "stage") covers Roon with big art and the
// track's text, laid out however the user likes.

import { albumHue, albumPalette, customPalette, paintColors } from "./album-colors.js";
import { ColorPicker, closeColorPopover, cssToHex, hexToRgb, normalizeHex, openColorPopover } from "./color-picker.js";
import { ICON_PACKS } from "./icons.js";
import { WaveBar } from "./bars.js";

// Tauri's JavaScript API (available because withGlobalTauri is on)
const { invoke: invokeRaw, convertFileSrc } = window.__TAURI__.core;
// This page also runs in a window of its own that shows only Toast & Jams
// (lib.rs, `open_jams`). There it leaves the Wrapper's own window alone:
// nothing it would tell the app about the Wrapper (its hole, its colors,
// Roon's window) goes out.
const SOLO = window.__TAURI__.window.getCurrentWindow().label === "toastjams";
const invoke = SOLO ? (cmd, args) => (/^wrapper_/.test(cmd) ? Promise.reject("not in this window") : invokeRaw(cmd, args)) : invokeRaw;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();

const $ = (selector) => document.querySelector(selector);

const hole = $("#hole");
const holeNote = $("#hole-note");
const status = $("#status");
const art = $("#art");
const artMissing = $("#art-missing");
const title = $("#title");
const trackText = $("#info .text");
const artist = $("#artist");
const album = $("#album");
const seek = $("#seek");
const elapsed = $("#elapsed");
const length = $("#length");
const shuffleBtn = $("#shuffle");
const previousBtn = $("#previous");
const playPauseBtn = $("#play-pause");
const nextBtn = $("#next");
const repeatBtn = $("#repeat");
const radioBtn = $("#radio");
const zoneButton = $("#zone-button");
const zoneName = $("#zone-name");
const zoneMenu = $("#zone-menu");
const profileMenu = $("#profile-menu");
const playlistMenu = $("#playlist-menu");
const profileButton = $("#profile-button");
const muteBtn = $("#mute");
const volume = $("#volume");
const volumeValue = $("#volume-value");
const libraryBtn = $("#library-btn");
const barDiveBtn = $("#bar-dive-btn");
const queueBtn = $("#queue-btn");
const queuePanel = $("#queue-panel");
const queueSummary = $("#queue-summary");
const queueList = $("#queue-list");
const queueMore = $("#queue-more");
const queueEmpty = $("#queue-empty");
const stage = $("#stage");
const stageBg = $("#stage-bg");
const stageCustomBg = $("#stage-custom-bg");
const stageImage = $("#stage-image");
// (Custom placement's handles, as a piece's: corners and sides)
for (const dir of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
  const handle = document.createElement("span");
  handle.className = `handle ${dir}`;
  handle.dataset.dir = dir;
  stageImage.append(handle);
}
const stageCanvas = $("#stage-canvas");
const stageArt = $("#stage-art");
// Blur edge: layers of nine copies of the art each, the middle one as it is
// (under the art), the ones around it flipped away from it. From the back:
// the blurriest, reaching all the way out; then sharper ones, each fading
// out closer to the art. `blur` and `fade` are fractions of the reach.
const artEdge = $("#art-edge");
const EDGE_LAYERS = [
  { blur: 0.5, fade: 1 },
  { blur: 0.25, fade: 0.7 },
  { blur: 0.1, fade: 0.4 },
  { blur: 0, fade: 0.15 },
];
const artEdgeTiles = [];
const artEdgeLayers = EDGE_LAYERS.map(() => {
  const layer = document.createElement("div");
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const tile = document.createElement("span");
      tile.style.transform = `scale(${col === 1 ? 1 : -1}, ${row === 1 ? 1 : -1})`;
      layer.append(tile);
      artEdgeTiles.push({ tile, row, col });
    }
  }
  artEdge.append(layer);
  return layer;
});
const stageArtMissing = $("#stage-art-missing");
const stageEditBtn = $("#stage-edit");
const stageUnsaved = $("#stage-unsaved");
const stageEditor = $("#stage-editor");
const guideV = $("#guide-v");
const guideH = $("#guide-h");
const wrappedBtn = $("#wrapped-btn");
const wrappedOpen = $("#wrapped-open");
const wrappedArrow = $("#wrapped-arrow");
const wrappedPageBtn = $("#wrapped-page-btn");
const wrappedPageOpen = $("#wrapped-page-open");
const wrappedPageArrow = $("#wrapped-page-arrow");
const wrappedSide = $("#wrapped-side");
const wrappedSideBtn = $("#wrapped-side-btn");
const wrapped = $("#wrapped");
const wrappedTitle = $("#wrapped-title");
const wrappedSub = $("#wrapped-sub");
const wrappedBody = $("#wrapped-body");
const wrappedBack = $("#wrapped-back");

const darkScheme = matchMedia("(prefers-color-scheme: dark)");

let zoneList = [];
let zone = null; // the Toaster's zone, from Rust
let ratingReady = false; // the Discover thumbs are set up (renderRating)
let artKey; // the art showing (undefined at first, so the first render always draws it)
let draggingSeek = false;
let draggingVolume = false;
let colorsMode = "default"; // "default", "album" or "custom", from Settings
let customAccent = "#7b5fc7"; // Colors: Custom's accent, from Settings
let customBackground = null; // and its background (null: tinted from the accent)
let addMode = "track"; // what "add to library" adds, from Settings
// (the Ban button after Queue, on or off: Settings, Hearts & Library)
let banButton = false;
let playerLinksWrapped = false; // Now Playing's links open Wrapped's pages, not Roon's
let artOpensAlbum = true; // a click on Now Playing's album art opens the album, as its name does
let queue = { zoneId: null, items: [] };
// Wrapped (the menu over Roon's logo and the page over Roon's content):
// Roon's sidebar width in real pixels (null = collapsed, undefined = no
// Roon), its grey, which page Roon is on (roonnav.rs), and our page stack
let sidebarPx;
let sidebarColor = null;
let headerColor = null; // Roon's own header background, behind the content-header button
let sidebarSeen = false; // whether skin.rs has reported a sidebar at least once
// Whether Roon's sidebar filter (skin.rs) is showing: see-through while Roon
// is hidden (a resize, maximizing, minimizing), when the Wrapped button and
// side menu go in the page's own colors instead of Roon's for the filter
let filterShown = true;
// The filter sits under the page now (skin.rs, trying it out 2026-10-24):
// the Wrapped button and side menu are on top of it in the page's own
// colors, so they're never drawn in Roon's for it. (False: back to the
// filter over the page, with them in Roon's colors.)
const FILTER_UNDER_PAGE = true;
let roonNav = { page: "", albumId: null, lastAlbumId: null, available: false, navCount: 0 };
let wrappedStack = [];
// The pages gone back from (the mouse's forward button, newest last)
let wrappedForward = [];

// ===== Helpers =============================================================

function send(command, args) {
  return invoke(command, args).catch((err) => console.error(command, err));
}

// Long durations, like Roon's queue total: 3:08, 1:04:07, 15:04:59:16 (days first)
function formatLongTime(seconds) {
  const s = Math.max(0, Math.floor(seconds ?? 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const two = (n) => String(n).padStart(2, "0");
  if (days > 0) return `${days}:${two(hours)}:${two(minutes)}:${two(secs)}`;
  if (hours > 0) return `${hours}:${two(minutes)}:${two(secs)}`;
  return `${minutes}:${two(secs)}`;
}

// 188 -> "3:08"
function formatTime(seconds) {
  if (seconds == null || isNaN(seconds)) return "0:00";
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Updates a slider's accent fill (the --fill variable in wrapper.css)
function setFill(slider) {
  const min = Number(slider.min);
  const max = Number(slider.max);
  const pct = max > min ? ((Number(slider.value) - min) / (max - min)) * 100 : 0;
  slider.style.setProperty("--fill", `${pct}%`);
  barChanged(slider);
}

// ===== The hole ============================================================

// The hole's rectangle in CSS pixels, relative to the page (which fills the
// window's client area), plus whatever we show over it (the zone menu, the
// queue panel, the Wrapped button, menu and page), which has to stay part
// of the window. Rust turns them into real pixels.
function reportHole() {
  const rect = hole.getBoundingClientRect();
  const covers = [];
  const radii = []; // a cover's rounded corners are cut too, so Roon shows there
  for (const element of [zoneMenu, profileMenu, playlistMenu, queuePanel, stage, wrappedBtn, wrappedPageBtn, wrappedSide, wrapped]) {
    if (element.hidden) continue;
    const r = element.getBoundingClientRect();
    // The cut-out has hard edges, so the buttons keep theirs square and paint
    // the surroundings of their rounded faces in Roon's own colors instead
    const radius = parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
    covers.push([r.left, r.top, r.width, r.height]);
    radii.push(radius);
  }
  // (a walkthrough: the page goes over all of Roon, so its dimming reaches
  // Roon's corner by the Wrapped button too, while Roon's sidebar filter
  // stays on underneath; Roon's clicks wait)
  let dim = false;
  try {
    dim = !!onboardingRun;
  } catch {
    // (at startup, before the walkthrough code has run)
  }
  invoke("wrapper_hole", {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
    covers,
    radii,
    dim,
  }).catch(() => {});
}

const holeWatcher = new ResizeObserver(reportHole);
holeWatcher.observe(hole);
holeWatcher.observe(zoneMenu);
holeWatcher.observe(profileMenu);
holeWatcher.observe(playlistMenu);
holeWatcher.observe(queuePanel);
holeWatcher.observe(stage);
holeWatcher.observe(wrappedBtn);
holeWatcher.observe(wrappedPageBtn);
holeWatcher.observe(wrappedSide);
holeWatcher.observe(wrapped);
reportHole();

// Rust's one-line status: in the title bar when something's off, and in
// the middle while Roon isn't there yet (starting, or not found)
// Roon couldn't be started (Rust gave up after a few tries): Now Playing
// opens if there's a zone to show, otherwise the note says so, large
let lostHandled = false;
async function refreshStatus() {
  try {
    const s = await invoke("wrapper_status");
    const fine = s.open && s.roonFound;
    status.hidden = fine || !s.note;
    status.textContent = s.roonLost ? "Couldn't open Roon" : s.note;
    holeNote.textContent = s.roonFound ? "" : s.note || "Looking for Roon...";
    holeNote.classList.toggle("lost", !s.roonFound && !!s.roonLost);
    if (s.roonLost && !lostHandled) {
      lostHandled = true;
      if (zone) setStageOpen(true);
    } else if (!s.roonLost) {
      lostHandled = false;
    }
    setSidebar(fine ? s.sidebar : undefined, s.sidebarColor, fine, s.headerColor);
  } catch {
    status.hidden = true;
  }
}
refreshStatus();
setInterval(refreshStatus, 1000);

// ===== Rendering ===========================================================

let lastZones = null; // the last zones payload, to render again when the queue comes in

function render(payload) {
  lastZones = payload;
  zoneList = payload.zones;
  noteZoneSongs(payload.zones);
  zone = payload.zones.find((z) => z.zoneId === payload.selectedZoneId) ?? null;
  const np = zone?.nowPlaying;
  // Stopped with nothing loaded (Roon's output came back after Roon was
  // restarted, say), but a queue waiting: what Play will start, as Roon
  // itself shows it
  const next = !np && zone && queue.zoneId === zone.zoneId ? queue.items[0] : null;

  zoneName.textContent = zone ? zone.name : "No zone";

  // Roon's "On" / "Performed by" labels in Now Playing are for tracks only
  trackText.classList.toggle("track", !!np);
  paintArtLink();
  if (!zone) {
    showText("Roon: Toasted", "No zone", "");
  } else if (np) {
    showText(np.title, np.artist, np.album);
  } else if (next) {
    showText(next.title, next.artist, next.album);
  } else {
    showText("Nothing playing", zone.name, "");
  }
  showArt(np?.imageKey ?? next?.imageKey ?? null);

  seek.max = np?.length ?? 0;
  seek.disabled = !zone?.canSeek || !np?.length;
  length.textContent = formatTime(np?.length);
  updatePosition(np ? zone.seekPosition : 0);

  paintPrevious();
  nextBtn.disabled = !zone?.canNext;
  // (after a PC restart Roon can report a loaded zone as stopped with play
  // "not allowed", though play works, as Dialed Up's key shows: with
  // something loaded the button stays live)
  playPauseBtn.disabled = !zone || (!zone.canPlay && !zone.canPause && !np && !next);
  playPauseBtn.classList.toggle("playing", zone?.state === "playing");
  queuePanel.classList.toggle("paused", zone?.state !== "playing");
  document.body.classList.toggle("zone-paused", zone?.state !== "playing");
  shuffleBtn.disabled = !zone;
  repeatBtn.disabled = !zone;
  radioBtn.disabled = !zone;
  shuffleBtn.classList.toggle("on", !!zone?.shuffle);
  repeatBtn.classList.toggle("on", !!zone && zone.loopMode !== "disabled");
  repeatBtn.classList.toggle("one", zone?.loopMode === "loop_one");
  radioBtn.classList.toggle("on", !!zone?.autoRadio);

  const queued = zone?.queueItemsRemaining ?? 0;
  queueSummary.textContent = queued
    ? `${queued} ${queued === 1 ? "track" : "tracks"} remaining (${formatLongTime(zone.queueTimeRemaining)})`
    : "";
  updateQueueMore();

  renderOutput(zone?.outputs[0]);
  renderLibrary();
  for (const wave of Object.values(waves)) wave.setPlaying(zone?.state === "playing");
}

// Previous: lit where Roon allows it, and where the queue has songs before the playing one that Roon won't go
// back to (skipped ones, a Mirrored zone's from the living queue: zones.rs, roon_control, plays them itself)
function paintPrevious() {
  let history = false;
  try {
    history = !!zone?.nowPlaying && historyZone === zone.zoneId && queueHistory.some((s) => s.itemId != null);
  } catch {
    // (the queue's history isn't set up yet this early in the page's start)
  }
  previousBtn.disabled = !zone?.canPrevious && !history;
}

function showText(t, a, b) {
  title.textContent = t;
  artist.textContent = a;
  album.textContent = b;
  // (the album's year and the artist's country, for Now Playing's Track piece)
  if (a) artist.append(artistCountry);
  if (b) album.append(albumYear);
  loadPlayingExtras();
}

// ----- Now Playing's Track piece: the album's year after its name ("Harsh Generations (2007)") and the
// country the artist is from after theirs ("Grendel (Netherlands)"), each ticked in the layout editor with
// the piece selected, off unless ticked. Both come from Roon's library link (the playing album's card, and
// the artist's facts), asked once per song and only while one of them is ticked; they show in Now Playing
// only (wrapper.css: .with-year, .with-country on the piece). -----
const albumYear = document.createElement("span");
albumYear.className = "album-year";
const artistCountry = document.createElement("span");
artistCountry.className = "artist-country";
const artistCountries = new Map(); // artist handle -> country, or "" when Roon has none
let playingExtrasKey = "";
function loadPlayingExtras(again = false) {
  let want, np, zoneId;
  try {
    const info = layout?.pieces?.info;
    want = { year: !!info?.year, country: !!info?.country };
    np = zone?.nowPlaying;
    zoneId = zone?.zoneId;
    if (!libraryReady) np = null;
  } catch {
    // (the layout isn't set up yet this early in the page's start)
    return;
  }
  const key = np && (want.year || want.country) ? `${zoneId}|${np.title}|${np.artist}|${np.album}|${want.year}|${want.country}` : "";
  if (key === playingExtrasKey && !again) return;
  if (key !== playingExtrasKey) albumYear.textContent = artistCountry.textContent = "";
  playingExtrasKey = key;
  if (!key) return;
  const still = () => playingExtrasKey === key;
  const lower = (s) => (s || "").trim().toLowerCase();
  (async () => {
    // (the library link can be a moment behind the zone at a song change: asked again until its album
    // is the one playing)
    let card = null;
    for (let tries = 0; tries < 4 && still(); tries++) {
      card = await invoke("library_playing_album", { zoneId }).catch(() => null);
      if (card && (!np.album || lower(card.title) === lower(np.album))) break;
      card = null;
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (!card || !still()) return;
    if (want.year && card.year) albumYear.textContent = ` (${card.year})`;
    if (!want.country || !card.performerHandle) return;
    let country = artistCountries.get(card.performerHandle);
    if (country === undefined) {
      country = await invoke("library_artist_facts", { handle: card.performerHandle })
        .then((f) => f?.country || "")
        .catch(() => null);
      if (country != null) artistCountries.set(card.performerHandle, country);
    }
    if (still() && country) artistCountry.textContent = ` (${country})`;
  })();
}

function showArt(imageKey) {
  if (imageKey === artKey) return;
  artKey = imageKey;
  for (const [img, missing, size] of [
    [art, artMissing, 200],
    [stageArt, stageArtMissing, 1200],
  ]) {
    img.hidden = !imageKey;
    missing.hidden = !!imageKey;
    if (imageKey) img.src = convertFileSrc(imageKey, "roonimg") + `?width=${size}&height=${size}`;
    else img.removeAttribute("src");
  }
  stageBg.style.backgroundImage = imageKey ? `url("${stageArt.src}")` : "";
  artEdge.style.setProperty("--art", imageKey ? `url("${stageArt.src}")` : "none");
  applyColors();
}

// Art that fails to load gets the logo stand-in
art.addEventListener("error", () => {
  art.hidden = true;
  artMissing.hidden = false;
});
stageArt.addEventListener("error", () => {
  stageArt.hidden = true;
  stageArtMissing.hidden = false;
  layoutStage(); // (no Blur edge round the stand-in)
});

function updatePosition(seconds) {
  if (draggingSeek) return; // don't fight the user's drag
  seek.value = seconds ?? 0;
  elapsed.textContent = formatTime(seconds);
  setFill(seek);
}

function renderOutput(output) {
  const vol = output?.volume;
  const fixed = vol == null;
  volume.hidden = fixed;
  muteBtn.hidden = fixed;
  if (!output) {
    volumeValue.textContent = "";
    return;
  }
  if (fixed) {
    volumeValue.textContent = "Fixed volume";
    return;
  }
  muteBtn.classList.toggle("muted", vol.isMuted);
  if (!draggingVolume) {
    volume.min = vol.min;
    volume.max = vol.max;
    volume.step = vol.step || 1;
    volume.value = vol.value;
    setFill(volume);
    showVolume(vol.value, vol.kind);
  }
}

function showVolume(value, kind) {
  volumeValue.textContent = kind === "db" ? `${value} dB` : `${value}`;
}

// (Toast & Jams is in album colors whatever the app is on, while it is open: `colorsForced`)
let colorsForced = false;
// Album colors, when the Toaster uses them
async function applyColors() {
  const key = artKey;
  let hue = null;
  // Worked out even when the app isn't on album colors: Now Playing's bars
  // can use it on their own
  if (key) {
    try {
      hue = await albumHue(key);
    } catch (err) {
      console.warn("album colors", err);
    }
    if (key !== artKey) return; // the art changed meanwhile
  }
  const palette = hue ? albumPalette(hue, darkScheme.matches) : null;
  albumAccent = palette?.["--accent"] ?? null;
  paintColors(
    document.documentElement,
    (colorsMode === "album" || colorsForced) && palette ? palette : colorsMode === "custom" ? customPalette(customAccent, customBackground, darkScheme.matches) : {},
  );
  layoutStage();
}

function applySettings(settings) {
  bgHistory = Array.isArray(settings.backgroundImages) ? settings.backgroundImages : [];
  if (!bgFileList.hidden) fillBgFiles();
  const colorsChanged =
    settings.shownColors !== colorsMode ||
    settings.shownAccent !== customAccent ||
    settings.shownBackground !== customBackground;
  // (the colors to show: the profile in use's own if it has any, else the
  // general ones; settings.rs works that out)
  colorsMode = settings.shownColors;
  customAccent = settings.shownAccent;
  customBackground = settings.shownBackground;
  addMode = settings.libraryAddMode;
  banButton = !!settings.banButton;
  playerLinksWrapped = !!settings.playerLinksWrapped;
  artOpensAlbum = settings.artOpensAlbum !== false;
  paintArtLink();
  rememberPlayer = settings.wrapperRememberPlayer !== false;
  if (colorsChanged) applyColors();
  renderLibrary();
  loadLayout(settings.wrapperStage);
  restorePlayer();
}

// ===== Remember Player =====================================================
//
// Now Playing comes back as it was left, even after a restart (Settings >
// The Wrapper > Remember Player). Off, it's closed whenever the Wrapper
// closes, so it opens on Roon's page, as Roon itself does.

const PLAYER_OPEN_KEY = "wrapper.playerOpen";
let rememberPlayer = true;
let playerRestored = false;

function savePlayerOpen(open) {
  try {
    localStorage.setItem(PLAYER_OPEN_KEY, open ? "1" : "0");
  } catch {}
}

// Once, when the page starts: Now Playing back open if it was left open
function restorePlayer() {
  if (playerRestored) return;
  playerRestored = true;
  let wasOpen = false;
  try {
    wasOpen = localStorage.getItem(PLAYER_OPEN_KEY) === "1";
  } catch {}
  if (rememberPlayer && wasOpen) setStageOpen(true);
}

listen("wrapper-parked", () => {
  if (!rememberPlayer && !stage.hidden && !editing) setStageOpen(false);
});

// ===== Controls ============================================================

// Play or pause outright (not "playpause"): a stopped zone, with its
// output just back, starts with Play
playPauseBtn.addEventListener("click", () => {
  if (!zone) return;
  // (Roon saying neither play nor pause is allowed: playpause, as Dialed
  // Up's key sends, which Roon takes as play on a stopped zone)
  const action = zone.state === "playing" ? "pause" : zone.canPlay ? "play" : "playpause";
  invoke("roon_control", { zoneId: zone.zoneId, action }).catch((err) => {
    console.warn("roon_control", action, err);
    if (!wrapped.hidden) wrappedToast(`Roon didn't start playing: ${err}`);
  });
});
previousBtn.addEventListener("click", () => {
  if (zone) send("roon_control", { zoneId: zone.zoneId, action: "previous" });
});
nextBtn.addEventListener("click", () => {
  if (zone) send("roon_control", { zoneId: zone.zoneId, action: "next" });
});
shuffleBtn.addEventListener("click", () => {
  if (zone) send("roon_zone_settings", { zoneId: zone.zoneId, shuffle: !zone.shuffle });
});

// Repeat cycles like Roon: off -> repeat all -> repeat one -> off
const NEXT_LOOP = { disabled: "loop", loop: "loop_one", loop_one: "disabled" };
repeatBtn.addEventListener("click", () => {
  if (zone) send("roon_zone_settings", { zoneId: zone.zoneId, loopMode: NEXT_LOOP[zone.loopMode] });
});
radioBtn.addEventListener("click", () => {
  if (zone) send("roon_zone_settings", { zoneId: zone.zoneId, autoRadio: !zone.autoRadio });
});

muteBtn.addEventListener("click", () => {
  const output = zone?.outputs[0];
  if (output?.volume) {
    send("roon_mute", { outputId: output.outputId, muted: !output.volume.isMuted });
  }
});

// Progress bar: preview while dragging, seek when released
seek.addEventListener("input", () => {
  draggingSeek = true;
  elapsed.textContent = formatTime(Number(seek.value));
  setFill(seek);
});
seek.addEventListener("change", () => {
  draggingSeek = false;
  if (zone) send("roon_seek", { zoneId: zone.zoneId, seconds: Number(seek.value) });
});

// Volume: live updates while dragging (at most ~7 per second), final one on release
let lastVolumeSend = 0;
function sendVolume() {
  const output = zone?.outputs[0];
  if (!output?.volume) return;
  lastVolumeSend = Date.now();
  send("roon_set_volume", { outputId: output.outputId, value: Number(volume.value) });
}
volume.addEventListener("input", () => {
  draggingVolume = true;
  setFill(volume);
  showVolume(Number(volume.value), zone?.outputs[0]?.volume?.kind);
  if (Date.now() - lastVolumeSend > 150) sendVolume();
});
volume.addEventListener("change", () => {
  sendVolume();
  draggingVolume = false;
});

// Art or text: Now Playing
$("#info").addEventListener("click", () => (stage.hidden ? setStageOpen(true) : closeStage()));

// In Now Playing the track text links to Roon's pages, like in Roon's own
// player: the click goes to the same link in Roon's player screen (kept open
// behind ours, see wrapper.rs), Roon goes to the page, and ours closes to
// show it
let linking = false;
for (const [link, which] of [[title, "title"], [album, "album"], [artist, "artist"]]) {
  link.addEventListener("click", async (event) => {
    if (stage.hidden || editing || !trackText.classList.contains("track")) return;
    event.stopPropagation();
    // One at a time: more clicks while one is on its way do nothing
    if (linking) return;
    linking = true;
    try {
      await followPlayerLink(which);
    } catch (err) {
      console.error("wrapper_roon_link", err);
    } finally {
      linking = false;
    }
  });
}

// The album art in Now Playing links as the album's name does: a click on
// it opens the playing song's album (Roon's page or Wrapped's, as "Now
// Playing links" says). Off with "Album art" under Now Playing links
// (Wrapped's Settings, General).
function paintArtLink() {
  stage.classList.toggle("art-links", artOpensAlbum && !!zone?.nowPlaying);
}
for (const cover of [stageArt, stageArtMissing]) {
  cover.addEventListener("click", async (event) => {
    if (!artOpensAlbum || stage.hidden || editing || !trackText.classList.contains("track")) return;
    event.stopPropagation();
    if (linking) return;
    linking = true;
    try {
      await followPlayerLink("album");
    } catch (err) {
      console.error("album art link", err);
    } finally {
      linking = false;
    }
  });
}

// Where a link in Now Playing goes. With "Now Playing links" set to
// Wrapped (Settings, General): Wrapped's own page of the album or artist.
// Else Roon's: its link is clicked, unless it says something else than
// ours (Roon's window on another zone than this player: wrapper.rs reads
// the link first); then Roon's search finds the page, as "Open in Roon"
// on a Wrapped page does.
// A line right under the track's text in Now Playing (where the click
// was), lined up as the text is; the caller takes it away again
function linkNote(text) {
  stage.querySelector(".stage-link-note")?.remove();
  const note = document.createElement("div");
  note.className = "stage-link-note";
  const pill = document.createElement("span");
  pill.textContent = text;
  note.append(pill);
  const box = trackText.getBoundingClientRect();
  note.style.left = `${box.left}px`;
  note.style.top = `${box.bottom + 10}px`;
  note.style.width = `${box.width}px`;
  note.style.textAlign = getComputedStyle(artist).textAlign;
  stage.append(note);
  return note;
}

async function followPlayerLink(which) {
  const np = zone?.nowPlaying;
  const firstArtist = (np?.artist || "").split(" / ")[0].trim();
  if (playerLinksWrapped && libraryReady && np) {
    let card;
    try {
      card = await invoke("library_playing_album", { zoneId: zone.zoneId });
    } catch (err) {
      return wrappedToastStage(String(err));
    }
    if (which === "artist" && !card.performerHandle) return wrappedToastStage("Roon didn't say who the artist is.");
    return openWrappedFromStage(which === "artist" ? { page: "artist", handle: card.performerHandle } : { page: "album", handle: card.handle });
  }
  const expect = which === "artist" ? firstArtist : which === "album" ? np?.album : np?.title;
  // Ours stays open if the link wasn't found on Roon's player screen
  const result = await invoke("wrapper_roon_link", { which, expect: expect || null });
  if (result === "clicked") return dropStage();
  if (result !== "different") return;
  const pick = which === "artist" ? firstArtist : np.album;
  if (!pick) return;
  const text = which === "artist" ? pick : `${firstArtist} ${pick}`.trim();
  // (Now Playing stays up, with a line saying so, until Roon's search is
  // done and its page has come to rest, as a Wrapped page does)
  const note = linkNote(`Opening ${pick} in Roon...`);
  let picked = false;
  try {
    picked = await invoke("wrapper_open_in_roon", { text, pick });
  } finally {
    note.remove();
  }
  await dropStage();
  if (!picked) wrapperToast(`Roon's results for ${text}; nothing matched "${pick}" exactly.`);
}

// ===== Now Playing (the stage) =============================================
//
// Covers Roon and the player bar with big album art and the bar's own
// controls (the track's text, transport, seek, zone and volume), which move
// into the stage while it's open and back to the bar when it closes. Each
// is a "piece" with its own place, size and visibility. "Edit layout" lets
// the user drag pieces around, resize them by their handles, hide them, set
// text alignment, the volume's direction and the background; the layout is
// saved in Settings (wrapperStage).
//
// A piece's place is a fraction of the stage's free space (0 = against the
// left/top edge, 0.5 = centered, 1 = against the right/bottom edge), so
// centered things stay centered and bottom things stay at the bottom at
// any window size. Sizes are fractions too: text and control size of the
// stage's height, widths of its width, the art (always square) of its
// shorter side, the volume's length of its height when vertical and width
// when horizontal.

const PIECES = {
  art: { kind: "square" },
  info: { kind: "box", node: ".text", text: true },
  transport: { kind: "auto", node: ".transport", icons: true },
  seek: { kind: "box", node: ".progress", text: true, bar: true },
  // (the light leaves the zone's row for a piece of its own; listed first so
  // it's taken out before the row moves)
  quality: { kind: "auto", node: "#quality", text: true },
  zone: { kind: "auto", node: "#zone-row", text: true, icons: true },
  volume: { kind: "bar", node: ".volume-row", text: true, icons: true, bar: true },
  // Wrapped's title and buttons (its own control, inside the piece). Its
  // icons are the app's own drawings, the same in every pack, so the
  // editor offers it no icon pack (`ownIcons`); the icon edge still applies
  wrapped: { kind: "auto", node: "#wrapped-piece", text: true, icons: true, ownIcons: true },
  // The queue as a piece: a box with a height of its own (`h`, of the
  // stage's), which the queue panel's contents move into while it shows
  // (placeQueueBox). Off unless switched on in the editor.
  queue: { kind: "box" },
};
const DEFAULT_ICONS = "lucide";
// The app's own accent (wrapper.css), for bars set to the app's color
const APP_ACCENT = "#7b5fc7";
// The app's accent as the Colors setting has it: the purple, or Custom's
function appAccent() {
  return colorsMode === "custom" ? customAccent : APP_ACCENT;
}
let albumAccent = null; // the playing album's accent, whatever the app's Colors setting
// Fonts shipped with the app (fonts.css), offered before the PC's own
const BUNDLED_FONTS = ["Lato", "Inter", "Montserrat", "Oswald", "Bebas Neue", "Playfair Display", "Gloock", "JetBrains Mono"];
const DEFAULT_FONT = "Lato";
const PIECE_IDS = Object.keys(PIECES);
const BG_FILLS = ["solid", "vertical", "horizontal", "diagonal", "reverse-diagonal", "radial"];
const BG_FITS = ["fill", "center", "stretch", "custom"];
const LAYOUT_VERSION = 2;
// A black edge on a piece's text or icons: "none", "stroke" (an outline)
// or "glow", and its thickness in px
const NO_TEXT_EDGE = { textEdge: "none", textEdgeSize: 2 };
const NO_ICON_EDGE = { iconEdge: "none", iconEdgeSize: 2 };
const DEFAULT_LAYOUT = {
  // The layout's shape (width over height), locked in when it's first
  // edited: the pieces sit in a frame of this shape, as big as fits and
  // centered, so a different window shape only adds space at the sides or
  // top and bottom. Null (never edited): the whole window, as before.
  // (the shape Vulk's presets were made in, 2026-10-23)
  aspect: 1.8921,
  keepShape: true, // off: the pieces spread over the whole window, whatever its shape
  // A piece dropped against another (on a snap line) stays against it when
  // either changes size: an output's longer name pushes its neighbor along.
  // The piece keeps what it was dropped on as `snap`: { x, y }, each
  // { to: piece, mine, theirs } with "s" (left / top), "e" (right / bottom)
  // or "c" (center), and `gap` once the arrow keys moved it (how far from
  // there, of the stage's width or height); gone once it's dragged off the line.
  stick: true,
  barStyle: true, // the player bar uses these styles too (not the places)
  background: "art", // or "plain", or "custom" (customBg)
  // Background: Custom: a solid color, or a gradient between two; with kind
  // "image", a picture over it, placed by `fit` ("fill", "center",
  // "stretch", or "custom": `rect`, its left, top, width and height as
  // fractions of the stage)
  // (`blur`: the picture softened, in px)
  customBg: { kind: "color", fill: "solid", colors: ["#1b1b1f", "#3a2a5c"], image: null, fit: "fill", rect: null, blur: 0 },
  tint: false, // the album art or image recolored in the accent (or Custom colors' picked background)
  invertToggles: false, // "Invert colors": what's white takes the accent, and what has the accent turns white
  // Invert colors: Custom: the color in white's place, and the accent
  // (null: white, and the app's or album's accent, as On has them)
  invertCustom: false,
  invertPrimary: null,
  invertAccent: null,
  pieces: {
    // (edge: Blur edge, fading over edgeSize of the art's size, in and out)
    art: { visible: true, x: 0.5, y: 0.15, size: 0.83, edge: false, edgeSize: 0.08 },
    info: { visible: true, x: 0.02, y: 0.97, w: 0.3, size: 0.0173, align: "left", lines: 1, font: DEFAULT_FONT, ...NO_TEXT_EDGE },
    transport: { visible: true, x: 0.5, y: 0.942, size: 0.0173, icons: DEFAULT_ICONS, play: "circle", ...NO_ICON_EDGE },
    seek: { visible: true, x: 0.5, y: 0.988, w: 0.39, size: 0.0173, font: DEFAULT_FONT, bar: "line", mirror: true, side: "top", labelScale: 1, ...NO_TEXT_EDGE },
    // anchor "transport": sits just right of the controls, whatever the
    // window's size, until it's moved (then null, and x / y count)
    quality: { visible: true, anchor: "transport", x: 0.87, y: 0.925, size: 0.016, format: false, formatSide: "right", font: DEFAULT_FONT, ...NO_TEXT_EDGE },
    zone: { visible: true, x: 0.985, y: 0.975, size: 0.024, font: DEFAULT_FONT, icons: DEFAULT_ICONS, ...NO_TEXT_EDGE, ...NO_ICON_EDGE },
    volume: { visible: true, x: 0.99, y: 0.45, len: 0.78, size: 0.0173, vertical: true, font: DEFAULT_FONT, icons: DEFAULT_ICONS, bar: "line", mirror: true, side: "top", labelScale: 1, ...NO_TEXT_EDGE, ...NO_ICON_EDGE },
    wrapped: { visible: true, x: 0.015, y: 0.03, size: 0.0173, font: DEFAULT_FONT, ...NO_TEXT_EDGE, ...NO_ICON_EDGE },
    // (it comes snapped to the album art's right side, top to top, until it's moved)
    queue: { visible: false, x: 0.8, y: 0.15, w: 0.22, h: 0.7, size: 0.0173, nowAt: 0.15, scrollbar: true, snap: { x: { to: "art", mine: "s", theirs: "e", gap: 0.01 }, y: { to: "art", mine: "s", theirs: "s" } } },
  },
};
const ASPECT_RANGE = [0.2, 6]; // the narrowest and widest shape kept
const MIN_ART = 48; // px
const MIN_TEXT_SIZE = 9; // px
const MIN_LENGTH = 60; // px, the narrowest a width or length can be dragged
const MAX_SIZE = { square: 1, box: 0.3, auto: 0.15, bar: 0.15 }; // of the stage
const SNAP = 7; // px
const DRAG_START = 4; // px the mouse moves before a pressed piece follows it

// ----- Profiles -----
//
// A profile is a saved layout with a name. Presets ship with the app and
// can't be overwritten (changes to one are saved as a new profile); the
// user's own can be saved over, renamed and deleted. Settings keep the
// working layout (with any unsaved changes), which profile it came from,
// and the user's profiles.
const PRESETS = [
  // Vulk's set (2026-10-23), made in the editor and copied from his
  // settings: Default (DEFAULT_LAYOUT), Default Waveform, Waves, Waves
  // Large, then the rest
  { id: "default", name: "Default", layout: DEFAULT_LAYOUT },
  { id: "default-waveform", name: "Default Waveform", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 0.83,
        "visible": true,
        "x": 0.500347947112039,
        "y": 0.2217391304347826
      },
      "info": {
        "align": "left",
        "font": "Lato",
        "lines": 1,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.3,
        "x": 0.02,
        "y": 0.97
      },
      "quality": {
        "anchor": "transport",
        "font": "Lato",
        "format": false,
        "formatSide": "right",
        "size": 0.016,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.87,
        "y": 0.925
      },
      "seek": {
        "anchor": null,
        "bar": "roon",
        "font": "Lato",
        "labelScale": 1.2352941176470589,
        "mirror": true,
        "side": "top",
        "size": 0.014004761904761904,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.437890625,
        "waveDynamics": "natural",
        "waveform": true,
        "x": 0.5003474635163307,
        "y": 0.9922178988326849
      },
      "transport": {
        "anchor": null,
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "play": "circle",
        "size": 0.0173,
        "visible": true,
        "x": 0.5,
        "y": 0.9340141398271798
      },
      "volume": {
        "bar": "line",
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "labelScale": 1,
        "len": 0.78,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "vertical": true,
        "visible": true,
        "x": 0.99,
        "y": 0.45
      },
      "wrapped": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.015,
        "y": 0.03
      },
      "zone": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "size": 0.024,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.985,
        "y": 0.975
      }
    }
  } },
  { id: "waves", name: "Waves", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "size": 0.83,
        "visible": true,
        "x": 0.5,
        "y": 0.15
      },
      "info": {
        "align": "left",
        "font": "Lato",
        "lines": 1,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.2633,
        "x": 0.0191,
        "y": 0.9703
      },
      "quality": {
        "anchor": "transport",
        "font": "Lato",
        "format": false,
        "formatSide": "right",
        "size": 0.016,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.87,
        "y": 0.925
      },
      "seek": {
        "bar": "wave",
        "font": "Lato",
        "labelScale": 1,
        "mirror": true,
        "side": "top",
        "size": 0.0138,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.4418,
        "waveAlive": true,
        "waveform": true,
        "x": 0.5,
        "y": 0.9891
      },
      "transport": {
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "play": "circle",
        "size": 0.0173,
        "visible": true,
        "x": 0.5,
        "y": 0.9289
      },
      "volume": {
        "bar": "wave",
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "labelScale": 1,
        "len": 0.7361,
        "mirror": true,
        "side": "top",
        "size": 0.013,
        "textEdge": "none",
        "textEdgeSize": 2,
        "vertical": true,
        "visible": true,
        "x": 0.99,
        "y": 0.4398
      },
      "wrapped": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.015,
        "y": 0.03
      },
      "zone": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "size": 0.024,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.985,
        "y": 0.975
      }
    }
  } },
  { id: "waves-large", name: "Waves Large", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": true,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 0.9106,
        "visible": true,
        "x": 0.5007473841554559,
        "y": 0.02666666666666667
      },
      "info": {
        "align": "left",
        "anchor": null,
        "font": "Inter",
        "lines": 2,
        "size": 0.023084375,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.3328229166666667,
        "x": 0.028154327424400417,
        "y": 0.9350993377483444
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "left",
        "size": 0.011733333333333332,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9072894550601556,
        "y": 0.939477303988996
      },
      "seek": {
        "bar": "wave",
        "font": "Inter",
        "labelScale": 0.5548812207386855,
        "mirror": false,
        "side": "top",
        "size": 0.02396909375,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.9953,
        "waveform": true,
        "x": 0.5714285714285714,
        "y": 1
      },
      "transport": {
        "anchor": null,
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "play": "plain",
        "size": 0.0173,
        "visible": true,
        "x": 0.5,
        "y": 0.9710327455919396
      },
      "volume": {
        "anchor": null,
        "bar": "wave",
        "font": "Inter",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "labelScale": 1,
        "len": 0.8374,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "vertical": true,
        "visible": true,
        "x": 0.9979806138933764,
        "y": 0.3181818181818182
      },
      "wrapped": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.015,
        "y": 0.03
      },
      "zone": {
        "font": "Inter",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "size": 0.024,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9894,
        "y": 0.9499
      }
    }
  } },
  { id: "dual-large", name: "Dual Large", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "size": 0.8892369501466276,
        "visible": true,
        "x": 0.49594594594594593,
        "y": 0.1566265060240964
      },
      "info": {
        "align": "left",
        "font": "Inter",
        "lines": 2,
        "size": 0.0249,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.359,
        "x": 0.0238,
        "y": 0.9374
      },
      "quality": {
        "anchor": "transport",
        "font": "Lato",
        "format": true,
        "formatSide": "right",
        "size": 0.01740100390407139,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.8936473947180585,
        "y": 0.9496503496503496
      },
      "seek": {
        "bar": "dots",
        "color": "album",
        "customColor": "#5e84c9",
        "font": "Inter",
        "labelScale": 0.9464285714285716,
        "mirror": false,
        "side": "top",
        "size": 0.020889342172361033,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.9888734353268428,
        "waveAlive": true,
        "waveLoud": false,
        "waveform": true,
        "x": 0.5,
        "y": 1
      },
      "transport": {
        "iconEdge": "stroke",
        "iconEdgeSize": 1,
        "icons": "phosphor",
        "play": "plain",
        "size": 0.02289503968253968,
        "visible": true,
        "x": 0.49701195219123506,
        "y": 0.979015918958032
      },
      "volume": {
        "bar": "spectrum",
        "font": "Inter",
        "iconEdge": "none",
        "iconEdgeSize": 1,
        "icons": "phosphor",
        "labelScale": 0.5949367088607594,
        "len": 0.874826147426982,
        "mirror": false,
        "side": "bottom",
        "size": 0.02907872340425532,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "vertical": false,
        "visible": true,
        "x": 0.4829545454545454,
        "y": 0
      },
      "wrapped": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.015,
        "y": 0.03
      },
      "zone": {
        "font": "Inter",
        "format": true,
        "iconEdge": "none",
        "iconEdgeSize": 1,
        "icons": "phosphor",
        "size": 0.036608,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9936507936507936,
        "y": 0.90711175616836
      }
    }
  } },
  { id: "narrow-album-art", name: "Narrow Album Art", layout: {
    "aspect": 0.6739,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 1,
        "visible": true,
        "x": 1,
        "y": 0.19020069761879316
      },
      "info": {
        "align": "center",
        "anchor": null,
        "font": "Lato",
        "lines": 1,
        "size": 0.023928971962616823,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.9874826147426982,
        "x": 0.5,
        "y": 0.8915094339622641
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "below",
        "size": 0.011733333333333332,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.4996345029239766,
        "y": 0.7785852713178295
      },
      "seek": {
        "anchor": null,
        "bar": "art",
        "font": "Lato",
        "labelScale": 0.8635488923696579,
        "mirror": false,
        "side": "bottom",
        "size": 0.016026886401326698,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.995827538247566,
        "waveform": false,
        "x": 0.5,
        "y": 0.7807061163600199
      },
      "transport": {
        "anchor": null,
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "play": "plain",
        "size": 0.028246586720867207,
        "visible": true,
        "x": 0.5,
        "y": 0.9927685950413224
      },
      "volume": {
        "anchor": null,
        "bar": "dots",
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "labelScale": 1.0307692307692309,
        "len": 0.9965229485396384,
        "mirror": true,
        "side": "top",
        "size": 0.01678358208955224,
        "textEdge": "none",
        "textEdgeSize": 2,
        "vertical": false,
        "visible": true,
        "x": 0.4,
        "y": 0
      },
      "wrapped": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.011413194444444445,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.007922535211267605,
        "y": 0.047081902893575285
      },
      "zone": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "size": 0.01464406779661017,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 1,
        "y": 0.03152279340446169
      }
    }
  } },
  { id: "contour", name: "Contour", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 0.8670387654071529,
        "visible": true,
        "x": 0.5150289017341041,
        "y": 0.05357142857142857
      },
      "info": {
        "align": "left",
        "anchor": null,
        "font": "Inter",
        "lines": 2,
        "size": 0.0217875,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.314125,
        "x": 0.0324573199917945,
        "y": 0.9210526315789472
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "left",
        "size": 0.011733333333333332,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.8725302740599108,
        "y": 0.9136029411764706
      },
      "seek": {
        "anchor": null,
        "bar": "contour",
        "font": "Inter",
        "labelScale": 0.5,
        "mirror": false,
        "side": "top",
        "size": 0.02709538461538461,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.9953,
        "waveAlive": true,
        "waveDynamics": "more",
        "waveLoud": true,
        "waveform": true,
        "x": 0.5,
        "y": 0.9991809991809992
      },
      "transport": {
        "anchor": null,
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "play": "plain",
        "size": 0.018684,
        "visible": true,
        "x": 0.5103092783505154,
        "y": 0.9443037974683544
      },
      "volume": {
        "anchor": null,
        "bar": "ribbon",
        "font": "Inter",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "labelScale": 1,
        "len": 0.8374,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "vertical": true,
        "visible": true,
        "x": 0.9974093264248703,
        "y": 0.3759124087591241
      },
      "wrapped": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.018344308560677328,
        "y": 0.029712163416898793
      },
      "zone": {
        "anchor": null,
        "font": "Inter",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "size": 0.024,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9535836177474404,
        "y": 0.9234629861982434
      }
    }
  } },
  { id: "illuminated", name: "Illuminated", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 0.8846927871772039,
        "visible": true,
        "x": 0.5,
        "y": 0.08974358974358974
      },
      "info": {
        "align": "left",
        "anchor": null,
        "font": "Lato",
        "lines": 1,
        "size": 0.023928971962616823,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.41495327102803736,
        "x": 0.02403204272363151,
        "y": 0.970954356846473
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "left",
        "size": 0.016,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9045584045584044,
        "y": 0.9707520891364902
      },
      "seek": {
        "anchor": null,
        "bar": "beam",
        "font": "Lato",
        "labelScale": 1,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.5359375,
        "waveform": true,
        "x": 0.5025252525252525,
        "y": 0.9219858156028368
      },
      "transport": {
        "anchor": null,
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "play": "plain",
        "size": 0.02422,
        "visible": true,
        "x": 0.5,
        "y": 0.989855072463768
      },
      "volume": {
        "anchor": null,
        "bar": "contour",
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "labelScale": 0.5,
        "len": 1,
        "mirror": false,
        "side": "bottom",
        "size": 0.04306595744680851,
        "textEdge": "none",
        "textEdgeSize": 2,
        "vertical": false,
        "visible": true,
        "x": 0,
        "y": 0
      },
      "wrapped": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.020141766497461928,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.016,
        "y": 0.1441270073526722
      },
      "zone": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "size": 0.024,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.985,
        "y": 0.975
      }
    }
  } },
  { id: "ribbon", name: "Ribbon", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "anchor": null,
        "size": 0.8913827922077922,
        "visible": true,
        "x": 0.500728862973761,
        "y": 0.09782608695652174
      },
      "info": {
        "align": "left",
        "anchor": null,
        "font": "Inter",
        "lines": 2,
        "size": 0.0238625,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.3440416666666667,
        "x": 0.024390243902439025,
        "y": 0.9268617021276596
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "left",
        "size": 0.011733333333333332,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.8970588235294118,
        "y": 0.9327731092436976
      },
      "seek": {
        "anchor": null,
        "bar": "ribbon",
        "font": "Inter",
        "labelScale": 0.5,
        "mirror": false,
        "side": "top",
        "size": 0.02709538461538461,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "w": 0.9953,
        "waveAlive": true,
        "waveLoud": true,
        "waveform": true,
        "x": 0.5,
        "y": 0.9986876640419948
      },
      "transport": {
        "anchor": null,
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "play": "plain",
        "size": 0.0173,
        "visible": true,
        "x": 0.5,
        "y": 0.9584382871536524
      },
      "volume": {
        "anchor": null,
        "bar": "particles",
        "font": "Inter",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "labelScale": 1,
        "len": 0.8374,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "vertical": true,
        "visible": true,
        "x": 0.9975767366720516,
        "y": 0.26590909090909093
      },
      "wrapped": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.018344308560677328,
        "y": 0.029712163416898793
      },
      "zone": {
        "anchor": null,
        "font": "Inter",
        "iconEdge": "glow",
        "iconEdgeSize": 2,
        "icons": "phosphor",
        "size": 0.024,
        "textEdge": "glow",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.9795839753466872,
        "y": 0.9428066037735848
      }
    }
  } },
  { id: "electric", name: "Electric", layout: {
    "aspect": 1.8921,
    "background": "art",
    "barStyle": true,
    "invertToggles": false,
    "keepShape": true,
    "pieces": {
      "art": {
        "size": 0.83,
        "visible": true,
        "x": 0.5,
        "y": 0.15
      },
      "info": {
        "align": "left",
        "anchor": null,
        "font": "Lato",
        "lines": 1,
        "size": 0.01993898305084746,
        "textEdge": "glow",
        "textEdgeSize": 1,
        "visible": true,
        "w": 0.34576271186440677,
        "x": 0.0382089552238806,
        "y": 0.8926829268292683
      },
      "quality": {
        "anchor": null,
        "font": "Lato",
        "format": true,
        "formatSide": "right",
        "size": 0.016,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.017806267806267807,
        "y": 0.9435933147632312
      },
      "seek": {
        "anchor": null,
        "bar": "glow",
        "font": "Lato",
        "labelScale": 0.784,
        "mirror": true,
        "side": "top",
        "size": 0.01865129980563654,
        "textEdge": "glow",
        "textEdgeSize": 1,
        "visible": true,
        "w": 0.9895688456189152,
        "waveAlive": true,
        "waveform": true,
        "x": 0.5333333333333333,
        "y": 1
      },
      "transport": {
        "anchor": null,
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "play": "plain",
        "size": 0.0173,
        "visible": true,
        "x": 0.5,
        "y": 0.9277297721916732
      },
      "volume": {
        "anchor": null,
        "bar": "neon",
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "labelScale": 1,
        "len": 0.78,
        "mirror": true,
        "side": "top",
        "size": 0.0173,
        "textEdge": "glow",
        "textEdgeSize": 1,
        "vertical": true,
        "visible": true,
        "x": 0.9856218547807332,
        "y": 0.3393939393939394
      },
      "wrapped": {
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "size": 0.0173,
        "textEdge": "none",
        "textEdgeSize": 2,
        "visible": true,
        "x": 0.015,
        "y": 0.03
      },
      "zone": {
        "anchor": null,
        "font": "Lato",
        "iconEdge": "none",
        "iconEdgeSize": 2,
        "icons": "lucide",
        "size": 0.024,
        "textEdge": "glow",
        "textEdgeSize": 1,
        "visible": true,
        "x": 0.9848942598187312,
        "y": 0.9240506329113924
      }
    }
  } },
];
let profiles = []; // the user's: { id, name, layout }
let activeProfile = "default";

const pieces = Object.fromEntries(PIECE_IDS.map((id) => [id, stage.querySelector(`[data-piece="${id}"]`)]));
// The player bar's controls that become pieces (the same elements move)
const CONTROLS = Object.fromEntries(PIECE_IDS.filter((id) => PIECES[id].node).map((id) => [id, $(PIECES[id].node)]));
let layout = structuredClone(DEFAULT_LAYOUT);
let editing = false;
let selected = null; // the piece being edited
let drag = null; // a move or resize in progress
const parked = {}; // where each moved control came from, to put it back

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
// Where a piece sits as a fraction of the free space, and back
const toFraction = (pos, total, extent) => (total > extent ? clamp(pos / (total - extent), 0, 1) : 0);
const fromFraction = (fraction, total, extent) => Math.round(fraction * Math.max(0, total - extent));

// Resize handles: corners on every piece (scale it), sides where there's a
// width or length to change
function makeHandles(id) {
  const el = pieces[id];
  for (const old of el.querySelectorAll(".handle")) old.remove();
  const p = layout.pieces[id];
  const kind = PIECES[id].kind;
  // Seek and volume: the ends change the length, the sides the thickness
  const dirs = PIECES[id].bar ? ["n", "s", "w", "e"] : ["nw", "ne", "sw", "se"];
  if (!PIECES[id].bar && kind === "box") dirs.push("w", "e");
  if (id === "queue") dirs.push("n", "s");
  for (const dir of dirs) {
    const handle = document.createElement("span");
    handle.className = `handle ${dir}`;
    handle.dataset.dir = dir;
    el.append(handle);
  }
}
PIECE_IDS.forEach(makeHandles);

function setStageOpen(open) {
  if (open === !stage.hidden) return;
  savePlayerOpen(open);
  if (open) {
    // The bar's controls come in
    for (const id of PIECE_IDS) {
      const { node } = PIECES[id];
      if (!node) continue;
      const control = $(node);
      const placeholder = document.createComment(`${id} is in Now Playing`);
      control.replaceWith(placeholder);
      pieces[id].querySelector(".piece-content").append(control);
      parked[id] = { control, placeholder };
    }
    // (the heart comes along by the title, where it always is: Roon's way)
  } else {
    if (editing) setEditing(false);
    dropWaves();
    for (const id of PIECE_IDS) {
      const home = parked[id];
      if (!home) continue;
      home.placeholder.replaceWith(home.control);
      delete parked[id];
    }
  }
  stage.hidden = !open;
  $("#stage-minimize").hidden = !open;
  // Roon's own player screen opens and closes along (wrapper.rs), so its
  // links are there for ours
  send("wrapper_roon_player", { open });
  layoutStage();
  applyIcons();
  // The Wrapped buttons over Roon have no place over Now Playing
  layoutWrapped();
  reportHole();
  // (the player's walkthrough, the first time; a page's stops)
  onboardingStage(open);
}

// ----- Icon packs -----
//
// Each icon's <svg> in the player bar is Lucide's; while Now Playing is
// open, a piece's pack (ICON_PACKS, icons.js) replaces what's inside it.
// Which svg is which: by its button and class.

const ICON_SLOTS = [
  ["transport", "#shuffle svg", "shuffle"],
  ["transport", "#previous svg", "previous"],
  ["transport", "#play-pause .icon-play", "play"],
  ["transport", "#play-pause .icon-pause", "pause"],
  ["transport", "#next svg", "next"],
  ["transport", "#repeat .icon-repeat", "repeat"],
  ["transport", "#repeat .icon-repeat-one", "repeatOne"],
  ["transport", "#radio svg", "radio"],
  ["transport", "#queue-btn svg", "queue"],
  ["transport", "#library-btn .icon-add", "add"],
  ["transport", "#library-btn .icon-heart", "heart"],
  ["zone", "#zone-button svg", "zone"],
  ["volume", "#mute .icon-volume", "volume"],
  ["volume", "#mute .icon-muted", "muted"],
].map(([piece, selector, role]) => {
  const svg = $(selector);
  // Lucide, as it is in the page
  const original = { viewBox: svg.getAttribute("viewBox"), body: svg.innerHTML, kind: "stroke" };
  return { piece, svg, role, original, showing: null };
});

function applyIcons() {
  const styled = barStyled();
  const heartOn = libraryBtn.classList.contains("on");
  for (const slot of ICON_SLOTS) {
    const pack = styled ? layout.pieces[slot.piece].icons || DEFAULT_ICONS : DEFAULT_ICONS;
    let role = slot.role;
    if (role === "heart" && heartOn && pack !== DEFAULT_ICONS) role = "heartFill";
    const key = `${pack}/${role}`;
    if (slot.showing === key) continue;
    slot.showing = key;
    const icon = ICON_PACKS[pack]?.icons[role] ?? slot.original;
    slot.svg.setAttribute("viewBox", icon.viewBox);
    slot.svg.innerHTML = icon.body;
    if (icon.kind === "stroke") {
      slot.svg.setAttribute("fill", "none");
      slot.svg.setAttribute("stroke", "currentColor");
      slot.svg.setAttribute("stroke-width", "2");
      slot.svg.setAttribute("stroke-linecap", "round");
      slot.svg.setAttribute("stroke-linejoin", "round");
    } else {
      slot.svg.setAttribute("fill", "currentColor");
      slot.svg.setAttribute("stroke", "none");
    }
    // Lucide's play/pause are filled outlines
    if (icon === slot.original && (role === "play" || role === "pause")) slot.svg.setAttribute("fill", "currentColor");
  }
}

$("#stage-close").addEventListener("click", () => closeStage());
$("#stage-minimize").addEventListener("click", () => closeStage());

// The frame the pieces sit in: the canvas, sized to the layout's shape
// (as big as fits in the player, centered); without a shape, all of it.
// Everything below measures the canvas, so it all follows the frame.
const stageShapeBtn = $("#editor-shape-fit");
function stageAspect() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  return w && h ? Math.round((w / h) * 10000) / 10000 : null;
}
function fitCanvas() {
  const SW = stage.clientWidth;
  const SH = stage.clientHeight;
  const a = layout.keepShape !== false ? layout.aspect : null;
  let framed = false;
  if (!a || !SW || !SH) {
    for (const k of ["left", "top", "width", "height", "right", "bottom"]) stageCanvas.style[k] = "";
  } else {
    let w = SW;
    let h = SW / a;
    if (h > SH) {
      h = SH;
      w = SH * a;
    }
    w = Math.round(w);
    h = Math.round(h);
    stageCanvas.style.left = `${Math.round((SW - w) / 2)}px`;
    stageCanvas.style.top = `${Math.round((SH - h) / 2)}px`;
    stageCanvas.style.width = `${w}px`;
    stageCanvas.style.height = `${h}px`;
    stageCanvas.style.right = "auto";
    stageCanvas.style.bottom = "auto";
    framed = w < SW - 1 || h < SH - 1;
  }
  stageCanvas.classList.toggle("framed", framed);
  if (stageShapeBtn) stageShapeBtn.hidden = !framed;
}
// Locks the layout's shape to the player's now (when it's first edited,
// or with "Fit to this window")
function lockShape() {
  const a = stageAspect();
  if (a) layout.aspect = clamp(a, ASPECT_RANGE[0], ASPECT_RANGE[1]);
}

// Puts every piece where the layout says, in pixels: first its size, then
// (knowing how big it came out) its place
// Where the playing song sits in the queue's list. In the panel: near the top with the two rows before
// it in view. In the player's Queue piece, where its slider says (`nowAt`, 0 to 1): all the way up, the
// playing song leads and no earlier one shows; all the way down, it is the last row in view, with what
// came before it above. `label`: the "Now playing" line over the song.
function placeQueueNow(label = queueBox.querySelector(".queue-now-label")) {
  const scroller = queueBox.querySelector(".queue-scroll");
  if (!label || !scroller) return;
  const box = scroller.getBoundingClientRect();
  const at = layout.pieces.queue?.nowAt;
  if (queueBox.parentElement === queuePanel || typeof at !== "number") {
    let top = label;
    for (let n = 0; n < 2 && top.previousElementSibling; n += 1) top = top.previousElementSibling;
    scroller.scrollTop += top.getBoundingClientRect().top - box.top - 4;
    return;
  }
  const song = label.nextElementSibling || label;
  const up = scroller.scrollTop + label.getBoundingClientRect().top - box.top;
  const down = scroller.scrollTop + song.getBoundingClientRect().bottom - box.top - scroller.clientHeight;
  scroller.scrollTop = Math.max(0, up + (down - up) * clamp(at, 0, 1));
}

// The queue's contents sit in the queue panel, or, while Now Playing is open
// with its Queue piece shown, in that piece (no background there, and the
// queue button in the controls is gone: the piece is the queue). With Now
// Playing minimized the button and the panel are back.
const queueBox = $("#queue-box");
function placeQueueBox() {
  const inPiece = !stage.hidden && !!layout.pieces.queue?.visible;
  const home = inPiece ? pieces.queue.querySelector(".piece-content") : queuePanel;
  if (queueBox.parentElement !== home) {
    home.append(queueBox);
    if (inPiece) {
      // (the panel, if it was open, closes: its contents are in the player now)
      queuePanel.hidden = true;
      queueBtn.classList.remove("on");
      // (its rows drawn fresh once the pieces are placed: this runs in the middle of placing them, and
      // anything going wrong here would leave the piece where and how it was, switched off)
      setTimeout(() => {
        try {
          scrolledFor = "";
          if (queue) renderQueue(queue, true);
          loadQueueHistory(true);
          reportHole();
        } catch (err) {
          console.error("queue piece", err);
        }
      }, 0);
    }
  }
  queueBtn.hidden = inPiece;
}
new MutationObserver(() => placeQueueBox()).observe(stage, { attributes: true, attributeFilter: ["hidden"] });

function layoutStage() {
  fitCanvas();
  placeQueueBox();
  // (the Discover thumbs move between the info and Wrapped pieces)
  if (ratingReady) renderRating();
  renderFormat();
  styleControls();
  const W = stageCanvas.clientWidth;
  const H = stageCanvas.clientHeight;
  if (!W || !H) {
    fitWaves(); // the player bar's, if it's styled
    return;
  }
  const base = Math.min(W, H);
  stage.classList.toggle("art-bg", layout.background === "art");
  paintCustomBg();
  for (const id of PIECE_IDS) {
    const p = layout.pieces[id];
    const el = pieces[id];
    const { kind } = PIECES[id];
    el.classList.toggle("off", !p.visible);
    el.style.setProperty("--piece-opacity", String(p.opacity ?? 1));
    if (kind === "square") {
      const size = Math.round(p.size * base);
      el.style.width = `${size}px`;
      el.style.height = `${size}px`;
      if (id === "art") paintArtEdge(p, size);
    } else {
      el.style.fontSize = `${Math.max(MIN_TEXT_SIZE, p.size * H).toFixed(1)}px`;
      if (kind === "box") {
        el.style.width = `${Math.round(p.w * W)}px`;
        el.style.height = id === "queue" ? `${Math.round((p.h || 0.7) * H)}px` : "";
        if (id === "queue") el.classList.toggle("no-scrollbar", p.scrollbar === false);
        if (id === "info") {
          el.classList.toggle("with-year", !!p.year);
          el.classList.toggle("with-country", !!p.country);
        }
        if (id === "queue") el.classList.toggle("no-head", p.head === false);
      } else if (kind === "bar") {
        el.classList.toggle("vertical", !!p.vertical);
        el.style.width = p.vertical ? "" : `${Math.round(p.len * W)}px`;
        el.style.height = p.vertical ? `${Math.round(p.len * H)}px` : "";
      } else {
        el.style.width = "";
        el.style.height = "";
      }
      if (id === "info") {
        el.style.textAlign = p.align;
        el.dataset.align = p.align;
        el.style.setProperty("--lines", p.lines);
      }
      if (PIECES[id].icons) el.dataset.icons = p.icons || DEFAULT_ICONS;
      // A bar's text and icons (times, level, mute) can be sized apart
      // from the bar itself, which follows the piece's size
      if (PIECES[id].bar) el.style.setProperty("--label-scale", p.labelScale || 1);
    }
    el.style.left = `${fromFraction(p.x, W, el.offsetWidth)}px`;
    el.style.top = `${fromFraction(p.y, H, el.offsetHeight)}px`;
  }
  // Pieces placed by another: anchored beside it (the Quality light by the
  // controls), or dropped against it in the editor (snap, with Stick
  // together on). Gone over until nothing moves, so a piece follows one
  // that itself follows another.
  const stick = layout.stick !== false;
  for (let pass = 0; pass < PIECE_IDS.length; pass++) {
    let moved = false;
    for (const id of PIECE_IDS) {
      const p = layout.pieces[id];
      const el = pieces[id];
      let left = null;
      let top = null;
      const to = p.anchor;
      if (to && layout.pieces[to]?.visible) {
        const by = pieces[to];
        const gap = Math.round(p.size * H * 0.4);
        left = by.offsetLeft + by.offsetWidth + gap;
        top = by.offsetTop + Math.round((by.offsetHeight - el.offsetHeight) / 2);
      } else if (stick && p.snap && p.visible) {
        left = snappedAt(p.snap.x, el.offsetWidth, "offsetLeft", "offsetWidth", W);
        top = snappedAt(p.snap.y, el.offsetHeight, "offsetTop", "offsetHeight", H);
      }
      if (left != null) {
        left = Math.round(clamp(left, 0, Math.max(0, W - el.offsetWidth)));
        if (Math.abs(left - el.offsetLeft) >= 1) {
          el.style.left = `${left}px`;
          moved = true;
        }
      }
      if (top != null) {
        top = Math.round(clamp(top, 0, Math.max(0, H - el.offsetHeight)));
        if (Math.abs(top - el.offsetTop) >= 1) {
          el.style.top = `${top}px`;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  fitWaves();
}

// Where a snapped piece's left (or top) goes for its `snap` on one axis:
// its own edge or center on the other piece's; null when it isn't snapped
// there or the other piece is hidden (then its own place counts). `gap`
// (of the stage's width or height, `span`) is how far the arrow keys have
// moved it from there.
function snappedAt(rel, extent, startKey, sizeKey, span) {
  if (!rel || !layout.pieces[rel.to]?.visible) return null;
  const by = pieces[rel.to];
  const part = (which, size) => (which === "s" ? 0 : which === "e" ? size : size / 2);
  return by[startKey] + part(rel.theirs, by[sizeKey]) - part(rel.mine, extent) + (rel.gap || 0) * span;
}

// A piece was dropped on another's line: if that one was (through others
// or not) following this piece on that axis, it lets go, so two never
// chase each other
function snapWithoutLoop(id, axis) {
  let at = layout.pieces[id].snap?.[axis]?.to;
  for (let i = 0; at && i < PIECE_IDS.length; i++) {
    const next = layout.pieces[at].snap?.[axis]?.to;
    if (next === id) {
      delete layout.pieces[at].snap[axis];
      if (!layout.pieces[at].snap.x && !layout.pieces[at].snap.y) delete layout.pieces[at].snap;
      return;
    }
    at = next;
  }
}

// ----- Styles on the controls -----
//
// Fonts, the play button's look and the bars' looks and colors go on the
// controls themselves (not the pieces), so they come along to the player
// bar when Now Playing closes, if the layout says so (barStyle).

function barStyled() {
  return !stage.hidden || layout.barStyle !== false;
}

// The CSS for a black edge: on text, a ring of sharp shadows (an outline)
// or soft ones (a glow); on icons, the same as filters
function textEdge(kind, size) {
  const n = Number(size) || 2;
  if (kind === "stroke") {
    const ring = [];
    for (let i = 0; i < 16; i++) {
      const a = (i * Math.PI) / 8;
      ring.push(`${(Math.cos(a) * n).toFixed(2)}px ${(Math.sin(a) * n).toFixed(2)}px 0 #000`);
    }
    return ring.join(", ");
  }
  if (kind === "glow") return `0 0 ${n}px #000, 0 0 ${n}px #000, 0 0 ${n * 2}px #000`;
  return "";
}

function iconEdge(kind, size) {
  const n = Number(size) || 2;
  // Each shadow is cast by everything before it, so the four together
  // ring the icon all the way round
  if (kind === "stroke") return `drop-shadow(${n}px 0 0 #000) drop-shadow(-${n}px 0 0 #000) drop-shadow(0 ${n}px 0 #000) drop-shadow(0 -${n}px 0 #000)`;
  if (kind === "glow") return `drop-shadow(0 0 ${n}px #000) drop-shadow(0 0 ${n}px #000)`;
  return "none";
}

function styleControls() {
  const on = barStyled();
  const inverted = on && !!layout.invertToggles;
  document.documentElement.classList.toggle("invert-colors", inverted);
  // (Custom's two colors, or the usual white and accent)
  const custom = inverted && !!layout.invertCustom;
  for (const [name, value] of [
    ["--invert-primary", custom && layout.invertPrimary],
    ["--invert-accent", custom && layout.invertAccent],
  ]) {
    if (value) document.documentElement.style.setProperty(name, value);
    else document.documentElement.style.removeProperty(name);
  }
  for (const [id, control] of Object.entries(CONTROLS)) {
    const p = layout.pieces[id];
    const spec = PIECES[id];
    if (spec.text) control.style.textShadow = on ? textEdge(p.textEdge, p.textEdgeSize) : "";
    if (spec.icons) control.style.setProperty("--icon-edge", on ? iconEdge(p.iconEdge, p.iconEdgeSize) : "none");
    // The heart sits by the title in Now Playing, but it's one of the
    // controls' icons
    if (id === "transport") libraryBtn.style.setProperty("--icon-edge", on ? iconEdge(p.iconEdge, p.iconEdgeSize) : "none");
    if (spec.text) control.style.fontFamily = on ? fontStack(p.font) : "";
    if (spec.bar) {
      if (on) {
        control.dataset.bar = barOf(id);
        // The canvas styles share their slider rules (wrapper.css)
        if (CANVAS_BARS.includes(control.dataset.bar)) control.dataset.canvasBar = "";
        else delete control.dataset.canvasBar;
        control.style.setProperty("--accent", barColor(p).color);
      } else {
        delete control.dataset.bar;
        delete control.dataset.canvasBar;
        control.style.removeProperty("--accent");
      }
    }
    if (id === "transport") {
      if (on) control.dataset.play = p.play || "circle";
      else delete control.dataset.play;
    }
  }
}

// ----- Bars -----
//
// The seek and volume sliders' looks (`bar`): Line, Thick, Hairline and
// Segments are CSS on the slider itself (wrapper.css, by the piece's
// data-bar); Wave and the other drawn styles are painted on a canvas
// behind it (bars.js).

const waves = {}; // piece id -> WaveBar while that piece is drawn on a canvas
// The bar styles drawn on a canvas (bars.js); the rest are CSS
// The bars' styles (one list, the editor's Style; Vulk, 2026-10-23), each
// with how it's drawn (`paint`: a bars.js painter, none for the CSS ones)
// and how with Waveform on (`wave`): its own waveform look, or (`ys`) the
// same painter with the song's heights in place of the made-up profile.
// No `wave`: Waveform is greyed out and it's drawn as ever. The waveform
// looks without a waveform draw the made-up profile.
const BAR_STYLES = {
  line: {},
  thick: {},
  hairline: {},
  segments: {},
  roon: { paint: "roonwave", wave: "roonwave" },
  pills: { paint: "wfpills", wave: "wfpills" },
  shape: { paint: "wfshape", wave: "wfshape" },
  linegraph: { paint: "wfline", wave: "wfline" },
  contour: { paint: "wfcontour", wave: "wfcontour" },
  caps: { paint: "wfcaps", wave: "wfcaps" },
  pixel: { paint: "wfpixel", wave: "wfpixel" },
  stitch: { paint: "wfstitch", wave: "wfstitch" },
  neonline: { paint: "wfneon", wave: "wfneon" },
  spectrum: { paint: "spectrum", wave: "spectrum", ys: true },
  beam: { paint: "beam", wave: "beam", ys: true },
  glow: { paint: "glow", wave: "glow", ys: true },
  ribbon: { paint: "ribbon", wave: "ribbon", ys: true },
  neon: { paint: "neon", wave: "neon", ys: true },
  dots: { paint: "dots", wave: "wfled" },
  art: { paint: "art", wave: "wfart" },
  wave: { paint: "wave", wave: "wave", ys: true },
  mountain: { paint: "mountain" },
  particles: { paint: "particles" },
  plasma: { paint: "plasma" },
};
// The canvas painters (the rest are CSS on the slider)
const CANVAS_BARS = [...new Set(Object.values(BAR_STYLES).flatMap((b) => [b.paint, b.wave]).filter(Boolean))];
// Painters Loudness colors (waveform looks; Album art shows the cover)
const LOUDNESS_PAINTERS = new Set(["roonwave", "wfpills", "wfshape", "wfline", "wfcontour", "wfcaps", "wfpixel", "wfstitch", "wfneon", "wfled"]);
// The old waveform looks (before the one list) and the styles they became
const OLD_WAVE_LOOKS = { roon: "roon", pills: "pills", shape: "shape", neon: "neonline", led: "dots", art: "art" };
function oldWaveLook(p) {
  const look = p.waveLook === "alive" ? "roon" : (p.waveLook || "").replace(/-alive$/, "");
  return OLD_WAVE_LOOKS[look] || "roon";
}
const waveAliveOf = (p) => !!p.waveAlive || p.waveLook === "alive" || !!p.waveLook?.endsWith("-alive");
const barStyleOf = (p) => (BAR_STYLES[p.bar] ? p.bar : "line");

// How a bar is drawn now: the painter (or CSS style), and whether it's the
// waveform (the seek bar, Waveform on, a style that has one, and Roon's
// waveform for what's playing)
function barDraw(id) {
  const p = layout.pieces[id];
  const name = barStyleOf(p);
  const spec = BAR_STYLES[name];
  const useWave = id === "seek" && !!p.waveform && !!spec.wave && !!currentWaveform();
  return { name, style: useWave ? spec.wave : spec.paint || name, useWave, ys: useWave && !!spec.ys };
}
function barOf(id) {
  return barDraw(id).style;
}
const BAR_INPUTS = { seek, volume };

// A bar's color: the app's, the playing album's, or one the user picked.
// Not picked yet: whatever the app's Colors setting is.
function barColor(p) {
  // (Toast & Jams open: every bar is the playing album's, like the page around it)
  const mode = colorsForced ? "album" : p.color || (colorsMode === "album" ? "album" : "app");
  const color = mode === "custom" ? p.customColor || appAccent() : mode === "album" ? albumAccent || appAccent() : appAccent();
  return { mode, color };
}

function fitWaves() {
  const open = !stage.hidden;
  const H = stageCanvas.clientHeight;
  for (const id of ["seek", "volume"]) {
    const p = layout.pieces[id];
    const { mode, color } = barColor(p);
    // In the player bar the sliders are always shown, horizontal, at the
    // bar's own size
    const { style, useWave, ys } = barDraw(id);
    const want = barStyled() && (!open || p.visible) && CANVAS_BARS.includes(style);
    if (!want) {
      waves[id]?.remove();
      delete waves[id];
      continue;
    }
    const input = BAR_INPUTS[id];
    waves[id] ??= new WaveBar(input.parentElement, input);
    waves[id].fit({
      style,
      // Roon's waveform, with Waveform on (a waveform look without it draws
      // the made-up profile); `waveYs`: the other styles take its heights
      waveform: useWave ? currentWaveform() : null,
      waveYs: ys,
      // Waveform colors by loudness, and the Alive versions
      loudColor: id === "seek" && !!p.waveLoud,
      // How much the heights show the ups and downs (More unless set)
      dynamics: id === "seek" ? p.waveDynamics || "more" : "more",
      alive: id === "seek" && waveAliveOf(p),
      // The cover, for the Album art style (the small one is plenty)
      art: artKey && !art.hidden ? art.src : null,
      vertical: open && id === "volume" && !!p.vertical,
      // One-sided waves are for edges; in the player bar it's mirrored
      mirror: !open || p.mirror !== false,
      side: p.side || "top",
      // The app's look: the rainbow for Wave, blue-purple for the rest (with
      // Colors: Custom, the app's color is the custom accent)
      rainbow: mode === "app" && colorsMode !== "custom",
      color,
      // The playhead follows what's playing (or the picked color)
      dot: mode === "custom" ? color : albumAccent || appAccent(),
      fontSize: open ? Math.max(MIN_TEXT_SIZE, p.size * H) : parseFloat(getComputedStyle(input.parentElement).fontSize) || 13,
      // The times' and knob's scale, so the wave's ends line up with them
      labelScale: open ? p.labelScale || 1 : 1,
    });
    waves[id].setPlaying(zone?.state === "playing");
  }
}

function dropWaves() {
  for (const id of Object.keys(waves)) {
    waves[id].remove();
    delete waves[id];
  }
}

// A slider's value changed (see setFill)
function barChanged(slider) {
  const id = slider === seek ? "seek" : slider === volume ? "volume" : null;
  if (id) waves[id]?.draw();
}

// (the player's size, not the canvas's: the canvas is sized from it)
new ResizeObserver(layoutStage).observe(stage);
// A piece sized by what it holds (the controls, say) is placed again when that changes: a button that hides
// for a moment (nothing playing while a queue is reloaded) would otherwise leave it placed for its smaller
// size, growing to one side once the button is back
const pieceSizeWatcher = new ResizeObserver(() => {
  if (!stage.hidden) layoutStage();
});
for (const id of PIECE_IDS) if (PIECES[id].kind === "auto") pieceSizeWatcher.observe(pieces[id]);
// In the player bar the sliders stretch with the window (narrow windows
// shorten them), and the canvas behind a drawn bar has to follow
new ResizeObserver(() => {
  if (stage.hidden) fitWaves();
}).observe($(".player"));

// Blur edge: the mirror reaching `edgeSize` (of the art's size) out on
// every side; the art itself is left as it is
const EDGE_MAX = 0.2;
function edgeSizeOf(p) {
  const n = Number(p.edgeSize);
  return Number.isFinite(n) ? Math.min(EDGE_MAX, Math.max(0.01, n)) : 0.08;
}

function paintArtEdge(p, size) {
  const on = !!p.edge && !!artKey && !stageArt.hidden;
  artEdge.hidden = !on;
  pieces.art.classList.toggle("edged", on);
  if (!on) return;
  const reach = Math.max(2, Math.round(edgeSizeOf(p) * size));
  Object.assign(artEdge.style, {
    left: `${-reach}px`,
    top: `${-reach}px`,
    width: `${size + reach * 2}px`,
    height: `${size + reach * 2}px`,
  });
  // Each layer: solid at the art's edge, gone `fade` of the reach out
  // (across and down, so the corners fade too)
  EDGE_LAYERS.forEach(({ blur, fade }, i) => {
    const layer = artEdgeLayers[i];
    const gone = Math.round(reach * (1 - fade));
    const across = (dir) =>
      `linear-gradient(${dir}, transparent ${gone}px, #000 ${reach}px, #000 calc(100% - ${reach}px), transparent calc(100% - ${gone}px))`;
    const mask = `${across("to right")}, ${across("to bottom")}`;
    layer.style.webkitMaskImage = mask;
    layer.style.maskImage = mask;
    layer.style.filter = blur ? `blur(${Math.max(1, Math.round(reach * blur))}px)` : "";
  });
  for (const { tile, row, col } of artEdgeTiles) {
    Object.assign(tile.style, {
      left: `${reach + (col - 1) * size}px`,
      top: `${reach + (row - 1) * size}px`,
      width: `${size}px`,
      height: `${size}px`,
    });
  }
}

// Background: Custom's CSS background, and whether it's light (dark text)
function customBgCss(bg) {
  const [a, b] = bg.colors;
  switch (bg.fill) {
    case "vertical":
      return `linear-gradient(to bottom, ${a}, ${b})`;
    case "horizontal":
      return `linear-gradient(to right, ${a}, ${b})`;
    case "diagonal":
      return `linear-gradient(135deg, ${a}, ${b})`; // top left to bottom right
    case "reverse-diagonal":
      return `linear-gradient(225deg, ${a}, ${b})`; // top right to bottom left
    case "radial":
      return `radial-gradient(circle at center, ${a}, ${b})`;
    default:
      return a;
  }
}

function lightness(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Image mode's pictures: their size, and whether they're light, once loaded
// (or that they're missing: moved or deleted, so nothing shows)
const bgImages = new Map(); // path -> { state: "loading" | "ok" | "missing", w, h, light }

function bgImage(path) {
  let info = bgImages.get(path);
  if (info) return info;
  info = { state: "loading" };
  bgImages.set(path, info);
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    info.state = "ok";
    info.w = img.naturalWidth;
    info.h = img.naturalHeight;
    info.url = img.src;
    // (light or dark overall: a little copy's average, for the text color)
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 16;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, 16, 16);
      const px = ctx.getImageData(0, 0, 16, 16).data;
      let sum = 0;
      for (let i = 0; i < px.length; i += 4) sum += (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      info.light = sum / (px.length / 4) > 0.6;
    } catch {
      info.light = false;
    }
    loadedBgImage(path);
  };
  img.onerror = () => {
    info.state = "missing";
    loadedBgImage(path);
  };
  img.src = convertFileSrc(path, "bgimg");
  return info;
}

// A picture loaded (or found missing): Custom gets its starting place if it
// was waiting for the size, the window's note catches up
function loadedBgImage(path) {
  const bg = layout.customBg;
  if (bgWindowOpen() && bg.image === path) {
    if (bg.fit === "custom" && !bg.rect) startCustomRect();
    showBgNote();
  }
  layoutStage();
}

// Where the picture goes, in px on the stage: its box is always the
// picture's own (so Tint colors just the picture)
function bgImageBox(info, fit, rect, W, H) {
  if (fit === "center") return { x: (W - info.w) / 2, y: (H - info.h) / 2, w: info.w, h: info.h };
  if (fit === "custom" && rect) {
    const w = rect.w * W;
    // (no height: from the picture's shape)
    return { x: rect.x * W, y: rect.y * H, w, h: rect.h ? rect.h * H : (w * info.h) / info.w };
  }
  return { x: 0, y: 0, w: W, h: H };
}

// Custom's starting place: the whole picture, centered, a little smaller
// than fits (so its handles are all in reach)
function containedRect(info, W, H) {
  const scale = Math.min(W / info.w, H / info.h) * 0.9;
  const w = info.w * scale;
  const h = info.h * scale;
  return { x: (W - w) / 2 / W, y: (H - h) / 2 / H, w: w / W, h: h / H };
}

function paintCustomBg() {
  const bg = layout.customBg;
  const custom = layout.background === "custom";
  stage.classList.toggle("custom-bg", custom);
  stageCustomBg.style.background = custom ? customBgCss(bg) : "";
  const used = bg.fill === "solid" ? [bg.colors[0]] : bg.colors;
  let light = custom && used.reduce((sum, c) => sum + lightness(c), 0) / used.length > 0.4;
  // The picture, over the color
  const info = custom && bg.kind === "image" && bg.image ? bgImage(bg.image) : null;
  const showing = info?.state === "ok";
  stageImage.hidden = !showing;
  if (showing) {
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    const box = bgImageBox(info, bg.fit, bg.rect, W, H);
    // (blurred: Fill and Stretch reach past the edges, so they stay sharp
    // edged, not faded into the color)
    const blur = bg.blur || 0;
    if (blur && (bg.fit === "fill" || bg.fit === "stretch")) {
      box.x -= blur * 2;
      box.y -= blur * 2;
      box.w += blur * 4;
      box.h += blur * 4;
    }
    stageImage.style.filter = blur ? `blur(${blur}px)` : "";
    Object.assign(stageImage.style, {
      left: `${box.x}px`,
      top: `${box.y}px`,
      width: `${box.w}px`,
      height: `${box.h}px`,
      backgroundImage: `url("${info.url}")`,
      backgroundSize: bg.fit === "fill" ? "cover" : "100% 100%",
    });
    light = info.light;
  }
  stageImage.classList.toggle("placing", showing && bgWindowOpen() && bg.fit === "custom");
  // (while the window's open with a picture, the rest dims, to see it)
  stage.classList.toggle("bg-dim", showing && bgWindowOpen());
  stage.classList.toggle("custom-light", custom && light);
  // Tint: the accent, or Custom colors' own background when one's picked
  stage.classList.toggle("tinted", !!layout.tint && layout.background === "art");
  stage.classList.toggle("tinted-image", !!layout.tint && custom && bg.kind === "image");
  if (colorsMode === "custom" && customBackground) stage.style.setProperty("--tint", customBackground);
  else stage.style.removeProperty("--tint");
}

// A layout from Settings or a profile: each piece's saved values over the
// defaults, so pieces or fields added later just get theirs
function normalizeLayout(saved) {
  const out = structuredClone(DEFAULT_LAYOUT);
  if (!saved || typeof saved !== "object") return out;
  if (typeof saved.barStyle === "boolean") out.barStyle = saved.barStyle;
  if (typeof saved.invertToggles === "boolean") out.invertToggles = saved.invertToggles;
  if (typeof saved.invertCustom === "boolean") out.invertCustom = saved.invertCustom;
  out.invertPrimary = normalizeHex(saved.invertPrimary);
  out.invertAccent = normalizeHex(saved.invertAccent);
  if (typeof saved.keepShape === "boolean") out.keepShape = saved.keepShape;
  if (typeof saved.stick === "boolean") out.stick = saved.stick;
  if (saved.background === "art" || saved.background === "custom") out.background = saved.background;
  if (typeof saved.tint === "boolean") out.tint = saved.tint;
  const bg = saved.customBg;
  if (bg && typeof bg === "object") {
    if (BG_FILLS.includes(bg.fill)) out.customBg.fill = bg.fill;
    if (bg.kind === "image") out.customBg.kind = "image";
    if (typeof bg.image === "string" && bg.image) out.customBg.image = bg.image;
    if (BG_FITS.includes(bg.fit)) out.customBg.fit = bg.fit;
    const r = bg.rect;
    if (r && [r.x, r.y, r.w].every(Number.isFinite) && r.w > 0.01) {
      out.customBg.rect = { x: r.x, y: r.y, w: r.w };
      if (Number.isFinite(r.h) && r.h > 0.01) out.customBg.rect.h = r.h;
    }
    if (out.customBg.fit !== "custom") out.customBg.rect = null;
    if (Number.isFinite(bg.blur)) out.customBg.blur = Math.min(40, Math.max(0, Math.round(bg.blur)));
    if (Array.isArray(bg.colors)) {
      bg.colors.slice(0, 2).forEach((c, i) => {
        const hex = normalizeHex(c);
        if (hex) out.customBg.colors[i] = hex;
      });
    }
  }
  if (typeof saved.aspect === "number" && saved.aspect >= ASPECT_RANGE[0] && saved.aspect <= ASPECT_RANGE[1]) out.aspect = saved.aspect;
  const savedPieces = saved.pieces;
  if (savedPieces && typeof savedPieces === "object") {
    for (const id of PIECE_IDS) {
      if (savedPieces[id] && typeof savedPieces[id] === "object") Object.assign(out.pieces[id], savedPieces[id]);
    }
    // (the queue comes snapped to the art; one that was moved off it is saved without a snap and stays
    // where it was put. The place build 1313 gave it, at the right edge, counts as not moved)
    const q = savedPieces.queue;
    if (q && typeof q === "object" && !q.snap && !(q.x === 0.97 && q.y === 0.35)) delete out.pieces.queue.snap;
    if (q && q.x === 0.97 && q.y === 0.35) Object.assign(out.pieces.queue, { x: DEFAULT_LAYOUT.pieces.queue.x, y: DEFAULT_LAYOUT.pieces.queue.y, w: DEFAULT_LAYOUT.pieces.queue.w });
    // (a seek bar from before the one list: Waveform on with a look of its
    // own becomes that look's style; the look's name goes)
    const seekBar = out.pieces.seek;
    if (seekBar.waveLook != null) {
      if (seekBar.waveform) {
        seekBar.waveAlive = waveAliveOf(seekBar);
        seekBar.bar = oldWaveLook(seekBar);
      }
      delete seekBar.waveLook;
    }
    for (const id of ["seek", "volume"]) out.pieces[id].bar = barStyleOf(out.pieces[id]);
    // (what a piece is snapped to: only what makes sense is kept)
    for (const id of PIECE_IDS) {
      const snap = {};
      for (const axis of ["x", "y"]) {
        const rel = out.pieces[id].snap?.[axis];
        if (rel && rel.to !== id && PIECE_IDS.includes(rel.to) && ["s", "e", "c"].includes(rel.mine) && ["s", "e", "c"].includes(rel.theirs)) {
          snap[axis] = { to: rel.to, mine: rel.mine, theirs: rel.theirs };
          if (Number.isFinite(rel.gap) && rel.gap) snap[axis].gap = clamp(rel.gap, -1, 1);
        }
      }
      if (snap.x || snap.y) out.pieces[id].snap = snap;
      else delete out.pieces[id].snap;
    }
  }
  return out;
}

// JSON with sorted keys, to compare layouts whatever order things were set in
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function findProfile(id) {
  return PRESETS.find((p) => p.id === id) ?? profiles.find((p) => p.id === id) ?? null;
}

function isPreset(id) {
  return PRESETS.some((p) => p.id === id);
}

// The active profile as saved
function profileLayout(id = activeProfile) {
  return normalizeLayout(findProfile(id)?.layout);
}

function isDirty() {
  return stable(layout) !== stable(profileLayout());
}

// The settings from disk: the working layout, its profile, the profiles.
// A layout saved by an older version of this page starts over.
let savedLayoutJson = "";
function loadLayout(saved) {
  const current = saved?.version === LAYOUT_VERSION;
  const incomingProfiles = current && Array.isArray(saved.profiles)
    ? saved.profiles
        .filter((p) => p && typeof p.id === "string" && typeof p.name === "string")
        .map((p) => ({ id: p.id, name: p.name, layout: normalizeLayout(p.layout) }))
    : [];
  const incoming = current ? normalizeLayout(saved) : structuredClone(DEFAULT_LAYOUT);
  const json = stable({ incoming, incomingProfiles, profile: saved?.profile });
  if (json === savedLayoutJson) return;
  if (editing) return; // what's being edited here is newer
  profiles = incomingProfiles;
  activeProfile = current && findProfile(saved.profile) ? saved.profile : "default";
  layout = incoming;
  savedLayoutJson = json;
  PIECE_IDS.forEach(makeHandles);
  layoutStage();
  applyIcons();
  fillProfiles();
  showUnsaved();
}

let saveTimer;
function scheduleSave() {
  // (the shape locks in with the first change, at the window's shape then)
  if (layout.keepShape !== false && !layout.aspect) {
    lockShape();
    layoutStage();
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveLayout, 400);
  showUnsaved();
}

function saveLayout() {
  clearTimeout(saveTimer);
  const json = stable({ incoming: layout, incomingProfiles: profiles, profile: activeProfile });
  if (json === savedLayoutJson) return;
  savedLayoutJson = json;
  send("update_settings", {
    changes: { wrapperStage: { version: LAYOUT_VERSION, ...layout, profile: activeProfile, profiles } },
  });
}

// ----- Profile controls -----

const profileSelect = $("#editor-profile-select");
const unsavedTag = $("#editor-unsaved");
const profileSaveBtn = $("#profile-save");
const profileSaveAsBtn = $("#profile-save-as");
const profileRenameBtn = $("#profile-rename");
const profileDeleteBtn = $("#profile-delete");

function fillProfiles() {
  const group = (label, list) => {
    const g = document.createElement("optgroup");
    g.label = label;
    for (const p of list) {
      const option = document.createElement("option");
      option.value = p.id;
      option.textContent = p.name;
      g.append(option);
    }
    return g;
  };
  const groups = [group("Presets", PRESETS)];
  if (profiles.length) groups.push(group("Mine", profiles));
  profileSelect.replaceChildren(...groups);
  profileSelect.value = activeProfile;
  showUnsaved();
}

function showUnsaved() {
  const dirty = isDirty();
  const own = !isPreset(activeProfile);
  unsavedTag.hidden = !dirty;
  // Outside the editor: the "Unsaved Style" tag by the pencil
  stageUnsaved.hidden = !dirty || editing;
  profileSaveBtn.hidden = !own;
  profileSaveBtn.disabled = !dirty;
  // The button that would keep the changes glows: Save for your own
  // profiles, Save as new for a preset (those can't be overwritten)
  profileSaveBtn.classList.toggle("unsaved", dirty && own);
  profileSaveAsBtn.classList.toggle("unsaved", dirty && !own);
  profileRenameBtn.hidden = !own;
  profileDeleteBtn.hidden = !own;
}

// Puts a profile's layout in place
function useProfile(id) {
  activeProfile = id;
  layout = profileLayout(id);
  PIECE_IDS.forEach(makeHandles);
  applyIcons();
  fillProfiles();
  changed();
  saveLayout();
}

function saveProfile() {
  const profile = profiles.find((p) => p.id === activeProfile);
  if (!profile) return;
  profile.layout = structuredClone(layout);
  saveLayout();
  showUnsaved();
}

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Asks for a profile name until it's usable. A preset's name is taken; one
// of the user's own (other than `own`) can be overwritten if they say so.
// Resolves to { name, replace } (replace = the profile to overwrite), or
// null if cancelled.
async function askName(text, suggestion, action, own = null) {
  let input = suggestion;
  let note = "";
  for (;;) {
    const answer = await ask({
      text: note ? `${note} ${text}` : text,
      input,
      buttons: [{ label: "Cancel", value: null }, { label: action, value: "ok", primary: true }],
    });
    const name = answer.text?.trim();
    if (answer.value !== "ok" || !name) return null;
    // The user's own profiles first, so one that shares a preset's name
    // can still be overwritten
    const existing = profiles.find((p) => p !== own && sameName(p.name, name));
    if (!existing) {
      if (!PRESETS.some((p) => sameName(p.name, name))) return { name, replace: null };
      note = `"${name}" already exists as a preset, and presets can't be overwritten.`;
      input = name;
      continue;
    }
    const overwrite = await ask({
      text: `"${existing.name}" already exists. Overwrite it?`,
      buttons: [{ label: "Cancel", value: null }, { label: "Overwrite", value: "ok", primary: true }],
    });
    if (overwrite.value === "ok") return { name: existing.name, replace: existing };
    input = name;
    note = "";
  }
}

async function saveAsNew() {
  const base = findProfile(activeProfile)?.name ?? "My layout";
  const chosen = await askName("Name the new profile:", isPreset(activeProfile) ? `My ${base}` : `${base} copy`, "Save");
  if (!chosen) return false;
  if (chosen.replace) {
    chosen.replace.layout = structuredClone(layout);
    activeProfile = chosen.replace.id;
  } else {
    const id = `p${Date.now().toString(36)}`;
    profiles.push({ id, name: chosen.name, layout: structuredClone(layout) });
    activeProfile = id;
  }
  fillProfiles();
  saveLayout();
  return true;
}

// Unsaved changes, before something that would drop them: true when it's
// fine to go on (saved, or the user chose to discard), false to stay
async function settleChanges(question) {
  if (!isDirty()) return true;
  const name = findProfile(activeProfile)?.name ?? "this profile";
  const own = !isPreset(activeProfile);
  const buttons = [{ label: "Keep editing", value: null }, { label: "Discard", value: "discard" }, { label: "Save as new", value: "new", primary: !own }];
  if (own) buttons.push({ label: "Save", value: "save", primary: true });
  const answer = await ask({
    text: own
      ? `You changed "${name}". ${question}`
      : `You changed the "${name}" preset. Presets can't be overwritten, so save your changes as a new profile?`,
    buttons,
  });
  if (answer.value === "save") saveProfile();
  else if (answer.value === "new") return saveAsNew();
  else if (answer.value === "discard") useProfile(activeProfile);
  return answer.value != null;
}

profileSelect.addEventListener("change", async () => {
  const wanted = profileSelect.value;
  profileSelect.value = activeProfile;
  if (wanted === activeProfile) return;
  if (!(await settleChanges("Save your changes before switching?"))) return;
  useProfile(wanted);
});
profileSaveBtn.addEventListener("click", saveProfile);
profileSaveAsBtn.addEventListener("click", saveAsNew);
profileRenameBtn.addEventListener("click", async () => {
  const profile = profiles.find((p) => p.id === activeProfile);
  if (!profile) return;
  const chosen = await askName("Rename this profile:", profile.name, "Rename", profile);
  if (!chosen) return;
  // Taking another profile's name replaces that profile
  if (chosen.replace) profiles = profiles.filter((p) => p !== chosen.replace);
  profile.name = chosen.name;
  fillProfiles();
  saveLayout();
});
profileDeleteBtn.addEventListener("click", async () => {
  const profile = profiles.find((p) => p.id === activeProfile);
  if (!profile) return;
  const answer = await ask({
    text: `Delete "${profile.name}"? This can't be undone.`,
    buttons: [{ label: "Cancel", value: null }, { label: "Delete", value: "ok", primary: true }],
  });
  if (answer.value !== "ok") return;
  profiles = profiles.filter((p) => p !== profile);
  useProfile("default");
});

// ----- Questions (a small dialog over Now Playing) -----

const dialog = $("#stage-dialog");
const dialogText = $("#dialog-text");
const dialogInput = $("#dialog-input");
const dialogButtons = $("#dialog-buttons");
let dialogDone = null;

// Asks something; resolves to { value, text } (value null = cancelled)
function ask({ text, input = null, buttons }) {
  dialogDone?.({ value: null, text: null });
  return new Promise((resolve) => {
    dialogText.textContent = text;
    dialogInput.hidden = input == null;
    dialogInput.value = input ?? "";
    dialogButtons.replaceChildren(
      ...buttons.map((b) => {
        const button = document.createElement("button");
        button.className = b.primary ? "editor-btn primary" : "editor-btn";
        button.textContent = b.label;
        button.addEventListener("click", () => finish(b.value));
        return button;
      }),
    );
    const finish = (value) => {
      dialog.hidden = true;
      dialogDone = null;
      resolve({ value, text: dialogInput.value });
    };
    dialogDone = (result) => {
      dialog.hidden = true;
      dialogDone = null;
      resolve(result);
    };
    dialog.hidden = false;
    if (input != null) {
      dialogInput.focus();
      dialogInput.select();
    } else {
      dialogButtons.lastElementChild?.focus();
    }
    dialogInput.onkeydown = (event) => {
      if (event.key !== "Enter") return;
      // Without this the same key press would also click whatever the next
      // question focuses (an Overwrite button, say)
      event.preventDefault();
      finish(buttons.find((b) => b.primary)?.value ?? null);
    };
  });
}

function dialogOpen() {
  return !dialog.hidden;
}

function cancelDialog() {
  dialogDone?.({ value: null, text: null });
}

// A piece's font, falling back to the app's own if it's missing on this PC
function fontStack(name) {
  const safe = String(name || DEFAULT_FONT).replace(/["\\]/g, "");
  return `"${safe}", "Lato", "Noto Sans", "Segoe UI", system-ui, sans-serif`;
}

// The font list: bundled fonts, then the PC's, each shown in itself
const fontSelect = $("#editor-font-select");
let fontsLoaded = false;
async function loadFonts() {
  if (fontsLoaded) return;
  fontsLoaded = true;
  let installed = [];
  try {
    installed = await invoke("list_fonts");
  } catch (err) {
    console.warn("fonts", err);
  }
  const group = (label, names) => {
    const g = document.createElement("optgroup");
    g.label = label;
    for (const name of names) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      option.style.fontFamily = fontStack(name);
      g.append(option);
    }
    return g;
  };
  fontSelect.replaceChildren(
    group("Bundled", BUNDLED_FONTS),
    group("Installed", installed.filter((name) => !BUNDLED_FONTS.includes(name))),
  );
  refreshEditor();
}

// ----- Edit layout -----

function setEditing(on) {
  if (on === editing) return;
  editing = on;
  document.documentElement.classList.toggle("stage-editing", on);
  stageEditor.hidden = !on;
  stageEditor.style.left = "";
  stageEditor.style.top = "";
  stageEditor.style.transform = "";
  stageEditBtn.classList.toggle("on", on);
  stageEditBtn.title = on ? "Done editing" : "Edit layout";
  showUnsaved();
  select(null);
  if (on) {
    loadFonts();
    fillProfiles();
  } else {
    cancelDialog();
    // (editing ended some other way with the window open: not saved)
    if (bgWindowOpen()) closeBgWindow(false);
    saveLayout();
  }
}

// Done (or anything else that ends editing): unsaved changes stay as they
// are, in use, with "Unsaved Style" by the pencil until they're saved or
// discarded (only switching profiles asks, since that would drop them)
async function finishEditing() {
  setEditing(false);
  return true;
}

// Closing Now Playing while editing just ends editing, too
async function closeStage() {
  if (editing && !(await finishEditing())) return;
  await dropStage();
}

// Closes Now Playing once Roon's own player behind it is closed and done
// animating (wrapper.rs, at most about a second), so Roon's page and its
// recolored sidebar are already in place when ours goes
let dropping = false;
async function dropStage() {
  if (stage.hidden || dropping) return;
  dropping = true;
  try {
    await invoke("wrapper_roon_close");
  } catch (err) {
    console.error("wrapper_roon_close", err);
  } finally {
    dropping = false;
  }
  setStageOpen(false);
}

stageEditBtn.addEventListener("click", () => (editing ? finishEditing() : setEditing(true)));
stageUnsaved.addEventListener("click", () => setEditing(true));

// The toolbar can be dragged by its grip, so it's never in the way of a
// piece (it goes back to the top center each time editing starts)
const editorGrip = $("#editor-grip");
editorGrip.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  const box = stageEditor.getBoundingClientRect();
  const area = stage.getBoundingClientRect();
  const grab = { x: event.clientX - box.left, y: event.clientY - box.top };
  const move = (e) => {
    const left = clamp(e.clientX - grab.x - area.left, 0, area.width - box.width);
    const top = clamp(e.clientY - grab.y - area.top, 0, area.height - box.height);
    stageEditor.style.left = `${left}px`;
    stageEditor.style.top = `${top}px`;
    stageEditor.style.transform = "none";
  };
  const up = () => {
    editorGrip.removeEventListener("pointermove", move);
    editorGrip.removeEventListener("pointerup", up);
    editorGrip.removeEventListener("pointercancel", up);
  };
  editorGrip.setPointerCapture(event.pointerId);
  editorGrip.addEventListener("pointermove", move);
  editorGrip.addEventListener("pointerup", up);
  editorGrip.addEventListener("pointercancel", up);
});
$("#editor-done").addEventListener("click", finishEditing);
// Reset: back to the profile as it was last saved
$("#editor-reset").addEventListener("click", () => useProfile(activeProfile));

// After any change from the toolbar or keyboard
function changed() {
  layoutStage();
  refreshEditor();
  scheduleSave();
}

function select(id) {
  selected = id;
  for (const pid of PIECE_IDS) pieces[pid].classList.toggle("selected", pid === id);
  refreshEditor();
}

// The toolbar: which pieces show, the background, and the selected
// piece's own options (text alignment and lines, the volume's direction)
const editorText = $("#editor-text");
const editorFont = $("#editor-font");
const editorIcons = $("#editor-icons");
const editorQuality = $("#editor-quality");
// (the Wrapped piece's Genres and Tags, off unless ticked)
const editorWrapped = $("#editor-wrapped");
// (the Queue piece: its scrollbar can be hidden; the list still scrolls)
const editorQueue = $("#editor-queue");
const queueScrollCheck = $("#editor-queue-scrollbar");
// (and its top part, the title with the count and the two buttons)
// (and where the playing song sits in it: the slider, top to bottom; a double-click for the usual place)
const QUEUE_NOW_AT = 0.15;
const queueNowRange = $("#editor-queue-now");
queueNowRange.addEventListener("input", () => {
  if (selected !== "queue") return;
  layout.pieces.queue.nowAt = Number(queueNowRange.value) / 100;
  changed();
  placeQueueNow();
});
queueNowRange.addEventListener("dblclick", () => {
  if (selected !== "queue") return;
  layout.pieces.queue.nowAt = QUEUE_NOW_AT;
  changed();
  placeQueueNow();
});
const queueHeadCheck = $("#editor-queue-head");
queueHeadCheck.addEventListener("change", () => {
  if (selected !== "queue") return;
  layout.pieces.queue.head = !queueHeadCheck.checked;
  changed();
});
queueScrollCheck.addEventListener("change", () => {
  if (selected !== "queue") return;
  layout.pieces.queue.scrollbar = !queueScrollCheck.checked;
  changed();
});
const wrappedGenresCheck = $("#editor-wrapped-genres");
const wrappedTagsCheck = $("#editor-wrapped-tags");
// (a title over each line: on unless unticked, and only there to tick
// while Genres or Tags is on)
const wrappedTitlesCheck = $("#editor-wrapped-titles");
// ("Playing from", the playlist's name under the buttons: on unless unticked)
const wrappedFromCheck = $("#editor-wrapped-from");
const qualityFormatCheck = $("#editor-quality-format");
const formatSide = $("#editor-format-side");
const editorPlay = $("#editor-play");
const editorBar = $("#editor-bar");
const barSelect = $("#editor-bar-select");
const editorWave = $("#editor-wave");
const editorWaveform = $("#editor-waveform");
const waveformCheck = $("#editor-waveform-check");
const waveformLabel = $("#editor-waveform-label");
const waveformLoud = $("#editor-waveform-loud");
const waveformLoudLabel = $("#editor-waveform-loud-label");
const waveformAlive = $("#editor-waveform-alive");
const waveformDynamics = $("#editor-waveform-dynamics");
const waveformAliveLabel = $("#editor-waveform-alive-label");
const colorInput = $("#editor-color");
const mirrorCheck = $("#editor-mirror");
const editorSide = $("#editor-side");
const iconsSelect = $("#editor-icons-select");
for (const [key, label] of [[DEFAULT_ICONS, "Lucide"], ...Object.entries(ICON_PACKS).map(([k, p]) => [k, p.label])]) {
  const option = document.createElement("option");
  option.value = key;
  option.textContent = label;
  iconsSelect.append(option);
}
const editorVolume = $("#editor-volume");
const linesSelect = $("#editor-lines");
// (the Track piece's year after the album and country after the artist: off unless ticked)
const infoYearCheck = $("#editor-info-year");
const infoCountryCheck = $("#editor-info-country");
const editorTextEdge = $("#editor-text-edge");
const textEdgeSelect = $("#editor-text-edge-select");
const textEdgeSize = $("#editor-text-edge-size");
const textEdgeValue = $("#editor-text-edge-value");
const textEdgeAll = $("#editor-text-edge-all");
const editorIconEdge = $("#editor-icon-edge");
const iconEdgeSelect = $("#editor-icon-edge-select");
const iconEdgeSize = $("#editor-icon-edge-size");
const iconEdgeValue = $("#editor-icon-edge-value");
const iconEdgeAll = $("#editor-icon-edge-all");
const invertGroup = $("#editor-invert");
// Keep shape: on, the layout keeps the shape it was made in (space added
// around it); off, it spreads over the whole window. Turned on, it takes
// the window's shape now unless it has one already.
const keepShapeChip = $("#editor-keepshape");
const stickChip = $("#editor-stick");
const tintChip = $("#editor-tint");
// The toolbar's groups drop to a line of their own in a narrow window, and
// the line before a group goes when it starts a line
for (const row of new Set([...stageEditor.querySelectorAll(".editor-split")].map((g) => g.parentElement))) {
  new ResizeObserver(() => {
    for (const group of row.querySelectorAll(":scope > .editor-split")) {
      const before = group.previousElementSibling;
      // (on a new line: starting below the group before, which can be
      // taller, centered on the same line)
      group.classList.toggle("own-line", !!before && group.offsetTop >= before.offsetTop + before.offsetHeight - 2);
    }
  }).observe(row);
}
keepShapeChip.addEventListener("click", () => {
  layout.keepShape = layout.keepShape === false;
  if (layout.keepShape && !layout.aspect) lockShape();
  changed();
});
stickChip.addEventListener("click", () => {
  layout.stick = layout.stick === false;
  changed();
});
const editorLabels = $("#editor-labels");
const labelScale = $("#editor-label-scale");
const labelScaleValue = $("#editor-label-scale-value");
const editorArt = $("#editor-art");
const artEdgeCheck = $("#editor-art-edge");
const artEdgeSize = $("#editor-art-edge-size");
const artEdgeValue = $("#editor-art-edge-value");
const editorOpacity = $("#editor-opacity");
const opacityRange = $("#editor-opacity-range");
const opacityValue = $("#editor-opacity-value");
const opacityAll = $("#editor-opacity-all");
function refreshEditor() {
  stageEditor.classList.toggle("piece-selected", !!selected);
  showUnsaved();
  for (const chip of stageEditor.querySelectorAll(".chip[data-show]")) {
    chip.classList.toggle("on", layout.pieces[chip.dataset.show].visible);
  }
  for (const chip of stageEditor.querySelectorAll(".chip[data-bg]")) {
    chip.classList.toggle("on", chip.dataset.bg === layout.background);
  }
  tintChip.hidden = !(layout.background === "art" || (layout.background === "custom" && layout.customBg.kind === "image"));
  tintChip.classList.toggle("on", !!layout.tint);
  barStyleCheck.checked = layout.barStyle !== false;
  const text = selected === "info" ? layout.pieces.info : null;
  editorText.hidden = !text;
  for (const button of editorText.querySelectorAll(".align-btn")) {
    button.classList.toggle("on", !!text && button.dataset.align === text.align);
  }
  if (text) linesSelect.value = String(text.lines);
  infoYearCheck.checked = !!text?.year;
  infoCountryCheck.checked = !!text?.country;
  const withFont = selected && PIECES[selected].text ? layout.pieces[selected] : null;
  editorFont.hidden = !withFont;
  if (withFont) {
    const name = withFont.font || DEFAULT_FONT;
    // A font that isn't in the list (uninstalled since): shown anyway
    if (![...fontSelect.options].some((o) => o.value === name)) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      fontSelect.append(option);
    }
    fontSelect.value = name;
  }
  const withIcons = selected && PIECES[selected].icons && !PIECES[selected].ownIcons ? layout.pieces[selected] : null;
  editorIcons.hidden = !withIcons;
  editorQuality.hidden = selected !== "quality";
  editorWrapped.hidden = selected !== "wrapped";
  editorQueue.hidden = selected !== "queue";
  queueScrollCheck.checked = layout.pieces.queue?.scrollbar === false;
  queueHeadCheck.checked = layout.pieces.queue?.head === false;
  queueNowRange.value = Math.round((layout.pieces.queue?.nowAt ?? QUEUE_NOW_AT) * 100);
  setFill(queueNowRange);
  wrappedGenresCheck.checked = !!layout.pieces.wrapped?.genres;
  wrappedTagsCheck.checked = !!layout.pieces.wrapped?.tags;
  const labelsOn = !!layout.pieces.wrapped?.genres || !!layout.pieces.wrapped?.tags;
  wrappedTitlesCheck.checked = labelsOn && layout.pieces.wrapped?.labelTitles !== false;
  wrappedTitlesCheck.disabled = !labelsOn;
  $("#editor-wrapped-titles-label").classList.toggle("off", !labelsOn);
  wrappedFromCheck.checked = layout.pieces.wrapped?.from !== false;
  qualityFormatCheck.checked = !!layout.pieces.quality.format;
  // The side: greyed out (still in place) while File format is off
  formatSide.classList.toggle("disabled", !qualityFormatCheck.checked);
  for (const chip of formatSide.querySelectorAll(".chip")) {
    chip.disabled = !qualityFormatCheck.checked;
    chip.classList.toggle("on", chip.dataset.formatSide === (layout.pieces.quality.formatSide || "right"));
  }
  if (withIcons) iconsSelect.value = withIcons.icons || DEFAULT_ICONS;
  const textEdgeOf = selected && PIECES[selected].text ? layout.pieces[selected] : null;
  editorTextEdge.hidden = !textEdgeOf;
  if (textEdgeOf) {
    textEdgeSelect.value = textEdgeOf.textEdge || "none";
    textEdgeSize.value = textEdgeOf.textEdgeSize || 2;
    textEdgeValue.textContent = `${textEdgeSize.value} px`;
    textEdgeSize.disabled = textEdgeSelect.value === "none";
  }
  const iconEdgeOf = selected && PIECES[selected].icons ? layout.pieces[selected] : null;
  editorIconEdge.hidden = !iconEdgeOf;
  if (iconEdgeOf) {
    iconEdgeSelect.value = iconEdgeOf.iconEdge || "none";
    iconEdgeSize.value = iconEdgeOf.iconEdgeSize || 2;
    iconEdgeValue.textContent = `${iconEdgeSize.value} px`;
    iconEdgeSize.disabled = iconEdgeSelect.value === "none";
  }
  const invertNow = !layout.invertToggles ? "off" : layout.invertCustom ? "custom" : "on";
  for (const chip of invertGroup.querySelectorAll(".chip")) chip.classList.toggle("on", chip.dataset.invert === invertNow);
  keepShapeChip.classList.toggle("on", layout.keepShape !== false);
  stickChip.classList.toggle("on", layout.stick !== false);
  const withLabels = selected && PIECES[selected].bar ? layout.pieces[selected] : null;
  editorLabels.hidden = !withLabels;
  if (withLabels) {
    labelScale.value = Math.round((withLabels.labelScale || 1) * 100);
    labelScaleValue.textContent = `${labelScale.value}%`;
  }
  editorArt.hidden = selected !== "art";
  if (selected === "art") {
    const a = layout.pieces.art;
    artEdgeCheck.checked = !!a.edge;
    artEdgeSize.value = Math.round(edgeSizeOf(a) * 100);
    artEdgeValue.textContent = `${artEdgeSize.value}%`;
    // (greyed out, still in place, while Blur edge is off)
    artEdgeSize.disabled = !a.edge;
    artEdgeValue.classList.toggle("off", !a.edge);
  }
  editorOpacity.hidden = !selected;
  if (selected) {
    opacityRange.value = Math.round((layout.pieces[selected].opacity ?? 1) * 100);
    opacityValue.textContent = `${opacityRange.value}%`;
  }
  // (the accent fill up to the value, as the player's sliders have)
  for (const range of [textEdgeSize, iconEdgeSize, labelScale, opacityRange, artEdgeSize]) setFill(range);
  const withBar = selected && PIECES[selected].bar ? layout.pieces[selected] : null;
  editorBar.hidden = !withBar;
  editorWaveform.hidden = selected !== "seek";
  if (withBar) {
    barSelect.value = barStyleOf(withBar);
    const { mode, color } = barColor(withBar);
    for (const chip of editorBar.querySelectorAll(".chip[data-color]")) chip.classList.toggle("on", chip.dataset.color === mode);
    // The picker and Top / Bottom stay in place, greyed out while they don't
    // apply, so nothing on the line moves when they come into play
    colorInput.disabled = mode !== "custom";
    colorInput.style.setProperty("--swatch", toHex(color));
    // (Waveform: the seek bar's real waveform, for the styles that have
    // one; greyed out for the rest, which draw as ever)
    const spec = BAR_STYLES[barStyleOf(withBar)];
    const can = selected === "seek" && !!spec.wave;
    const waveform = can && !!withBar.waveform;
    editorWave.hidden = !spec.paint;
    // (unticked while greyed out; the setting is kept for the next style)
    waveformCheck.checked = waveform;
    waveformCheck.disabled = !can;
    waveformLabel.classList.toggle("disabled", !can);
    waveformLabel.title = can
      ? "Draw the song's real waveform (Roon's, for local files and streaming). When Roon has none for a track, the style is drawn as usual."
      : "This style has no waveform version";
    // Loudness: with Waveform on, for the looks it colors
    waveformLoudLabel.classList.toggle("off", !waveform);
    const loudable = LOUDNESS_PAINTERS.has(spec.wave);
    waveformLoudLabel.classList.toggle("disabled", !loudable);
    waveformLoud.disabled = !loudable;
    waveformLoud.checked = !!withBar.waveLoud;
    waveformAliveLabel.classList.toggle("off", !waveform);
    waveformAlive.checked = waveAliveOf(withBar);
    waveformDynamics.classList.toggle("off", !waveform);
    waveformDynamics.value = withBar.waveDynamics === "natural" ? "natural" : "more";
    mirrorCheck.checked = withBar.mirror !== false;
    editorSide.classList.toggle("disabled", mirrorCheck.checked);
    for (const chip of editorSide.querySelectorAll(".chip")) chip.disabled = mirrorCheck.checked;
    const vertical = selected === "volume" && withBar.vertical;
    for (const chip of editorSide.querySelectorAll(".chip")) {
      chip.classList.toggle("on", chip.dataset.side === (withBar.side || "top"));
      chip.textContent = chip.dataset.side === "top" ? (vertical ? "Left" : "Top") : vertical ? "Right" : "Bottom";
    }
  }
  editorPlay.hidden = selected !== "transport";
  for (const chip of editorPlay.querySelectorAll(".chip")) {
    chip.classList.toggle("on", selected === "transport" && chip.dataset.play === (layout.pieces.transport.play || "circle"));
  }
  const bar = selected === "volume" ? layout.pieces.volume : null;
  editorVolume.hidden = !bar;
  for (const chip of editorVolume.querySelectorAll(".chip")) {
    chip.classList.toggle("on", !!bar && chip.dataset.vertical === String(!!bar.vertical));
  }
}

for (const chip of stageEditor.querySelectorAll(".chip[data-show]")) {
  chip.addEventListener("click", () => {
    const p = layout.pieces[chip.dataset.show];
    p.visible = !p.visible;
    changed();
  });
}
for (const chip of stageEditor.querySelectorAll(".chip[data-bg]")) {
  chip.addEventListener("click", () => {
    // (Custom opens its window, chosen or not)
    if (chip.dataset.bg === "custom") return openBgWindow();
    layout.background = chip.dataset.bg;
    changed();
  });
}
tintChip.addEventListener("click", () => {
  layout.tint = !layout.tint;
  changed();
});

// ----- Background: Custom's window -----
//
// Opened by the Custom chip: everything else is out of reach (and dims while
// an image is chosen, in image mode), the background shows the
// changes as they're made, and Save keeps them (as a change to the layout,
// like any other, until the profile is saved). Cancel undoes them (and goes
// back to the background before); the X or Escape with changes asks whether
// to save them or undo them.

const bgWindow = $("#bg-window");
const bgFill = $("#bg-fill");
const bgStops = $("#bg-stops");
const bgSwatches = [...bgWindow.querySelectorAll(".bg-swatch")];
let bgPicker = null;
let bgStop = 0; // the color the picker edits
let bgBefore = null; // { background, customBg } when the window opened

// (by id: the stage is laid out before this part of the page has run)
function bgWindowOpen() {
  return document.getElementById("bg-window")?.hidden === false;
}

function openBgWindow() {
  if (bgWindowOpen()) return;
  select(null);
  bgBefore = { background: layout.background, customBg: structuredClone(layout.customBg), tint: layout.tint };
  layout.background = "custom";
  bgStop = 0;
  bgPicker ??= new ColorPicker($("#bg-picker"), {
    onInput: (hex) => setBgColor(hex),
    onChange: (hex) => setBgColor(hex),
  });
  showBgWindow();
  bgWindow.hidden = false;
  stage.classList.add("bg-editing");
  layoutStage();
  refreshEditor();
}

function showBgWindow() {
  const bg = layout.customBg;
  for (const chip of bgWindow.querySelectorAll(".chip[data-kind]")) chip.classList.toggle("on", chip.dataset.kind === bg.kind);
  $("#bg-color").classList.toggle("off", bg.kind !== "color");
  $("#bg-image").classList.toggle("off", bg.kind !== "image");
  bgFileName.textContent = bg.image ? fileName(bg.image) : "No image";
  bgFile.title = bg.image || "The images you've picked before";
  bgFit.value = bg.fit;
  bgTint.checked = !!layout.tint;
  bgBlur.value = bg.blur || 0;
  bgBlurValue.textContent = `${bgBlur.value} px`;
  setFill(bgBlur);
  showBgNote();
  bgFill.value = bg.fill;
  // (a solid color has just the picker: the swatches are for picking which
  // of a gradient's two colors it edits)
  bgStops.hidden = bg.fill === "solid";
  if (bg.fill === "solid") bgStop = 0;
  bgSwatches.forEach((swatch, i) => {
    swatch.style.setProperty("--swatch", bg.colors[i]);
    swatch.classList.toggle("on", i === bgStop && bg.fill !== "solid");
  });
  bgPicker.set(bg.colors[bgStop]);
}

// ----- Image mode -----

const bgFile = $("#bg-file");
const bgFileName = $("#bg-file-name");
const bgFileList = $("#bg-file-list");
const bgFit = $("#bg-fit");
const bgTint = $("#bg-tint");
const bgNote = $("#bg-note");
let bgHistory = []; // the images picked before, newest first (from Settings)

// Under the image's settings: what shows where, or that the file's gone
function showBgNote() {
  const bg = layout.customBg;
  const info = bg.image ? bgImage(bg.image) : null;
  bgNote.textContent =
    info?.state === "missing"
      ? "This image can't be found (moved or deleted). Pick it again, or another."
      : bg.fit === "custom"
        ? "Drag the image to move it, and its handles to resize it (hold Alt to keep its shape). The Color tab's color shows wherever it doesn't reach."
        : "The Color tab's color shows wherever the image doesn't reach.";
}

function fileName(path) {
  return String(path).split(/[\\/]/).pop() || path;
}

for (const chip of bgWindow.querySelectorAll(".chip[data-kind]")) {
  chip.addEventListener("click", () => {
    layout.customBg.kind = chip.dataset.kind;
    closeBgFiles();
    showBgWindow();
    layoutStage();
    refreshEditor();
  });
}

function setBgImage(path) {
  const bg = layout.customBg;
  if (bg.image !== path) bg.rect = null;
  bg.image = path;
  if (bg.fit === "custom" && !bg.rect) startCustomRect();
  showBgWindow();
  layoutStage();
}

// The list of images picked before: each picks it, its X takes it off the
// list (the file itself is left alone)
function fillBgFiles() {
  const X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  bgFileList.replaceChildren();
  if (!bgHistory.length) {
    const empty = document.createElement("div");
    empty.className = "bg-file-empty";
    empty.textContent = "No images yet: Browse to pick one.";
    bgFileList.append(empty);
    return;
  }
  for (const path of bgHistory) {
    const item = document.createElement("div");
    item.className = "bg-file-item";
    item.classList.toggle("on", path === layout.customBg.image);
    const pick = document.createElement("button");
    pick.className = "bg-file-pick";
    pick.textContent = fileName(path);
    pick.title = path;
    pick.addEventListener("click", () => {
      closeBgFiles();
      setBgImage(path);
    });
    const forget = document.createElement("button");
    forget.className = "bg-file-forget";
    forget.title = "Take it off this list";
    forget.innerHTML = X;
    forget.addEventListener("click", async () => {
      try {
        await invoke("wrapper_forget_background", { path });
      } catch (err) {
        console.warn("forget background", err);
      }
    });
    item.append(pick, forget);
    bgFileList.append(item);
  }
}

function closeBgFiles() {
  bgFileList.hidden = true;
}

bgFile.addEventListener("click", () => {
  if (!bgFileList.hidden) return closeBgFiles();
  fillBgFiles();
  bgFileList.hidden = false;
});
// (a click anywhere else closes the list)
document.addEventListener("pointerdown", (event) => {
  if (!bgFileList.hidden && !event.target.closest(".bg-files")) closeBgFiles();
});

$("#bg-browse").addEventListener("click", async () => {
  closeBgFiles();
  try {
    const path = await invoke("wrapper_pick_background");
    if (path) {
      bgImages.delete(path); // (picked again: look at the file afresh)
      setBgImage(path);
    }
  } catch (err) {
    console.warn("pick background", err);
  }
});

// Fit: Custom starts from the whole picture, centered; the others drop
// Custom's place
bgFit.addEventListener("change", () => {
  const bg = layout.customBg;
  bg.fit = bgFit.value;
  bg.rect = null;
  if (bg.fit === "custom") startCustomRect();
  showBgWindow();
  layoutStage();
});

function startCustomRect() {
  const bg = layout.customBg;
  const info = bg.image ? bgImage(bg.image) : null;
  if (info?.state === "ok") bg.rect = containedRect(info, stage.clientWidth, stage.clientHeight);
}

const bgBlur = $("#bg-blur");
const bgBlurValue = $("#bg-blur-value");
function setBgBlur(px) {
  layout.customBg.blur = px;
  bgBlur.value = px;
  bgBlurValue.textContent = `${px} px`;
  setFill(bgBlur);
  layoutStage();
}
bgBlur.addEventListener("input", () => setBgBlur(Number(bgBlur.value)));
bgBlur.addEventListener("dblclick", () => setBgBlur(0));

bgTint.addEventListener("change", () => {
  layout.tint = bgTint.checked;
  layoutStage();
});

// Custom: the picture dragged to move it, its handles to resize it like a
// piece (the side or corner opposite stays put; Alt keeps the picture's own
// shape), in fractions of the stage
const MIN_IMAGE = 20; // px
stageImage.addEventListener("pointerdown", (event) => {
  const bg = layout.customBg;
  if (!stageImage.classList.contains("placing") || event.button !== 0) return;
  const info = bgImage(bg.image);
  if (info.state !== "ok") return;
  event.preventDefault();
  stageImage.setPointerCapture(event.pointerId);
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  const box = bgImageBox(info, "custom", bg.rect ?? containedRect(info, W, H), W, H);
  const dir = event.target.closest(".handle")?.dataset.dir ?? "move";
  const sx = dir.includes("e") ? 1 : dir.includes("w") ? -1 : 0;
  const sy = dir.includes("s") ? 1 : dir.includes("n") ? -1 : 0;
  const aspect = info.w / info.h;
  const x0 = event.clientX;
  const y0 = event.clientY;
  const onMove = (e) => {
    const dx = e.clientX - x0;
    const dy = e.clientY - y0;
    let { x, y, w, h } = box;
    if (dir === "move") {
      x += dx;
      y += dy;
    } else {
      if (sx) w = Math.max(MIN_IMAGE, box.w + sx * dx);
      if (sy) h = Math.max(MIN_IMAGE, box.h + sy * dy);
      if (e.altKey) {
        // The picture's own shape: a corner by whichever way it went more,
        // a side brings the other side along
        if (sx && sy) {
          if (Math.abs(w - box.w) / box.w >= Math.abs(h - box.h) / box.h) h = w / aspect;
          else w = h * aspect;
        } else if (sx) h = w / aspect;
        else w = h * aspect;
      }
      // (the side or corner opposite the handle stays put; a side's other
      // way grows evenly)
      x = sx < 0 ? box.x + box.w - w : sx > 0 ? box.x : box.x + (box.w - w) / 2;
      y = sy < 0 ? box.y + box.h - h : sy > 0 ? box.y : box.y + (box.h - h) / 2;
    }
    bg.rect = { x: x / W, y: y / H, w: w / W, h: h / H };
    paintCustomBg();
  };
  const onUp = () => {
    stageImage.removeEventListener("pointermove", onMove);
    stageImage.removeEventListener("pointerup", onUp);
    stageImage.removeEventListener("pointercancel", onUp);
  };
  stageImage.addEventListener("pointermove", onMove);
  stageImage.addEventListener("pointerup", onUp);
  stageImage.addEventListener("pointercancel", onUp);
});

function setBgColor(hex) {
  layout.customBg.colors[bgStop] = hex;
  bgSwatches[bgStop].style.setProperty("--swatch", hex);
  paintCustomBg();
}

bgFill.addEventListener("change", () => {
  layout.customBg.fill = bgFill.value;
  showBgWindow();
  paintCustomBg();
});
// Swap: the two colors change places (the picker stays on the same side)
$("#bg-swap").addEventListener("click", () => {
  layout.customBg.colors.reverse();
  showBgWindow();
  paintCustomBg();
});
bgSwatches.forEach((swatch, i) =>
  swatch.addEventListener("click", () => {
    bgStop = i;
    showBgWindow();
  }),
);

function bgUnsaved() {
  return !!bgBefore && (stable(layout.customBg) !== stable(bgBefore.customBg) || layout.tint !== bgBefore.tint);
}

// keep: true saves, false undoes (back to the background before it opened)
function closeBgWindow(keep) {
  if (!keep && bgBefore) {
    layout.background = bgBefore.background;
    layout.customBg = bgBefore.customBg;
    layout.tint = bgBefore.tint;
  }
  bgBefore = null;
  closeBgFiles();
  bgWindow.hidden = true;
  stage.classList.remove("bg-editing");
  changed();
}

// Cancel, the X, Escape: straight out without changes, or ask
async function leaveBgWindow() {
  if (!bgUnsaved()) return closeBgWindow(true);
  const { value } = await ask({
    text: "Save your background changes?",
    buttons: [
      { label: "Undo", value: "undo" },
      { label: "Save", value: "save", primary: true },
    ],
  });
  if (value) closeBgWindow(value === "save");
}

$("#bg-window-save").addEventListener("click", () => closeBgWindow(true));
$("#bg-window-cancel").addEventListener("click", () => closeBgWindow(false));
$("#bg-window-close").addEventListener("click", leaveBgWindow);
for (const button of editorText.querySelectorAll(".align-btn")) {
  button.addEventListener("click", () => {
    layout.pieces.info.align = button.dataset.align;
    changed();
  });
}
// "All": the choice goes to every piece of that kind
const fontAll = $("#editor-font-all");
// Fit to this window: the layout takes the player's shape now (its pieces
// stretch to it, as they did before shapes were kept)
stageShapeBtn?.addEventListener("click", () => {
  lockShape();
  changed();
});
const barStyleCheck = $("#editor-barstyle");
barStyleCheck.addEventListener("change", () => {
  layout.barStyle = barStyleCheck.checked;
  changed();
  applyIcons();
});
const iconsAll = $("#editor-icons-all");
fontSelect.addEventListener("change", () => {
  if (!selected || !PIECES[selected].text) return;
  for (const id of fontAll.checked ? PIECE_IDS.filter((id) => PIECES[id].text) : [selected]) {
    layout.pieces[id].font = fontSelect.value;
  }
  changed();
});
// Text and icon edges: the kind and the thickness, to this piece or (All)
// every piece with text or icons
function setEdge(kind, value) {
  const type = kind === "text" ? "text" : "icons";
  if (!selected || !PIECES[selected][type]) return;
  const all = (kind === "text" ? textEdgeAll : iconEdgeAll).checked;
  for (const id of all ? PIECE_IDS.filter((id) => PIECES[id][type]) : [selected]) {
    Object.assign(layout.pieces[id], value);
  }
  changed();
}
for (const range of [textEdgeSize, iconEdgeSize, labelScale]) range.addEventListener("input", () => setFill(range));
textEdgeSelect.addEventListener("change", () => setEdge("text", { textEdge: textEdgeSelect.value, textEdgeSize: Number(textEdgeSize.value) }));
textEdgeSize.addEventListener("input", () => setEdge("text", { textEdge: textEdgeSelect.value, textEdgeSize: Number(textEdgeSize.value) }));
iconEdgeSelect.addEventListener("change", () => setEdge("icon", { iconEdge: iconEdgeSelect.value, iconEdgeSize: Number(iconEdgeSize.value) }));
iconEdgeSize.addEventListener("input", () => setEdge("icon", { iconEdge: iconEdgeSelect.value, iconEdgeSize: Number(iconEdgeSize.value) }));
labelScale.addEventListener("input", () => {
  if (!selected || !PIECES[selected].bar) return;
  layout.pieces[selected].labelScale = Number(labelScale.value) / 100;
  changed();
});
// The art's Blur edge, and how far it fades (double-click: 8%)
artEdgeCheck.addEventListener("change", () => {
  layout.pieces.art.edge = artEdgeCheck.checked;
  changed();
});
artEdgeSize.addEventListener("input", () => {
  setFill(artEdgeSize);
  layout.pieces.art.edgeSize = Number(artEdgeSize.value) / 100;
  changed();
});
artEdgeSize.addEventListener("dblclick", () => {
  layout.pieces.art.edgeSize = 0.08;
  changed();
});

// Opacity: this piece's, or (All) every piece's; double-click: back to 100%
function setOpacity(value) {
  if (!selected) return;
  for (const id of opacityAll.checked ? PIECE_IDS : [selected]) layout.pieces[id].opacity = value;
  changed();
}
opacityRange.addEventListener("input", () => {
  setFill(opacityRange);
  setOpacity(Number(opacityRange.value) / 100);
});
opacityRange.addEventListener("dblclick", () => setOpacity(1));
// Double-click: back to 100%
labelScale.addEventListener("dblclick", () => {
  if (!selected || !PIECES[selected].bar) return;
  layout.pieces[selected].labelScale = 1;
  changed();
});
// Invert colors: Off, On, or Custom (its colors picked in a box under the
// chip: Primary in white's place, Accent the accent; each can go back to
// the usual)
for (const chip of invertGroup.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    const mode = chip.dataset.invert;
    layout.invertToggles = mode !== "off";
    layout.invertCustom = mode === "custom";
    changed();
    if (mode === "custom") pickInvertColors(chip);
    else closeColorPopover();
  });
}

function pickInvertColors(chip) {
  const appAccentNow = () => cssToHex(getComputedStyle(document.documentElement).getPropertyValue("--accent"));
  openColorPopover(chip, layout.invertPrimary || "#ffffff", {
    tabs: [
      {
        key: "primary",
        label: "Primary",
        value: layout.invertPrimary || "#ffffff",
        follows: !layout.invertPrimary,
        followValue: () => "#ffffff",
        followNote: "White, as usual",
        followLabel: "Back to white",
      },
      {
        key: "accent",
        label: "Accent",
        value: layout.invertAccent || appAccentNow(),
        follows: !layout.invertAccent,
        followValue: appAccentNow,
        followNote: "The app's accent, as usual",
        followLabel: "Use the app's accent",
      },
    ],
    // (shown as it's dragged; a change to the layout once let go)
    onInput: (hex, key) => {
      layout[key === "primary" ? "invertPrimary" : "invertAccent"] = hex;
      styleControls();
    },
    onChange: (hex, key) => {
      layout[key === "primary" ? "invertPrimary" : "invertAccent"] = hex;
      changed();
    },
  });
}
iconsSelect.addEventListener("change", () => {
  if (!selected || !PIECES[selected].icons) return;
  for (const id of iconsAll.checked ? PIECE_IDS.filter((id) => PIECES[id].icons) : [selected]) {
    layout.pieces[id].icons = iconsSelect.value;
  }
  applyIcons();
  changed();
});
barSelect.addEventListener("change", () => {
  if (!selected || !PIECES[selected].bar) return;
  layout.pieces[selected].bar = barSelect.value;
  changed();
});
for (const chip of editorBar.querySelectorAll(".chip[data-color]")) {
  chip.addEventListener("click", () => {
    if (!selected || !PIECES[selected].bar) return;
    const p = layout.pieces[selected];
    p.color = chip.dataset.color;
    if (p.color === "custom" && !p.customColor) p.customColor = toHex(albumAccent || appAccent());
    changed();
  });
}
// A bar's Custom color: the picker under its swatch, the bar following the
// drag
colorInput.addEventListener("click", () => {
  if (!selected || !PIECES[selected].bar) return;
  const p = layout.pieces[selected];
  const set = (hex) => {
    p.customColor = hex;
    colorInput.style.setProperty("--swatch", hex);
    layoutStage();
    scheduleSave();
  };
  openColorPopover(colorInput, toHex(barColor(p).color), { onInput: set, onChange: set });
});
for (const chip of formatSide.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    layout.pieces.quality.formatSide = chip.dataset.formatSide;
    changed();
  });
}
for (const [check, name] of [
  [wrappedGenresCheck, "genres"],
  [wrappedTagsCheck, "tags"],
  [wrappedTitlesCheck, "labelTitles"],
  [wrappedFromCheck, "from"],
]) {
  check.addEventListener("change", () => {
    if (selected !== "wrapped") return;
    layout.pieces.wrapped[name] = check.checked;
    changed();
    renderLabels();
    renderFromPiece();
  });
}
qualityFormatCheck.addEventListener("change", () => {
  if (selected !== "quality") return;
  layout.pieces.quality.format = qualityFormatCheck.checked;
  changed();
});
waveformCheck.addEventListener("change", () => {
  if (selected !== "seek") return;
  layout.pieces.seek.waveform = waveformCheck.checked;
  changed();
});
waveformAlive.addEventListener("change", () => {
  if (selected !== "seek") return;
  const p = layout.pieces.seek;
  p.waveAlive = waveformAlive.checked;
  changed();
});
waveformDynamics.addEventListener("change", () => {
  if (selected !== "seek") return;
  layout.pieces.seek.waveDynamics = waveformDynamics.value;
  changed();
});
waveformLoud.addEventListener("change", () => {
  if (selected !== "seek") return;
  layout.pieces.seek.waveLoud = waveformLoud.checked;
  changed();
});
mirrorCheck.addEventListener("change", () => {
  if (!selected || !PIECES[selected].bar) return;
  layout.pieces[selected].mirror = mirrorCheck.checked;
  changed();
});
for (const chip of editorSide.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    if (!selected || !PIECES[selected].bar) return;
    layout.pieces[selected].side = chip.dataset.side;
    changed();
  });
}

// Any CSS color as #rrggbb (for the color picker)
function toHex(color) {
  const probe = document.createElement("canvas").getContext("2d");
  probe.fillStyle = "#000";
  probe.fillStyle = color;
  const value = probe.fillStyle;
  if (value.startsWith("#")) return value;
  const m = value.match(/[\d.]+/g) || [0, 0, 0];
  return "#" + m.slice(0, 3).map((n) => Math.round(Number(n)).toString(16).padStart(2, "0")).join("");
}
for (const chip of editorPlay.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    layout.pieces.transport.play = chip.dataset.play;
    changed();
  });
}
linesSelect.addEventListener("change", () => {
  layout.pieces.info.lines = Number(linesSelect.value);
  changed();
});
for (const [check, what] of [
  [infoYearCheck, "year"],
  [infoCountryCheck, "country"],
]) {
  check.addEventListener("change", () => {
    layout.pieces.info[what] = check.checked;
    changed();
    layoutStage();
    loadPlayingExtras();
  });
}
for (const chip of editorVolume.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    layout.pieces.volume.vertical = chip.dataset.vertical === "true";
    makeHandles("volume");
    changed();
  });
}

// Pressing a piece selects it and starts a move (or a resize, from a handle)
for (const id of PIECE_IDS) {
  pieces[id].addEventListener("pointerdown", (event) => {
    if (!editing || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    select(id);
    const handle = event.target.closest(".handle");
    const el = pieces[id];
    drag = {
      id,
      mode: handle ? handle.dataset.dir : "move",
      x0: event.clientX,
      y0: event.clientY,
      start: { ...layout.pieces[id], px: el.offsetLeft, py: el.offsetTop, pw: el.offsetWidth, ph: el.offsetHeight },
      // (a press only selects: nothing moves or snaps until the mouse has
      // gone DRAG_START px)
      moved: false,
    };
    stageCanvas.setPointerCapture(event.pointerId);
  });
}
// Pressing the empty stage deselects
stageCanvas.addEventListener("pointerdown", (event) => {
  if (editing && event.button === 0) select(null);
});
stageCanvas.addEventListener("pointermove", (event) => {
  if (drag) dragTo(event.clientX, event.clientY);
});
stageCanvas.addEventListener("pointerup", endDrag);
stageCanvas.addEventListener("pointercancel", endDrag);
stageCanvas.addEventListener("lostpointercapture", endDrag);

function dragTo(cx, cy) {
  if (!drag.moved) {
    if (Math.abs(cx - drag.x0) < DRAG_START && Math.abs(cy - drag.y0) < DRAG_START) return;
    drag.moved = true;
  }
  const W = stageCanvas.clientWidth;
  const H = stageCanvas.clientHeight;
  const base = Math.min(W, H);
  const dx = cx - drag.x0;
  const dy = cy - drag.y0;
  const p = layout.pieces[drag.id];
  const s = drag.start;
  const { kind } = PIECES[drag.id];
  const el = pieces[drag.id];

  if (drag.mode === "move") {
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let x = s.px + dx;
    let y = s.py + dy;
    const snapped = snapTo(x, y, w, h, W, H, drag.id);
    ({ x, y } = snapped);
    if (dx || dy) {
      p.anchor = null; // moved by hand: its own place from now on
      // (and what it's dropped against, to stay against it: see `stick`)
      delete p.snap;
      if (snapped.relX || snapped.relY) {
        p.snap = {};
        if (snapped.relX) p.snap.x = snapped.relX;
        if (snapped.relY) p.snap.y = snapped.relY;
        for (const axis of ["x", "y"]) snapWithoutLoop(drag.id, axis);
      }
    }
    p.x = toFraction(clamp(x, 0, Math.max(0, W - w)), W, w);
    p.y = toFraction(clamp(y, 0, Math.max(0, H - h)), H, h);
    layoutStage();
    return;
  }

  // A resize: the dragged edge or corner follows the mouse, the opposite
  // one stays put
  const sx = drag.mode.includes("e") ? 1 : drag.mode.includes("w") ? -1 : 0;
  const sy = drag.mode.includes("s") ? 1 : drag.mode.includes("n") ? -1 : 0;
  let width = s.pw;
  let height = s.ph;
  if (PIECES[drag.id].bar) {
    const alongX = !(drag.id === "volume" && p.vertical);
    const acrossDrag = (sx !== 0) !== alongX;
    if (!acrossDrag && sx !== 0) {
      // Its length, across the screen
      width = clamp(s.pw + sx * dx, MIN_LENGTH, W);
      if (kind === "box") p.w = width / W;
      else p.len = width / W;
    } else if (!acrossDrag) {
      // Its length, up the screen
      height = clamp(s.ph + sy * dy, MIN_LENGTH, H);
      p.len = height / H;
    } else {
      // Its thickness only: the bar gets taller (or thinner) while its
      // length stays, and its times or value and icon keep their size
      // (the "Text & icons" scale makes up for it, within its range); the
      // far side stays put
      const extent = sx !== 0 ? s.pw : s.ph;
      const moved = sx !== 0 ? sx * dx : sy * dy;
      const sizePx = s.size * H;
      let factor = clamp((extent + moved) / extent, MIN_TEXT_SIZE / sizePx, (H * MAX_SIZE[kind]) / sizePx);
      factor = Math.min(factor, alongX ? H / s.ph : W / s.pw);
      p.size = s.size * factor;
      p.labelScale = clamp((s.labelScale || 1) / factor, 0.5, 2);
      layoutStage();
      // Place it from its new size, keeping the side opposite the handle
      const nw = el.offsetWidth;
      const nh = el.offsetHeight;
      const left = alongX ? s.px : sx < 0 ? s.px + s.pw - nw : s.px;
      const top = alongX ? (sy < 0 ? s.py + s.ph - nh : s.py) : s.py;
      p.x = toFraction(clamp(left, 0, Math.max(0, W - nw)), W, nw);
      p.y = toFraction(clamp(top, 0, Math.max(0, H - nh)), H, nh);
      layoutStage();
      refreshEditor();
      return;
    }
  } else if (sx !== 0 && sy !== 0) {
    // A corner scales the whole piece, by whichever way it was dragged more
    const fx = (s.pw + sx * dx) / s.pw;
    const fy = (s.ph + sy * dy) / s.ph;
    let factor = Math.abs(fx - 1) >= Math.abs(fy - 1) ? fx : fy;
    const sizePx = kind === "square" ? s.size * base : s.size * H;
    const minPx = kind === "square" ? MIN_ART : MIN_TEXT_SIZE;
    const maxPx = (kind === "square" ? base : H) * MAX_SIZE[kind];
    factor = clamp(factor, minPx / sizePx, maxPx / sizePx);
    // And it has to stay inside the stage
    factor = Math.min(factor, W / s.pw, H / s.ph);
    p.size = s.size * factor;
    if (kind === "box") p.w = s.w * factor;
    if (kind === "bar") p.len = s.len * factor;
    width = s.pw * factor;
    height = s.ph * factor;
    if (drag.id === "queue") p.h = height / H;
  } else if (sx !== 0) {
    width = clamp(s.pw + sx * dx, MIN_LENGTH, W);
    if (kind === "box") p.w = width / W;
    if (kind === "bar") p.len = width / W;
  } else {
    height = clamp(s.ph + sy * dy, MIN_LENGTH, H);
    if (drag.id === "queue") p.h = height / H;
    else p.len = height / H;
  }
  // (snapped by the side being dragged, or by its center, the piece would grow the other way: that
  // snap lets go)
  if (p.snap) {
    if (sx !== 0 && p.snap.x && p.snap.x.mine !== (sx > 0 ? "s" : "e")) delete p.snap.x;
    if (sy !== 0 && p.snap.y && p.snap.y.mine !== (sy > 0 ? "s" : "e")) delete p.snap.y;
    if (!p.snap.x && !p.snap.y) delete p.snap;
  }
  const left = clamp(sx < 0 ? s.px + s.pw - width : s.px, 0, Math.max(0, W - width));
  const top = clamp(sy < 0 ? s.py + s.ph - height : s.py, 0, Math.max(0, H - height));
  p.x = toFraction(left, W, width);
  p.y = toFraction(top, H, height);
  layoutStage();
}

// Snaps a moving piece to the stage's center and to the other visible
// pieces' edges and centers, showing a line where it snapped
function snapTo(x, y, w, h, W, H, id) {
  const xs = [{ at: W / 2, of: "center" }];
  const ys = [{ at: H / 2, of: "center" }];
  for (const other of PIECE_IDS) {
    if (other === id || !layout.pieces[other].visible) continue;
    const el = pieces[other];
    const l = el.offsetLeft;
    const t = el.offsetTop;
    // (id and part: whose line it is, and which of its lines)
    xs.push({ at: l, of: "edge", id: other, part: "s" }, { at: l + el.offsetWidth, of: "edge", id: other, part: "e" }, { at: l + el.offsetWidth / 2, of: "center", id: other, part: "c" });
    ys.push({ at: t, of: "edge", id: other, part: "s" }, { at: t + el.offsetHeight, of: "edge", id: other, part: "e" }, { at: t + el.offsetHeight / 2, of: "center", id: other, part: "c" });
  }
  const snapAxis = (pos, extent, lines) => {
    let best = null;
    for (const line of lines) {
      // Our edges to their lines, our center to their centers
      const candidates = [{ to: line.at, mine: "s" }, { to: line.at - extent, mine: "e" }];
      if (line.of === "center") candidates.push({ to: line.at - extent / 2, mine: "c" });
      for (const { to, mine } of candidates) {
        const distance = Math.abs(pos - to);
        if (distance <= SNAP && (!best || distance < best.distance)) {
          best = { to, line: line.at, distance, rel: line.id ? { to: line.id, mine, theirs: line.part } : null };
        }
      }
    }
    return best;
  };
  const sx = snapAxis(x, w, xs);
  const sy = snapAxis(y, h, ys);
  showGuide(guideV, sx ? sx.line : null, "left");
  showGuide(guideH, sy ? sy.line : null, "top");
  return { x: sx ? sx.to : x, y: sy ? sy.to : y, relX: sx?.rel ?? null, relY: sy?.rel ?? null };
}

function showGuide(guide, at, side) {
  guide.classList.toggle("show", at != null);
  if (at != null) guide.style[side] = `${Math.round(at)}px`;
}

function endDrag(event) {
  if (!drag) return;
  if (event.type !== "lostpointercapture") {
    try {
      stageCanvas.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
  }
  const moved = drag.moved;
  drag = null;
  showGuide(guideV, null, "left");
  showGuide(guideH, null, "top");
  if (moved) scheduleSave();
}

// Arrow keys nudge the selected piece (Shift: by 10)
document.addEventListener("keydown", (event) => {
  if (!editing || !selected || !event.key.startsWith("Arrow")) return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
  event.preventDefault();
  const W = stageCanvas.clientWidth;
  const H = stageCanvas.clientHeight;
  const step = event.shiftKey ? 10 : 1;
  const p = layout.pieces[selected];
  const el = pieces[selected];
  const dx = { ArrowLeft: -step, ArrowRight: step }[event.key] ?? 0;
  const dy = { ArrowUp: -step, ArrowDown: step }[event.key] ?? 0;
  p.anchor = null;
  // A snapped piece stays snapped (with Stick together on): the arrows
  // change how far it sits from the piece it's snapped to, as `gap`
  if (layout.stick === false) delete p.snap;
  const held = (axis) => {
    const rel = p.snap?.[axis];
    return rel && layout.pieces[rel.to]?.visible ? rel : null;
  };
  const relX = dx ? held("x") : null;
  const relY = dy ? held("y") : null;
  const from = { x: el.offsetLeft, y: el.offsetTop };
  if (relX) relX.gap = (relX.gap || 0) + dx / W;
  if (relY) relY.gap = (relY.gap || 0) + dy / H;
  p.x = toFraction(clamp(el.offsetLeft + dx, 0, Math.max(0, W - el.offsetWidth)), W, el.offsetWidth);
  p.y = toFraction(clamp(el.offsetTop + dy, 0, Math.max(0, H - el.offsetHeight)), H, el.offsetHeight);
  layoutStage();
  // (against the window's edge it can't go further: the distance stays)
  if (relX && el.offsetLeft === from.x) relX.gap -= dx / W;
  if (relY && el.offsetTop === from.y) relY.gap -= dy / H;
  scheduleSave();
});

// ===== Hearts & Library (experimental) =====================================
//
// Same as the Toaster's: a "+" adds the playing track to the library (single
// song or whole album, per Settings), then it's a heart. Rust keeps the state
// live (`library-track`) and says whether the feature is on and connected
// (`library-status`).

let libraryReady = false;
let libraryTracks = {}; // zoneId -> the zone's track state (null = loading)
// zoneId -> { key, data }: the last waveform Roon sent for the zone's track.
// Kept while that track stays loaded, in case Roon drops it on pause.
let waveforms = {};
let shownWaveform = null;

const trackKey = (t) => (t ? t.trackId || t.title : null);

// Roon's waveform of what the shown zone is playing (Hearts & Library),
// or null
function currentWaveform() {
  if (!libraryReady || !zone?.nowPlaying) return null;
  const held = waveforms[zone.zoneId];
  const track = libraryTracks[zone.zoneId];
  if (!held || (track && trackKey(track) !== held.key)) return null;
  return held.data;
}

// Picks up new waveforms; redraws the seek bar when its waveform comes,
// goes or changes
function syncWaveform() {
  for (const [zoneId, track] of Object.entries(libraryTracks)) {
    if (track?.waveform) waveforms[zoneId] = { key: trackKey(track), data: track.waveform };
  }
  const now = currentWaveform();
  if (now === shownWaveform) return;
  shownWaveform = now;
  if (!layout.pieces.seek.waveform) return;
  styleControls();
  fitWaves();
}
let libraryBusy = false;

// The audio quality dot left of the zone icon (the track state carries the
// zone's signal path source, grey while paused or stopped)
const quality = $("#quality");
const qualityDot = quality.querySelector(".quality-dot");
const QUALITY_NAMES = { low: "Low Quality", cd: "CD Quality", hires: "Hi-Res" };

function renderQuality() {
  // Always there while connected; grey when there's nothing to read
  const connected = libraryReady && zone != null;
  const playing = connected && zone.nowPlaying ? libraryTracks[zone.zoneId]?.quality : null;
  const kind = playing && QUALITY_NAMES[playing.class] ? playing.class : "none";
  const wasHidden = quality.hidden;
  quality.hidden = !connected;
  qualityDot.classList.remove("low", "cd", "hires", "none");
  qualityDot.classList.add(kind);
  quality.dataset.tip = kind === "none" ? "No signal" : QUALITY_NAMES[kind];
  // The zone piece in Now Playing changed width
  if (wasHidden !== quality.hidden && !stage.hidden) layoutStage();
}

// The playing file's format next to the light: Now Playing only, with the
// Quality piece's File format on. Kept while paused (Roon clears the
// signal path then) as long as the same track is loaded.
const qualityFormat = $("#quality-format");
let formats = {}; // zoneId -> { key, text }

// "FLAC 44.1kHz 16bit 2ch", "MP3 320kbps 44.1kHz 2ch", "DSF 2.8MHz 1bit 2ch"
function formatText(q) {
  const parts = [];
  if (q.format) parts.push(q.format.toUpperCase());
  if (q.class === "low" && q.bitRate) parts.push(`${q.bitRate > 10000 ? Math.round(q.bitRate / 1000) : q.bitRate}kbps`);
  if (q.sampleRate) {
    parts.push(q.sampleRate >= 1e6 ? `${+(q.sampleRate / 1e6).toFixed(1)}MHz` : `${+(q.sampleRate / 1000).toFixed(1)}kHz`);
  }
  if (q.bitsPerSample && q.class !== "low") parts.push(`${q.bitsPerSample}bit`);
  if (q.channels) parts.push(`${q.channels}ch`);
  return parts.join(" ");
}

function renderFormat() {
  let text = "";
  if (!stage.hidden && layout.pieces.quality.format && libraryReady && zone?.nowPlaying) {
    const track = libraryTracks[zone.zoneId];
    const live = track?.quality ? formatText(track.quality) : "";
    if (live) formats[zone.zoneId] = { key: trackKey(track), text: live };
    const held = formats[zone.zoneId];
    if (held && (!track || trackKey(track) === held.key)) text = held.text;
  }
  quality.dataset.formatSide = layout.pieces.quality.formatSide || "right";
  if (qualityFormat.textContent !== text) qualityFormat.textContent = text;
  qualityFormat.hidden = !text;
  // (it hangs off the light, so the piece's size doesn't change with it)
}

function renderLibrary() {
  renderRating();
  renderQuality();
  renderFormat();
  syncWaveform();
  markWrappedPlaying();
  const show = libraryReady && zone != null && zone.nowPlaying != null;
  libraryBtn.classList.toggle("spacer", !show);
  // (the playing song into a playlist: left of Previous, with the library link)
  $("#playlist-add").hidden = !show;
  renderBan();
  if (!show) return;

  const track = libraryTracks[zone.zoneId];
  const known = track != null;
  libraryBtn.classList.toggle("in-library", known && track.inLibrary);
  libraryBtn.classList.toggle("on", known && track.favorite);
  applyIcons();
  libraryBtn.classList.toggle("busy", libraryBusy);
  libraryBtn.disabled = !known;
  if (!known) {
    libraryBtn.title = "Waiting for Roon...";
  } else if (!track.inLibrary) {
    libraryBtn.title = addMode === "album" ? "Add album to library" : "Add to library";
  } else {
    libraryBtn.title = track.favorite ? "Remove heart" : "Heart";
  }
  // Rust only pushes states it has seen change; ask for this zone's if it's new
  if (!(zone.zoneId in libraryTracks)) {
    const zoneId = zone.zoneId;
    libraryTracks[zoneId] = null;
    invoke("library_track", { zoneId })
      .then((t) => {
        libraryTracks[zoneId] = t;
        renderLibrary();
      })
      .catch(() => delete libraryTracks[zoneId]);
  }
}

// ----- The Ban button (after Queue; Settings, Hearts & Library, off unless
// switched on): bans the song that's playing for the Roon profile in use,
// red while it is, and a second click lifts it. Any song can be banned, in
// the library or not, as in Roon -----
const banBtn = $("#ban-btn");
const BAN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>';
let banBusy = false;
function renderBan() {
  const show = banButton && libraryReady && zone != null && zone.nowPlaying != null;
  banBtn.hidden = !show;
  if (!show) return;
  const track = libraryTracks[zone.zoneId];
  banBtn.classList.toggle("on", !!track?.banned);
  banBtn.classList.toggle("busy", banBusy);
  banBtn.disabled = track == null;
  banBtn.title = !track ? "Waiting for Roon..." : track.banned ? "Lift the ban" : "Ban this song";
}
banBtn.addEventListener("click", async (event) => {
  event.stopPropagation();
  const track = zone ? libraryTracks[zone.zoneId] : null;
  if (!zone || !track || banBusy) return;
  const zoneId = zone.zoneId;
  banBusy = true;
  renderBan();
  try {
    // (what the song is goes along, for History's Banned: Roon has no
    // list of the bans outside the library)
    const np = zone.nowPlaying;
    const song = np ? { title: np.title, artist: np.artist || "", album: np.album || "", imageKey: np.imageKey ?? null, inLibrary: !!track.inLibrary } : null;
    libraryTracks[zoneId] = await invoke("library_ban", { zoneId, banned: !track.banned, song });
    wrappedToast(libraryTracks[zoneId]?.banned ? "Banned" : "Ban lifted");
  } catch (err) {
    wrappedToast(String(err));
  } finally {
    banBusy = false;
    renderLibrary();
  }
});

// ----- Rating the Discover lists' songs (discover.rs) -----
//
// While a song from 🌟 Discover Weekly or 💎 Library Rediscover plays,
// thumbs sit above its title: up makes its artist a starting point for the
// next lists, down keeps it (and what sounds like it) out. A heart on such
// a song counts as a milder thumbs up.

let discoverRatings = { songs: [], votes: {} };
const rateBox = $("#rate");
const RATE_HELP = rateBox.title;
// (and in Now Playing, under the Wrapped piece's buttons, with why the
// song is there; the info piece's thumbs step aside while it shows)
const pieceRate = $("#wrapped-piece-rate");
const pieceWhy = pieceRate.querySelector(".wrapped-piece-why");
// (a Deep Dive's song gets its own line there: the Deep Dive and why)
const pieceDive = $("#wrapped-piece-dive");
const pieceDiveWhy = pieceDive.querySelector(".wrapped-piece-why");
// (and its thumbs: a hit or a miss, the ones on Deep Dive's page. In the bar they take the Discover
// thumbs' place, which a Deep Dive's song doesn't have)
const pieceDiveThumbs = pieceDive.querySelector(".wrapped-piece-thumbs");
const rateLabel = rateBox.querySelector(".rate-label");
const RATE_LABEL = rateLabel.textContent;
const DIVE_RATE_LABEL = "Hit or miss?";
const DIVE_RATE_HELP = pieceDiveThumbs.querySelector(".rate-label").title;
// (the settings are declared further down: asked before that while the page loads, the thumbs count as on)
const diveThumbsOn = () => {
  try {
    return wrappedSettings?.diveThumbs !== false;
  } catch {
    return true;
  }
};

// Wrapped Discovery (Wrapped's Settings): off, the star, the thumbs and
// the Discover page go away (the html element's "no-discovery" class)
async function discoveryEnabled() {
  if (!wrappedSettings) wrappedSettings = await invoke("wrapped_settings_get").catch(() => null);
  paintPieceDive();
  return wrappedSettings?.discovery !== false;
}

async function loadDiscoverRatings() {
  const on = await discoveryEnabled();
  document.documentElement.classList.toggle("no-discovery", !on);
  if (!on) {
    discoverRatings = { songs: [], votes: {} };
    renderRating();
    markDiscoverFresh();
    return;
  }
  try {
    discoverRatings = await invoke("wrapped_discover_ratings");
  } catch {
    return;
  }
  renderRating();
  markDiscoverFresh();
}

// The star's dot: a list built since the Discover page was last opened
const discoverBtn = $("#discover-btn");
function markDiscoverFresh() {
  let seen = 0;
  try {
    seen = Number(localStorage.getItem("wrapped-discover-seen")) || 0;
  } catch {}
  const newest = Math.max(0, ...(discoverRatings.newest || []));
  const fresh = newest > seen;
  discoverBtn.classList.toggle("fresh", fresh);
  document.querySelector(".wrapped-piece-btn.discover")?.classList.toggle("fresh", fresh);
}
function discoverSeen() {
  try {
    localStorage.setItem("wrapped-discover-seen", String(Date.now()));
  } catch {}
  markDiscoverFresh();
}
discoverBtn.addEventListener("click", () => openWrappedPage({ page: "discover" }));
// (in the bar, or with the controls in Now Playing: then its lines go
// there, and Now Playing closes for the Deep Dive page)
barDiveBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  if (editing) return;
  if (stage.hidden) diveFromPlaying(wrappedToast, async () => {});
  else diveFromPlaying(wrappedToastStage, closeStage);
});
// Switched in Toasted's Settings window (or here): the star, thumbs and
// menu follow, and an open Settings or Discover page redraws
listen("wrapped-settings-changed", (event) => {
  const was = wrappedSettings?.discovery !== false;
  const ownWas = !!wrappedSettings?.sharedGeneral;
  const listsWas = wrappedSettings?.discoverHere !== false;
  const thumbsWere = diveThumbsOn();
  const pagesWere = `${tjOn()}${lostOn()}`;
  wrappedSettings = event.payload;
  // (Toast & Jams or Lost Songs switched on or off: the side menu and the top bar gain or lose the entry)
  if (`${tjOn()}${lostOn()}` !== pagesWere && !wrapped.hidden) {
    fillWrappedSide();
    fillWrappedNav();
  }
  // (a Deep Dive song's thumbs switched on or off)
  if (diveThumbsOn() !== thumbsWere && ratingReady) renderRating();
  // (Discover's lists switched on or off for the profile in use)
  if ((wrappedSettings?.discoverHere !== false) !== listsWas && !wrapped.hidden && ["discover", "home"].includes(wrappedStack.at(-1)?.page)) renderWrapped();
  paintPieceDive();
  applyPageSize();
  // (the profile in use got, or lost, settings of its own: General shows whose)
  if (!!wrappedSettings?.sharedGeneral !== ownWas && !wrapped.hidden && wrappedStack.at(-1)?.page === "settings") {
    settingsEditShared = false;
    redrawSettingsInPlace();
  }
  if ((wrappedSettings?.discovery !== false) === was) return;
  loadDiscoverRatings();
  if (wrapped.hidden) return;
  if (wrappedStack.at(-1)?.page === "settings") redrawSettingsInPlace();
  else if (["discover", "home"].includes(wrappedStack.at(-1)?.page)) renderWrapped();
});

// The song before the one playing, per zone: zone id -> { key, cur, before }
// ({ title, artist } each), for telling a list's song played from the list
// apart from the same song played from anywhere else
const zoneSongs = new Map();
function noteZoneSongs(zones) {
  for (const z of zones) {
    const np = z.nowPlaying;
    if (!np?.title) continue;
    const key = `${np.title}|${np.artist || ""}|${np.album || ""}`;
    const was = zoneSongs.get(z.zoneId);
    if (was?.key === key) continue;
    zoneSongs.set(z.zoneId, { key, cur: { title: np.title, artist: np.artist || "" }, before: was ? was.cur : null });
  }
}

// The list song playing now, or null: by Roon's track id, else by title
// and artist (a stream may come back under another id). Only when it's
// played from its list: the song before or after it is on the same list.
// The same song in a Deep Dive or any other playlist is ordinary listening
// (the history has it), with no thumbs and nothing counted for the lists.
function discoverSongNow() {
  const track = zone ? libraryTracks[zone.zoneId] : null;
  const np = zone?.nowPlaying;
  if (!np || !discoverRatings.songs.length) return null;
  const id = track?.trackId != null ? String(track.trackId) : null;
  const isIt = (s, title, artist) => !!s.title && s.title === title && (artist || "").toLowerCase().includes(s.artist.toLowerCase());
  const here = discoverRatings.songs.filter((s) => (id && s.trackId === id) || isIt(s, track?.title || np.title, np.artist));
  if (!here.length) return null;
  const near = [zoneSongs.get(zone.zoneId)?.before];
  if (queue?.zoneId === zone.zoneId && queue.items?.[0]?.title === np.title) near.push(queue.items[1]);
  const sameList = (s, n) => discoverRatings.songs.some((o) => o !== s && o.which === s.which && o.builtAt === s.builtAt && isIt(o, n.title, n.artist));
  return here.find((s) => near.some((n) => n && sameList(s, n))) || null;
}

// The Deep Dives made so far (dive.rs, the last 12), for the player
let diveLists = [];
async function loadDiveLists() {
  try {
    diveLists = (await invoke("wrapped_dive_status")).dives || [];
  } catch {
    return;
  }
  renderDivePiece();
}

// The Deep Dive song playing now ({ dive, song }), or null: by title and
// artist, and only when it's played from its playlist (the song before or
// after it is on the same Deep Dive), as with the Discover lists' songs
function diveSongNow() {
  const np = zone?.nowPlaying;
  if (!np || !diveLists.length) return null;
  const track = libraryTracks[zone.zoneId];
  const lower = (t) => (t || "").toLowerCase();
  const isIt = (s, title, artist) => !!s.title && lower(s.title) === lower(title) && lower(artist).includes(lower(s.artist));
  const near = [zoneSongs.get(zone.zoneId)?.before];
  if (queue?.zoneId === zone.zoneId && queue.items?.[0]?.title === np.title) near.push(queue.items[1]);
  for (const dive of diveLists) {
    const song = (dive.songs || []).find((s) => isIt(s, track?.title || np.title, np.artist));
    if (!song) continue;
    if (near.some((n) => n && dive.songs.some((o) => o !== song && isIt(o, n.title, n.artist)))) return { dive, song };
  }
  return null;
}

// Under the Wrapped piece's buttons, while a Deep Dive's song plays: "From
// your Deep Dive", its name (opens it on Deep Dive's page) and why the
// song is there, the same short line as on the page, and the page's thumbs
// for it (a hit or a miss; off with "Thumbs and Swap on its songs").
function renderDivePiece() {
  const found = diveSongNow();
  const thumbs = !!found && diveThumbsOn();
  pieceDiveThumbs.hidden = !thumbs;
  for (const btn of pieceDiveThumbs.querySelectorAll("[data-dive-vote]")) btn.classList.toggle("on", thumbs && found.song.liked === (btn.dataset.diveVote === "1"));
  const key = found ? `${found.dive.builtAt}|${found.song.title}|${found.song.artist}|${thumbs}` : "";
  if (pieceDive.dataset.key === key) return;
  pieceDive.dataset.key = key;
  pieceDive.hidden = !found;
  // (its size changed: the pieces placed again)
  if (!stage.hidden) requestAnimationFrame(() => layoutStage());
  if (!found) return;
  const { dive, song } = found;
  const lead = document.createElement("div");
  lead.className = "wrapped-piece-why-lead";
  lead.textContent = `From your Deep Dive · ${song.inLibrary ? "in your library" : "new to you"}`;
  const big = document.createElement("div");
  big.className = "wrapped-piece-why-names";
  const name = document.createElement("button");
  name.className = "wrapped-piece-link";
  name.textContent = dive.name;
  name.title = "Open it on Deep Dive's page";
  name.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (editing) return;
    await closeStage();
    if (!stage.hidden) return;
    deepDiveTab = "dive";
    diveOpen.add(dive.builtAt);
    openWrappedPage({ page: "deepdive" });
  });
  big.append(name);
  pieceDiveWhy.replaceChildren(lead, big);
  if (song.why) {
    const line = document.createElement("div");
    line.className = "wrapped-piece-why-text";
    line.textContent = song.why;
    pieceDiveWhy.append(line);
  }
}

// ----- "Playing from": the playlist the zone's playing was started from in
// Toasted (queue.rs keeps it per zone, over a restart too). It shows under
// the Wrapped piece's buttons while the playing song is on that playlist and
// so is the song before or after it, the way a Deep Dive's songs are told.
// A Deep Dive or a Discover list says where its song is from itself, so
// those keep their own lines. What was started in Roon itself isn't known.
// Off with the Wrapped piece's "Playing from" in the layout editor. -----
const pieceFrom = $("#wrapped-piece-from");
const pieceFromWhy = pieceFrom.querySelector(".wrapped-piece-why");
const playingFrom = new Map(); // zone id -> { kind, name, playlistId, at }, or null once asked
let fromSongs = { key: "", handle: null, name: "", songs: [] }; // the playlist last asked for, and its songs
listen("playing-from", (event) => {
  const { zoneId, from } = event.payload || {};
  if (!zoneId) return;
  playingFrom.set(zoneId, from || null);
  renderFromPiece();
});
async function loadPlayingFrom(zoneId) {
  let from = null;
  try {
    from = (await invoke("roon_playing_from", { zoneId })) || null;
  } catch {
    // (asked again with the next zone change)
  }
  // (a playlist started meanwhile has said so itself)
  if (playingFrom.get(zoneId) == null) playingFrom.set(zoneId, from);
  renderFromPiece();
}
async function loadFromSongs(from, key) {
  fromSongs = { key, handle: null, name: from.name, songs: [] };
  try {
    const lists = await invoke("library_playlists");
    const list = lists.find((p) => (from.playlistId ? p.playlistId === from.playlistId : p.name === from.name));
    if (!list) return;
    const songs = await invoke("library_playlist_tracks", { handle: list.handle });
    if (fromSongs.key !== key) return;
    fromSongs = { key, handle: list.handle, name: list.name, songs: songs.map((s) => ({ title: s.title, artist: s.artist })) };
  } catch {
    return;
  }
  renderFromPiece();
}
// The playlist the playing song is played from ({ name, handle, at }), or null
function fromSongNow() {
  const np = zone?.nowPlaying;
  if (!np || !libraryReady) return null;
  if (!playingFrom.has(zone.zoneId)) {
    playingFrom.set(zone.zoneId, null);
    loadPlayingFrom(zone.zoneId);
    return null;
  }
  const from = playingFrom.get(zone.zoneId);
  if (!from) return null;
  const key = `${from.playlistId || from.name}|${from.at}`;
  if (fromSongs.key !== key) {
    loadFromSongs(from, key);
    return null;
  }
  if (!fromSongs.songs.length) return null;
  const track = libraryTracks[zone.zoneId];
  const lower = (t) => (t || "").toLowerCase();
  // (the artists of a song come as one line, divided one way here and another there: the first one named)
  const first = (a) => lower(a).split(/ \/ |, |; /)[0].trim();
  const isIt = (s, title, artist) => !!s.title && lower(s.title) === lower(title) && (!first(s.artist) || lower(artist).includes(first(s.artist)) || lower(s.artist).includes(first(artist)));
  const song = fromSongs.songs.find((s) => isIt(s, track?.title || np.title, np.artist));
  if (!song) return null;
  const near = [zoneSongs.get(zone.zoneId)?.before];
  if (queue?.zoneId === zone.zoneId && queue.items?.[0]?.title === np.title) near.push(queue.items[1]);
  if (!near.some((n) => n && fromSongs.songs.some((o) => o !== song && isIt(o, n.title, n.artist)))) return null;
  return { name: fromSongs.name, handle: fromSongs.handle, at: from.at };
}
function renderFromPiece() {
  const wanted = layout?.pieces?.wrapped?.from !== false;
  const found = wanted ? fromSongNow() : null;
  const show = !!found && !diveSongNow() && !discoverSongNow();
  const key = show ? `${found.name}|${found.at}` : "";
  if (pieceFrom.dataset.key === key) return;
  pieceFrom.dataset.key = key;
  pieceFrom.hidden = !show;
  // (its size changed: the pieces placed again)
  if (!stage.hidden) requestAnimationFrame(() => layoutStage());
  if (!show) return;
  const lead = document.createElement("div");
  lead.className = "wrapped-piece-why-lead";
  lead.textContent = "Playing from";
  const big = document.createElement("div");
  big.className = "wrapped-piece-why-names";
  const name = document.createElement("button");
  name.className = "wrapped-piece-link";
  name.textContent = found.name;
  name.title = "Open the playlist in Wrapped";
  name.addEventListener("click", (e) => {
    e.stopPropagation();
    if (found.handle) openWrappedFromStage({ page: "playlist", handle: found.handle, name: found.name });
  });
  big.append(name);
  pieceFromWhy.replaceChildren(lead, big);
}

let heartSent = "";
// ----- The playing song's genres and tags, in Now Playing's Wrapped piece
// above what Wrapped says about the song. Two switches in the layout
// editor (the Wrapped piece's Genres and Tags), both off unless ticked.
// Genres: Wrapped's own for the artist (tags.rs) or Roon's for the album,
// as Wrapped's Settings has it under General. Tags: the ones you've put on
// the song or its album in Roon. Asked for once per song -----
// (a chip's page: Now Playing closes, then Wrapped opens on it; not while
// the layout is being edited)
async function openWrappedFromStage(entry) {
  if (editing) return;
  await closeStage();
  if (stage.hidden) openWrappedPage(entry);
}
const pieceLabels = $("#wrapped-piece-labels");
const pieceGenres = $("#wrapped-piece-genres");
const pieceTags = $("#wrapped-piece-tags");
let labelsFor = null; // the song and choices the chips were last asked for
function renderLabels() {
  const piece = layout?.pieces?.wrapped;
  const np = zone?.nowPlaying;
  const [wantGenres, wantTags] = [!!piece?.genres, !!piece?.tags];
  // (the titles over the lines, on unless unticked in the editor)
  pieceLabels.classList.toggle("untitled", piece?.labelTitles === false);
  if (stage.hidden || !np || (!wantGenres && !wantTags)) {
    pieceLabels.hidden = true;
    labelsFor = null;
    return;
  }
  const roonGenres = wrappedSettings?.genres === "roon";
  const key = [zone.zoneId, np.title, np.artist, np.album, wantGenres, wantTags, roonGenres, libraryReady].join("|");
  if (key === labelsFor) return;
  labelsFor = key;
  pieceGenres.parentElement.hidden = true;
  pieceTags.parentElement.hidden = true;
  const still = () => labelsFor === key;
  // (`second`: more names after a divider, the song's own tags after its album's)
  const fill = (holder, names, open, second = []) => {
    holder.replaceChildren();
    const add = (name) => {
      const chip = document.createElement("button");
      chip.className = "wrapped-piece-chip";
      // (a genre is its name; a Roon tag comes with its handle)
      chip.textContent = typeof name === "string" ? name : name.name;
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        open(name);
      });
      holder.append(chip);
    };
    names.forEach(add);
    if (names.length && second.length) {
      holder.lastChild.classList.add("group-end");
      const divider = document.createElement("span");
      divider.className = "wrapped-piece-chip-divider";
      holder.append(divider);
    }
    second.forEach(add);
    holder.parentElement.hidden = !names.length && !second.length;
    pieceLabels.hidden = pieceGenres.parentElement.hidden && pieceTags.parentElement.hidden;
  };
  const openGenre = (name) => openWrappedFromStage({ page: "genre", name });
  // The Core's word on what the zone plays can be a moment behind the zone's own: labels read for the
  // song before (its title says so) are not shown, and asked for again shortly. They were, and stayed:
  // the song before's tags on a song with none of its own, a Qobuz one not in the library, say.
  const readLabels = (triesLeft) => {
    if (!(libraryReady && (wantTags || (wantGenres && roonGenres)))) return;
    invoke("library_playing_labels", { zoneId: zone.zoneId })
      .catch(() => null)
      .then((labels) => {
        if (!still() || !labels) return;
        if (labels.title && labels.title !== np.title) {
          if (triesLeft > 0) setTimeout(() => still() && readLabels(triesLeft - 1), 1200);
          return;
        }
        if (wantGenres && roonGenres) fill(pieceGenres, labels.genres.slice(0, 6), openGenre);
        if (wantTags) fill(pieceTags, labels.albumTags, (tag) => openWrappedFromStage({ page: "tag", handle: tag.handle, name: tag.name }), labels.trackTags);
      });
  };
  readLabels(4);
  if (wantGenres && !roonGenres && np.artist) {
    // (the first artist named: the tags are kept per artist)
    invoke("wrapped_artist_tags", { name: np.artist.split(/ \/ |, /)[0] })
      .then((tags) => {
        if (!still()) return;
        const names = (tags?.tags || []).filter((t) => t.kind === "genre").map((t) => t.name);
        fill(pieceGenres, names.slice(0, 6), openGenre);
      })
      .catch(() => {});
  }
}

function renderRating() {
  // (and the Deep Dive line next to it, which follows the same changes)
  renderDivePiece();
  renderFromPiece();
  renderLabels();
  const song = discoverSongNow();
  const inPiece = !stage.hidden && layout?.pieces?.wrapped?.visible !== false;
  // (a Deep Dive's song: the same two thumbs, as a hit or a miss)
  const dive = song || !diveThumbsOn() ? null : diveSongNow();
  rateBox.hidden = (!song && !dive) || inPiece;
  rateLabel.textContent = dive ? DIVE_RATE_LABEL : RATE_LABEL;
  pieceRate.hidden = !song;
  if (!song) {
    if (dive) {
      for (const btn of rateBox.querySelectorAll(".rate-btn[data-vote]")) btn.classList.toggle("on", dive.song.liked === (btn.dataset.vote === "1"));
      delete rateBox.dataset.which;
      rateBox.title = DIVE_RATE_HELP;
    }
    return;
  }
  const key = song.artist.toLowerCase();
  const mine = discoverRatings.votes[key];
  for (const btn of document.querySelectorAll(".rate-btn[data-vote]")) {
    btn.classList.toggle("on", Number(btn.dataset.vote) === mine?.vote);
  }
  rateBox.dataset.which = song.which;
  // The reason: a small lead line, then the artists of yours it came from
  // large (links to their Wrapped pages); for a Rediscover song, its lead
  // ("In your library, never played") on top
  pieceWhy.replaceChildren();
  const names = song.because || [];
  let reason = song.reason || "";
  if (names.length) {
    const first = reason.indexOf(names[0]);
    const lead = document.createElement("div");
    lead.className = "wrapped-piece-why-lead";
    lead.textContent = (first > 0 ? reason.slice(0, first) : "Suggested because you listened to ").trim();
    const big = document.createElement("div");
    big.className = "wrapped-piece-why-names";
    names.forEach((name, i) => {
      if (i) big.append(" and ");
      const link = document.createElement("button");
      link.className = "wrapped-piece-link";
      link.textContent = name;
      link.title = `Open ${name} in Wrapped`;
      link.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (editing) return;
        // (exact name first; then letters only, "Septic Flesh" being
        // Roon's "Septicflesh")
        let handle = await roonArtistHandle({ name });
        if (!handle) {
          const plain = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, "");
          try {
            const hits = await invoke("library_search", { query: name });
            handle = hits.artists.find((a) => plain(a.name) === plain(name))?.handle || null;
          } catch {}
        }
        if (!handle) return wrappedToastStage(`Roon didn't find ${name}.`);
        await closeStage();
        if (stage.hidden) openWrappedPage({ page: "artist", handle });
      });
      big.append(link);
    });
    pieceWhy.append(lead, big);
    if (song.why) {
      const line = document.createElement("div");
      line.className = "wrapped-piece-why-text";
      line.textContent = song.why;
      pieceWhy.append(line);
    }
  } else if (reason) {
    const lead = document.createElement("div");
    lead.className = "wrapped-piece-why-lead";
    lead.textContent = reason;
    pieceWhy.append(lead);
  }
  pieceWhy.hidden = !song.reason;
  rateBox.title = song.reason ? `${song.reason}.\n\n${RATE_HELP}` : RATE_HELP;
  // A heart on a list song counts too (once per change)
  const hearted = !!(zone && libraryTracks[zone.zoneId]?.favorite);
  const state = `${key}|${hearted}`;
  if (hearted !== !!mine?.heart && heartSent !== state) {
    heartSent = state;
    invoke("wrapped_discover_vote", { artist: song.artist, heart: hearted })
      .then((r) => {
        discoverRatings = r;
      })
      .catch(() => {});
  }
}

// A thumb on the Deep Dive song playing: a hit (1) or a miss (-1), the same thumb again takes it back.
// It's the mark on Deep Dive's page, which the next try goes by.
async function rateDiveNow(value) {
  const found = diveThumbsOn() ? diveSongNow() : null;
  if (!found) return;
  const { dive, song } = found;
  const liked = value > 0;
  const next = song.liked === liked ? null : liked;
  try {
    diveLists = (await invoke("wrapped_dive_rate", { builtAt: dive.builtAt, artist: song.artist, title: song.title, liked: next })).dives || [];
  } catch (err) {
    return wrapperToast(String(err));
  }
  // (the same song on Deep Dive's page, when it's drawn)
  diveSongPaints.get(`${dive.builtAt}|${song.artist}|${song.title}`)?.(next);
  renderRating();
  wrapperToast(next === true ? `"${song.title}" marked a hit` : next === false ? `"${song.title}" marked a miss` : `Mark on "${song.title}" taken back`);
}
// (Deep Dive's page: each drawn song's way to show a mark given in the player)
const diveSongPaints = new Map();
for (const btn of pieceDiveThumbs.querySelectorAll("[data-dive-vote]")) {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (editing) return;
    rateDiveNow(Number(btn.dataset.diveVote));
  });
}

async function rateNow(value) {
  const song = discoverSongNow();
  if (!song) return rateDiveNow(value);
  const current = discoverRatings.votes[song.artist.toLowerCase()]?.vote || 0;
  // (the same thumb again takes it back)
  const vote = current === value ? 0 : value;
  try {
    discoverRatings = await invoke("wrapped_discover_vote", { artist: song.artist, vote });
  } catch (err) {
    return wrapperToast(String(err));
  }
  renderRating();
  wrapperToast(
    vote === 1
      ? `More like ${song.artist} in your next lists`
      : vote === -1
        ? `No more ${song.artist}, or bands that sound like them`
        : `Rating for ${song.artist} taken back`,
  );
}

for (const btn of document.querySelectorAll(".rate-btn[data-vote]")) {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    rateNow(Number(btn.dataset.vote));
  });
}
ratingReady = true;

libraryBtn.addEventListener("click", async (event) => {
  // (by the song's name in the bar: not a click that opens Now Playing)
  event.stopPropagation();
  const track = zone ? libraryTracks[zone.zoneId] : null;
  if (!zone || !track || libraryBusy) return;
  const zoneId = zone.zoneId;
  libraryBusy = true;
  renderLibrary();
  try {
    const result = track.inLibrary
      ? await invoke("library_heart", { zoneId, favorite: !track.favorite })
      : await invoke("library_add", { zoneId });
    libraryTracks[zoneId] = result;
  } catch (err) {
    console.error("library", err);
  } finally {
    libraryBusy = false;
    renderLibrary();
  }
});

function setLibraryStatus(status) {
  const was = libraryReady;
  libraryReady = status.state === "ready";
  if (libraryReady) tjWarm();
  if (!libraryReady) {
    libraryTracks = {}; // states are only valid per connection
    waveforms = {};
    formats = {};
  }
  renderLibrary();
  // A Wrapped page waiting for the link (or showing handles from a dropped one)
  if (was !== libraryReady && !wrapped.hidden) renderWrapped();
  // The queue panel's played songs, ready before it's first opened; the
  // Discover lists' songs, for the thumbs
  if (libraryReady && !was) {
    loadQueueHistory(true);
    loadDiscoverRatings();
    loadDiveLists();
    // (Now Playing's year and country, which wait for the library link)
    loadPlayingExtras();
  }
}

// ===== Queue panel =========================================================
//
// The Toaster's zone's queue (first 100 tracks); clicking a track plays from
// there. Opens over the right side of Roon.

// Play icon over the art when hovering an upcoming track (Lucide "play")
const PLAY_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>';

function queueRow(item, isNow) {
  const row = document.createElement("li");
  row.className = isNow ? "queue-item now" : "queue-item";

  const artBox = document.createElement("div");
  artBox.className = "queue-art";
  if (item.imageKey) {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.src = convertFileSrc(item.imageKey, "roonimg") + "?width=96&height=96";
    artBox.append(img);
  } else {
    const missing = document.createElement("div");
    missing.className = "art-placeholder";
    artBox.append(missing);
  }
  if (!isNow) {
    const play = document.createElement("span");
    play.className = "queue-play";
    play.innerHTML = PLAY_ICON;
    artBox.append(play);
  } else {
    // (moving bars on the playing song, as Roon has)
    const eq = document.createElement("span");
    eq.className = "queue-eq";
    eq.innerHTML = "<i></i><i></i><i></i>";
    artBox.append(eq);
  }

  const text = document.createElement("div");
  text.className = "queue-text";
  const titleEl = document.createElement("div");
  titleEl.className = "queue-item-title";
  titleEl.textContent = item.title;
  const artistEl = document.createElement("div");
  artistEl.className = "queue-item-artist";
  artistEl.textContent = item.artist;
  text.append(titleEl, artistEl);

  const lengthEl = document.createElement("span");
  lengthEl.className = "queue-length";
  lengthEl.textContent = item.length ? formatTime(item.length) : "";

  row.append(artBox, text, lengthEl);
  if (!isNow) {
    row.addEventListener("click", () => {
      send("roon_play_from_here", { zoneId: queue.zoneId, queueItemId: item.queueItemId });
    });
  }
  return row;
}

// A song already played (from the Core's own queue; the Roon API's queue
// starts at the playing one)
function playedRow(song) {
  const row = queueRow(
    { title: song.title, artist: song.artist, imageKey: song.imageKey, length: song.lengthSeconds },
    false,
  );
  row.className = "queue-item played";
  // A copy without the Roon API's play-from-here (it only knows the songs
  // still to come); the Core's own, by item id, takes its place
  const copy = row.cloneNode(true);
  if (song.itemId != null) {
    copy.classList.add("playable");
    copy.addEventListener("click", () => {
      invoke("library_queue_play_from", { zoneId: zone.zoneId, itemId: song.itemId }).catch((err) => wrapperToast(String(err)));
    });
  } else {
    copy.querySelector(".queue-play")?.remove();
  }
  if (song.unavailable) markUnavailable(copy, copy.querySelector(".queue-item-title"));
  return copy;
}

// Where the zone's current queue began (queue.rs notes it when a queue is
// started or replaced): the played part goes back that far, not through
// everything Roon ever played
async function queueStart() {
  try {
    return (await invoke("roon_queue_start", { zoneId: zone.zoneId })) ?? null;
  } catch {
    return null;
  }
}

// The played part of the queue (library.rs, queue_songs), fetched when the
// playing song changes and once the library link is up, whether the panel
// is open or not (it takes a moment, so it's ready by the time it opens),
// and again when the panel opens
let queueHistory = [];
// (the songs still to come that Roon shows as "Unavailable", by title and length: the Roon API's queue,
// which the rows after the playing one come from, doesn't say)
let queueUnavailable = new Set();
const queueSongKey = (title, length) => `${title}|${length ?? ""}`;
let historyFor = "";
let historyZone = "";
let historyTimer = null;
let scrolledFor = "";
function loadQueueHistory(force = false) {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(async () => {
    if (!zone || !libraryReady) return;
    const key = `${zone.zoneId}|${queue?.items?.[0]?.queueItemId ?? ""}`;
    if (!force && key === historyFor) return;
    historyFor = key;
    // (another zone's played songs never show under this one's)
    if (historyZone !== zone.zoneId) {
      historyZone = zone.zoneId;
      queueHistory = [];
      queueUnavailable = new Set();
    }
    try {
      // (a queue begun in Roon, with no start noted: its last 30 items)
      const songs = await invoke("library_queue_songs", { zoneId: zone.zoneId, start: await queueStart(), recent: 30 });
      queueHistory = songs.filter((s) => s.played);
      queueUnavailable = new Set(songs.filter((s) => !s.played && s.unavailable).map((s) => queueSongKey(s.title, s.lengthSeconds)));
    } catch (err) {
      console.warn("library_queue_songs", err);
      queueHistory = [];
      queueUnavailable = new Set();
    }
    paintPrevious();
    if (queue) renderQueue(queue, true);
  }, 400);
}

// Songs jumped over before the playing one fold into one block, as Roon's
// "N skipped items": a count tile and Expand / Collapse, the songs inside
// the same block (one background, a rail down its side) when open
const openSkips = new Set(); // folds opened, by their first song
function playedRows(songs) {
  const rows = [];
  for (let i = 0; i < songs.length; ) {
    if (!songs[i].skipped) {
      rows.push(playedRow(songs[i]));
      i += 1;
      continue;
    }
    let end = i;
    while (end < songs.length && songs[end].skipped) end += 1;
    const run = songs.slice(i, end);
    const foldKey = `${run[0].itemId ?? ""}|${run[0].title}`;
    const showSkipped = openSkips.has(foldKey);
    const group = document.createElement("li");
    group.className = showSkipped ? "queue-skip-group open" : "queue-skip-group";

    const head = document.createElement("div");
    head.className = "queue-skip-head";
    const count = document.createElement("span");
    count.className = "queue-skip-count";
    count.textContent = run.length;
    const text = document.createElement("div");
    text.className = "queue-text";
    const label = document.createElement("div");
    label.className = "queue-item-title";
    label.textContent = `${run.length} skipped song${run.length === 1 ? "" : "s"}`;
    const toggle = document.createElement("div");
    toggle.className = "queue-item-artist";
    toggle.textContent = showSkipped ? "Collapse ▴" : "Expand ▾";
    text.append(label, toggle);
    head.append(count, text);
    head.addEventListener("click", () => {
      if (showSkipped) openSkips.delete(foldKey);
      else openSkips.add(foldKey);
      renderQueue(queue, true);
    });
    group.append(head);

    if (showSkipped) {
      const list = document.createElement("ol");
      list.className = "queue-skip-list";
      list.append(...run.map(playedRow));
      group.append(list);
    }
    rows.push(group);
    i = end;
  }
  return rows;
}

function renderQueue(payload, fromHistory = false) {
  queue = payload;
  // The player bar shows the queue's first track while nothing is loaded
  if (lastZones && zone && !zone.nowPlaying) render(lastZones);
  queueEmpty.hidden = payload.items.length > 0 || queueHistory.length > 0;
  const rows = playedRows(queueHistory);
  let nowLabel = null;
  if (rows.length && payload.items.length) {
    nowLabel = document.createElement("li");
    nowLabel.className = "queue-now-label";
    nowLabel.textContent = "Now playing";
    rows.push(nowLabel);
  }
  rows.push(
    ...payload.items.map((item, i) => {
      const row = queueRow(item, i === 0);
      if (i > 0 && queueUnavailable.has(queueSongKey(item.title, item.length))) markUnavailable(row, row.querySelector(".queue-item-title"));
      return row;
    }),
  );
  queueList.replaceChildren(...rows);
  updateQueueMore();
  // The playing song near the top with the two rows before it in view (as
  // Roon's queue keeps the skipped block above "Now playing"), the older
  // ones above to scroll up to; once per song, so looking back isn't undone
  const key = `${zone?.zoneId}|${payload.items[0]?.queueItemId ?? ""}|${queueHistory.length}`;
  if (nowLabel && key !== scrolledFor) {
    scrolledFor = key;
    placeQueueNow(nowLabel);
  }
  if (!fromHistory) loadQueueHistory();
  // (the next song tells a list's song played from its list)
  if (ratingReady) renderRating();
}

// "+ N more tracks not shown" when the queue is longer than the 100 shown
function updateQueueMore() {
  const total = zone?.queueItemsRemaining ?? 0;
  const notShown = total - queue.items.length;
  queueMore.hidden = notShown <= 0;
  queueMore.textContent = `+ ${notShown.toLocaleString()} more tracks not shown`;
}

function setQueueOpen(open) {
  queuePanel.hidden = !open;
  queueBtn.classList.toggle("on", open);
  if (!open) hideQueueSave();
  else {
    // What's already fetched shows (and scrolls into place) right away;
    // a fresh copy follows
    scrolledFor = "";
    if (queue) renderQueue(queue, true);
    loadQueueHistory(true);
  }
  reportHole();
}

queueBtn.addEventListener("click", () => setQueueOpen(queuePanel.hidden));
$("#queue-close").addEventListener("click", () => setQueueOpen(false));

// The queue panel's width: its left edge is dragged (a double-click puts the
// usual width back). Kept on this PC between runs. Never narrower than its
// own buttons need, and never so wide that less than a third of the window
// is left beside it.
const QUEUE_WIDTH_KEY = "wrapper.queueWidth";
const QUEUE_WIDTH = { usual: 380, least: 300 };
function queueWidthFits(px) {
  const most = Math.max(QUEUE_WIDTH.least, Math.round(window.innerWidth * (2 / 3)));
  return Math.min(Math.max(Math.round(px), QUEUE_WIDTH.least), most);
}
function setQueueWidth(px, keep) {
  const width = queueWidthFits(px);
  queuePanel.style.width = `${width}px`;
  if (!keep) return;
  try {
    if (width === QUEUE_WIDTH.usual) localStorage.removeItem(QUEUE_WIDTH_KEY);
    else localStorage.setItem(QUEUE_WIDTH_KEY, String(width));
  } catch {
    // (no storage: the width holds for this run)
  }
}
{
  let kept = NaN;
  try {
    kept = Number(localStorage.getItem(QUEUE_WIDTH_KEY));
  } catch {
    // (no storage)
  }
  if (kept >= QUEUE_WIDTH.least) setQueueWidth(kept, false);
  // (a window made smaller: the panel keeps to its share of it)
  window.addEventListener("resize", () => {
    if (queuePanel.style.width) setQueueWidth(parseFloat(queuePanel.style.width), false);
  });
  const grip = $("#queue-grip");
  let from = null; // { x, width } while the edge is held
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    from = { x: event.clientX, width: queuePanel.getBoundingClientRect().width };
    grip.setPointerCapture(event.pointerId);
    queuePanel.classList.add("resizing");
  });
  grip.addEventListener("pointermove", (event) => {
    if (from) setQueueWidth(from.width + (from.x - event.clientX), false);
  });
  const letGo = () => {
    if (!from) return;
    from = null;
    queuePanel.classList.remove("resizing");
    setQueueWidth(queuePanel.getBoundingClientRect().width, true);
  };
  grip.addEventListener("pointerup", letGo);
  grip.addEventListener("pointercancel", letGo);
  grip.addEventListener("lostpointercapture", letGo);
  grip.addEventListener("dblclick", () => setQueueWidth(QUEUE_WIDTH.usual, true));
}

// A date for playlist names ("Oct 17, 1:55 AM")
function playlistStamp() {
  return new Date().toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// The whole queue (played songs too) as a Roon playlist (library.rs),
// under a name asked for first; left empty, the dated default
const queueSave = $("#queue-save");
const queueSaveForm = $("#queue-save-form");
const queueSaveName = $("#queue-save-name");
function hideQueueSave() {
  queueSaveForm.hidden = true;
}
queueSave.addEventListener("click", () => {
  if (!zone) return wrapperToast("Pick a zone first.");
  queueSaveName.value = "";
  queueSaveName.placeholder = `${WRAPPED_PREFIX}Queue, ${playlistStamp()}`;
  queueSaveForm.hidden = false;
  queueSaveName.focus();
});
$("#queue-save-cancel").addEventListener("click", hideQueueSave);
queueSaveName.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.stopPropagation();
    hideQueueSave();
  }
});
queueSaveForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!zone) return;
  const name = queueSaveName.value.trim() || queueSaveName.placeholder;
  hideQueueSave();
  queueSave.disabled = true;
  queueSave.textContent = "Saving...";
  try {
    const made = await invoke("library_save_queue", { zoneId: zone.zoneId, name, start: await queueStart() });
    wrapperToast(`Saved "${made.name}"${made.tracks != null ? ` (${made.tracks} tracks)` : ""}`);
  } catch (err) {
    console.error("library_save_queue", err);
    wrapperToast(typeof err === "string" ? err : "Roon didn't save the queue.");
  } finally {
    queueSave.disabled = false;
    queueSave.textContent = "Save as playlist";
  }
});

// Roon's own queue instead of ours: our panel and Now Playing step aside
// (Roon's player closes along with ours first), then Ctrl+E goes to Roon
$("#queue-roon").addEventListener("click", async () => {
  setQueueOpen(false);
  await closeStage();
  const shown = await invoke("wrapper_roon_queue").catch(() => false);
  if (!shown) wrapperToast("Roon couldn't be brought to the front for its queue.");
});

// ===== Zone picker =========================================================

// Checkmark next to the zone you're on (Lucide "check")
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

function fillZoneMenu() {
  zoneMenu.replaceChildren();
  for (const z of zoneList) {
    const option = document.createElement("button");
    option.className = "zone-option";
    const name = document.createElement("span");
    name.textContent = z.name;
    option.append(name);
    if (z.zoneId === zone?.zoneId) {
      option.classList.add("selected");
      option.insertAdjacentHTML("beforeend", CHECK_ICON);
    }
    option.addEventListener("click", () => {
      closeZoneMenu();
      if (z.zoneId !== zone?.zoneId) send("roon_select_zone", { zoneId: z.zoneId });
    });
    zoneMenu.append(option);
  }
}

// Opens above the zone button, right-aligned with it
function openZoneMenu() {
  if (zoneList.length === 0) return;
  fillZoneMenu();
  zoneMenu.hidden = false;
  const rect = zoneButton.getBoundingClientRect();
  const left = Math.max(12, rect.right - zoneMenu.offsetWidth);
  zoneMenu.style.left = `${left}px`;
  zoneMenu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
  zoneMenu.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  reportHole();
}

function closeZoneMenu() {
  if (zoneMenu.hidden) return;
  zoneMenu.hidden = true;
  reportHole();
}

zoneButton.addEventListener("click", () => {
  if (zoneMenu.hidden) openZoneMenu();
  else closeZoneMenu();
});

// Clicking anywhere else, resizing, or leaving the window closes it
document.addEventListener("pointerdown", (event) => {
  if (zoneMenu.hidden) return;
  if (zoneMenu.contains(event.target) || zoneButton.contains(event.target)) return;
  closeZoneMenu();
});
window.addEventListener("resize", closeZoneMenu);
window.addEventListener("blur", closeZoneMenu);
// Escape: the zone menu first, then the Wrapped menu, the queue panel, Now
// Playing's editing, Now Playing itself, then the Wrapped page
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (dialogOpen()) cancelDialog();
  else if (bgWindowOpen()) leaveBgWindow();
  else if (!zoneMenu.hidden) closeZoneMenu();
  else if (!profileMenu.hidden) closeProfileMenu();
  else if (!wrappedSide.hidden) setWrappedSide(false);
  else if (!queueSaveForm.hidden) hideQueueSave();
  else if (!queuePanel.hidden) setQueueOpen(false);
  else if (editing) finishEditing();
  else if (!stage.hidden) closeStage();
  else if (!wrapped.hidden) setWrappedOpen(false);
});

// ===== Profiles ============================================================
//
// A Roon account can have several profiles. The library is shared; hearts,
// bans and listening history are kept per profile. Toasted uses one of
// them (library.rs: the one picked here, saved; the account's first until
// one is picked), shown in the title bar and at the top of Settings' list.
// Picking another changes where Toasted's hearts go from then on. It does
// not change the profile Roon's own app is on: that's Roon's own choice,
// out of our reach, and the menu says so.

let profileState = { profiles: [], current: null };
const currentProfile = () => profileState.profiles.find((p) => p.id === profileState.current) ?? null;

// A profile's picture in a round frame, or its initial without one
function paintProfilePic(frame, profile, size = 48) {
  frame.replaceChildren();
  const initial = () => {
    frame.replaceChildren();
    frame.textContent = (profile?.name || "?").trim().charAt(0).toUpperCase();
  };
  if (!profile?.imageKey) return initial();
  const img = document.createElement("img");
  img.alt = "";
  img.addEventListener("error", initial);
  img.src = `${convertFileSrc(profile.imageKey, "roonimg")}?width=${size}&height=${size}&src=broker&square=1&v=2`;
  frame.append(img);
}

// Settings' entry for the profile, at the top of its list (if Settings is
// the page that's open)
function paintSettingsProfile() {
  const entry = document.querySelector(".settings-nav-profile");
  if (!entry) return;
  const profile = currentProfile();
  const pic = entry.querySelector(".settings-profile-pic");
  if (profile) paintProfilePic(pic, profile, 80);
  else pic.innerHTML = WRAPPED_ICONS.artist;
  entry.querySelector(".settings-profile-name").textContent = profile ? profile.name : "Profile";
  entry.querySelector(".settings-profile-note").textContent = profile ? "Roon profile" : "Needs Hearts & Library";
  const pick = entry.querySelector(".settings-profile-pick");
  pick.classList.toggle("pickable", profileState.profiles.length > 1);
  pick.title = profileState.profiles.length > 1 ? "Pick another profile" : "";
  // (the Profile page, if it's the one open, shows this profile too)
  settingsProfilePaint?.();
}
// The Profile page's own painting, while Settings is open
let settingsProfilePaint = null;
// A profile set to Custom (the Profile page) has General settings of its
// own, and the General page then shows and changes those. "Edit Default"
// there switches it to the shared ones instead, which this remembers until
// it's switched back or another profile is picked
let settingsEditShared = false;

function showProfiles(state) {
  const before = profileState.current;
  profileState = state?.profiles ? state : { profiles: [], current: null };
  if (profileState.current !== before) {
    // (its settings may be its own: an open Settings shows them)
    settingsEditShared = false;
    // (and its listening is its own: the page that's open is drawn again
    // from it)
    if (before !== null) {
      // (the Discover ratings and Deep Dives the player goes by are the
      // profile's own too)
      loadDiscoverRatings();
      loadDiveLists();
    }
    if (before !== null && !wrapped.hidden) {
      if (wrappedStack.at(-1)?.page === "settings") redrawSettingsInPlace();
      else renderWrapped();
    }
  }
  const profile = currentProfile();
  profileButton.hidden = !profile;
  if (profile) {
    paintProfilePic(profileButton.querySelector(".profile-pic"), profile);
    profileButton.querySelector(".profile-name").textContent = profile.name;
    profileButton.title =
      profileState.profiles.length > 1
        ? "The Roon profile Toasted uses: hearts, bans and history go to it. Click to pick another"
        : "The Roon profile Toasted uses: hearts, bans and history go to it";
  }
  paintSettingsProfile();
  if (!profileMenu.hidden) closeProfileMenu();
}

// The menu's anchor (the title bar's button, or Settings' entry), so a
// click on it again closes the menu
let profileAnchor = null;

function openProfileMenu(anchor) {
  if (profileState.profiles.length === 0) return;
  profileMenu.replaceChildren();
  for (const p of profileState.profiles) {
    const option = document.createElement("button");
    option.className = "zone-option profile-option";
    const pic = document.createElement("span");
    pic.className = "profile-pic";
    paintProfilePic(pic, p);
    const name = document.createElement("span");
    name.className = "profile-option-name";
    name.textContent = p.name;
    option.append(pic, name);
    if (p.id === profileState.current) {
      option.classList.add("selected");
      option.insertAdjacentHTML("beforeend", CHECK_ICON);
    }
    option.addEventListener("click", async () => {
      closeProfileMenu();
      if (p.id === profileState.current) return;
      try {
        showProfiles(await invoke("library_set_profile", { id: p.id }));
      } catch (err) {
        if (wrapped.hidden) console.error(err);
        else wrappedToast(String(err));
      }
    });
    profileMenu.append(option);
  }
  const note = document.createElement("div");
  note.className = "profile-menu-note";
  note.textContent = "Changes the profile Toasted uses. Roon's own app keeps the profile it's on.";
  profileMenu.append(note);
  profileMenu.hidden = false;
  profileAnchor = anchor;
  // Under its anchor, their left edges in line
  const rect = anchor.getBoundingClientRect();
  const left = rect.left;
  profileMenu.style.left = `${Math.max(12, Math.min(left, window.innerWidth - profileMenu.offsetWidth - 12))}px`;
  profileMenu.style.top = `${rect.bottom + 6}px`;
  reportHole();
}

function closeProfileMenu() {
  if (profileMenu.hidden) return;
  profileMenu.hidden = true;
  profileAnchor = null;
  reportHole();
}

function toggleProfileMenu(anchor) {
  if (!profileMenu.hidden && profileAnchor === anchor) closeProfileMenu();
  else if (profileState.profiles.length > 1) openProfileMenu(anchor);
}

profileButton.addEventListener("click", () => toggleProfileMenu(profileButton));
document.addEventListener("pointerdown", (event) => {
  if (profileMenu.hidden) return;
  if (profileMenu.contains(event.target) || profileAnchor?.contains(event.target)) return;
  closeProfileMenu();
});
window.addEventListener("resize", closeProfileMenu);
window.addEventListener("blur", closeProfileMenu);

const readProfiles = () =>
  invoke("library_profiles")
    .then(showProfiles)
    .catch((err) => console.error(err));
readProfiles();
listen("library-profiles", (event) => showProfiles(event.payload));
// (Hearts & Library switched off, or its link lost: no profile to show)
listen("library-status", readProfiles);

// ===== Add to playlist =====================================================
// One menu for every place a song can go into a playlist from: the button
// left of Previous (the song that's playing) and the menu on a song or an
// album in Wrapped. A field on top names a new playlist (Enter makes it,
// with the songs in it) and narrows the list as you type; a click on a
// playlist adds the songs to its end.
const playlistAddBtn = $("#playlist-add");
let playlistAnchor = null;
function closePlaylistMenu() {
  if (playlistMenu.hidden) return;
  playlistMenu.hidden = true;
  playlistAnchor = null;
  reportHole();
}
// What kind of playlist one is, where it isn't a plain Roon playlist: Qobuz's or TIDAL's own mark (the
// playlists are theirs, and Roon shows the same), or a bolt (smart). Two playlists can share a name (a "Faves" on
// Qobuz and one in Roon); the mark tells them apart. Null for a plain one.
// (An <i>, not a <span>: the lists these sit in stretch their spans. Qobuz's mark: the file Vulk gave,
// from SVG Repo, cut down for this size: its outer ring and tail, heavier, and its center as a dot, in
// the text's color at full strength. Its middle ring is left out: tried with all three (builds 1287 and
// 1289, dimmed and not), the rings ran together into a smudge either way. TIDAL's: Simple Icons, CC0.)
const QOBUZ_MARK =
  '<svg viewBox="0 0 192 192" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path stroke-width="20" d="M140.672 157.486a76.004 76.004 0 0 1-102.464-12.128 76.001 76.001 0 0 1 107.15-107.15 76.004 76.004 0 0 1 12.128 102.464"/><circle cx="96" cy="96" r="24" fill="currentColor" stroke="none"/><path stroke-width="22" d="m126 126 37.064 36.821"/></svg>';
const TIDAL_MARK =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.012 3.992L8.008 7.996 4.004 3.992 0 7.996 4.004 12l4.004-4.004L12.012 12l-4.004 4.004 4.004 4.004 4.004-4.004L12.012 12l4.004-4.004-4.004-4.004zM16.042 7.996l3.979-3.979L24 7.996l-3.979 3.979z"/></svg>';
const PLAYLIST_MARKS = {
  qobuz: [QOBUZ_MARK, "A Qobuz playlist"],
  tidal: [TIDAL_MARK, "A TIDAL playlist"],
  smart: ["\u26A1", "A smart playlist"],
};
function playlistMark(kind) {
  const known = PLAYLIST_MARKS[kind];
  if (!known) return null;
  const mark = document.createElement("i");
  mark.className = `playlist-mark ${kind}`;
  if (known[0].startsWith("<svg")) mark.innerHTML = known[0];
  else mark.textContent = known[0];
  mark.title = known[1];
  return mark;
}

// Pinned playlists (Wrapped's settings, `pinnedPlaylists`): they lead the side menu and the Playlists page,
// in the order they are dragged into; the others stay newest first. Known by Roon's own id for a playlist.
const PIN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const playlistKey = (p) => p.playlistId || `name:${p.name}`;
// Whose a playlist is: the profile it was given to by hand (Wrapped's settings, `playlistProfiles`; "" is
// everyone), else the one Roon says made it, else nobody's (everyone's). With "Only this profile's
// playlists" on (Settings, General; off by default), another profile's playlists don't show: not on the
// Playlists page, not in the side menu, not under Add to Playlist.
function playlistOwner(p) {
  const given = wrappedSettings?.playlistProfiles?.[playlistKey(p)];
  if (given != null) return given || null;
  return p.profileId || null;
}
function ownPlaylists(list) {
  const me = profileState?.current;
  if (!wrappedSettings?.ownPlaylistsOnly || !me) return list;
  return list.filter((p) => {
    const owner = playlistOwner(p);
    return !owner || owner === me;
  });
}
const pinnedPlaylistKeys = () => (Array.isArray(wrappedSettings?.pinnedPlaylists) ? wrappedSettings.pinnedPlaylists : []);
// (where the Playlists page was scrolled to, kept over the redraw a pin or a move asks for)
let playlistsScrollTo = null;
// (what the Playlists page's search box holds: as typed, and as it is matched)
let playlistsFindTyped = "";
let playlistsFind = "";
// (and the Roon tag picked beside it, by name; "" for any)
let playlistsTag = "";
async function savePinnedPlaylists(keys) {
  try {
    wrappedSettings = await invoke("wrapped_settings_update", { changes: { pinnedPlaylists: keys } });
  } catch (err) {
    return wrappedToast(String(err));
  }
  if (wrappedStack.at(-1)?.page === "playlists" && !wrapped.hidden) {
    playlistsScrollTo = wrappedBody.scrollTop;
    renderWrapped();
  } else if (!wrappedSide.hidden) fillWrappedSide();
}
function togglePlaylistPin(p) {
  const key = playlistKey(p);
  const keys = pinnedPlaylistKeys();
  const on = !keys.includes(key);
  wrappedToast(on ? `Pinned ${p.name}` : `Unpinned ${p.name}`);
  return savePinnedPlaylists(on ? [...keys, key] : keys.filter((k) => k !== key));
}
// What is being dragged, following the pointer: a copy of it, with its look (the copy is put on the page's
// body, out of reach of the rules that go by where the original sits, so its own colors, border and font
// are written onto it). `grab`: the pointerdown that began the drag. Returns `move(event)` and `remove()`.
function dragGhost(el, grab) {
  const box = el.getBoundingClientRect();
  const look = getComputedStyle(el);
  const ghost = el.cloneNode(true);
  ghost.classList.remove("dragging", "drop", "drop-before", "drop-after");
  ghost.classList.add("drag-ghost");
  ghost.removeAttribute("title");
  for (const name of ["background", "color", "border", "borderRadius", "font", "padding", "display", "alignItems", "gap", "textAlign", "letterSpacing", "textTransform"]) ghost.style[name] = look[name];
  // (a see-through one would let the page show through the copy)
  if (look.backgroundColor === "rgba(0, 0, 0, 0)") ghost.style.background = "var(--card)";
  ghost.style.width = `${box.width}px`;
  ghost.style.height = `${box.height}px`;
  const [dx, dy] = [grab.clientX - box.left, grab.clientY - box.top];
  const move = (e) => {
    ghost.style.left = `${e.clientX - dx}px`;
    ghost.style.top = `${e.clientY - dy}px`;
  };
  move(grab);
  document.body.append(ghost);
  return { move, remove: () => ghost.remove() };
}

// A pinned playlist's entry or row, dragged up or down among the other pinned ones (with the pointer: the
// window hands the browser's own drags to Tauri, see columnDraggable). `how`, for other pins than the
// playlists': { keys(), save(keys) } for the order they are kept in, and `grid` for cards side by side
// (the nearest one in both directions, where rows only go by height).
function pinDraggable(el, key, how = null) {
  el.classList.add("pin-drag");
  el.dataset.pinKey = key;
  // (pressed on a picture, the browser starts a drag of its own and takes the pointer away: not here)
  el.addEventListener("dragstart", (event) => event.preventDefault());
  el.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest(".icon-btn, .pin-toggle, .wrapped-card-ban")) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let moving = false;
    let over = null;
    let ghost = null;
    const clear = () => over?.classList.remove("drop-before", "drop-after");
    const move = (e) => {
      if (!moving && (how?.grid ? Math.hypot(e.clientX - startX, e.clientY - startY) : Math.abs(e.clientY - startY)) < 5) return;
      if (!moving) {
        moving = true;
        ghost = dragGhost(el, event);
        el.classList.add("dragging");
        document.body.classList.add("pin-moving");
      }
      ghost.move(e);
      let best = null;
      let gap = Infinity;
      for (const other of el.parentElement.querySelectorAll(":scope > .pin-drag")) {
        const box = other.getBoundingClientRect();
        const off = how?.grid ? Math.hypot(e.clientX - (box.left + box.right) / 2, e.clientY - (box.top + box.bottom) / 2) : Math.abs(e.clientY - (box.top + box.bottom) / 2);
        if (off < gap) {
          gap = off;
          best = other;
        }
      }
      const next = best && best !== el ? best : null;
      if (next !== over) {
        clear();
        over = next;
        // (it takes the place of the one it is dropped on: a line on the side it comes from)
        if (over) over.classList.add(el.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING ? "drop-after" : "drop-before");
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      el.classList.remove("dragging");
      document.body.classList.remove("pin-moving");
      ghost?.remove();
      clear();
      if (!moving) return;
      // (the click that ends a drag isn't one on the playlist)
      const swallow = (e) => {
        e.stopPropagation();
        e.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 80);
      if (!over) return;
      if (how) how.save(columnMoved(how.keys(), key, over.dataset.pinKey));
      else savePinnedPlaylists(columnMoved(pinnedPlaylistKeys(), key, over.dataset.pinKey));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

async function openPlaylistMenu(anchor, tracksOf) {
  const say = (text) => (stage.hidden ? wrappedToast(text) : wrappedToastStage(text));
  let lists;
  try {
    lists = newestPlaylistsFirst(ownPlaylists(await invoke("library_playlists")));
  } catch (err) {
    return say(String(err));
  }
  // (one at a time: a second click while Roon answers does nothing)
  let busy = false;
  const run = async (what, done) => {
    if (busy) return;
    busy = true;
    try {
      const tracks = await tracksOf();
      if (!tracks?.length) throw new Error("Nothing to add.");
      await what(tracks);
      say(done(tracks.length));
      closePlaylistMenu();
      // (a new playlist shows in the side menu)
      fillWrappedSide();
    } catch (err) {
      say(String(err));
    }
    busy = false;
  };
  const songs = (n) => (n === 1 ? "" : `${n} songs `);
  playlistMenu.replaceChildren();
  const field = document.createElement("input");
  field.className = "playlist-menu-new";
  field.type = "text";
  field.placeholder = "New playlist, or type to find one";
  field.spellcheck = false;
  const list = document.createElement("div");
  list.className = "playlist-menu-list";
  const fill = () => {
    const words = field.value.trim().toLowerCase();
    list.replaceChildren();
    if (words) {
      const make = document.createElement("button");
      make.className = "zone-option playlist-menu-make";
      make.insertAdjacentHTML("beforeend", PLAYLIST_ICON);
      const text = document.createElement("span");
      text.textContent = `New playlist "${field.value.trim()}"`;
      make.append(text);
      make.addEventListener("click", create);
      list.append(make);
    }
    for (const p of lists) {
      if (words && !p.name.toLowerCase().includes(words)) continue;
      // (only Roon's own playlists take songs: a smart one is made by its rules, and one from Qobuz or
      // TIDAL only moved to the top of the list when a song was added to it, without the song)
      if (p.kind !== "roon" || p.readOnly) continue;
      const option = document.createElement("button");
      option.className = "zone-option";
      const name = document.createElement("span");
      name.className = "playlist-menu-name";
      name.textContent = p.name;
      option.append(name);
      option.addEventListener("click", () =>
        run(
          (tracks) => invoke("library_playlist_add", { handle: p.handle, tracks }),
          (n) => `Added ${songs(n)}to ${p.name}`,
        ),
      );
      list.append(option);
    }
  };
  const create = () => {
    const name = field.value.trim();
    if (!name) return;
    run(
      (tracks) => invoke("library_create_playlist", { name, tracks }),
      (n) => `New playlist ${name}${n === 1 ? "" : `, ${n} songs`}`,
    );
  };
  field.addEventListener("input", fill);
  field.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") create();
    if (event.key === "Escape") closePlaylistMenu();
  });
  playlistMenu.append(field, list);
  fill();
  playlistMenu.hidden = false;
  playlistAnchor = anchor;
  // By its anchor, their left edges in line: under it, or over it when
  // there's no room below (the player's button sits at the bottom)
  const rect = anchor.getBoundingClientRect();
  const height = playlistMenu.offsetHeight;
  const below = rect.bottom + 6 + height <= window.innerHeight - 8;
  playlistMenu.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - playlistMenu.offsetWidth - 12))}px`;
  playlistMenu.style.top = `${below ? rect.bottom + 6 : Math.max(8, rect.top - 6 - height)}px`;
  reportHole();
  field.focus({ preventScroll: true });
}
playlistAddBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  if (!playlistMenu.hidden && playlistAnchor === playlistAddBtn) return closePlaylistMenu();
  if (!zone?.nowPlaying) return;
  const zoneId = zone.zoneId;
  openPlaylistMenu(playlistAddBtn, async () => [await invoke("library_playing_handle", { zoneId })]);
});
document.addEventListener("pointerdown", (event) => {
  if (playlistMenu.hidden) return;
  if (playlistMenu.contains(event.target) || playlistAnchor?.contains(event.target)) return;
  closePlaylistMenu();
});
window.addEventListener("resize", closePlaylistMenu);
window.addEventListener("blur", closePlaylistMenu);

// ===== Wrapped =============================================================

// The Wrapped button sits over Roon's logo, at the top-left of Roon's
// sidebar (Roon's logo is drawn at a fixed spot in its sidebar, so the
// button lands on it at any window size), and opens the Wrapped menu. The
// Wrapped page covers Roon's content area, from the sidebar's right edge to
// the window's edge, between the title bar and the player bar. Both are
// covers (see reportHole), so Roon shows and gets clicks everywhere else.
//
// Where Roon's sidebar ends comes from skin.rs (it measures it to lay its
// color filter over it). That filter also lies over our button, since the
// button is in the sidebar part of the hole, and recolors whatever is under
// it, so the button is drawn in Roon's own sidebar colors (its grey, its
// text grey, its purple) and comes out in ours, like the rest of the
// sidebar. With the sidebar collapsed there's no filter and the button is
// drawn in our colors, right of Roon's hamburger.

// Roon's logo spot and its collapsed-sidebar hamburger, in Roon's own
// pixels (CSS px at 100%) from the top-left of its window's contents
const ROON_LOGO = { x: 14, y: 16, width: 100, height: 36 };
// Roon's content header (the row with the back and forward arrows): where a
// button fits after the forward arrow, and, with the sidebar collapsed,
// after the hamburger (Home has no arrows then) or after all of them
// (`selection`: how far Roon's own buttons reach from the row's left end while songs are selected,
// "2 selected", Play now and the three dots; `rightIcons`: the room Roon's icons take at its right end)
const ROON_HEADER = { y: 12, height: 38, afterBack: 124, afterHamburger: 56, afterBoth: 172, selection: 392, rightIcons: 120 };
// Roon's sidebar width while skin.rs hasn't measured it yet (Roon collapses
// it by itself in windows narrower than about 1400)
const ROON_SIDEBAR = 248;
const ROON_COLLAPSES_BELOW = 1400;
// Roon's text grey and purple in its sidebar (skin.rs maps these to ours)
const ROON_TEXT = "rgb(168, 168, 168)";
const ROON_BRIGHT = "rgb(230, 230, 230)";
const ROON_ACCENT = "rgb(106, 110, 217)";

// Rust's status (once a second): Roon's sidebar width and grey. The button
// shows while Roon is in the Wrapper. A sidebar that was there and isn't
// for a moment is usually Roon repainting (a resize, a page change), so
// "collapsed" only counts once it has lasted a second.
// During a resize Roon repaints at its new size and the measurement finds
// nothing for as long as the resize goes on, so "collapsed" also waits
// until a moment after the last resize.
const SIDEBAR_GONE_AFTER = 1500;
let sidebarGoneTimer = null;
let lastResizeAt = 0;
let roonHere = false;
window.addEventListener("resize", () => {
  lastResizeAt = Date.now();
});
// (Rust says when the filter goes see-through or shows again. The two
// can't be made to change in the same frame, so the colors ease over
// instead of switching, and a frame either side of the filter's change
// is hardly off)
let filterFadeTimer = null;
// The artists read fresh when the Library link connects (wrapped.rs
// refresh_artists): pages of artists showing draw again with the new
// pictures and order
listen("wrapped-artists-refreshed", () => {
  if (!wrapped.hidden && ["artists", "genres", "ourgenre"].includes(wrappedStack.at(-1)?.page)) renderWrapped();
});

listen("wrapper-filter", (event) => {
  const shown = event.payload !== false;
  if (shown === filterShown) return;
  filterShown = shown;
  wrappedBtn.classList.add("filter-fade");
  wrappedSide.classList.add("filter-fade");
  clearTimeout(filterFadeTimer);
  filterFadeTimer = setTimeout(() => {
    wrappedBtn.classList.remove("filter-fade");
    wrappedSide.classList.remove("filter-fade");
  }, 250);
  layoutWrapped();
});
function setSidebar(px, color, here, header) {
  if (here !== roonHere) {
    roonHere = here;
    layoutWrapped();
  }
  if (String(header) !== String(headerColor)) {
    headerColor = header ?? null;
    layoutWrapped();
  }
  if (px === null && typeof sidebarPx === "number") {
    if (!sidebarGoneTimer) sidebarGoneTimer = setTimeout(sidebarGone, SIDEBAR_GONE_AFTER);
    return;
  }
  if (sidebarGoneTimer) {
    clearTimeout(sidebarGoneTimer);
    sidebarGoneTimer = null;
  }
  applySidebar(px, color);
}

function sidebarGone() {
  const sinceResize = Date.now() - lastResizeAt;
  if (sinceResize < SIDEBAR_GONE_AFTER) {
    sidebarGoneTimer = setTimeout(sidebarGone, SIDEBAR_GONE_AFTER - sinceResize);
    return;
  }
  sidebarGoneTimer = null;
  applySidebar(null, null);
}

function applySidebar(px, color) {
  const changed = px !== sidebarPx || String(color) !== String(sidebarColor);
  sidebarPx = px;
  sidebarColor = color ?? null;
  if (changed) layoutWrapped();
}

// Roon's sidebar width in CSS px: measured, or guessed from the window
// width until it is; null while collapsed
function sidebarWidth() {
  if (sidebarPx === undefined) return null;
  if (sidebarPx === null) {
    const holeWidth = hole.getBoundingClientRect().width;
    return sidebarColor === null && holeWidth >= ROON_COLLAPSES_BELOW && !sidebarSeen ? ROON_SIDEBAR : null;
  }
  return sidebarPx / (window.devicePixelRatio || 1);
}

function layoutWrapped() {
  const h = hole.getBoundingClientRect();
  if (sidebarPx !== null && sidebarPx !== undefined) sidebarSeen = true;
  const width = sidebarWidth();
  const collapsed = width === null;
  const filtered = !FILTER_UNDER_PAGE && !collapsed && sidebarColor !== null && filterShown;
  const here = wrappedHere();

  // The sidebar button: over the logo while the sidebar is there (it goes
  // with the sidebar when Roon collapses it); neither button while Now
  // Playing covers Roon
  const overRoon = roonHere && stage.hidden;
  wrappedBtn.hidden = !overRoon || collapsed;
  wrappedBtn.style.left = `${h.left + ROON_LOGO.x}px`;
  wrappedBtn.style.top = `${h.top + ROON_LOGO.y}px`;
  wrappedBtn.style.height = `${ROON_LOGO.height}px`;
  wrappedBtn.style.minWidth = `${ROON_LOGO.width}px`;
  // In Roon's colors under the filter (see above), ours otherwise
  wrappedBtn.classList.toggle("through-filter", filtered);
  if (filtered) {
    const [r, g, b] = sidebarColor;
    wrappedBtn.style.setProperty("--roon-bg", `rgb(${r}, ${g}, ${b})`);
    wrappedBtn.style.setProperty("--roon-hover", `rgb(${r + 14}, ${g + 14}, ${b + 14})`);
    wrappedBtn.style.setProperty("--roon-text", ROON_TEXT);
    wrappedBtn.style.setProperty("--roon-bright", ROON_BRIGHT);
    wrappedBtn.style.setProperty("--roon-accent", ROON_ACCENT);
  }

  // The content-header button: on Roon's album and artist pages it opens
  // that page in Wrapped; with the sidebar collapsed it stands in for the
  // sidebar button on every page. It sits in the middle of Roon's header
  // row (which doesn't scroll), where Roon itself shows nothing. Right
  // after Roon's back arrow, where it sat at first, it covered Roon's own
  // buttons while songs were selected: those take the row's left end.
  const contentLeft = h.left + (collapsed ? 0 : width);
  // Not while the Wrapped page is open (it would sit over the page's own
  // header, and "open this album" is moot then)
  const showPage = overRoon && wrapped.hidden && (collapsed || here !== null);
  wrappedPageBtn.hidden = !showPage;
  wrappedPageOpen.textContent = here ? (here.find ? "Find artist in Wrapped" : `Open ${here.page} in Wrapped`) : "Wrapped";
  const offset = !collapsed ? ROON_HEADER.afterBack : roonNav.page === "home" || !roonNav.page ? ROON_HEADER.afterHamburger : ROON_HEADER.afterBoth;
  // (a narrow window: still right of Roon's selection buttons and left of
  // its icons at the row's right end; with no room for that, after the arrows)
  const contentWidth = h.right - contentLeft;
  const own = wrappedPageBtn.offsetWidth;
  const middle = Math.min(Math.max((contentWidth - own) / 2, ROON_HEADER.selection), contentWidth - own - ROON_HEADER.rightIcons);
  wrappedPageBtn.style.left = `${Math.round(contentLeft + Math.max(offset, middle))}px`;
  wrappedPageBtn.style.top = `${h.top + ROON_HEADER.y}px`;
  wrappedPageBtn.style.height = `${ROON_HEADER.height}px`;
  // Roon's own background around the rounded corners (the window's cut-out
  // for the button is square; painted in Roon's color, the corners outside
  // the rounded face can't be told from Roon)
  wrappedPageBtn.style.setProperty("--surround", headerColor ? `rgb(${headerColor.join(", ")})` : "transparent");

  // (with the sidebar collapsed, the page makes room for the side menu)
  wrapped.style.left = `${contentLeft + (collapsed && !wrappedSide.hidden ? ROON_SIDEBAR : 0)}px`;
  wrappedBtn.classList.toggle("page-on", !wrapped.hidden);
  placeWrappedSide();
  // A move alone doesn't reach the hole's ResizeObserver (same size, new
  // place), so the covers are reported here
  reportHole();
}
new ResizeObserver(layoutWrapped).observe(hole);

// ----- The menu -----

// Deep Dive's mark: a brain with a magnifying glass in front of it. Each
// copy gets its own clip id (a page shows several)
const DIVE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><defs><clipPath id="dive-cut"><path clip-rule="evenodd" d="M-2 -2h28v28H-2z M16.5 10.2a6.3 6.3 0 1 0 0 12.6a6.3 6.3 0 1 0 0-12.6z"/></clipPath></defs><g clip-path="url(#dive-cut)"><g transform="scale(0.75)" stroke-width="2.67"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.967 17.484A4 4 0 0 1 18 18"/></g></g><circle cx="16.5" cy="16.5" r="4.3"/><path d="m22 22-2.4-2.4"/></svg>';
let diveIconN = 0;
function diveIcon() {
  return DIVE_SVG.replace(/dive-cut/g, `dive-cut-${++diveIconN}`);
}

const WRAPPED_ICONS = {
  // (Lucide "clock-plus" and "tag")
  lostsongs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/></svg>',
  listenlater: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v6l3.644 1.822"/><path d="M16 19h6"/><path d="M19 16v6"/><path d="M21.92 13.267a10 10 0 1 0-8.653 8.653"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/></svg>',
  // (Lucide "tags")
  genres: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5 6.3 6.3a2.4 2.4 0 0 1 0 3.4L17 19"/><path d="M9.586 5.586A2 2 0 0 0 8.172 5H3a1 1 0 0 0-1 1v5.172a2 2 0 0 0 .586 1.414L8.29 18.29a2.426 2.426 0 0 0 3.42 0l3.58-3.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="6.5" cy="9.5" r=".5" fill="currentColor"/></svg>',
  track: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  get deepdive() {
    return diveIcon();
  },
  // (Lucide "sparkles")
  discover: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/></svg>',
  radio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  album: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/></svg>',
  artist: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  playlists: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15V6"/><path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/><path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/></svg>',
  toastjams: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10a6 6 0 0 1 12 0v9a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1z"/><path d="M10 13h4"/><path d="M10 16h4"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
};

// What Roon's current page would open in Wrapped: the album Roon shows,
// or (on an artist page) the artist of the last album it showed
// Roon's page title read off the screen, searched; an empty search when
// nothing could be read
async function wrappedFindOnScreen() {
  let read = null;
  try {
    read = await invoke("wrapper_read_page_name");
  } catch (err) {
    console.warn("read page name", err);
  }
  const name = read?.name || "";
  if (!name) wrappedToast("Couldn't read the artist's name off Roon's page; search for it here.");
  if (name) {
    // An exact hit goes straight to the artist; otherwise the results
    try {
      const hits = await invoke("library_search", { query: name });
      const hit = hits.artists.find((a) => a.name.toLowerCase() === name.toLowerCase());
      if (hit) return openWrappedPage({ page: "artist", handle: hit.handle });
    } catch (err) {
      console.warn("find on screen", err);
    }
  }
  openWrappedPage({ page: "search", query: name });
}

function wrappedHere() {
  if (roonNav.page === "album" && roonNav.albumId != null) {
    return { page: "album", albumId: roonNav.albumId, label: "This album", icon: "album" };
  }
  // An artist page: known when Roon reached it from an album (roonnav.rs
  // keeps that album); otherwise the log names nobody, so Wrapped offers
  // its search
  if (roonNav.page === "artist") {
    if (roonNav.albumId != null) return { page: "artist", albumId: roonNav.albumId, label: "This artist", icon: "artist" };
    // Otherwise by the banner Roon fetched for the page (a library
    // artist's, or a performer seen this session); the artist page resolves
    // it, and falls back to reading the name off Roon's screen
    if (roonNav.imageKeys?.length) return { page: "artist", imageKeys: roonNav.imageKeys.slice(), label: "This artist", icon: "artist" };
    return { page: "search", label: "Find this artist", icon: "search", find: true };
  }
  return null;
}

// ----- The side menu -----
// Wrapped's own version of Roon's sidebar: its pages as real buttons (so
// it's told from Roon's at a glance), dropped down from the Wrapped
// button's arrow and hidden by it again; independent of the page (it
// opens over Roon's sidebar with the page closed, beside the page with it
// open)

function wrappedSideGroups() {
  const browse = [{ page: "home", label: "Home", icon: "home" }];
  const here = wrappedHere();
  if (here) browse.push(here);
  if (wrappedSettings?.discovery !== false) browse.push({ page: "discover", label: "Discover", icon: "discover" });
  // (with tier 2, Radio lives inside Deep Dive)
  browse.push(tier2Ready() ? { page: "deepdive", label: "Deep Dive", icon: "deepdive" } : { page: "radio", label: "Radio", icon: "radio" });
  browse.push({ page: "history", label: "History", icon: "history" });
  if (tjInMenus()) browse.push({ page: "toastjams", label: "Toast & Jams", icon: "toastjams" });
  browse.push({ page: "settings", label: "Settings", icon: "settings" });
  const library = [
    { page: "genres", label: "Genres", icon: "genres" },
    { page: "artists", label: "Artists", icon: "artist" },
    { page: "albums", label: "Albums", icon: "album" },
    { page: "tracks", label: "Tracks", icon: "track" },
    { page: "playlists", label: "Playlists", icon: "playlists" },
    { page: "listenlater", label: "Listen Later", icon: "listenlater" },
    { page: "tags", label: "Tags", icon: "tag" },
  ];
  if (lostOn()) library.push({ page: "lostsongs", label: "Lost Songs", icon: "lostsongs" });
  return [
    ["Wrapped Features", browse],
    ["Your library", library],
  ];
}

// A name with its emoji drawn in one color, like Roon's sidebar shows them
// (the 🌟 💎 🧠 of Wrapped's playlists): color emoji over Roon's sidebar go
// through the color filter and come out in other colors
// Wrapped's own lists' emoji as line icons (Lucide star, gem, brain)
const MONO_EMOJI = {
  "\u{1F31F}": '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
  "\u{1F48E}": '<path d="M6 3h12l4 6-10 13L2 9Z"/><path d="M11 3 8 9l4 13 4-13-3-6"/><path d="M2 9h20"/>',
  "\u{1F9E0}": '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.967 17.484A4 4 0 0 1 18 18"/>',
};
function monoEmoji(text) {
  const out = [];
  for (const part of text.split(/(\p{Extended_Pictographic}\uFE0F?)/u)) {
    if (!part) continue;
    if (/\p{Extended_Pictographic}/u.test(part)) {
      const glyph = document.createElement("span");
      glyph.className = "mono-emoji";
      const plain = part.replace("\uFE0F", "");
      if (MONO_EMOJI[plain]) {
        glyph.classList.add("icon");
        glyph.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MONO_EMOJI[plain]}</svg>`;
      } else glyph.textContent = plain + "\uFE0E";
      out.push(glyph);
    } else out.push(document.createTextNode(part));
  }
  return out;
}

// (the playlists as last read: the side menu is drawn from them at once, and again only if the Core's
// answer differs, so it doesn't empty and jump while it waits)
let sidePlaylists = null;
function fillWrappedSide() {
  // (drawn again for every click and change: it stays where it was scrolled to)
  const keepScroll = wrappedSide.scrollTop;
  requestAnimationFrame(() => (wrappedSide.scrollTop = keepScroll));
  wrappedSide.replaceChildren();
  const current = wrapped.hidden ? null : wrappedStack.at(-1)?.page;
  for (const [caption, items] of wrappedSideGroups()) {
    const head = document.createElement("div");
    head.className = "wrapped-side-caption";
    head.textContent = caption;
    wrappedSide.append(head);
    for (const item of items) {
      const option = document.createElement("button");
      option.className = `wrapped-side-btn${item.page === current ? " selected" : ""}`;
      option.insertAdjacentHTML("beforeend", WRAPPED_ICONS[item.icon]);
      const label = document.createElement("span");
      label.textContent = item.label;
      option.append(label);
      option.addEventListener("click", () => {
        if (item.find) wrappedFindOnScreen();
        else openWrappedPage(item);
      });
      wrappedSide.append(option);
    }
  }
  // Roon's playlists, like Roon's sidebar lists them: this week's Discover
  // lists on top with a line under them, then all the rest, newest first;
  // one opens on click
  const lists = document.createElement("div");
  lists.className = "wrapped-side-lists";
  wrappedSide.append(lists);
  if (libraryReady) {
    const fill = ++wrappedSideFill;
    {
      const paint = (list) => {
        lists.replaceChildren();
        if (!list.length) return;
        const head = document.createElement("div");
        head.className = "wrapped-side-caption";
        head.textContent = "Playlists";
        lists.append(head);
        // (the pinned ones first, in the order they were dragged into, a line under them)
        const pins = pinnedPlaylistKeys();
        const pinned = pins.map((key) => list.find((p) => playlistKey(p) === key)).filter(Boolean);
        const loose = list.filter((p) => !pins.includes(playlistKey(p)));
        const week = thisWeeksLists(loose);
        const sorted = [...week, ...newestPlaylistsFirst(loose.filter((p) => !isThisWeeksList(p)))];
        const sideLine = () => {
          const line = document.createElement("div");
          line.className = "wrapped-side-line";
          lists.append(line);
        };
        const entry = (p, isPinned) => {
          const option = document.createElement("button");
          option.className = "wrapped-side-btn wrapped-side-list";
          option.insertAdjacentHTML("beforeend", WRAPPED_ICONS.playlists);
          const label = document.createElement("span");
          label.append(...monoEmoji(p.name));
          option.append(label);
          const mark = playlistMark(p.kind);
          if (mark) option.append(mark);
          // (the pin: there on a pinned one, under the pointer on the others)
          const pin = document.createElement("i");
          pin.className = `pin-toggle${isPinned ? " on" : ""}`;
          pin.innerHTML = PIN_ICON;
          pin.title = isPinned ? "Unpin" : "Pin to the top";
          pin.addEventListener("click", (event) => {
            event.stopPropagation();
            togglePlaylistPin(p);
          });
          option.append(pin);
          option.title = (mark ? `${p.name} (${mark.title.replace(/^An? /, "")})` : p.name) + (isPinned ? "\nPinned: drag to move it among the pinned ones" : "");
          if (current === "playlist" && wrappedStack.at(-1)?.handle === p.handle) option.classList.add("selected");
          option.addEventListener("click", () => openWrappedPage({ page: "playlist", handle: p.handle, name: p.name }));
          if (isPinned) pinDraggable(option, playlistKey(p));
          lists.append(option);
        };
        for (const p of pinned) entry(p, true);
        if (pinned.length && sorted.length) sideLine();
        for (const p of sorted) {
          entry(p, false);
          if (week.length && p === week.at(-1) && sorted.length > week.length) sideLine();
        }
        wrappedSide.scrollTop = keepScroll;
      };
      if (sidePlaylists) paint(sidePlaylists);
      invoke("library_playlists")
        .then((list) => {
          if (fill !== wrappedSideFill) return;
          list = ownPlaylists(list);
          const same = sidePlaylists && JSON.stringify(sidePlaylists) === JSON.stringify(list);
          sidePlaylists = list;
          if (!same) paint(list);
        })
        .catch(() => {});
    }
  }
  if (!wrapped.hidden) {
    const close = document.createElement("button");
    close.className = "wrapped-side-btn wrapped-side-close";
    close.insertAdjacentHTML("beforeend", WRAPPED_ICONS.close);
    const label = document.createElement("span");
    label.textContent = "Close Wrapped";
    close.append(label);
    close.addEventListener("click", () => setWrappedOpen(false));
    wrappedSide.append(close);
  }
}
let wrappedSideFill = 0; // (a fill's playlists are dropped when the menu was filled again meanwhile)

// Over Roon's sidebar, under the Wrapped button (as wide as the sidebar).
// With the sidebar collapsed: under Roon's header row while the page is
// closed, and beside the page (which moves over for it) while it's open
function placeWrappedSide() {
  if (wrappedSide.hidden) return;
  const h = hole.getBoundingClientRect();
  const width = sidebarWidth();
  const collapsed = width === null;
  wrappedSide.style.left = `${h.left}px`;
  wrappedSide.style.width = `${collapsed ? ROON_SIDEBAR : width}px`;
  // Over the sidebar it shows through skin.rs's color filter, like the
  // Wrapped button: drawn in Roon's own colors so the filter turns them
  // into ours (our colors would come out shifted)
  const filtered = !FILTER_UNDER_PAGE && !collapsed && sidebarColor !== null && filterShown;
  wrappedSide.classList.toggle("through-filter", filtered);
  if (filtered) {
    const [r, g, b] = sidebarColor;
    wrappedSide.style.setProperty("--roon-bg", `rgb(${r}, ${g}, ${b})`);
    wrappedSide.style.setProperty("--roon-card", `rgb(${r + 10}, ${g + 10}, ${b + 10})`);
    wrappedSide.style.setProperty("--roon-hover", `rgb(${r + 22}, ${g + 22}, ${b + 22})`);
    wrappedSide.style.setProperty("--roon-border", `rgb(${r + 30}, ${g + 30}, ${b + 30})`);
    wrappedSide.style.setProperty("--roon-text", ROON_TEXT);
    wrappedSide.style.setProperty("--roon-bright", ROON_BRIGHT);
    wrappedSide.style.setProperty("--roon-accent", ROON_ACCENT);
  }
  // (right under the Wrapped button, no gap where Roon's sidebar shows)
  const top = !collapsed ? ROON_LOGO.y + ROON_LOGO.height : wrapped.hidden ? ROON_HEADER.y + ROON_HEADER.height + 6 : 0;
  wrappedSide.style.top = `${h.top + top}px`;
}

function setWrappedSide(open) {
  if (open) fillWrappedSide();
  wrappedSide.hidden = !open;
  wrappedBtn.classList.toggle("on", open);
  wrappedPageBtn.classList.toggle("on", open);
  wrappedSideBtn.classList.toggle("on", open);
  layoutWrapped();
}

function toggleWrappedSide() {
  setWrappedSide(wrappedSide.hidden);
}

// A split button: the name opens the Wrapped page (and closes it again),
// the arrow drops the side menu down (and hides it again); a right-click
// anywhere on it does the same
wrappedOpen.addEventListener("click", () => setWrappedOpen(wrapped.hidden));
wrappedArrow.addEventListener("click", toggleWrappedSide);
wrappedBtn.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  toggleWrappedSide();
});
// The content-header button: the name opens Roon's current album or artist
// in Wrapped (or the page itself when Roon is elsewhere), the arrow the
// side menu
wrappedPageOpen.addEventListener("click", () => {
  const here = wrappedHere();
  if (here?.find) wrappedFindOnScreen();
  else if (here) openWrappedPage(here);
  else setWrappedOpen(wrapped.hidden);
});
wrappedPageArrow.addEventListener("click", toggleWrappedSide);
wrappedPageBtn.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  toggleWrappedSide();
});
// The page's own menu button (for when Roon's sidebar, and the button over
// it, are out of the picture)
wrappedSideBtn.addEventListener("click", toggleWrappedSide);

// ----- The page -----

// Closing keeps the page stack: "Wrapped" opens it where it was
function setWrappedOpen(open) {
  if (open && !wrappedStack.length) wrappedStack = [{ page: "home" }];
  // (opening: the side menu Settings says, Wrapped's or Roon's sidebar)
  if (open && wrapped.hidden) {
    const want = wrappedSettings?.sideMenu === "wrapped";
    if (want === wrappedSide.hidden) setWrappedSide(want);
  }
  wrapped.hidden = !open;
  if (open) renderWrapped();
  else discoverBtn.classList.remove("on");
  layoutWrapped();
  reportHole();
}

// Opens a page on top of the stack (back goes to the one before)
function openWrappedPage(entry) {
  const top = wrappedStack.at(-1);
  const same =
    top &&
    top.page === entry.page &&
    top.albumId === entry.albumId &&
    top.handle === entry.handle &&
    top.name === entry.name &&
    top.performerId === entry.performerId &&
    top.album === entry.album &&
    (entry.imageKeys == null || top.imageKeys?.join() === entry.imageKeys.join());
  if (same) {
    if (wrapped.hidden) setWrappedOpen(true);
    return;
  }
  // Home is single: going there again goes back to it
  if (entry.page === "home") wrappedStack = [];
  // (Deep Dive always opens on Deep Dive; Radio is the other tab)
  if (entry.page === "deepdive") deepDiveTab = "dive";
  wrappedForward = [];
  // (opened from elsewhere, say the player: Wrapped's side menu with it
  // when that's the one Settings says; one already open stays)
  if (wrapped.hidden && wrappedSide.hidden && wrappedSettings?.sideMenu === "wrapped") setWrappedSide(true);
  wrappedStack.push({
    page: entry.page,
    albumId: entry.albumId,
    performerId: entry.performerId,
    handle: entry.handle,
    query: entry.query,
    name: entry.name,
    album: entry.album,
    albumHandle: entry.albumHandle,
    imageKeys: entry.imageKeys,
  });
  wrapped.hidden = false;
  renderWrapped();
  layoutWrapped();
  reportHole();
}

// Back: the page before; from the first page, back to Roon (the pages
// stay, so Forward or the Wrapped button opens it where it was)
function wrappedBackPage() {
  if (wrapped.hidden) return;
  if (wrappedStack.length <= 1) return setWrappedOpen(false);
  wrappedForward.push(wrappedStack.pop());
  renderWrapped();
}

function wrappedForwardPage() {
  if (wrapped.hidden) {
    if (wrappedStack.length) setWrappedOpen(true);
    return;
  }
  const next = wrappedForward.pop();
  if (!next) return;
  wrappedStack.push(next);
  renderWrapped();
}

// The mouse's back and forward buttons (the webview would otherwise try
// to navigate the page itself)
for (const type of ["mousedown", "mouseup", "auxclick"]) {
  document.addEventListener(type, (event) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    if (type !== "mouseup") return;
    if (event.button === 3) wrappedBackPage();
    else wrappedForwardPage();
  });
}

function renderWrapped() {
  discoverBtn.classList.toggle("on", !wrapped.hidden && wrappedStack.at(-1)?.page === "discover");
  const entry = wrappedStack.at(-1);
  if (!entry) return;
  wrappedBack.hidden = wrappedStack.length <= 1;
  fillWrappedNav();
  if (!wrappedSide.hidden) fillWrappedSide();
  // (the bar shows the search this page is, else nothing)
  if (document.activeElement !== wrappedBarInput) wrappedBarInput.value = entry.page === "search" ? entry.query || "" : "";
  wrappedTrackRows = [];
  wrappedAlbumTracks = [];
  wrappedBody.replaceChildren();
  wrappedBody.scrollTop = 0;
  wrappedTicket++;
  diveSayShow();
  // The library copy is being read again for this profile (what it holds
  // is another profile's): the scan shows, not a page built from it
  if (libraryStale && entry.page !== "settings") return showLibraryScan();
  const page = WRAPPED_PAGES[entry.page] || WRAPPED_PAGES.home;
  Promise.resolve(page(entry)).catch((err) => console.error("wrapped page", err));
  onboardingStart(entry.page);
}

// The whole page while the library copy is read again for the profile in
// use (wrapped.rs, `LibraryStatus::stale`): empty, a big spinner in the
// middle and how far the read is. The page comes back when it's done
let libraryStale = false;
let libraryScanText = null;
const LIBRARY_SCAN_START = "Reading the library from Roon...";
function showLibraryScan() {
  const who = currentProfile()?.name;
  wrappedHeading("Scanning", who ? `Reading the library for ${who}` : "Reading the library");
  const holder = document.createElement("div");
  holder.className = "wrapped-scan";
  holder.innerHTML = '<div class="wrapped-spinner"></div><div class="wrapped-scan-title"></div><div class="wrapped-scan-text"></div>';
  holder.querySelector(".wrapped-scan-title").textContent = "Scanning your library";
  libraryScanText = holder.querySelector(".wrapped-scan-text");
  libraryScanText.textContent = LIBRARY_SCAN_START;
  wrappedBody.append(holder);
}
invoke("wrapped_library_status")
  .then((st) => {
    if (!st?.stale || libraryStale) return;
    libraryStale = true;
    if (!wrapped.hidden) renderWrapped();
  })
  .catch(() => {});
listen("wrapped-library-stale", (event) => {
  libraryStale = !!event.payload;
  if (wrapped.hidden) return;
  if (wrappedStack.at(-1)?.page === "settings") redrawSettingsInPlace();
  else renderWrapped();
});
listen("wrapped-library", (event) => {
  const p = event.payload;
  if (!libraryStale || p.done || !libraryScanText?.isConnected) return;
  libraryScanText.textContent = `${(p.read ?? 0).toLocaleString()} of ${(p.total ?? 0).toLocaleString()} ${p.what || "artists"}`;
});

// A small line at the bottom right of Wrapped, over the page and with
// nothing behind it, whenever something is being scanned in the
// background (by hand or by the daily rescan): what, and how far. Each
// kind of scan says its own; the latest one to speak shows
const scanNote = $("#scan-note");
const scanNotes = new Map();
function scanSay(kind, text) {
  if (text) {
    scanNotes.delete(kind);
    scanNotes.set(kind, text);
  } else {
    scanNotes.delete(kind);
  }
  const latest = [...scanNotes.values()].at(-1);
  scanNote.hidden = !latest;
  scanNote.textContent = latest || "";
}
{
  const num = (v) => (v ?? 0).toLocaleString();
  listen("wrapped-history", (event) => {
    const p = event.payload;
    if (p.done || p.error) return scanSay("history", "");
    const whose = p.profile ? `${p.profile}'s plays` : "plays";
    scanSay("history", p.wanted ? `Scanning ${whose}: ${num(p.loaded)} of ${num(p.wanted)}` : `Scanning ${whose}`);
  });
  listen("wrapped-library", (event) => {
    const p = event.payload;
    scanSay("library", p.done ? "" : `Scanning library: ${num(p.read)} of ${num(p.total)} ${p.what || "artists"}`);
  });
  listen("wrapped-scrobbles", (event) => {
    const st = event.payload;
    scanSay("scrobbles", st?.syncing ? `Scanning ${st.user}'s scrobbles: ${num(st.count)}` : "");
  });
  listen("wrapped-tags", (event) => {
    const p = event.payload;
    scanSay("tags", p.finished ? "" : `Tagging artists: ${num(p.done)} of ${num(p.total)}`);
  });
}

function wrappedHeading(title, sub) {
  wrappedTitle.textContent = title;
  wrappedSub.textContent = sub || "";
  wrappedSub.hidden = !sub;
  // (the whole line on hover, when the bar cuts it short)
  wrappedTitle.title = title || "";
  wrappedSub.title = sub || "";
  // (the corner toaster is not shown on the page it invites to)
  tjInvitePaint(title);
}

function wrappedNote(text, className = "wrapped-note") {
  const p = document.createElement("p");
  p.className = className;
  p.textContent = text;
  return p;
}

function wrappedTile(label, text, onClick) {
  const tile = document.createElement("button");
  tile.className = "wrapped-tile";
  const head = document.createElement("div");
  head.className = "wrapped-tile-title";
  head.textContent = label;
  const body = document.createElement("div");
  body.className = "wrapped-tile-text";
  body.textContent = text;
  tile.append(head, body);
  if (onClick) tile.addEventListener("click", onClick);
  else tile.disabled = true;
  return tile;
}

// ----- Pieces the pages are built from -----

const HEART_ICONS =
  '<svg class="icon-add" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>' +
  '<svg class="icon-heart" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"/></svg>';
const WRAPPED_PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M6 4.5v15a1 1 0 0 0 1.5.87l13-7.5a1 1 0 0 0 0-1.74l-13-7.5A1 1 0 0 0 6 4.5z"/></svg>';
// The Wrapped radio mark (a broadcast icon): on every track, album and artist
const RADIO_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/></svg>';

// Art from the Core's image service (the roonimg scheme, see zones.rs),
// or initials in a colored square while there's none
// (`imageKey` can be a list, tried in turn: some pictures don't load)
function wrappedArt(imageKey, size, name, round) {
  const box = document.createElement("div");
  box.className = `wrapped-art${round ? " round" : ""}`;
  const keys = [imageKey].flat().filter(Boolean);
  if (keys.length) {
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    // (A broker key: the Library link's, not the official API's; zones.rs)
    // (round is an artist: Roon's pictures of those come square)
    const load = (i) => (img.src = `${convertFileSrc(keys[i], "roonimg")}?width=${size}&height=${size}&src=broker${round ? "&square=1" : ""}&v=2`);
    let at = 0;
    let outside = false;
    img.addEventListener("error", () => {
      if (++at < keys.length) return load(at);
      // (an artist Roon has no picture of: Deezer's, else the initials)
      if (round && name && !outside) {
        outside = true;
        return outsidePicture(name).then((url) => (url ? (img.src = url) : img.replaceWith(wrappedInitials(name))));
      }
      img.replaceWith(wrappedInitials(name));
    });
    load(0);
    box.append(img);
  } else {
    const initials = wrappedInitials(name);
    box.append(initials);
    if (round && name) {
      outsidePicture(name).then((url) => {
        if (!url) return;
        const img = document.createElement("img");
        img.alt = "";
        img.addEventListener("load", () => initials.replaceWith(img), { once: true });
        img.src = url;
      });
    }
  }
  return box;
}

// An artist's picture from outside Roon (pictures.rs: Deezer's, matched by
// an album of theirs), asked for once a session per name; null for none
const outsidePictures = new Map();
function outsidePicture(name) {
  if (!outsidePictures.has(name)) outsidePictures.set(name, invoke("wrapped_artist_picture", { name }).catch(() => null));
  return outsidePictures.get(name);
}

function wrappedInitials(name) {
  const el = document.createElement("div");
  el.className = "wrapped-initials";
  // (each word's first letter or digit: an emoji or a sign in front is
  // skipped, not cut in half)
  const firsts = (name || "")
    .split(/\s+/)
    .map((w) => w.match(/[\p{L}\p{N}]/u)?.[0])
    .filter(Boolean);
  el.textContent = firsts.slice(0, 2).map((c) => c.toUpperCase()).join("") || "♪";
  return el;
}

// Heart / add-to-library button in the player bar's style: "+" while the
// thing isn't in the library, a heart once it is (filled when hearted).
// `change(favorite)` returns the new state (or throws).
function wrappedHeart(state, change) {
  const btn = document.createElement("button");
  btn.className = "icon-btn library";
  btn.innerHTML = HEART_ICONS;
  const paint = (st) => {
    btn.classList.toggle("in-library", !!st.inLibrary);
    btn.classList.toggle("on", !!st.favorite);
    btn.title = !st.inLibrary ? "Add to library" : st.favorite ? "Remove heart" : "Heart";
  };
  paint(state);
  btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    btn.classList.add("busy");
    try {
      const next = await change(!(state.inLibrary && state.favorite));
      if (next) {
        state = next;
        paint(state);
      }
    } catch (err) {
      console.error("heart", err);
    } finally {
      btn.classList.remove("busy");
    }
  });
  return btn;
}

function wrappedIconButton(icon, title, onClick, className = "") {
  const btn = document.createElement("button");
  btn.className = `icon-btn ${className}`.trim();
  btn.innerHTML = icon;
  btn.title = title;
  if (onClick) {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
  } else {
    btn.disabled = true;
  }
  return btn;
}

// The radio button: Roon Radio on the zone, started from this song, album
// or artist (`seeds`: { tracks, albums, artists, genres, libraryOnly }, handles)
function wrappedRadio(what, seeds) {
  const btn = wrappedIconButton(RADIO_ICON, `Wrapped radio from this ${what}`, () => startRoonRadio(what, seeds, btn), "wrapped-radio");
  return btn;
}

async function startRoonRadio(what, seeds, btn) {
  if (!zone) return wrappedToast("Pick a zone first.");
  btn.classList.add("busy");
  try {
    await invoke("library_play_radio", { zoneId: zone.zoneId, seeds });
    wrappedToast(`Radio from this ${what} on ${zone.name}`);
  } catch (err) {
    console.error("library_play_radio", err);
    wrappedToast(typeof err === "string" ? err : "Roon didn't start the radio.");
  } finally {
    btn.classList.remove("busy");
  }
}

// ----- Deep Dive (with tier 2; Radio without it) -----
// The picks it works from (songs, albums, artists; up to DIVE_MAX), what's
// typed, which tab is open and which pick the Radio tab starts from
const DIVE_MAX = 5;
let diveSeeds = [];
let diveText = "";
// Where the songs come from: "new", "library" or "both" (the toggle under
// the words; remembered)
let diveSource = "both";
function diveSourceKept() {
  try {
    const kept = localStorage.getItem("wrapped-dive-source");
    return ["new", "library", "both"].includes(kept) ? kept : "both";
  } catch {
    return "both";
  }
}
diveSource = diveSourceKept();
// (lights the "Songs from" choice that is in use, while the Deep Dive page shows; set by the page)
let diveSourcePaint = () => {};
let deepDiveTab = "dive";
let diveRadioAt = -1;

// Tier 2 set up: a key, or Ollama with a model
function tier2Ready() {
  const s = wrappedSettings;
  if (!s) return false;
  if ((s.llmProvider || "anthropic") === "ollama") return ollamaState ? !!ollamaState.modelReady : !!s.llmModel;
  return !!s.llmKey;
}

// Where the radio button was: with tier 2, Deep Dive's button (adds this
// song, album or artist to the picks and opens Deep Dive); without it,
// the radio button as it was
function wrappedDive(seed, radio) {
  if (!tier2Ready()) return radio();
  const what = seed.kind === "song" ? "song" : seed.kind;
  return wrappedIconButton(diveIcon(), `Deep Dive from this ${what}`, () => divePickAdd(seed), "wrapped-radio wrapped-dive");
}

// Adds a pick to Deep Dive and opens it
function divePickAdd(seed) {
  if (!diveSeeds.some((s) => diveKey(s) === diveKey(seed))) {
    if (diveSeeds.length >= DIVE_MAX) wrappedToast(`Deep Dive takes up to ${DIVE_MAX} picks: remove one first.`);
    else {
      diveSeeds.push(seed);
      divePastAdd(seed);
    }
  }
  diveRadioAt = -1;
  openWrappedPage({ page: "deepdive" });
}

// Picks told apart by kind, title and artist
const diveKey = (s) => `${s.kind}|${s.title}|${s.artist || ""}`.toLowerCase();

// Everything ever picked, newest first, for the History dropdown (a
// convenience, so storage may fail)
const DIVE_PAST_MAX = 30;
function divePast() {
  try {
    const list = JSON.parse(localStorage.getItem("wrapped-dive-history") || "[]");
    return Array.isArray(list) ? list.filter((s) => s && s.kind && s.title) : [];
  } catch {
    return [];
  }
}
function divePastSave(list) {
  try {
    localStorage.setItem("wrapped-dive-history", JSON.stringify(list.slice(0, DIVE_PAST_MAX)));
  } catch {}
}
function divePastAdd(seed) {
  divePastSave([seed, ...divePast().filter((s) => diveKey(s) !== diveKey(seed))]);
}

// The History dropdown: past picks, newest first; one already picked is
// marked and can't be added twice
function divePastMenu(anchor) {
  closePlayMenu();
  const past = divePast();
  const menu = document.createElement("div");
  menu.className = "wrapped-popmenu dive-past-menu";
  const kinds = { song: "Song", album: "Album", artist: "Artist" };
  for (const seed of past) {
    const picked = diveSeeds.some((s) => diveKey(s) === diveKey(seed));
    const btn = document.createElement("button");
    btn.className = `dive-past-item${picked ? " picked" : ""}`;
    btn.disabled = picked;
    btn.title = picked ? "Already picked" : diveSeeds.length >= DIVE_MAX ? `Deep Dive takes up to ${DIVE_MAX} picks: remove one first` : "Pick it again";
    const art = wrappedArt(seed.imageKey, 80, seed.title, seed.kind === "artist");
    art.classList.add("small");
    const text = document.createElement("span");
    text.className = "dive-past-text";
    const name = document.createElement("span");
    name.className = "dive-past-title";
    name.textContent = seed.title;
    const sub = document.createElement("span");
    sub.className = "dive-past-sub";
    sub.textContent = [kinds[seed.kind], seed.kind === "artist" ? null : seed.artist, picked ? "picked" : null].filter(Boolean).join(" · ");
    text.append(name, sub);
    btn.append(art, text);
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (diveSeeds.length >= DIVE_MAX) return wrappedToast(`Deep Dive takes up to ${DIVE_MAX} picks: remove one first.`);
      closePlayMenu();
      diveSeeds.push(seed);
      divePastAdd(seed);
      renderWrapped();
    });
    menu.append(btn);
  }
  const clear = document.createElement("button");
  clear.className = "dive-past-clear";
  clear.textContent = "Clear history";
  clear.addEventListener("click", (event) => {
    event.stopPropagation();
    closePlayMenu();
    divePastSave([]);
    renderWrapped();
  });
  menu.append(clear);
  wrapped.append(menu);
  const a = anchor.getBoundingClientRect();
  const w = wrapped.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  let left = a.left - w.left;
  let top = a.bottom - w.top + 4;
  if (left + m.width > w.width - 8) left = Math.max(8, w.width - 8 - m.width);
  if (top + m.height > w.height - 8) top = Math.max(8, a.top - w.top - m.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

// The play choices for a song or an album (Roon's: Play Now, Add Next,
// Queue, Start Radio), with Deep Dive: a menu by `anchor`.
// `what`: "song" or "album"; `handle` its Roon handle; `seed` the Deep
// Dive pick (null for none); `radio` the radio seeds.
const MENU_ICONS = {
  play: WRAPPED_PLAY_ICON,
  next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg>',
  queue: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h13"/><path d="M3 12h13"/><path d="M3 18h9"/><path d="m16 16 3 3 3-3"/><path d="M19 10v9"/></svg>',
};
// (`handles`: several songs at once, an album page's checked ones. `at`: where to open, else where the
// song was clicked, else under the anchor)
function wrappedPlayMenu(anchor, { what, handle, seed, radio, tags, at, handles }) {
  closePlayMenu();
  if (!at && what === "song" && !handles && lastClick && performance.now() - lastClick.when < 1500 && !anchor.classList?.contains("wrapped-track-tag-more")) at = lastClick;
  const menu = document.createElement("div");
  menu.className = "wrapped-popmenu";
  const item = (icon, label, run) => {
    const btn = document.createElement("button");
    btn.className = "wrapped-popmenu-item";
    btn.insertAdjacentHTML("beforeend", icon);
    const text = document.createElement("span");
    text.textContent = label;
    btn.append(text);
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      closePlayMenu();
      run();
    });
    menu.append(btn);
  };
  const play = (how) => {
    if (!zone) return wrappedToast("Pick a zone first.");
    if (handles) return invoke("library_play_tracks", { zoneId: zone.zoneId, handles, how }).catch((err) => wrappedToast(String(err)));
    const cmd = what === "album" ? "library_play_album" : "library_play_track";
    invoke(cmd, { zoneId: zone.zoneId, handle, how }).catch((err) => wrappedToast(String(err)));
  };
  item(MENU_ICONS.play, "Play Now", () => play("now"));
  item(MENU_ICONS.next, "Add Next", () => play("next"));
  item(MENU_ICONS.queue, "Queue", () => play("queue"));
  // (a song, or every song of an album, into a playlist)
  item(PLAYLIST_ICON, "Add to Playlist", () =>
    openPlaylistMenu(anchor, async () => {
      if (what !== "album") return handles ?? [handle];
      const tracks = await invoke("library_album_tracks_for", { zoneId: zone?.zoneId ?? "", handle });
      return tracks.map((t) => t.handle);
    }),
  );
  if (radio) item(RADIO_ICON, "Start Radio", () => startRoonRadio(what, radio, anchor));
  if (seed && tier2Ready()) item(diveIcon(), "Deep Dive", () => divePickAdd(seed));
  // (a song's tags that its row had no room for)
  if (tags?.length) {
    const head = document.createElement("div");
    head.className = "wrapped-popmenu-head";
    head.textContent = "Tags";
    menu.append(head);
    for (const tag of tags) item(TAG_MENU_ICON, tag.name, () => openWrappedPage({ page: "tag", handle: tag.handle, name: tag.name }));
  }
  wrapped.append(menu);
  // (under the anchor, kept inside the page)
  const a = anchor.getBoundingClientRect();
  const w = wrapped.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  // (`at`: where the pointer was, for a right-click)
  let left = at ? at.x - w.left : a.left - w.left;
  let top = at ? at.y - w.top : a.bottom - w.top + 4;
  if (left + m.width > w.width - 8) left = Math.max(8, w.width - 8 - m.width);
  if (top + m.height > w.height - 8) top = Math.max(8, a.top - w.top - m.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector("button")?.focus({ preventScroll: true });
}

const TAG_MENU_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/></svg>';

// Where the last real click was: a song's menu opens there
let lastClick = null;
document.addEventListener(
  "click",
  (event) => {
    if (event.isTrusted) lastClick = { x: event.clientX, y: event.clientY, when: performance.now() };
  },
  true,
);

// "+ Tag" on an album's page: a menu of your Roon tags, each with a switch that puts the album on it or
// takes it off (library.rs, library_tag_album). Roon's own tags only: a smart tag fills itself by its
// rules. `changed` runs once `card.tags` holds the new list. The tags the album is on come first, the
// rest A to Z; past ten tags a box on top finds one by name. Two tags of one name are told apart by
// Roon's id for them, and each says what it holds under its name.
const TAG_MENU_FIND_FROM = 10;
function albumTagMenu(card, changed) {
  const sameTag = (a, b) => (a.tagId && b.tagId ? a.tagId === b.tagId : a.name === b.name);
  let finding = "";
  const find = document.createElement("input");
  find.type = "search";
  find.className = "wrapped-tag-menu-find";
  find.placeholder = "Find a tag";
  find.setAttribute("aria-label", "Find a tag");
  const rows = document.createElement("div");
  find.addEventListener("input", () => {
    finding = find.value.trim().toLowerCase();
    paint();
  });
  const box = document.createElement("span");
  box.className = "wrapped-tag-add";
  const btn = document.createElement("button");
  btn.className = "wrapped-track-tag wrapped-track-tag-more";
  btn.textContent = "+ Tag";
  btn.title = "Put this album on one of your Roon tags, or take it off";
  const menu = document.createElement("div");
  menu.className = "wrapped-columns-menu wrapped-tag-menu";
  menu.hidden = true;
  let all = null;
  let busy = false;
  const paint = () => {
    if (!all) return menu.replaceChildren(wrappedNote("Loading..."));
    if (!all.length) return menu.replaceChildren(wrappedNote("No tags yet. Make one in Roon first."));
    // (the box stays where it is while the rows change, so typing isn't cut off)
    if (rows.parentElement !== menu) menu.replaceChildren(find, rows);
    find.hidden = all.length <= TAG_MENU_FIND_FROM;
    rows.replaceChildren();
    const isOn = (tag) => (card.tags || []).some((t) => sameTag(t, tag));
    const twice = (tag) => all.some((o) => o !== tag && o.name.toLowerCase() === tag.name.toLowerCase());
    const shown = all.filter((t) => !finding || t.name.toLowerCase().includes(finding)).sort((x, y) => isOn(y) - isOn(x));
    if (!shown.length) rows.append(wrappedNote("No tag by that name."));
    for (const tag of shown) {
      const on = isOn(tag);
      const item = document.createElement("button");
      item.className = "wrapped-columns-item";
      item.setAttribute("role", "switch");
      item.setAttribute("aria-checked", String(on));
      const name = document.createElement("span");
      name.textContent = tag.name;
      if (twice(tag)) {
        const holds = document.createElement("span");
        holds.className = "wrapped-tag-menu-holds";
        holds.textContent = "...";
        name.append(holds);
        tagHolds(tag).then((h) => {
          const of = (n, one, many) => (n ? `${n.toLocaleString()} ${n === 1 ? one : many}` : null);
          holds.textContent = [of(h.albums, "album", "albums"), of(h.tracks, "song", "songs"), of(h.artists, "artist", "artists")].filter(Boolean).join(", ") || "Empty";
        });
      }
      const knob = document.createElement("span");
      knob.className = `wrapped-switch${on ? " on" : ""}`;
      item.append(name, knob);
      item.addEventListener("click", async () => {
        if (busy) return;
        busy = true;
        try {
          let now = await invoke("library_tag_album", { tag: tag.handle, album: card.handle, on: !on });
          // (Roon took it but the album's own list hasn't followed yet: what was asked for shows)
          if (now.some((t) => sameTag(t, tag)) === on) {
            now = on ? now.filter((t) => !sameTag(t, tag)) : [...now, { name: tag.name, handle: tag.handle, tagId: tag.tagId }].sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: "base" }));
          }
          card.tags = now;
          // (what it holds changed: read again the next time it's asked)
          tagKinds.delete(tagKey(tag));
          changed();
          wrappedToast(on ? `Taken off "${tag.name}"` : `Tagged "${tag.name}"`);
        } catch (err) {
          wrappedToast(`Roon didn't change the tag: ${err}`);
        }
        busy = false;
        paint();
      });
      rows.append(item);
    }
  };
  // (closes on a click anywhere else, or Escape)
  const close = (event) => {
    if (!box.isConnected) return document.removeEventListener("pointerdown", close, true);
    if (event.type === "keydown" ? event.key === "Escape" : !box.contains(event.target)) menu.hidden = true;
  };
  btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    if (menu.hidden) return;
    find.value = finding = "";
    paint();
    try {
      all = (await invoke("library_tags")).filter((t) => !t.kind || t.kind === "explicit");
    } catch (err) {
      all = all || [];
      wrappedToast(String(err));
    }
    paint();
    if (!find.hidden) find.focus();
  });
  document.addEventListener("pointerdown", close, true);
  menu.addEventListener("keydown", close);
  box.append(btn, menu);
  return box;
}

// One of your Roon tags as a pill (`tag`: its name and handle); a click opens the tag
function tagPill(tag) {
  const chip = document.createElement("button");
  chip.className = "wrapped-track-tag";
  chip.textContent = tag.name;
  chip.title = `Tag: ${tag.name}`;
  chip.tag = tag;
  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    openWrappedPage({ page: "tag", handle: tag.handle, name: tag.name });
  });
  return chip;
}

// A song's Roon tags in its row (an album page; Wrapped's Settings, Album pages): up to two lines of them,
// and the ones there is no room for behind a "+N", in the song's menu
const trackTagsWatcher = new ResizeObserver((entries) => {
  for (const entry of entries) fitTrackTags(entry.target);
});
function fitTrackTags(box) {
  const chips = [...box.querySelectorAll(".wrapped-track-tag:not(.wrapped-track-tag-more)")];
  const more = box.querySelector(".wrapped-track-tag-more");
  if (!chips.length || !more) return;
  for (const chip of chips) chip.hidden = false;
  more.hidden = true;
  const line = chips[0].offsetHeight;
  if (!line) return; // (not laid out yet: the watcher comes back)
  const top = chips[0].offsetTop;
  const past = (el) => el.offsetTop - top >= line * 2;
  let hidden = 0;
  for (;;) {
    const shown = chips.filter((c) => !c.hidden);
    const last = more.hidden ? shown.at(-1) : more;
    if (!shown.length || !past(last)) break;
    shown.at(-1).hidden = true;
    hidden += 1;
    more.hidden = false;
    more.textContent = `+${hidden}`;
  }
  box.moreTags = chips.filter((c) => c.hidden).map((c) => c.tag);
  more.title = hidden ? `${hidden} more tag${hidden === 1 ? "" : "s"}: ${box.moreTags.map((t) => t.name).join(", ")}` : "";
}
function trackTagsBox(tags, openMenu) {
  const box = document.createElement("span");
  box.className = "wrapped-track-tags";
  box.moreTags = [];
  for (const tag of tags) box.append(tagPill(tag));
  const more = document.createElement("button");
  more.className = "wrapped-track-tag wrapped-track-tag-more";
  more.hidden = true;
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openMenu(more);
  });
  box.append(more);
  trackTagsWatcher.observe(box);
  return box;
}

// The moving bars beside the title of the song that is playing (as on the queue's playing song)
function trackEq() {
  const eq = document.createElement("span");
  eq.className = "wrapped-track-eq";
  eq.innerHTML = "<i></i><i></i><i></i>";
  return eq;
}

// An album page's checklist: a right-click on a song checks it (or unchecks it), and while any is checked
// a bar at the top right of the page has the song menu for all the checked ones, in the album's order
let trackPicks = [];
let trackPicksFrom = [];
let trackPicksBar = null;
function toggleTrackPick(track, row) {
  const at = trackPicks.findIndex((p) => p.track === track);
  if (at >= 0) trackPicks.splice(at, 1);
  else trackPicks.push({ track, row });
  row.classList.toggle("picked", at < 0);
  showTrackPicks();
}
function clearTrackPicks() {
  for (const { row } of trackPicks) row.classList.remove("picked");
  trackPicks = [];
  showTrackPicks();
}
function showTrackPicks() {
  if (!trackPicks.length) {
    trackPicksBar?.remove();
    trackPicksBar = null;
    return;
  }
  if (!trackPicksBar?.isConnected) {
    trackPicksBar = document.createElement("div");
    trackPicksBar.className = "wrapped-picks";
    const box = document.createElement("div");
    box.className = "wrapped-picks-box";
    const label = document.createElement("span");
    label.className = "wrapped-picks-count";
    const actions = document.createElement("button");
    actions.className = "wrapped-button small";
    actions.textContent = "Play or add...";
    actions.title = "Play Now, Add Next, Queue, Add to Playlist or Start Radio, for the checked songs";
    actions.addEventListener("click", (event) => {
      event.stopPropagation();
      const picked = new Set(trackPicks.map((p) => p.track));
      const handles = trackPicksFrom.filter((t) => picked.has(t)).map((t) => t.handle);
      wrappedPlayMenu(actions, { what: "song", handles, radio: { tracks: handles } });
    });
    const clear = wrappedIconButton(CLOSE_ICON, "Uncheck all", clearTrackPicks, "wrapped-picks-clear");
    box.append(label, actions, clear);
    trackPicksBar.append(box);
    wrappedBody.prepend(trackPicksBar);
  }
  const n = trackPicks.length;
  trackPicksBar.querySelector(".wrapped-picks-count").textContent = `${n} song${n === 1 ? "" : "s"} checked`;
}

function closePlayMenu() {
  wrapped.querySelector(".wrapped-popmenu")?.remove();
}
document.addEventListener("pointerdown", (event) => {
  const menu = wrapped.querySelector(".wrapped-popmenu");
  if (menu && !menu.contains(event.target)) closePlayMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closePlayMenu();
});

// A line at the bottom of the page for a few seconds
let wrappedToastTimer = null;
function wrappedToast(text) {
  let toast = wrapped.querySelector(".wrapped-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "wrapped-toast";
    wrapped.append(toast);
  }
  toast.textContent = text;
  toast.classList.add("show");
  clearTimeout(wrappedToastTimer);
  wrappedToastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
}

function wrappedSection(title) {
  const h = document.createElement("h3");
  h.className = "wrapped-section";
  h.textContent = title;
  return h;
}

// A tile for an album or artist (art, title, a line under it)
function wrappedCard(item, onClick) {
  const tile = document.createElement("button");
  tile.className = `wrapped-card${item.round ? " round" : ""}`;
  tile.append(wrappedArt(item.imageKey, 400, item.title, item.round));
  const title = document.createElement("div");
  title.className = "wrapped-card-title";
  title.textContent = item.title;
  tile.append(title);
  if (item.sub) {
    const sub = document.createElement("div");
    sub.className = "wrapped-card-sub";
    sub.textContent = item.sub;
    tile.append(sub);
  }
  if (item.why) tile.title = item.why;
  tile.addEventListener("click", onClick);
  return tile;
}

function wrappedGrid(items, onClick) {
  const grid = document.createElement("div");
  grid.className = "wrapped-cards";
  grid.append(...items.map((item) => wrappedCard(item, () => onClick(item))));
  return grid;
}

// The Wrapped pages run on the Hearts & Library link (Roon's internal
// protocol); without it there's nothing to show
function wrappedNeedsLibrary() {
  if (libraryReady) return false;
  wrappedBody.append(
    wrappedNote("Wrapped reads your library through the Hearts & Library link, which is off or not connected."),
  );
  const open = document.createElement("button");
  open.className = "wrapped-button";
  open.textContent = "Open Settings";
  open.addEventListener("click", () => send("open_window", { window: "settings" }));
  wrappedBody.append(open);
  return true;
}

// A page's fetches are dropped when another page has taken over meanwhile
let wrappedTicket = 0;

// The album page's track rows, with their ids, so the playing mark follows
// the zone (renderLibrary calls markWrappedPlaying on every track change)
let wrappedTrackRows = [];
let wrappedAlbumTracks = []; // the album page's tracks, for "save as playlist"
function markWrappedPlaying(rows = wrappedTrackRows) {
  if (!rows.length) return;
  // (The zone's track carries its ids as strings, the album's rows as numbers)
  const track = zone ? libraryTracks[zone.zoneId] : null;
  const ids = track ? [track.trackId, track.libraryTrackId].filter((id) => id != null).map(String) : [];
  for (const { row, ids: own } of rows) {
    row.classList.toggle("playing", own.some((id) => ids.includes(String(id))));
  }
}

function wrappedFailed(err) {
  wrappedBody.replaceChildren(wrappedNote(typeof err === "string" ? err : "Roon didn't answer.", "wrapped-note error"));
}

// ----- The pages -----

// Tier 3's own music folder (musicfolder.rs): for songs Roon can't hand
// over, their files are looked for there before a preview is used
function musicFolderSection() {
  const box = document.createElement("div");
  box.className = "llm-section music-folder";
  const title = document.createElement("div");
  title.className = "llm-section-title";
  title.textContent = "Your music folder (optional)";
  const about = wrappedNote(
    "Tier 3 gets your files from Roon by itself. If Roon can't hand some over (its storage out of reach from this PC, music Roon doesn't have), choose the folder your music is in and they're looked for there, before a preview is used. Songs are matched by their folders and file names (artist, album, title).",
    "wrapped-note small",
  );
  const row = document.createElement("div");
  row.className = "wrapped-setting-row music-folder-row";
  const where = document.createElement("span");
  where.className = "music-folder-path";
  const pick = document.createElement("button");
  pick.className = "wrapped-button small";
  pick.textContent = "Manually choose music folder";
  const rescan = document.createElement("button");
  rescan.className = "wrapped-button small";
  rescan.textContent = "Rescan";
  const clear = document.createElement("button");
  clear.className = "wrapped-button small";
  clear.textContent = "Remove";
  const paint = (st) => {
    if (!st) return;
    where.textContent = st.folder
      ? `${st.folder}: ${st.scanning ? "reading it..." : `${st.files.toLocaleString()} audio file${st.files === 1 ? "" : "s"}`}`
      : "No folder chosen";
    where.title = st.folder || "";
    pick.textContent = st.folder ? "Choose another folder" : "Manually choose music folder";
    rescan.hidden = !st.folder;
    clear.hidden = !st.folder;
    rescan.disabled = st.scanning;
  };
  pick.addEventListener("click", async () => {
    pick.disabled = true;
    try {
      paint(await invoke("wrapped_music_folder_pick"));
    } catch (err) {
      wrappedToast(String(err));
    } finally {
      pick.disabled = false;
    }
  });
  rescan.addEventListener("click", async () => paint(await invoke("wrapped_music_folder_rescan")));
  clear.addEventListener("click", async () => paint(await invoke("wrapped_music_folder_clear")));
  invoke("wrapped_music_folder_status").then(paint).catch(() => {});
  const ticket = wrappedTicket;
  listen("music-folder", (event) => {
    if (ticket === wrappedTicket) paint(event.payload);
  }).then((unlisten) => {
    const stop = setInterval(() => {
      if (ticket !== wrappedTicket) {
        unlisten();
        clearInterval(stop);
      }
    }, 2000);
  });
  row.append(pick, rescan, clear);
  box.append(title, about, row, where);
  return box;
}

const WRAPPED_PAGES = {
  // Home: artists for you (new to you, by what you play), new albums from
  // the artists you listen to, and from those suggested (home.rs)
  home() {
    wrappedHeading("Wrapped", "Playlists, radio and discovery, built on your Roon library");
    const here = wrappedHere();
    if (here) {
      const open = document.createElement("button");
      open.className = "wrapped-button small wrapped-here";
      open.innerHTML = `${WRAPPED_ICONS[here.icon] || ""}<span>${here.label}</span>`;
      open.title = "Open what Roon is showing now";
      open.addEventListener("click", () => (here.find ? wrappedFindOnScreen() : openWrappedPage(here)));
      // (a bar of its own: Refresh goes at its right end, see paintHome)
      const bar = document.createElement("div");
      bar.className = "wrapped-here-bar";
      bar.append(open);
      wrappedBody.append(bar);
    }
    if (wrappedNeedsLibrary()) return;
    const holder = document.createElement("div");
    holder.className = "wrapped-home";
    wrappedBody.append(holder);
    wrappedHome(holder, ++wrappedTicket);
  },

  // An album: by the Core's id (from Roon's log) or by a session handle
  async album(entry) {
    wrappedHeading("Album", "");
    if (wrappedNeedsLibrary()) return;
    const ticket = ++wrappedTicket;
    wrappedBody.append(wrappedNote("Loading..."));
    let card;
    try {
      card = entry.handle
        ? await invoke("library_album_card", { handle: entry.handle })
        : await invoke("library_album_by_id", { albumId: entry.albumId });
    } catch (err) {
      if (ticket === wrappedTicket) wrappedFailed(err);
      return;
    }
    if (ticket !== wrappedTicket) return;
    entry.handle = card.handle;
    wrappedHeading(card.title, card.artist);
    wrappedBody.replaceChildren(albumHeader(card));
    // (your Roon tags on the album itself, under its genres: the songs' own are in their rows)
    // "+ Tag" after them puts the album on a tag or takes it off (Wrapped's Settings, Album pages)
    const canTag = wrappedSettings?.tagEdit !== false;
    if (wrappedSettings?.trackTags !== false && (card.tags?.length || canTag)) {
      const own = document.createElement("div");
      own.className = "wrapped-album-tags";
      const adder = canTag ? albumTagMenu(card, () => paintOwn()) : null;
      const paintOwn = () => own.replaceChildren(...(card.tags || []).map(tagPill), ...(adder ? [adder] : []));
      paintOwn();
      wrappedBody.querySelector(".wrapped-genres.outside")?.after(own);
    }
    wrappedFacts("album", card, ticket);
    // (The first of several credited artists)
    const mainArtist = (card.artist || "").split(/ \/ |, /)[0];
    if (mainArtist) wrappedOutsideTags(wrappedBody.querySelector(".wrapped-genres.outside"), mainArtist, ticket, card.title);
    const list = document.createElement("div");
    list.className = "wrapped-tracks";
    list.append(wrappedNote("Loading tracks..."));
    wrappedBody.append(list);
    let tracks;
    try {
      tracks = await invoke("library_album_tracks_for", { zoneId: zone?.zoneId ?? "", handle: card.handle });
    } catch (err) {
      if (ticket === wrappedTicket) list.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    if (ticket !== wrappedTicket) return;
    wrappedAlbumTracks = tracks;
    list.replaceChildren(...trackRows(tracks, card));
    wrappedTrackRows = [...list.querySelectorAll(".wrapped-track")].map((row, i) => ({
      row,
      ids: [tracks[i].trackId, tracks[i].libraryTrackId].filter((id) => id != null),
    }));
    markWrappedPlaying();
    const total = tracks.reduce((sum, t) => sum + (t.lengthSeconds || 0), 0);
    const facts = [card.year, `${tracks.length} track${tracks.length === 1 ? "" : "s"}`, total ? formatLongTime(total) : null]
      .filter(Boolean)
      .join(" · ");
    wrappedBody.querySelector(".wrapped-facts").textContent = facts;
    const extras = document.createElement("div");
    extras.className = "wrapped-extras";
    wrappedBody.append(extras);
    await wrappedAlbumExtras(extras, card, ticket);
  },

  // An artist: by a handle, or by the album Roon showed last (its main artist)
  async artist(entry) {
    wrappedHeading("Artist", "");
    if (wrappedNeedsLibrary()) return;
    const ticket = ++wrappedTicket;
    wrappedBody.append(wrappedNote("Loading..."));
    let card;
    try {
      if (!entry.handle && !entry.performerId && entry.imageKeys) {
        const found = await invoke("wrapped_artist_by_images", { keys: entry.imageKeys });
        if (!found) {
          // Nobody by those pictures: the name off Roon's screen (ocr.rs),
          // into Wrapped's search
          wrappedStack.pop();
          await wrappedFindOnScreen();
          return;
        }
        if (found.handle) entry.handle = found.handle;
        else entry.performerId = found.performerId;
      }
      if (!entry.handle && entry.performerId) {
        card = await invoke("library_artist_by_id", { performerId: entry.performerId });
        entry.handle = card.handle;
      } else if (!entry.handle) {
        const album = await invoke("library_album_by_id", { albumId: entry.albumId });
        if (!album.performerHandle) throw "Roon didn't say who that album's artist is.";
        entry.handle = album.performerHandle;
      }
      card ||= await invoke("library_artist_card", { handle: entry.handle });
    } catch (err) {
      if (ticket === wrappedTicket) wrappedFailed(err);
      return;
    }
    if (ticket !== wrappedTicket) return;
    wrappedHeading(card.name, card.albumCount ? `${card.albumCount} album${card.albumCount === 1 ? "" : "s"}` : "");
    // (Roon's banner of the artist, when it has one: behind the name,
    // right of the picture, which then stands square at the left)
    const head = artistHeader(card);
    head.querySelector(".wrapped-album-info").prepend(artistBanner(card, head));
    wrappedBody.replaceChildren(head);
    const facts = wrappedFacts("artist", card, ticket);
    wrappedOutsideTags(wrappedBody.querySelector(".wrapped-genres.outside"), card.name, ticket, undefined, facts);
    // Roon's picks for the artist (similar artists, and the albums it would
    // start you on, which order the discography by Popularity) load meanwhile
    const picks = invoke("library_artist_extras", { handle: card.handle }).then(
      (x) => ({ x }),
      (err) => ({ err }),
    );
    // (their songs, over the albums: Popular and My Library)
    const songs = document.createElement("div");
    wrappedBody.append(songs);
    wrappedArtistTracks(songs, card, ticket);
    const holder = document.createElement("div");
    holder.append(wrappedNote("Loading albums..."));
    wrappedBody.append(holder);
    let albums;
    try {
      albums = await invoke("library_artist_albums_for", { handle: card.handle, zoneId: zone?.zoneId ?? null });
    } catch (err) {
      if (ticket === wrappedTicket) holder.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    if (ticket !== wrappedTicket) return;
    holder.replaceChildren();
    if (albums.length) wrappedDiscography(holder, albums, picks);
    else holder.append(wrappedNote("Roon lists no albums for this artist."));
    const extras = document.createElement("div");
    extras.className = "wrapped-extras";
    wrappedBody.append(extras);
    await wrappedArtistExtras(extras, picks, card, ticket);
  },

  // Search: what the bar's search found (the bar is the input)
  async search(entry) {
    const query = (entry.query || "").trim();
    wrappedHeading("Search", query ? `"${query}" in your library, Qobuz and TIDAL` : "Artists, albums and tracks, from Roon's own search");
    if (wrappedNeedsLibrary()) return;
    const results = document.createElement("div");
    results.className = "wrapped-results";
    wrappedBody.append(results);
    if (!query) {
      results.append(wrappedNote("Type in the bar above to search."));
      return;
    }
    const ticket = wrappedTicket;
    results.replaceChildren(wrappedNote("Searching..."));
    let hits;
    try {
      hits = await invoke("library_search", { query });
    } catch (err) {
      if (ticket === wrappedTicket) results.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    if (ticket !== wrappedTicket) return;
    results.replaceChildren(...searchResults(hits, query));
  },

  // Deep Dive: a playlist made to order from the picks (songs, albums,
  // artists from their brain buttons) and what you ask for; the Radio tab
  // is the radio page for one of the picks. Without tier 2: the radio page.
  deepdive() {
    if (!tier2Ready()) return WRAPPED_PAGES.radio({});
    wrappedHeading("Deep Dive", "A playlist made to order from what you pick and what you ask for");
    if (wrappedNeedsLibrary()) return;
    const tabs = document.createElement("div");
    tabs.className = "wrapped-tabs dive-tabs";
    for (const [value, label] of [
      ["dive", "Deep Dive"],
      ["radio", "Radio"],
    ]) {
      const tab = document.createElement("button");
      tab.className = `wrapped-tab${deepDiveTab === value ? " selected" : ""}`;
      tab.textContent = label;
      tab.addEventListener("click", () => {
        if (deepDiveTab === value) return;
        deepDiveTab = value;
        renderWrapped();
      });
      tabs.append(tab);
    }
    wrappedBody.append(tabs);
    if (deepDiveTab === "radio") return diveRadioTab();
    // (one card for everything that makes a playlist: picks, words, where
    // from and the buttons)
    const builder = document.createElement("section");
    builder.className = "dive-builder";
    builder.append(divePicks(), diveAsk());
    wrappedBody.append(builder);
    const check = soundCheckBox();
    if (check) wrappedBody.append(check);
    wrappedBody.append(diveMade());
  },

  // Roon Radio seeded with an artist (or album) and the artists that share
  // its sound; without one, a search for it first
  radio(entry) {
    if (!entry.name) {
      wrappedHeading("Radio", "Pick the artist to start from");
      if (wrappedNeedsLibrary()) return;
      return radioPickSeed();
    }
    wrappedHeading("Radio", entry.album ? `From ${entry.album} by ${entry.name}` : `From ${entry.name}`);
    if (wrappedNeedsLibrary()) return;
    wrappedRadioPage(entry, ++wrappedTicket);
  },

  // The weekly playlists (discover.rs): this week's large, last weeks'
  // two smaller above it, and Build now for each
  async discover() {
    wrappedHeading("Discover", "Built every Monday from your listening; the last two weeks are kept");
    if (!(await discoveryEnabled())) {
      wrappedBody.append(wrappedNote("Wrapped Discovery is off. Turn it on in Wrapped's Settings."));
      const go = document.createElement("button");
      go.className = "wrapped-button";
      go.textContent = "Open Settings";
      go.addEventListener("click", () => openWrappedPage({ page: "settings" }));
      wrappedBody.append(go);
      return;
    }
    // (the weekly lists are switched on per profile: the account's first
    // one has them, another gets them on its Profile page)
    if (wrappedSettings?.discoverHere === false) {
      const who = currentProfile()?.name || "this profile";
      wrappedBody.append(wrappedNote(`Discover's weekly lists are off for ${who}. They can be switched on in Wrapped's Settings, on the Profile page (the wrench by the profile).`));
      const go = document.createElement("button");
      go.className = "wrapped-button";
      go.textContent = "Open Profile settings";
      go.addEventListener("click", () => {
        wrappedSettingsPage = "profile";
        openWrappedPage({ page: "settings" });
      });
      wrappedBody.append(go);
      return;
    }
    discoverSeen();
    if (wrappedNeedsLibrary()) return;
    const ticket = ++wrappedTicket;
    wrappedBody.append(wrappedNote("Loading..."));
    let status;
    try {
      status = await invoke("wrapped_discover_status");
    } catch (err) {
      if (ticket === wrappedTicket) wrappedFailed(err);
      return;
    }
    if (ticket !== wrappedTicket) return;
    wrappedBody.replaceChildren();
    const lists = document.createElement("div");
    lists.className = "discover-lists";
    lists.append(
      discoverColumn("weekly", "🌟 Discover Weekly", "Artists you don't have and have never played, found through the listeners of what you've played most lately. One song each.", status.weekly, status.building, status.weeklyError, status),
      discoverColumn("rediscover", "💎 Library Rediscover", "Forgotten gems: old favorites you haven't played in a year or more, and a third from artists in your library you've never played.", status.rediscover, status.building, status.rediscoverError, status),
    );
    wrappedBody.append(lists, discoverResetRow(!!status.building));
  },

  async playlists() {
    wrappedHeading("Playlists", "Roon's playlists; the ones Wrapped made first");
    if (wrappedNeedsLibrary()) return;
    const ticket = ++wrappedTicket;
    wrappedBody.append(wrappedNote("Loading..."));
    let list;
    try {
      list = ownPlaylists(await invoke("library_playlists"));
    } catch (err) {
      if (ticket === wrappedTicket) wrappedFailed(err);
      return;
    }
    if (ticket !== wrappedTicket) return;
    const corner = wrappedCorner("Ban list", () => openWrappedPage({ page: "banlist" }));
    // A search box over the lists: only the playlists whose names hold what's typed show. What was typed
    // stays while the page is drawn again (a pin, a move, coming back from a playlist).
    const find = wrappedFilter("Search playlists", (q) => {
      playlistsFind = q;
      paint();
    });
    find.value = playlistsFindTyped;
    find.addEventListener("input", () => (playlistsFindTyped = find.value));
    const tools = document.createElement("div");
    tools.className = "wrapped-playlists-tools";
    tools.append(find);
    corner.prepend(tools);
    // Your Roon tags as a filter beside it (Roon tags playlists as it does albums and songs): there once a
    // playlist carries one
    const tagNames = [...new Set(list.flatMap((p) => (p.tags || []).map((t) => t.name)))].sort((a, b) => a.localeCompare(b));
    if (!tagNames.includes(playlistsTag)) playlistsTag = "";
    if (tagNames.length) {
      const pick = document.createElement("select");
      pick.className = "wrapped-shuffle-select wrapped-playlists-tag";
      pick.title = "Only the playlists with this Roon tag";
      pick.append(new Option("Any tag", ""));
      for (const name of tagNames) pick.append(new Option(name, name));
      pick.value = playlistsTag;
      pick.addEventListener("change", () => {
        playlistsTag = pick.value;
        paint();
      });
      tools.append(pick);
    }
    const holder = document.createElement("div");
    wrappedBody.replaceChildren(corner, holder);
    const paint = () => {
      holder.replaceChildren();
      const q = playlistsFind;
      const tag = playlistsTag;
      const found = list.filter((p) => (!q || (p.name || "").toLowerCase().includes(q)) && (!tag || (p.tags || []).some((t) => t.name === tag)));
      if ((q || tag) && !found.length) {
        const what = [q ? `"${playlistsFindTyped.trim()}" in its name` : "", tag ? `the tag ${tag}` : ""].filter(Boolean).join(" and ");
        return holder.append(wrappedNote(`No playlist has ${what}.`));
      }
      // The pinned ones first, in the order they were dragged into; then the three sections, in the order
      // their arrows put them (Wrapped's settings, `playlistSections`), each newest first
      const pins = pinnedPlaylistKeys();
      const pinned = pins.map((key) => found.find((p) => playlistKey(p) === key)).filter(Boolean);
      const loose = found.filter((p) => !pins.includes(playlistKey(p)));
      const week = thisWeeksLists(loose);
      const mine = newestPlaylistsFirst(loose.filter((p) => isWrappedPlaylist(p) && !isThisWeeksList(p)));
      const others = newestPlaylistsFirst(loose.filter((p) => !isWrappedPlaylist(p)));
      if (pinned.length) holder.append(wrappedSection("Pinned"), playlistRows(pinned, false, true));
      const sections = {
        discover: ["This week's Discover", week, true],
        wrapped: ["Made by Wrapped", mine, true],
        other: ["Your other playlists", others, false],
      };
      const saved = Array.isArray(wrappedSettings?.playlistSections) ? wrappedSettings.playlistSections.filter((id) => sections[id]) : [];
      const order = [...new Set([...saved, ...Object.keys(sections)])];
      const shown = order.filter((id) => sections[id][1].length);
      const moveSection = async (id, by) => {
        // (past the next one that shows, so every press is seen)
        const at = shown.indexOf(id);
        const other = shown[at + by];
        if (!other) return;
        const next = order.slice();
        const [a, b] = [next.indexOf(id), next.indexOf(other)];
        [next[a], next[b]] = [next[b], next[a]];
        try {
          wrappedSettings = await invoke("wrapped_settings_update", { changes: { playlistSections: next } });
        } catch (err) {
          return wrappedToast(String(err));
        }
        playlistsScrollTo = wrappedBody.scrollTop;
        renderWrapped();
      };
      for (const id of shown) {
        const [title, rows, mineRows] = sections[id];
        const head = wrappedSection(title);
        head.classList.add("wrapped-playlists-head");
        if (shown.length > 1) {
          const arrows = document.createElement("span");
          arrows.className = "wrapped-playlists-arrows";
          for (const [by, label, d] of [
            [-1, "Move this section up", "m18 15-6-6-6 6"],
            [1, "Move this section down", "m6 9 6 6 6-6"],
          ]) {
            const icon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
            const btn = wrappedIconButton(icon, label, () => moveSection(id, by), "wrapped-playlists-arrow");
            btn.disabled = !shown[shown.indexOf(id) + by];
            arrows.append(btn);
          }
          head.append(arrows);
        }
        holder.append(head, playlistRows(rows, mineRows));
      }
      if (!q && !tag && !mine.length && !week.length && !pinned.some(isWrappedPlaylist)) {
        holder.append(wrappedNote("Wrapped hasn't made any playlists yet. On an album page, the list button saves the album as one."));
      }
    };
    paint();
    if (playlistsScrollTo != null) {
      wrappedBody.scrollTop = playlistsScrollTo;
      playlistsScrollTo = null;
    }
  },

  // The ban list: artists never suggested again (a thumbs down on a
  // Discover song, or the X on a Home card)
  async banlist() {
    wrappedHeading("Ban list", "Artists Wrapped never suggests: not on Home, not by Discover, Deep Dive or the radio");
    wrappedBody.append(wrappedCorner("Playlists", () => openWrappedPage({ page: "playlists" })));
    const ticket = ++wrappedTicket;
    let list;
    try {
      list = await invoke("wrapped_ban_list");
    } catch (err) {
      if (ticket === wrappedTicket) wrappedFailed(err);
      return;
    }
    if (ticket !== wrappedTicket) return;
    const holder = document.createElement("div");
    wrappedBody.append(holder);
    const paint = (list) => {
      holder.replaceChildren();
      if (!list.length) return holder.append(wrappedNote("Nobody's banned. The X on an artist or album on Home adds one; so does a thumbs down on a Discover song."));
      const rows = document.createElement("div");
      rows.className = "wrapped-ban-rows";
      for (const b of list) {
        const row = document.createElement("div");
        row.className = "wrapped-ban-row";
        const name = document.createElement("span");
        name.className = "wrapped-ban-name";
        name.textContent = b.name;
        const when = document.createElement("span");
        when.className = "wrapped-ban-when";
        when.textContent = b.at ? historyWhen(b.at) : "";
        const x = document.createElement("button");
        x.className = "wrapped-button small";
        x.textContent = "Unban";
        x.addEventListener("click", async () => {
          try {
            paint(await invoke("wrapped_ban_remove", { artist: b.name }));
            wrappedToast(`${b.name} can be suggested again.`);
          } catch (err) {
            wrappedToast(String(err));
          }
        });
        row.append(name, when, x);
        rows.append(row);
      }
      holder.append(rows);
    };
    paint(list);
  },
};

// A button in the page's top right corner (the Playlists page's "Ban
// list", the ban list's "Playlists")
function wrappedCorner(label, onClick) {
  const row = document.createElement("div");
  row.className = "wrapped-corner";
  const btn = document.createElement("button");
  btn.className = "wrapped-button small";
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  row.append(btn);
  return row;
}

// ----- Roon's picks (the "one box" calls its own pages are built from) -----

const albumItem = (a) => ({
  handle: a.handle,
  title: a.title,
  sub: [a.artist, a.year, a.inLibrary ? "In library" : null].filter(Boolean).join(" · "),
  imageKey: a.imageKey,
});
// An artist's pictures to try in turn (Roon's avatar, then its photo), or
// the one picture older lists have
const artistPictures = (a) => (a.imageKeys?.length ? a.imageKeys : a.imageKey);
// Artists in Roon's order: by the name as Roon sorts it ("Beatles, The"),
// as plain text (so "10 Years" comes before "2Pac", as in Roon)
const artistSortName = (a) => a.sortKey || a.name || "";
const byArtistSort = (a, b) => artistSortName(a).localeCompare(artistSortName(b), undefined, { sensitivity: "base" });
const artistItem = (p) => ({ handle: p.handle, title: p.name, sub: "", imageKey: artistPictures(p), round: true });
const openAlbum = (item) => openWrappedPage({ page: "album", handle: item.handle });
const openArtist = (item) => openWrappedPage({ page: "artist", handle: item.handle });

// A titled row of cards, or nothing when the list is empty
function wrappedPicks(holder, title, items, onClick) {
  if (!items.length) return false;
  holder.append(wrappedSection(title), wrappedGrid(items, onClick));
  return true;
}

// The "Similar by" row: Roon's own picks, or artists that share this one's
// genre, style or scene tags, or its era, among the artists you've played
// (tags.rs). The default pill is a Wrapped setting.
async function wrappedSimilarBlock(holder, subject, roonRows, ticket) {
  wrappedSettings ||= await invoke("wrapped_settings_get").catch(() => ({ similarBy: "roon" }));
  if (ticket !== wrappedTicket) return;
  const block = document.createElement("div");
  block.className = "wrapped-similar";
  const head = document.createElement("div");
  head.className = "wrapped-similar-head";
  const title = wrappedSection("Similar artists");
  const pills = document.createElement("div");
  pills.className = "wrapped-tabs small";
  const scopes = document.createElement("div");
  scopes.className = "wrapped-tabs small scope";
  const body = document.createElement("div");
  head.append(title, pills, scopes);
  block.append(head, body);
  holder.append(block);
  let current = wrappedSettings.similarBy || "roon";
  let scope = wrappedSettings.similarScope || "library";
  const show = async () => {
    for (const pill of pills.children) pill.classList.toggle("selected", pill.dataset.by === current);
    for (const pill of scopes.children) pill.classList.toggle("selected", pill.dataset.scope === scope);
    scopes.hidden = current === "roon";
    body.replaceChildren();
    if (current === "roon") {
      if (roonRows.length) body.append(wrappedGrid(roonRows.map(artistItem), openArtist));
      else body.append(wrappedNote("Roon has no similar artists for this one."));
      return;
    }
    const by = current;
    const mine = scope;
    body.append(wrappedNote(scope === "discover" ? "Asking Last.fm for neighbours..." : "Comparing tags..."));
    let answer;
    let status;
    try {
      [answer, status] = await Promise.all([
        invoke("wrapped_similar", { artist: subject.artist, album: subject.album || null, by, scope, limit: 30 }),
        invoke("wrapped_tags_status").catch(() => null),
      ]);
    } catch (err) {
      if (ticket === wrappedTicket) body.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    if (ticket !== wrappedTicket || current !== by || scope !== mine) return;
    body.replaceChildren();
    if (!status?.library) {
      body.append(wrappedNote("The library hasn't been read yet; Library and Discover need it. Read it in Wrapped's settings."));
    }
    const grid = document.createElement("div");
    const pendingNote = document.createElement("div");
    body.append(grid, pendingNote);
    const paint = (rows, pending) => {
      grid.replaceChildren();
      if (rows.length) {
        const cards = wrappedGrid(
          rows.map((r) => ({ row: r, title: r.name, sub: r.why.slice(0, 3).join(" · "), imageKey: r.imageKey, round: true })),
          (item) => openFromHistory("artist", item.row),
        );
        grid.append(cards);
        wrappedFillPhotos(rows, cards, ticket);
      } else if (!pending && answer.subjectEmpty) {
        // Nothing to compare: say so instead of blaming the library
        const who = subject.album ? `${subject.album} or ${subject.artist}` : subject.artist;
        const missing = {
          genre: "Last.fm has no genre tags",
          blend: "Last.fm has no genre tags",
          style: "Last.fm has no style, sound or theme words (like atmospheric, melodic or viking)",
          scene: "Last.fm has no scene or country tags",
          era: "MusicBrainz has no start year",
        }[by];
        grid.append(wrappedNote(`${missing} for ${who}, so there is nothing to match on.${by === "genre" || by === "blend" ? "" : " Try Genre."}`));
      } else if (!pending) {
        grid.append(
          wrappedNote(
            `No tagged artist ${scope === "discover" ? "outside" : "in"} your library shares this one's ${{ era: "era and genre", blend: "genre and style" }[by] || by} tags yet.`,
          ),
        );
      }
      pendingNote.replaceChildren();
      if (pending) {
        const n = wrappedNote(`Tagging ${pending} more neighbour${pending === 1 ? "" : "s"} from Last.fm...`);
        n.classList.add("small");
        pendingNote.append(n);
      }
    };
    paint(answer.rows, answer.pending);
    if (answer.pending) {
      // More rows arrive as the neighbours get tagged, five at a time
      const unlisten = await listen("wrapped-similar", (event) => {
        if (ticket !== wrappedTicket || current !== by || scope !== mine || event.payload.key !== answer.key) {
          if (ticket !== wrappedTicket) unlisten();
          return;
        }
        paint(event.payload.rows, event.payload.pending);
        if (!event.payload.pending) unlisten();
      });
    }
    if (status && status.tagged < status.artists) {
      const note = wrappedNote(
        `${status.tagged.toLocaleString()} of the ${status.artists.toLocaleString()} artists you've played are tagged${status.filling ? " (tagging now)" : "; tag the rest in Wrapped's settings"}.`,
      );
      note.classList.add("small");
      body.append(note);
    }
  };
  for (const [by, label] of SIMILAR_BY) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.by = by;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      current = by;
      show();
    });
    pills.append(pill);
  }
  for (const [value, label] of SIMILAR_SCOPES) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.scope = value;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      scope = value;
      show();
    });
    scopes.append(pill);
  }
  await show();
}

async function wrappedAlbumExtras(holder, card, ticket) {
  holder.append(wrappedNote("Looking for similar albums..."));
  let x;
  try {
    x = await invoke("library_album_extras", { handle: card.handle });
  } catch (err) {
    if (ticket === wrappedTicket) holder.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
    return;
  }
  if (ticket !== wrappedTicket) return;
  holder.replaceChildren();
  const mainArtist = (card.artist || "").split(/ \/ |, /)[0];
  await wrappedSimilarBlock(holder, { artist: mainArtist, album: card.title }, x.similarArtists, ticket);
  if (ticket !== wrappedTicket) return;
  wrappedPicks(holder, "Similar albums", x.similar.map(albumItem), openAlbum);
  wrappedPicks(holder, "Recommended from this album", x.recommended.map(albumItem), openAlbum);
}

// (Roon's recommended and latest albums for an artist are its own albums, so
// they order the discography above instead of repeating it here)
async function wrappedArtistExtras(holder, picks, card, ticket) {
  holder.append(wrappedNote("Looking for similar artists..."));
  const { x, err } = await picks;
  if (ticket !== wrappedTicket) return;
  if (err) {
    holder.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
    return;
  }
  holder.replaceChildren();
  await wrappedSimilarBlock(holder, { artist: card.name }, x.similar, ticket);
}

// ----- The Wrapped radio: Roon Radio (PlaySwim) seeded with the artists
// that share an artist's sound by its tags (tags.rs), not Roon's own guess
// from one artist -----

const RADIO_BY = [
  ["blend", "Genre + Style"],
  ["genre", "Genre"],
  ["style", "Style"],
  ["scene", "Scene"],
  ["roon", "Roon's similar"],
];
const RADIO_COUNTS = [5, 10, 20, 30, 50];
const RADIO_PER_ARTIST = [1, 2, 3, 5];
// Remembered between pages and runs (a convenience, so storage may fail)
let radioPrefs = { by: "blend", scope: "library", count: 20, perArtist: 3, includeLive: false, libraryOnly: false, savePlaylist: false };
try {
  radioPrefs = { ...radioPrefs, ...JSON.parse(localStorage.getItem("wrapped-radio") || "{}") };
} catch {}
if (!RADIO_COUNTS.includes(radioPrefs.count)) radioPrefs.count = 20;
if (!RADIO_PER_ARTIST.includes(radioPrefs.perArtist)) radioPrefs.perArtist = 3;
function saveRadioPrefs() {
  try {
    localStorage.setItem("wrapped-radio", JSON.stringify(radioPrefs));
  } catch {}
}

// The button on artist and album pages: opens the radio page for them
function wrappedRadioBuilder(what, entry) {
  return wrappedIconButton(RADIO_ICON, `Wrapped radio from this ${what}`, () => {
    if (!entry.name) return wrappedToast("Roon didn't say who the artist is.");
    openWrappedPage({ page: "radio", ...entry });
  }, "wrapped-radio");
}

// Deep Dive's picks, each with an x, and a [+] after them: back to where
// you came from to pick another (the brain button there adds it)
function divePicks() {
  const box = document.createElement("section");
  box.className = "dive-picks";
  const head = document.createElement("div");
  head.className = "dive-picks-head";
  const title = document.createElement("h4");
  title.textContent = diveSeeds.length ? `Your picks (${diveSeeds.length} of ${DIVE_MAX})` : "Your picks";
  const pastBtn = document.createElement("button");
  pastBtn.className = "wrapped-button small dive-past";
  pastBtn.innerHTML = `<span>History</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
  const anyPast = divePast().length > 0;
  pastBtn.disabled = !anyPast;
  pastBtn.title = anyPast ? "What you've picked before, newest first" : "Nothing picked yet";
  pastBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (wrapped.querySelector(".dive-past-menu")) return closePlayMenu();
    divePastMenu(pastBtn);
  });
  // (a press on the button itself mustn't close its menu before the click)
  pastBtn.addEventListener("pointerdown", (event) => event.stopPropagation());
  // (the tiers Deep Dive uses, small, in the corner)
  head.append(title, pastBtn, tierStrip({ tier2: tier2Ready(), tier3: !!soundState?.ready }, "dive"));
  box.append(head);
  const row = document.createElement("div");
  row.className = "dive-pick-row";
  const kinds = { song: "Song", album: "Album", artist: "Artist" };
  diveSeeds.forEach((seed, i) => {
    const pick = document.createElement("div");
    pick.className = "dive-pick";
    const art = wrappedArt(seed.imageKey, 96, seed.title, seed.kind === "artist");
    art.classList.add("small");
    const text = document.createElement("div");
    text.className = "dive-pick-text";
    const name = document.createElement("span");
    name.className = "dive-pick-title";
    name.textContent = seed.title;
    const sub = document.createElement("span");
    sub.className = "dive-pick-sub";
    sub.textContent = [kinds[seed.kind], seed.kind === "artist" ? null : seed.artist].filter(Boolean).join(" · ");
    text.append(name, sub);
    const remove = document.createElement("button");
    remove.className = "discover-ask-x";
    remove.innerHTML = CLOSE_ICON;
    remove.setAttribute("aria-label", `Take ${seed.title} out`);
    remove.addEventListener("click", () => {
      diveSeeds.splice(i, 1);
      renderWrapped();
    });
    pick.append(art, text, remove);
    row.append(pick);
  });
  if (diveSeeds.length < DIVE_MAX) {
    const add = document.createElement("button");
    add.className = "dive-add";
    add.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
    add.title = "Pick another: back to where you were, then its brain button";
    add.setAttribute("aria-label", "Pick another");
    // (nothing picked yet: the bar's search, to find the first; after a
    // pick, back to where it came from)
    add.addEventListener("click", () => {
      const before = wrappedStack.at(-2);
      if (diveSeeds.length && before && before.page !== "deepdive") wrappedBackPage();
      else wrappedBarInput.focus();
    });
    row.append(add);
  }
  box.append(row);
  if (!diveSeeds.length) {
    box.append(wrappedNote(`Pick up to ${DIVE_MAX} songs, albums or artists with the brain button next to them, or just describe the playlist below.`, "wrapped-note small"));
  }
  return box;
}

// Songs from: New to you / Your library / Both, for both buttons
function diveFromSwitch() {
  const from = document.createElement("div");
  from.className = "dive-from";
  const fromLabel = document.createElement("span");
  fromLabel.className = "dive-from-label";
  fromLabel.textContent = "Songs from";
  const fromTabs = document.createElement("div");
  fromTabs.className = "wrapped-tabs small";
  from.append(fromLabel, fromTabs);
  const chips = [];
  diveSourcePaint = () => chips.forEach((c) => c.classList.toggle("selected", c.dataset.source === diveSource));
  for (const [value, text] of [["new", "New to you"], ["library", "Your library"], ["both", "Both"]]) {
    const chip = document.createElement("button");
    chip.className = `wrapped-tab${diveSource === value ? " selected" : ""}`;
    chip.dataset.source = value;
    chip.textContent = text;
    chip.addEventListener("click", () => {
      diveSource = value;
      try {
        localStorage.setItem("wrapped-dive-source", value);
      } catch {}
      chips.forEach((c) => c.classList.toggle("selected", c === chip));
      if (diveChat?.plan) {
        diveChat.plan.source = value;
        diveChatRedraw();
      }
    });
    chips.push(chip);
    fromTabs.append(chip);
  }
  return from;
}

// What the playlist should be, in your own words. With nothing written the
// first button is Smart Radio (from the picks alone); with words it's Make
// the playlist, which reads them once and makes it, nothing asked; Deeper Dive starts a talk with
// tier 2 (diveChatPanel): one to four questions, as many as it needs, yours
// answered too; once it's settled, the talk goes away and it's made
let diveSlot = null; // where the talk shows, under the words
let diveGo = null; // the two buttons (hidden while talking)
let diveWords = null; // the words' box (while talking: gone when empty, locked otherwise)
function diveAsk() {
  const box = document.createElement("section");
  box.className = "dive-ask";
  const input = document.createElement("textarea");
  input.className = "wrapped-search dive-input";
  input.rows = 3;
  input.maxLength = 500;
  input.placeholder = diveSeeds.length ? "Optional: say what it should be, e.g. the guitars of these, but heavier and from the 90s" : "Say what it should be, e.g. the heaviest songs in my library";
  input.setAttribute("aria-label", "What should it be?");
  input.value = diveText;
  const buttons = document.createElement("div");
  buttons.className = "dive-ask-buttons";
  const go = document.createElement("button");
  go.className = "wrapped-play dive-go";
  const deeper = document.createElement("button");
  deeper.className = "wrapped-button dive-deeper";
  deeper.innerHTML = `${diveIcon()}<span>Deeper Dive</span>`;
  // Breakdown (Settings can turn it off): what the picks are about, in
  // words, before anything is asked
  const breakdown = wrappedSettings?.diveBreakdown !== false ? document.createElement("button") : null;
  if (breakdown) {
    breakdown.className = "wrapped-button dive-deeper dive-breakdown";
    breakdown.innerHTML = `${BREAKDOWN_ICON}<span>Breakdown</span>`;
    breakdown.addEventListener("click", () => diveBreak());
  }
  // (nothing written but something picked: Smart Radio, songs as close to
  // the picks as can be; once there are words: Make the playlist from them)
  const smart = () => !diveText.trim() && diveSeeds.length > 0;
  let shown = null;
  const paint = () => {
    const none = !diveText.trim() && !diveSeeds.length;
    const now = smart() ? "smart" : "make";
    if (now !== shown) {
      shown = now;
      go.innerHTML = now === "smart" ? `${RADIO_ICON}<span>Smart Radio</span>` : `${diveIcon()}<span>Make the playlist</span>`;
    }
    go.disabled = deeper.disabled = none;
    go.title = none ? "Pick something, or say what the playlist should be" : now === "smart" ? "Songs that sound as close to your picks as can be, nothing asked" : "Made straight from what you wrote, nothing asked";
    deeper.title = none ? go.title : "A few questions first (up to four, only what it needs), then it's made";
    if (breakdown) {
      breakdown.disabled = !diveSeeds.length;
      breakdown.title = diveSeeds.length
        ? diveSeeds.length > 1
          ? "What your picks share beyond their genre, put into words first. Then it asks what you want from it."
          : "What your pick is about and what sets it apart, put into words first. Then it asks what you want from it."
        : "Pick a song, an album or an artist to break down";
    }
  };
  input.addEventListener("input", () => {
    diveText = input.value;
    paint();
  });
  paint();
  const start = (mode) => {
    diveChat = { turns: [], plan: null, waiting: false, error: "", draft: "", mode };
    diveTalk();
  };
  go.addEventListener("click", () => (smart() ? diveBuild("Making your Smart Radio...", { smart: true }) : start("make")));
  deeper.addEventListener("click", () => start("deeper"));
  // (the other button keeps one width, Smart Radio or Make the playlist,
  // so nothing moves as you type)
  buttons.append(...(breakdown ? [breakdown] : []), go, deeper);
  const foot = document.createElement("div");
  foot.className = "dive-ask-foot";
  foot.append(diveFromSwitch(), buttons);
  const slot = document.createElement("div");
  slot.className = "dive-chat-slot";
  diveSlot = slot;
  diveGo = buttons;
  diveWords = input;
  box.append(input, foot, slot);
  diveChatRedraw();
  return box;
}

// The picks as dive.rs takes them
function divePicksPayload() {
  return diveSeeds.map((s) => ({
    kind: s.kind,
    handle: s.handle,
    title: s.title,
    artist: s.artist || "",
    album: s.album || "",
    albumHandle: s.albumHandle || null,
    artistHandle: (s.kind === "artist" ? s.handle : s.radio?.handle) || null,
    imageKey: s.imageKey || null,
  }));
}

// The talk before building: { turns: [{ from: "listener" | "dive" |
// "note", text }], plan (what tier 2 last said is settled), waiting, error,
// draft, asking (its question waits for you: the bubble flashes), follows
// (the Deep Dive it's about, when taken up again: its build time) }
let diveChat = null;
// The turns tier 2 reads (the page's own notes left out)
// (a Breakdown goes with its marked points flagged: see diveMarkedText)
const diveHistory = (chat) => chat.turns.filter((t) => t.from !== "note").map((t) => (t.from === "breakdown" ? { from: t.from, text: diveMarkedText(t) } : t));

// A Breakdown's points can be marked as the ones that matter most to you
// (turn.marked: which paragraphs). Tier 2 reads a marked paragraph with
// DIVE_MARK in front of it, and that's how it's kept with the Deep Dive
// too; diveUnmark reads the marks back out of a kept one.
const DIVE_MARK = "[!] ";
const diveParas = (text) =>
  String(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
function diveMarkedText(turn) {
  diveUnmark(turn);
  return diveParas(turn.text)
    .map((p, i) => (turn.marked.includes(i) ? DIVE_MARK + p : p))
    .join("\n\n");
}
function diveUnmark(turn) {
  if (turn.marked) return;
  const paras = diveParas(turn.text);
  turn.marked = paras.flatMap((p, i) => (p.startsWith(DIVE_MARK) ? [i] : []));
  turn.text = paras.map((p) => (p.startsWith(DIVE_MARK) ? p.slice(DIVE_MARK.length) : p)).join("\n\n");
}

// A Deep Dive at work (tier 2 thinking, or the playlist being made): Roon's
// own page changes don't close Wrapped meanwhile
let diveBuilding = false;
function diveHolding() {
  return diveBuilding || !!diveChat?.waiting;
}

// What the builder is on while a Deep Dive is made. It covers the Deep
// Dive page only: on any other page of Wrapped the page is left alone and
// the same words show at the bottom right, where a scan says how far it is
let diveSaying = null;
let diveSaid = false;
function diveSay(text) {
  diveSaying = text || null;
  if (diveSaying) diveSaid = true;
  diveSayShow();
  if (!diveSaying) diveSaid = false;
}
function diveSayShow() {
  // (nothing's been made yet: nothing to show or take away)
  if (!diveSaid) return;
  const entry = wrappedStack.at(-1);
  const here = !!diveSaying && entry?.page === "deepdive" && deepDiveTab === "dive";
  let cover = wrapped.querySelector(".dive-busy");
  if (!here) cover?.remove();
  else {
    if (!cover) {
      cover = document.createElement("div");
      cover.className = "wrapped-busy dive-busy";
      cover.innerHTML = '<div class="wrapped-spinner"></div><div class="wrapped-busy-text"></div>';
      wrapped.append(cover);
    }
    cover.querySelector(".wrapped-busy-text").textContent = diveSaying;
  }
  scanSay("dive", diveSaying && !here ? `Deep Dive: ${diveSaying}` : "");
}

// Deep Dive back in front when it needs you or is done: its page, Wrapped
// opened on it from anywhere else (`render`: drawn again when it's already
// showing); the taskbar button flashes when the window is minimized or
// behind another
function diveToFront(render = false) {
  const showing = !wrapped.hidden && wrappedStack.at(-1)?.page === "deepdive";
  if (!showing || deepDiveTab !== "dive" || render) {
    deepDiveTab = "dive";
    if (showing) renderWrapped();
    else openWrappedPage({ page: "deepdive" });
  }
  if (document.hidden || !document.hasFocus()) invoke("wrapper_attention").catch(() => {});
}
const DIVE_SOURCES = { library: "from your library", new: "new to you", both: "your library and new to you" };

function diveChatRedraw() {
  if (diveGo) diveGo.hidden = !!diveChat;
  // (once a talk has started, what was written stands until Start over or
  // the playlist is made; with nothing written the box isn't shown at all)
  if (diveWords) {
    diveWords.hidden = !!diveChat && !diveText.trim();
    diveWords.readOnly = !!diveChat;
    diveWords.classList.toggle("locked", !!diveChat);
  }
  if (!diveSlot?.isConnected && diveSlot?.parentNode == null) return;
  diveSlot.replaceChildren(...(diveChat ? [diveChatPanel()] : []));
}

// Tier 2's next turn (its opening question when nothing's been said)
async function diveTalk() {
  const chat = diveChat;
  if (!chat) return;
  chat.waiting = true;
  chat.error = "";
  chat.asking = false;
  diveChatRedraw();
  try {
    const reply = await invoke("wrapped_dive_chat", { picks: divePicksPayload(), text: diveText, source: diveSource, history: diveHistory(chat), follows: chat.follows ?? null, mode: chat.mode || "deeper" });
    if (diveChat !== chat) return;
    chat.waiting = false;
    chat.plan = { summary: reply.summary, source: diveSource, count: reply.count, perArtist: reply.perArtist, sound: reply.sound || "", measures: !!reply.measures };
    if (reply.say) chat.turns.push({ from: "dive", text: reply.say });
    // (a talk that asked: what it settled is shown first, to check or
    // change, unless Settings turns that off; "Make the playlist" from
    // your words alone makes it at once, as it says)
    if (reply.done && (chat.mode === "make" || wrappedSettings?.diveSettled === false)) return diveBuild(reply.say);
    chat.settled = !!reply.done;
    chat.asking = !reply.done;
  } catch (err) {
    if (diveChat !== chat) return;
    chat.waiting = false;
    chat.error = String(err);
  }
  diveChatRedraw();
  diveToFront();
}

// Breakdown: before anything is asked, tier 2 says what the pick is about
// (or what several share beyond their genre), from what's written about
// them and, with tier 3, from listening to them (dive.rs). It's the talk's
// first message; the talk's first question then builds on it.
const BREAKDOWN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h10"/><path d="M4 12h7"/><path d="M4 18h5"/><circle cx="16.5" cy="14.5" r="3.5"/><path d="m19 17 2.5 2.5"/></svg>';
async function diveBreak() {
  let chat = diveChat;
  if (!chat?.breaking) chat = diveChat = { turns: [], plan: null, waiting: false, error: "", draft: "", mode: "deeper", breaking: true };
  chat.waiting = true;
  chat.error = "";
  chat.progress = "";
  diveChatRedraw();
  const unlisten = await listen("wrapped-dive-breakdown", (event) => {
    if (diveChat !== chat) return;
    chat.progress = event.payload.text || "";
    diveChatRedraw();
  });
  try {
    const made = await invoke("wrapped_dive_breakdown", { picks: divePicksPayload(), text: diveText });
    if (diveChat !== chat) return;
    chat.breaking = false;
    chat.progress = "";
    chat.turns.push({ from: "breakdown", text: made.text });
    chat.turns.push({
      from: "note",
      text: made.heard
        ? "Written from what's written about your picks and from what tier 3 heard in them."
        : "Written from what's written about your picks: nothing was listened to. With tier 3 set up (Settings), your picks are heard first.",
    });
  } catch (err) {
    if (diveChat !== chat) return;
    chat.waiting = false;
    chat.progress = "";
    chat.error = String(err);
    diveChatRedraw();
    diveToFront();
    return;
  } finally {
    unlisten();
  }
  // (its question waits until you've marked what matters most, or said
  // that all of it does, with Continue)
  chat.waiting = false;
  chat.marking = true;
  diveChatRedraw();
  diveToFront();
}

// A Breakdown in the talk: its paragraphs, each point's claim in bold (the
// words between ** and **), "In short" set apart, and Copy under it
const MARK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9l-5.4 2.9 1.1-6.1-4.5-4.3 6.1-.8z"/></svg>';
function diveBreakdownRow(turn) {
  diveUnmark(turn);
  const text = turn.text;
  const row = document.createElement("div");
  row.className = "dive-msg from-dive breakdown";
  row.insertAdjacentHTML("beforeend", diveIcon());
  const bubble = document.createElement("div");
  bubble.className = "dive-msg-text dive-breakdown";
  for (const [at, words] of diveParas(text).entries()) {
    const point = document.createElement("div");
    point.className = "dive-point";
    const p = document.createElement("p");
    const short = /^in short:/i.test(words.replace(/\*/g, ""));
    if (short) {
      p.className = "short";
      point.append(document.createElement("span"));
    } else {
      // (the button beside a point: this one matters most to me)
      const mark = document.createElement("button");
      mark.className = "dive-mark";
      mark.innerHTML = MARK_ICON;
      const paint = () => {
        const on = turn.marked.includes(at);
        point.classList.toggle("marked", on);
        mark.setAttribute("aria-pressed", String(on));
        mark.title = on ? "Marked as mattering most to you. Click to unmark." : "Mark this as mattering most to you";
      };
      mark.addEventListener("click", () => {
        turn.marked = turn.marked.includes(at) ? turn.marked.filter((i) => i !== at) : [...turn.marked, at];
        paint();
      });
      paint();
      point.append(mark);
    }
    point.append(p);
    words.split(/\*\*(.+?)\*\*/s).forEach((piece, i) => {
      if (!piece) return;
      if (i % 2) {
        const strong = document.createElement("strong");
        strong.textContent = piece;
        p.append(strong);
      } else p.append(piece);
    });
    bubble.append(point);
  }
  const copy = document.createElement("button");
  copy.className = "dive-chat-over dive-breakdown-copy";
  copy.textContent = "Copy";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(String(text).replace(/\*\*/g, ""));
      wrappedToast("Breakdown copied.");
    } catch {
      wrappedToast("Couldn't copy it.");
    }
  });
  bubble.append(copy);
  row.append(bubble);
  return row;
}

function diveChatPanel() {
  const chat = diveChat;
  const panel = document.createElement("section");
  panel.className = "dive-chat";
  const log = document.createElement("div");
  log.className = "dive-chat-log";
  const broken = chat.turns.some((t) => t.from === "breakdown");
  if (broken) log.classList.add("has-breakdown");
  const message = (from, text, asking = false, turn = null) => {
    if (from === "note") return log.append(wrappedNote(text, "wrapped-note small dive-note"));
    if (from === "breakdown") return log.append(diveBreakdownRow(turn));
    const row = document.createElement("div");
    row.className = `dive-msg from-${from}${asking ? " asking" : ""}`;
    if (from === "dive") row.insertAdjacentHTML("beforeend", diveIcon());
    const bubble = document.createElement("div");
    bubble.className = "dive-msg-text";
    if (text == null) bubble.innerHTML = '<span class="dive-typing"><i></i><i></i><i></i></span>';
    else bubble.textContent = text;
    row.append(bubble);
    log.append(row);
  };
  // (its question waiting for an answer flashes until you start on one)
  chat.turns.forEach((t, i) => message(t.from, t.text, chat.asking && !chat.waiting && i === chat.turns.length - 1 && t.from === "dive", t));
  if (chat.marking && !chat.waiting) log.append(wrappedNote("Mark the points that matter most to you with the star beside them, then press Continue. With none marked, all of it counts the same.", "wrapped-note small dive-note"));
  if (chat.waiting) message("dive", null);
  if (chat.waiting && chat.progress) log.append(wrappedNote(chat.progress, "wrapped-note small dive-note"));
  panel.append(log);
  if (chat.error) panel.append(wrappedNote(chat.error, "wrapped-note error small"));
  if (chat.plan) {
    const p = chat.plan;
    panel.append(wrappedNote(`So far: ${DIVE_SOURCES[p.source] || DIVE_SOURCES.both} · ${p.count} songs · ${p.perArtist} per artist`, "wrapped-note small dive-chat-plan"));
  }
  // What the talk settled, in the words the playlist is made from: yours
  // to check and change before it's made (a build takes minutes, and goes
  // by nothing else)
  if (chat.settled && chat.plan && !chat.waiting) {
    const box = document.createElement("div");
    box.className = "dive-settled";
    const title = document.createElement("div");
    title.className = "dive-settled-title";
    title.textContent = "What it will go by";
    const words = document.createElement("textarea");
    words.className = "wrapped-search dive-settled-text";
    words.rows = 6;
    words.maxLength = 1500;
    words.value = chat.plan.summary || "";
    words.setAttribute("aria-label", "What the playlist will be made from");
    words.addEventListener("input", () => {
      chat.plan.summary = words.value;
    });
    box.append(title, words, wrappedNote("The playlist is made from this. Change anything it got wrong here, or say more below. Then make it.", "wrapped-note small"));
    panel.append(box);
  }
  if (chat.mode === "make") {
    const actions = document.createElement("div");
    actions.className = "dive-chat-actions";
    if (chat.error) {
      const again = document.createElement("button");
      again.className = "wrapped-button";
      again.textContent = "Try again";
      again.addEventListener("click", () => diveTalk());
      actions.append(again);
    }
    const over = document.createElement("button");
    over.className = "dive-chat-over";
    over.textContent = chat.waiting ? "Cancel" : "Start over";
    over.addEventListener("click", () => {
      diveChat = null;
      diveSource = diveSourceKept();
      diveSourcePaint();
      diveChatRedraw();
    });
    actions.append(over);
    panel.append(actions);
    return panel;
  }
  const row = document.createElement("div");
  row.className = "dive-chat-row";
  const input = document.createElement("textarea");
  input.className = "wrapped-search dive-chat-input";
  input.rows = 2;
  input.maxLength = 600;
  input.placeholder = chat.marking ? "Optional: say already what you want from it..." : chat.settled ? "Say more, or make it..." : "Answer, ask what it means, or say more...";
  input.value = chat.draft || "";
  input.disabled = chat.waiting;
  const stopAsking = () => {
    if (!chat.asking) return;
    chat.asking = false;
    log.querySelector(".dive-msg.asking")?.classList.remove("asking");
  };
  input.addEventListener("input", () => {
    chat.draft = input.value;
    stopAsking();
  });
  input.addEventListener("pointerdown", stopAsking);
  const send = document.createElement("button");
  send.className = "wrapped-button";
  send.textContent = chat.error && !chat.draft ? "Try again" : chat.marking ? "Continue" : "Send";
  send.disabled = chat.waiting;
  const sendNow = () => {
    const text = input.value.trim();
    if (chat.waiting) return;
    // (a Breakdown that didn't come: Try again asks for it again)
    if (chat.breaking) return diveBreak();
    if (text) chat.turns.push({ from: "listener", text });
    else if (!chat.error && !chat.marking) return input.focus();
    chat.marking = false;
    chat.settled = false;
    chat.draft = "";
    diveTalk();
  };
  send.addEventListener("click", sendNow);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendNow();
    }
  });
  row.append(input, send);
  const actions = document.createElement("div");
  actions.className = "dive-chat-actions";
  const make = document.createElement("button");
  make.className = "wrapped-play dive-go small";
  make.innerHTML = `${diveIcon()}<span>${chat.settled ? "Make it" : "Make it now"}</span>`;
  make.title = chat.settled ? "Make the playlist from what's settled above" : "Skip the rest of the questions and make it with what's settled";
  make.disabled = chat.waiting;
  make.addEventListener("click", () => diveBuild());
  const over = document.createElement("button");
  over.className = "dive-chat-over";
  over.textContent = "Start over";
  over.addEventListener("click", () => {
    diveChat = null;
    diveSource = diveSourceKept();
    diveSourcePaint();
    diveChatRedraw();
  });
  actions.append(make, over);
  panel.append(row, actions);
  requestAnimationFrame(() => {
    // (a Breakdown is read from its top, until you've answered)
    log.scrollTop = broken && (chat.marking || chat.breaking) ? 0 : log.scrollHeight;
    if (!chat.waiting && panel.isConnected) input.focus({ preventScroll: true });
  });
  return panel;
}

// Makes the Deep Dive from what the talk settled, with the builder's
// progress over the page; the talk comes back if it fails
async function diveBuild(said, opts = {}) {
  const chat = opts.smart ? null : diveChat;
  const plan = opts.smart ? { summary: "", count: 30, perArtist: 1, smart: true, source: diveSource } : { ...(chat?.plan || { summary: "", count: 30, perArtist: 1 }), source: diveSource };
  const history = chat ? diveHistory(chat) : [];
  const follows = chat?.follows ?? null;
  diveChat = null;
  diveChatRedraw();
  diveBuilding = true;
  diveSay(said || "Making your Deep Dive...");
  const unlisten = await listen("wrapped-dive", (event) => {
    if (event.payload.text) diveSay(event.payload.text);
  });
  try {
    const status = await invoke("wrapped_dive_build", { picks: divePicksPayload(), text: opts.smart ? "" : diveText, plan, history, follows });
    diveLists = status.dives;
    renderDivePiece();
    const made = status.dives[0];
    // (the new one opens on its songs)
    if (made) diveOpen.add(made.builtAt);
    wrappedToast(`Made ${made?.name || (opts.smart ? "your Smart Radio" : "your Deep Dive")}.${made?.short ? ` ${made.short}` : ""}`);
  } catch (err) {
    wrappedToast(String(err));
    if (chat) {
      chat.error = `It didn't get made: ${err}`;
      diveChat = chat;
    }
  } finally {
    diveBuilding = false;
    unlisten();
    diveSay(null);
    // (back on Deep Dive, wherever you went meanwhile)
    diveToFront(true);
  }
}

// How the talk about a Deep Dive made earlier opens: with the thumbs you
// gave its songs (and the ones you swapped out), when there are any
function diveTakeUpOpening(d) {
  const hits = d.songs.filter((s) => s.liked === true).length;
  const misses = d.songs.filter((s) => s.liked === false).length + (d.misses?.length || 0);
  if (hits + misses) {
    const of = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    return `You marked ${of(hits, "hit", "hits")} and ${of(misses, "miss", "misses")} on it, and the next one goes by those. Anything to add: what the hits got right, what the misses got wrong, or what the next one should do differently?`;
  }
  const thumbs = wrappedSettings?.diveThumbs !== false ? " You can also mark them first, with the thumbs on its songs." : "";
  return `How did it turn out? Tell me which songs hit the mark and which missed, and I'll dig deeper from there.${thumbs}`;
}

// The thumbs on a Deep Dive's songs (Discover's, drawn the same)
const THUMB_UP_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>';
const THUMB_DOWN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>';

// A made Deep Dive's song: a thumb up, a thumb down and Swap. The thumbs
// are what the next try goes by ("Talk it over"): its hits are heard as
// what you want, its misses as what to stay away from. Swap takes the
// song off the playlist now and puts the next best spare at its end.
function diveSongTools(d, s, li) {
  const tools = document.createElement("span");
  tools.className = "dive-song-tools";
  const buttons = {};
  const paint = () => {
    buttons.up.classList.toggle("on", s.liked === true);
    buttons.down.classList.toggle("on", s.liked === false);
    li.classList.toggle("miss", s.liked === false);
  };
  diveSongPaints.set(`${d.builtAt}|${s.artist}|${s.title}`, (liked) => {
    s.liked = liked;
    paint();
  });
  for (const [name, liked, icon, label] of [
    ["up", true, THUMB_UP_ICON, "A hit: more like this next time"],
    ["down", false, THUMB_DOWN_ICON, "A miss: less like this next time"],
  ]) {
    const b = document.createElement("button");
    b.className = `dive-thumb ${name}`;
    b.innerHTML = icon;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      // (the same thumb again takes it back)
      const next = s.liked === liked ? null : liked;
      try {
        diveLists = (await invoke("wrapped_dive_rate", { builtAt: d.builtAt, artist: s.artist, title: s.title, liked: next })).dives;
        s.liked = next;
        paint();
        // (the player's thumbs, when it's the song playing)
        renderRating();
      } catch (err) {
        wrappedToast(String(err));
      }
    });
    buttons[name] = b;
    tools.append(b);
  }
  const spares = d.spares?.length || 0;
  const swap = document.createElement("button");
  swap.className = "dive-swap";
  swap.textContent = "Swap";
  swap.disabled = !spares || !d.playlist;
  swap.title = !d.playlist ? "Its playlist isn't in Roon any more" : spares ? `Take it off the playlist and put the next best song at its end (${spares} to spare)` : "No spare songs left for this one";
  swap.addEventListener("click", async (e) => {
    e.stopPropagation();
    swap.disabled = true;
    swap.textContent = "Swapping...";
    try {
      const status = await invoke("wrapped_dive_swap", { builtAt: d.builtAt, artist: s.artist, title: s.title });
      diveLists = status.dives;
      const now = status.dives.find((x) => x.builtAt === d.builtAt);
      const came = now?.songs.at(-1);
      wrappedToast(came ? `Swapped for ${came.artist} - ${came.title}.` : "Swapped.");
      renderWrapped();
    } catch (err) {
      wrappedToast(String(err));
      swap.disabled = false;
      swap.textContent = "Swap";
    }
  });
  tools.append(swap);
  paint();
  return tools;
}

// "Talk it over": a Deep Dive made earlier taken up again: its picks, its
// words and its talk back, and tier 2 asks how it turned out; what you say
// of its songs (the ones that hit the mark, the misses) leads the next one
function diveTakeUp(d) {
  diveSeeds = (d.pickList || []).map((p) => ({
    kind: p.kind,
    handle: p.handle,
    title: p.title,
    artist: p.artist,
    album: p.album,
    albumHandle: p.albumHandle,
    imageKey: p.imageKey,
    radio: p.kind === "artist" ? { name: p.title, handle: p.handle } : p.kind === "album" ? { name: p.artist, handle: p.artistHandle, album: p.title, albumHandle: p.handle } : undefined,
  }));
  diveText = d.request || "";
  const p = d.plan;
  // (its own source, for carrying it on: not remembered as yours. Taking up a Deep Dive made with "Both"
  // used to set the choice back to Both for every one after it; "Start over" brings yours back)
  if (["new", "library", "both"].includes(p?.source)) diveSource = p.source;
  diveChat = {
    turns: [
      ...(d.talk || []),
      { from: "note", text: `Made: ${d.name} · ${d.songs.length} songs` },
      { from: "dive", text: diveTakeUpOpening(d) },
    ],
    plan: p ? { summary: p.summary || "", source: diveSource, count: p.count || 30, perArtist: p.perArtist || 1, sound: p.sound || "", measures: !!p.measures } : null,
    waiting: false,
    error: "",
    draft: "",
    asking: true,
    follows: d.builtAt,
    mode: "deeper",
  };
  deepDiveTab = "dive";
  renderWrapped();
  requestAnimationFrame(() => wrappedBody.querySelector(".dive-chat")?.scrollIntoView({ block: "center", behavior: "smooth" }));
}

// Sound check, tier 3's test on Deep Dive's page: with a song and an
// album picked, the album's songs ranked by how close they sound to the
// song, from their previews (sound.rs). Nothing is made or played. Kept
// while you move around, until the picks change: { key (the picks), running,
// done, total, result, error }
let soundCheck = null;
let soundCheckLabel = null;

function soundCheckBox() {
  if (!soundState?.ready) return null;
  const key = JSON.stringify(diveSeeds.map((s) => [s.kind, s.title, s.artist || ""]));
  if (soundCheck && soundCheck.key !== key && !soundCheck.running) soundCheck = null;
  const songs = diveSeeds.filter((s) => s.kind === "song");
  const albums = diveSeeds.filter((s) => s.kind === "album");
  if (!soundCheck && (!songs.length || !albums.length)) return null;
  const box = document.createElement("section");
  box.className = "sound-check";
  const head = document.createElement("div");
  head.className = "sound-check-head";
  const title = document.createElement("h4");
  title.textContent = "Sound check";
  const run = document.createElement("button");
  run.className = "wrapped-button small";
  run.textContent = soundCheck?.running ? "Listening..." : soundCheck?.result || soundCheck?.error ? "Run again" : "Run";
  run.disabled = !!soundCheck?.running || !songs.length || !albums.length;
  run.addEventListener("click", () => runSoundCheck(key));
  head.append(title, run);
  if (soundCheck && !soundCheck.running && (soundCheck.result || soundCheck.error)) {
    const close = document.createElement("button");
    close.className = "discover-ask-x";
    close.innerHTML = CLOSE_ICON;
    close.setAttribute("aria-label", "Close the Sound check");
    close.addEventListener("click", () => {
      soundCheck = { key, closed: true };
      soundCheckRedraw();
    });
    head.append(close);
  }
  box.append(head);
  const quoted = (list, many) => (list.length === 1 ? `"${list[0].title}"` : many);
  if (!soundCheck || soundCheck.closed) {
    box.append(
      wrappedNote(
        `Tier 3's test: the songs of ${quoted(albums, "the picked albums")} ranked by how close they sound to ${quoted(songs, "the picked songs")}, from your own files where Roon has them, else their 30-second previews. Nothing is made or played.`,
        "wrapped-note small",
      ),
    );
    return box;
  }
  if (soundCheck.running) {
    soundCheckLabel = wrappedNote("", "wrapped-note small sound-check-progress");
    box.append(soundCheckLabel);
    paintSoundCheck();
  }
  if (soundCheck.error) box.append(wrappedNote(soundCheck.error, "wrapped-note small error"));
  const r = soundCheck.result;
  if (r) {
    const rows = document.createElement("ul");
    rows.className = "sound-check-rows";
    const row = (song, rank, top) => {
      const li = document.createElement("li");
      li.className = `sound-check-row${song.heard ? "" : " missing"}${top ? " top" : ""}`;
      const place = document.createElement("span");
      place.className = "sound-check-rank";
      place.textContent = rank;
      const name = document.createElement("span");
      name.className = "sound-check-title";
      name.textContent = song.title;
      name.title = `${song.artist} - ${song.title}${song.file ? " (your file, all of it)" : song.from ? ` (${song.from}'s preview)` : ""}`;
      const bar = document.createElement("span");
      bar.className = "sound-check-bar";
      const value = document.createElement("span");
      value.className = "sound-check-value";
      if (song.closeness != null) {
        // (0.6 and under shows empty: alike songs sit around 0.85 to 0.95)
        const fill = document.createElement("i");
        fill.style.width = `${Math.max(0, Math.min(1, (song.closeness - 0.6) / 0.4)) * 100}%`;
        bar.append(fill);
        value.textContent = song.closeness.toFixed(3);
      }
      const styles = document.createElement("span");
      styles.className = "sound-check-styles";
      styles.textContent = song.heard ? song.styles.join(", ") : "No file or preview found";
      // What was heard: your file (all of the song) or its preview
      const source = document.createElement("span");
      source.className = `sound-check-source${song.file ? " file" : ""}`;
      source.textContent = song.file ? "your file" : song.heard ? "preview" : "";
      li.append(place, name, bar, value, styles, source);
      return li;
    };
    const group = (heading, list, extra = "") => {
      const g = document.createElement("div");
      g.className = `sound-check-group${extra}`;
      const h = document.createElement("h5");
      h.textContent = heading;
      g.append(h, list.children.length ? list : wrappedNote("Roon didn't list its songs.", "wrapped-note small"));
      box.append(g);
    };
    const picked = document.createElement("ul");
    picked.className = "sound-check-rows";
    for (const s of r.picks) picked.append(row({ ...s, closeness: null }, "", false));
    group(r.picks.length === 1 ? "Your song, as it sounds" : "Your songs, as they sound", picked, " picks");
    for (const a of r.albums) {
      const list = rows.cloneNode(false);
      a.songs.forEach((s, i) => list.append(row(s, s.heard ? `${i + 1}` : "-", i === 0 && s.heard)));
      group(`${a.title} by ${a.artist}, closest first`, list);
    }
    const n = r.heardNow;
    const heard = [...r.picks, ...r.albums.flatMap((a) => a.songs)].filter((s) => s.heard).length;
    const files = r.files ? ` · ${r.files} of the ${heard} from your own files` : "";
    box.append(
      wrappedNote(
        `${n ? `${n} song${n === 1 ? "" : "s"} heard just now` : "Nothing new heard"} · ${Math.round(r.seconds)} s${files}. Closeness is the artist model's: 1 is alike, around 0.3 nothing alike.`,
        "wrapped-note small",
      ),
    );
  }
  return box;
}

function paintSoundCheck() {
  if (!soundCheck?.running || !soundCheckLabel?.isConnected) return;
  const { done, total } = soundCheck;
  soundCheckLabel.textContent = total ? `Listening: ${done} of ${total} song${total === 1 ? "" : "s"}...` : "Finding your files and the previews...";
}

// The Sound check drawn again where it is (when Deep Dive is showing)
function soundCheckRedraw() {
  const old = wrappedBody.querySelector(".sound-check");
  if (wrapped.hidden || wrappedStack.at(-1)?.page !== "deepdive" || deepDiveTab !== "dive") return;
  const fresh = soundCheckBox();
  if (old && fresh) old.replaceWith(fresh);
  else if (old) old.remove();
  else if (fresh) wrappedBody.querySelector(".dive-picks")?.after(fresh);
}

async function runSoundCheck(key) {
  if (soundCheck?.running) return;
  const mine = { key, running: true, done: 0, total: 0, result: null, error: "" };
  soundCheck = mine;
  soundCheckRedraw();
  const unlisten = await listen("sound-check", (event) => {
    if (soundCheck !== mine) return;
    mine.done = event.payload.done;
    mine.total = event.payload.total;
    paintSoundCheck();
  });
  try {
    mine.result = await invoke("sound_check", { picks: divePicksPayload() });
  } catch (err) {
    mine.error = String(err);
  } finally {
    mine.running = false;
    unlisten();
    if (soundCheck === mine) soundCheckRedraw();
  }
}

// The Deep Dives made so far (newest first): Play, the songs and why
const diveOpen = new Set();
function diveMade() {
  const box = document.createElement("section");
  box.className = "dive-made";
  const ticket = wrappedTicket;
  invoke("wrapped_dive_status")
    .then((status) => {
      diveLists = status.dives;
      if (ticket !== wrappedTicket || !status.dives.length) return;
      const head = document.createElement("h4");
      head.textContent = "Made so far";
      box.append(head);
      for (const d of status.dives) {
        const card = document.createElement("div");
        card.className = `dive-made-card${diveOpen.has(d.builtAt) ? " open" : ""}`;
        const top = document.createElement("div");
        top.className = "dive-made-top";
        const cover = wrappedArt(d.playlist?.imageKey, 96, d.name);
        cover.classList.add("small", "dive-made-art");
        top.append(cover);
        const text = document.createElement("div");
        text.className = "dive-made-text";
        const name = document.createElement("span");
        name.className = "dive-made-name";
        name.textContent = d.name;
        const sub = document.createElement("span");
        sub.className = "dive-made-sub";
        const date = new Date(d.builtAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
        // (what it was made from; the words, often long, under the mouse)
        const from = d.picks?.length ? `from ${d.picks.join(", ")}` : d.request ? `"${d.request}"` : null;
        // (fewer than asked for: said so, with why under the mouse)
        const songs = d.asked && d.songs.length < d.asked ? `${d.songs.length} of ${d.asked} songs` : `${d.songs.length} songs`;
        sub.textContent = [d.plan?.smart ? "Smart Radio" : null, songs, date, from].filter(Boolean).join(" · ");
        sub.title = [d.short, d.request].filter(Boolean).join("\n");
        text.append(name, sub);
        top.append(text);
        const talk = document.createElement("button");
        talk.className = "wrapped-button small dive-talk";
        talk.textContent = "Talk it over";
        talk.title = "Tell it which songs hit the mark and which missed, and it digs deeper from there";
        talk.addEventListener("click", (e) => {
          e.stopPropagation();
          diveTakeUp(d);
        });
        top.append(talk);
        if (d.playlist) {
          const play = document.createElement("button");
          play.className = "dive-made-play";
          play.innerHTML = WRAPPED_PLAY_ICON;
          play.title = "Play";
          play.setAttribute("aria-label", `Play ${d.name}`);
          play.addEventListener("click", (e) => {
            e.stopPropagation();
            if (!zone) return wrappedToast("Pick a zone first.");
            invoke("library_play_playlist", { zoneId: zone.zoneId, handle: d.playlist.handle, clear: true })
              .then(() => wrappedToast(`Playing ${d.name} on ${zone.name}`))
              .catch((err) => wrappedToast(String(err)));
          });
          top.append(play);
        }
        const forget = document.createElement("button");
        forget.className = "discover-ask-x";
        forget.innerHTML = CLOSE_ICON;
        forget.title = "Take it off this page";
        forget.setAttribute("aria-label", "Take it off this page");
        forget.addEventListener("click", async (e) => {
          e.stopPropagation();
          // Off the page, and the Roon playlist with it or not: asked first
          const choice = await wrappedConfirm({
            title: `Take "${d.name}" off this page?`,
            text: d.playlist ? "The playlist in Roon can stay, or go with it. Deleting it from Roon can't be undone." : "Its playlist isn't in Roon any more.",
            actions: d.playlist
              ? [
                  { value: "delete", label: "Delete the playlist too", kind: "danger" },
                  { value: "keep", label: "Keep the playlist" },
                  { value: null, label: "Cancel" },
                ]
              : [
                  { value: "keep", label: "Take it off" },
                  { value: null, label: "Cancel" },
                ],
          });
          if (!choice) return;
          try {
            if (choice === "delete") await invoke("library_delete_playlist", { handle: d.playlist.handle });
            diveLists = (await invoke("wrapped_dive_forget", { builtAt: d.builtAt })).dives;
            renderDivePiece();
            card.remove();
            if (choice === "delete") wrappedToast(`Deleted "${d.name}" from Roon.`);
          } catch (err) {
            wrappedToast(String(err));
          }
        });
        top.append(forget);
        const list = document.createElement("ol");
        list.className = "dive-made-songs";
        for (const s of d.songs) {
          const li = document.createElement("li");
          const what = document.createElement("span");
          what.className = "dive-made-song";
          what.textContent = `${s.artist} - ${s.title}`;
          const why = document.createElement("span");
          why.className = "dive-made-why";
          // (with tier 3: how close it sounds to the picks, from listening)
          const sound = s.sound != null ? `sounds ${s.sound.toFixed(2)} like your picks` : null;
          why.textContent = [s.inLibrary ? "In your library" : "New to you", s.album, s.why, sound].filter(Boolean).join(" · ");
          const row = document.createElement("div");
          row.className = "dive-song-row";
          const words = document.createElement("div");
          words.className = "dive-song-text";
          words.append(what, why);
          row.append(words);
          if (wrappedSettings?.diveThumbs !== false) row.append(diveSongTools(d, s, li));
          li.append(row);
          list.append(li);
        }
        top.addEventListener("click", () => {
          if (diveOpen.has(d.builtAt)) diveOpen.delete(d.builtAt);
          else diveOpen.add(d.builtAt);
          card.classList.toggle("open");
        });
        card.append(top, list);
        box.append(card);
      }
    })
    .catch(() => {});
  return box;
}

// The Radio tab: the radio page for one of the picks (the newest unless
// another is chosen); a song plays Roon Radio from itself; no picks, a
// search for an artist (which becomes a pick)
function diveRadioTab() {
  if (!diveSeeds.length) {
    wrappedBody.append(wrappedNote("Start the radio from an artist, or pick songs, albums or artists with their brain buttons.", "wrapped-note small"));
    return radioPickSeed((item) => {
      const seed = { kind: "artist", handle: item.handle, title: item.title, imageKey: item.imageKey, radio: { name: item.title, handle: item.handle } };
      diveSeeds.push(seed);
      divePastAdd(seed);
      renderWrapped();
    });
  }
  const at = diveRadioAt >= 0 && diveRadioAt < diveSeeds.length ? diveRadioAt : diveSeeds.length - 1;
  if (diveSeeds.length > 1) {
    const pills = radioPills(
      diveSeeds.map((s, i) => [String(i), `${s.title} (${s.kind})`]),
      (v) => Number(v) === at,
      (v) => {
        diveRadioAt = Number(v);
        renderWrapped();
      },
    );
    const from = radioControl("Start from", pills.row);
    from.classList.add("dive-radio-from");
    wrappedBody.append(from);
  }
  const seed = diveSeeds[at];
  if (seed.kind === "song") {
    const title = document.createElement("div");
    title.className = "wrapped-radio-subject";
    title.textContent = [seed.title, seed.artist].filter(Boolean).join(" · ");
    const start = document.createElement("button");
    start.className = "wrapped-play wrapped-radio-start";
    start.innerHTML = `${RADIO_ICON}<span>Start radio</span>`;
    start.addEventListener("click", () => startRoonRadio("song", { tracks: [seed.handle] }, start));
    wrappedBody.append(title, wrappedNote("Roon Radio from this song.", "wrapped-note small"), start);
    return;
  }
  if (!seed.radio?.name) return wrappedBody.append(wrappedNote("Roon didn't say who the artist is.", "wrapped-note error"));
  wrappedRadioPage(seed.radio, ++wrappedTicket);
}

// A Roon handle for an artist row (Similar rows carry a performer id or
// nothing): by id, else Roon's search, exact name only. A name can be
// several artists: Last.fm's page for a name lumps them together, and
// Roon's first hit may be another one (Absent in Body's neighbour "Kingdom"
// came out as the electronic producer). With `like` (the starting artist's
// Roon genres) a name match counts only if it shares one of them; one
// Roon has no genres for is taken when nothing better turns up.
const roonNameHits = new Map(); // lower-cased name -> exact-name ArtistCards
async function roonArtistHandle(row, like = []) {
  if (row.handle) return row.handle;
  if (row.performerId) {
    try {
      const card = await invoke("library_artist_by_id", { performerId: row.performerId });
      if (card?.handle) return (row.handle = card.handle);
    } catch {}
  }
  const key = row.name.toLowerCase();
  let hits = roonNameHits.get(key);
  if (hits === undefined) {
    try {
      const found = await invoke("library_search", { query: row.name });
      hits = found.artists.filter((a) => a.name.toLowerCase() === key);
    } catch {
      hits = [];
    }
    roonNameHits.set(key, hits);
  }
  if (!like.length) return hits[0] ? (row.handle = hits[0].handle) : null;
  const wanted = new Set(like.map((g) => g.toLowerCase()));
  let unknown = null;
  for (const hit of hits) {
    const genres = await roonGenres(hit.handle);
    if (genres.some((g) => wanted.has(g.toLowerCase()))) return (row.handle = hit.handle);
    if (!genres.length && !unknown) unknown = hit;
  }
  if (hits.length && !unknown) console.info(`[radio] left out ${row.name}: Roon's ${row.name} shares no genre with the starting artist`);
  return unknown ? (row.handle = unknown.handle) : null;
}

// Roon's genres for an artist (its Performer's), once per handle
const roonGenreCache = new Map();
function roonGenres(handle) {
  if (!handle) return Promise.resolve([]);
  if (!roonGenreCache.has(handle)) {
    roonGenreCache.set(
      handle,
      invoke("library_artist_facts", { handle })
        .then((facts) => facts?.genres || [])
        .catch(() => []),
    );
  }
  return roonGenreCache.get(handle);
}

// No artist yet: Roon's search, artists only (`onPick`: what a click does;
// the radio page for the artist by default)
function radioPickSeed(onPick = (item) => openWrappedPage({ page: "radio", name: item.title, handle: item.handle })) {
  const input = document.createElement("input");
  input.className = "wrapped-search";
  input.type = "search";
  input.placeholder = "An artist to start the radio from";
  const results = document.createElement("div");
  results.className = "wrapped-results";
  wrappedBody.append(input, results);
  let timer = null;
  const run = async () => {
    const query = input.value.trim();
    if (!query) return results.replaceChildren();
    const ticket = ++wrappedTicket;
    results.replaceChildren(wrappedNote("Searching..."));
    let hits;
    try {
      hits = await invoke("library_search", { query });
    } catch (err) {
      if (ticket === wrappedTicket) results.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    if (ticket !== wrappedTicket || input.value.trim() !== query) return;
    results.replaceChildren();
    if (!wrappedPicks(results, "Artists", hits.artists.map(artistItem), onPick)) {
      results.append(wrappedNote("No artists by that name."));
    }
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 350);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      clearTimeout(timer);
      run();
    }
  });
  setTimeout(() => input.focus(), 50);
}

// A row of pills; `selected(value)` marks them, `pick(value)` on a click
function radioPills(options, selected, pick) {
  const row = document.createElement("div");
  row.className = "wrapped-tabs small";
  const paint = () => {
    for (const pill of row.children) pill.classList.toggle("selected", selected(pill.dataset.value));
  };
  for (const [value, label] of options) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.value = value;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      pick(value);
      paint();
    });
    row.append(pill);
  }
  paint();
  return { row, paint };
}

function radioControl(label, control) {
  const line = document.createElement("div");
  line.className = "wrapped-radio-line";
  const name = document.createElement("span");
  name.className = "wrapped-radio-label";
  name.textContent = label;
  line.append(name, control);
  return line;
}

async function wrappedRadioPage(entry, ticket) {
  const subject = { artist: entry.name, album: entry.album || null };
  const head = document.createElement("div");
  head.className = "wrapped-radio-head";
  const controls = document.createElement("div");
  controls.className = "wrapped-radio-controls";
  const start = document.createElement("button");
  start.className = "wrapped-play wrapped-radio-start";
  start.innerHTML = `${RADIO_ICON}<span>Start radio</span>`;
  const status = document.createElement("div");
  status.className = "wrapped-note small";
  const seedsHead = wrappedSection("Seeds");
  const seeds = document.createElement("div");
  wrappedBody.append(head, controls, start, status, seedsHead, seeds);

  // The artist (and album) it starts from
  const title = document.createElement("div");
  title.className = "wrapped-radio-subject";
  title.textContent = entry.album ? `${entry.album} · ${entry.name}` : entry.name;
  head.append(title);

  let rows = [];
  const left = new Set(); // names clicked out of the seeds
  let load = 0;
  const discover = () => radioPrefs.by !== "roon" && radioPrefs.scope === "discover";

  const libraryPill = document.createElement("button");
  const livePill = document.createElement("button");
  const savePill = document.createElement("button");
  const paintSwitches = () => {
    // (Settings' Live albums off: no live recordings in the radio either)
    const liveAllowed = wrappedSettings?.liveAlbums === true;
    livePill.disabled = !liveAllowed;
    livePill.title = liveAllowed ? "Live albums and songs are left out unless this is on" : "Live albums are off in Settings (Wrapped Discovery)";
    livePill.classList.toggle("selected", liveAllowed && radioPrefs.includeLive);
    savePill.classList.toggle("selected", radioPrefs.savePlaylist);
    libraryPill.classList.toggle("selected", radioPrefs.libraryOnly && !discover());
    libraryPill.disabled = discover();
    libraryPill.title = discover() ? "Discover seeds are outside your library" : "Play only tracks in your library";
  };
  for (const [pill, label, key, tip] of [
    [livePill, "Include live recordings", "includeLive", ""],
    [libraryPill, "Library tracks only", "libraryOnly", ""],
    [savePill, "Save as playlist", "savePlaylist", "Also keep the mix as a Roon playlist"],
  ]) {
    pill.className = "wrapped-tab";
    pill.textContent = label;
    if (tip) pill.title = tip;
    pill.addEventListener("click", () => {
      radioPrefs[key] = !radioPrefs[key];
      saveRadioPrefs();
      paintSwitches();
      paintStatus();
    });
  }
  const switches = document.createElement("div");
  switches.className = "wrapped-tabs small";
  switches.append(livePill, libraryPill, savePill);

  const by = radioPills(RADIO_BY, (v) => v === radioPrefs.by, (v) => {
    radioPrefs.by = v;
    saveRadioPrefs();
    scopeLine.hidden = v === "roon";
    paintSwitches();
    fill();
  });
  const scope = radioPills(SIMILAR_SCOPES, (v) => v === radioPrefs.scope, (v) => {
    radioPrefs.scope = v;
    saveRadioPrefs();
    paintSwitches();
    fill();
  });
  const count = radioPills(RADIO_COUNTS.map((n) => [String(n), String(n)]), (v) => Number(v) === radioPrefs.count, (v) => {
    radioPrefs.count = Number(v);
    saveRadioPrefs();
    fill();
  });
  const perArtist = radioPills(RADIO_PER_ARTIST.map((n) => [String(n), String(n)]), (v) => Number(v) === radioPrefs.perArtist, (v) => {
    radioPrefs.perArtist = Number(v);
    saveRadioPrefs();
    paintStatus();
  });
  const scopeLine = radioControl("From", scope.row);
  scopeLine.hidden = radioPrefs.by === "roon";
  controls.append(radioControl("Match by", by.row), scopeLine, radioControl("Artists", count.row), radioControl("Songs each", perArtist.row), radioControl("Play", switches));
  paintSwitches();

  const chosen = () => rows.filter((r) => !left.has(r.name));
  // Several artists go to Roon's radio as "these artists only": the Core
  // queues their songs, shuffled (client.rs, RadioSeeds). Roon's own radio
  // from one artist is in Roon already, so it isn't offered here.
  const paintStatus = () => {
    const n = chosen().length;
    const on = zone ? ` on ${zone.name}` : "";
    const each = radioPrefs.perArtist;
    const top = each === 1 ? "The top song" : `Up to ${each} top songs`;
    const live = radioPrefs.includeLive && wrappedSettings?.liveAlbums === true ? "" : ", no live recordings";
    if (discover()) {
      status.textContent = n
        ? `${top} by each of the ${n} artist${n === 1 ? "" : "s"} below (none by ${entry.name}), one per album${live}, mixed so no artist plays twice in a row${on}. Click an artist to leave it out.`
        : "No artists left to play; Discover leaves out the one it starts from.";
      return;
    }
    status.textContent = n
      ? `${top} by ${entry.name} and each of the ${n} artist${n === 1 ? "" : "s"} below, one per album${live}, mixed so no artist plays twice in a row${on}. Click an artist to leave it out.`
      : `${top} by ${entry.name} alone${live}${on}.`;
  };
  const paint = (list, pending) => {
    rows = list;
    seeds.replaceChildren();
    if (rows.length) {
      const cards = wrappedGrid(
        rows.map((r) => ({ row: r, title: r.name, sub: (r.why || []).slice(0, 3).join(" · "), imageKey: r.imageKey, round: true })),
        (item) => {
          if (left.has(item.row.name)) left.delete(item.row.name);
          else left.add(item.row.name);
          paintLeft();
          paintStatus();
        },
      );
      seeds.append(cards);
      wrappedFillPhotos(rows, cards, ticket);
      paintLeft();
    } else if (!pending) {
      seeds.append(wrappedNote("No artists to add; the radio would start from this one alone. Try another Match by or From."));
    }
    if (pending) seeds.append(wrappedNote(`Tagging ${pending} more neighbour${pending === 1 ? "" : "s"} from Last.fm...`, "wrapped-note small"));
    paintStatus();
  };
  const paintLeft = () => {
    const tiles = seeds.querySelectorAll(".wrapped-card");
    rows.forEach((r, i) => tiles[i]?.classList.toggle("left-out", left.has(r.name)));
  };

  const fill = async () => {
    const mine = ++load;
    seeds.replaceChildren(wrappedNote(radioPrefs.by === "roon" ? "Asking Roon..." : discover() ? "Asking Last.fm for neighbours..." : "Comparing tags..."));
    try {
      if (radioPrefs.by === "roon") {
        const x = entry.albumHandle
          ? await invoke("library_album_extras", { handle: entry.albumHandle })
          : await invoke("library_artist_extras", { handle: entry.handle });
        if (mine !== load || ticket !== wrappedTicket) return;
        const banned = new Set((await invoke("wrapped_ban_list").catch(() => [])).map((b) => b.name.toLowerCase()));
        const list = ((entry.albumHandle ? x.similarArtists : x.similar) || []).filter((p) => !banned.has((p.name || "").toLowerCase()));
        return paint(list.slice(0, radioPrefs.count).map((p) => ({ name: p.name, handle: p.handle, imageKey: p.imageKey, performerId: p.performerId, why: [] })), 0);
      }
      const answer = await invoke("wrapped_similar", {
        ...subject,
        by: radioPrefs.by,
        scope: radioPrefs.scope,
        limit: radioPrefs.count,
        neighboursOnly: true,
      });
      if (mine !== load || ticket !== wrappedTicket) return;
      if (!answer.rows.length && !answer.pending && answer.subjectEmpty) {
        rows = [];
        seeds.replaceChildren(wrappedNote(`Last.fm has nothing for ${entry.name} to match ${radioPrefs.by === "blend" ? "genres" : radioPrefs.by} on. Try Genre or Roon's similar.`));
        return paintStatus();
      }
      paint(answer.rows, answer.pending);
      if (!answer.byListeners) {
        seeds.prepend(
          wrappedNote(`Last.fm lists no listener neighbours for ${entry.name}, so these are matched by tags alone.`, "wrapped-note small"),
        );
      }
      if (answer.pending) {
        const unlisten = await listen("wrapped-similar", (event) => {
          if (mine !== load || ticket !== wrappedTicket) return unlisten();
          if (event.payload.key !== answer.key) return;
          paint(event.payload.rows, event.payload.pending);
          if (!event.payload.pending) unlisten();
        });
      }
    } catch (err) {
      if (mine === load && ticket === wrappedTicket) seeds.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
    }
  };

  start.addEventListener("click", async () => {
    if (!zone) return wrappedToast("Pick a zone first.");
    start.disabled = true;
    start.classList.add("busy");
    // The big spinner over the page while the seeds are found in Roon and
    // Roon gathers their songs (up to 50 lookups, then the queue)
    const picked = chosen();
    wrappedBusy(`Finding ${picked.length ? `${picked.length + 1} artists` : entry.name} in Roon...`);
    try {
      // (five lookups at a time, in the seeds' order; artists found by name
      // must share a Roon genre with the starting one)
      const like = await roonGenres(entry.handle);
      const found = new Array(picked.length).fill(null);
      let done = 0;
      for (let i = 0; i < picked.length; i += 5) {
        await Promise.all(
          picked.slice(i, i + 5).map(async (row, j) => {
            found[i + j] = await roonArtistHandle(row, like);
            done += 1;
            wrappedBusy(`Finding artists in Roon... ${done} of ${picked.length}`);
          }),
        );
      }
      const handles = found.filter(Boolean);
      const count = handles.length + (discover() ? 0 : 1);
      wrappedBusy(`Picking songs from ${count} artist${count === 1 ? "" : "s"}...`);
      // (Discover leaves the starting artist out: only artists you don't have)
      const artists = [...new Set([discover() ? null : entry.handle, ...handles].filter(Boolean))];
      if (!artists.length) throw "Roon didn't find any of these artists.";
      // Wrapped picks the songs itself (client.rs, play_artist_mix): Roon's
      // own radio takes several artists only as "these artists only" and
      // then queues all their songs, whole albums of one artist at a time
      const played = await invoke("library_play_artist_mix", {
        zoneId: zone.zoneId,
        artists,
        options: {
          perArtist: radioPrefs.perArtist,
          includeLive: radioPrefs.includeLive && wrappedSettings?.liveAlbums === true,
          libraryOnly: radioPrefs.libraryOnly && !discover(),
        },
      });
      const missed = picked.length - handles.length;
      // The same mix kept as a Roon playlist, when asked
      let saved = null;
      let unsaved = null;
      if (radioPrefs.savePlaylist) {
        wrappedBusy("Saving the mix as a playlist...");
        const name = `${WRAPPED_PREFIX}Radio: ${entry.name}${discover() ? " (Discover)" : ""}, ${playlistStamp()}`;
        try {
          saved = await invoke("library_create_playlist", { name, tracks: played.tracks });
        } catch (err) {
          console.error("radio playlist", err);
          unsaved = `not saved as a playlist: ${typeof err === "string" ? err : "Roon said no"}`;
        }
      }
      const notes = [
        missed ? `${missed} not found in Roon` : null,
        played.liveSkipped ? `${played.liveSkipped} live left out` : null,
        saved ? `saved as "${saved.name}"` : null,
        unsaved,
      ].filter(Boolean);
      wrappedToast(
        `Radio on ${zone.name}: ${played.songs} songs by ${played.artists} artist${played.artists === 1 ? "" : "s"}${notes.length ? ` (${notes.join(", ")})` : ""}`,
      );
    } catch (err) {
      console.error("radio", err);
      wrappedToast(typeof err === "string" ? err : "Roon didn't start the radio.");
    } finally {
      wrappedBusy(null);
      start.disabled = false;
      start.classList.remove("busy");
    }
  });

  fill();
}

// ----- The artist page's discography, sorted and filtered like Roon's -----

const ALBUM_SORTS = [
  ["date", "Date"],
  ["popular", "Popularity"],
  ["title", "Title"],
];
// Newest, most popular, A to Z first
const ALBUM_SORT_DESC = { date: true, popular: true, title: false };
const ALBUM_GROUPS = [
  ["main", "Albums"],
  ["other", "Singles & EPs"],
  ["appearance", "Appears on"],
];
// Remembered between pages and runs (a convenience, so storage may fail)
let albumView = { sort: "date", desc: true, library: false, favorites: false };
try {
  albumView = { ...albumView, ...JSON.parse(localStorage.getItem("wrapped-album-view") || "{}") };
} catch {}
function saveAlbumView() {
  try {
    localStorage.setItem("wrapped-album-view", JSON.stringify(albumView));
  } catch {}
}

// "15 August 2025", "August 2025" or "2025", as Roon writes them
function releasedText(a) {
  const [y, m, d] = (a.released || "").split("-").map(Number);
  if (y && m && d) return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
  if (y && m) return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  return a.year ? String(a.year) : "";
}

const albumKey = (a) => (a.albumId != null ? `id:${a.albumId}` : `t:${a.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")}`);

// Sorts a copy of `list`. Popularity is Roon's own score when the Core sends
// one, else the order of the albums Roon recommends for the artist, the rest
// after them newest first.
function sortAlbums(list, sort, desc, recommended) {
  const dateOf = (a) => a.released || (a.year ? `${a.year}-00-00` : "");
  const byDate = (a, b) => dateOf(a).localeCompare(dateOf(b));
  const scored = list.some((a) => a.popularity != null);
  const rank = new Map(recommended.map((a, i) => [albumKey(a), recommended.length - i]));
  const popularity = (a) => (scored ? a.popularity ?? -1 : rank.get(albumKey(a)) ?? 0);
  const compare = {
    date: byDate,
    popular: (a, b) => popularity(a) - popularity(b) || byDate(a, b),
    title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }),
  }[sort];
  const known = (a) => (sort === "date" ? Boolean(dateOf(a)) : true);
  const sorted = list.filter(known).sort((a, b) => (desc ? -compare(a, b) : compare(a, b)));
  // (Undated albums last either way)
  return [...sorted, ...list.filter((a) => !known(a))];
}

function wrappedDiscography(holder, albums, picks) {
  const tools = document.createElement("div");
  tools.className = "wrapped-album-tools";
  const filters = document.createElement("div");
  filters.className = "wrapped-tabs small";
  const sorts = document.createElement("div");
  sorts.className = "wrapped-tabs small sorts";
  tools.append(filters, sorts);
  const lists = document.createElement("div");
  holder.append(tools, lists);
  let recommended = [];
  const render = () => {
    for (const pill of filters.children) pill.classList.toggle("selected", Boolean(albumView[pill.dataset.filter]));
    for (const pill of sorts.children) {
      const on = pill.dataset.sort === albumView.sort;
      pill.classList.toggle("selected", on);
      pill.textContent = pill.dataset.label + (on ? (albumView.desc ? " ↓" : " ↑") : "");
    }
    const shown = albums.filter((a) => (!albumView.library || a.inLibrary) && (!albumView.favorites || a.favorite));
    lists.replaceChildren();
    for (const [group, label] of ALBUM_GROUPS) {
      const list = shown.filter((a) => a.group === group);
      if (!list.length) continue;
      const items = sortAlbums(list, albumView.sort, albumView.desc, recommended).map((a) => ({
        handle: a.handle,
        title: a.title,
        sub: [releasedText(a), a.inLibrary ? "In library" : null, a.favorite ? "♥" : null].filter(Boolean).join(" · "),
        imageKey: a.imageKey,
      }));
      lists.append(wrappedSection(`${label} (${list.length})`), wrappedGrid(items, openAlbum));
    }
    if (!lists.children.length) {
      lists.append(wrappedNote(`None of this artist's albums are ${albumView.library ? "in your library" : ""}${albumView.library && albumView.favorites ? " and " : ""}${albumView.favorites ? "hearted" : ""}.`));
    }
  };
  for (const [key, label] of [
    ["library", "In library"],
    ["favorites", "♥ Favorites"],
  ]) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.filter = key;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      albumView[key] = !albumView[key];
      saveAlbumView();
      render();
    });
    filters.append(pill);
  }
  for (const [key, label] of ALBUM_SORTS) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.sort = key;
    pill.dataset.label = label;
    pill.addEventListener("click", () => {
      // The selected one flips its direction
      albumView.desc = albumView.sort === key ? !albumView.desc : ALBUM_SORT_DESC[key];
      albumView.sort = key;
      saveAlbumView();
      render();
    });
    sorts.append(pill);
  }
  render();
  // Roon's recommended albums arrive with its other picks
  picks.then(({ x }) => {
    if (!x?.recommended?.length || !holder.isConnected) return;
    recommended = x.recommended;
    if (albumView.sort === "popular") render();
  });
}

// The Home page's rows, from the last build; while a build runs, its
// progress, and the rows again when it's done ("wrapped-home" events)
let homeUnlisten = null;
async function wrappedHome(holder, ticket, refresh = false) {
  if (homeUnlisten) {
    homeUnlisten();
    homeUnlisten = null;
  }
  let status;
  try {
    status = await invoke("wrapped_home", { refresh });
  } catch (err) {
    if (ticket === wrappedTicket) holder.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
    return;
  }
  if (ticket !== wrappedTicket) return;
  paintHome(holder, status, ticket);
  homeMemories(holder, ticket);
  // (a build's progress and end, a ban, a daily look for albums: all
  // come as events while the page shows)
  homeUnlisten = await listen("wrapped-home", (event) => {
    if (ticket !== wrappedTicket) {
      homeUnlisten?.();
      homeUnlisten = null;
      return;
    }
    paintHome(holder, event.payload, ticket);
  });
}

function paintHome(holder, status, ticket) {
  // (the progress line only changes while the rows stay)
  let note = holder.querySelector(".wrapped-home-progress");
  if (status.building) {
    if (!note) {
      note = wrappedNote("", "wrapped-note small wrapped-home-progress");
      holder.prepend(note);
    }
    note.textContent = status.progress || "Looking at what you listen to...";
    if (holder.querySelector(".wrapped-home-rows")) return;
  } else {
    note?.remove();
  }
  const rows = document.createElement("div");
  rows.className = "wrapped-home-rows";
  const empty = !status.artists.length && !status.newFromFavorites.length && !status.newFromSuggested.length;
  if (status.error && empty) rows.append(wrappedNote(status.error, "wrapped-note error"));
  else if (empty && !status.building) {
    rows.append(wrappedNote(lastfmOn() ? "Nothing to show yet: play some music and come back." : "Artists for you need Last.fm, which is switched off (Wrapped's Settings, General, Advanced); new albums come from your listening history."));
  }
  const albumItem = (a) => ({
    albumId: a.albumId,
    performerId: a.performerId,
    artist: a.artist,
    title: a.title,
    sub: `${a.artist} · ${homeDate(a.released)}`,
    imageKey: a.imageKey,
    why: a.why,
  });
  const openHomeAlbum = (item) => openWrappedPage({ page: "album", albumId: item.albumId });
  const ban = (artist) => async () => {
    const choice = await wrappedConfirm({
      title: `Add ${artist} to the ban list?`,
      text: "Never suggested again: not here, not by Discover, Deep Dive or the radio. The ban list is on the Playlists page.",
      actions: [
        { value: "ban", label: "Add to ban list", kind: "danger" },
        { value: null, label: "Cancel" },
      ],
    });
    if (choice !== "ban") return;
    try {
      await invoke("wrapped_ban_add", { artist });
      wrappedToast(`${artist} is on the ban list.`);
    } catch (err) {
      wrappedToast(String(err));
    }
  };
  if (status.artists.length) {
    rows.append(
      homeRow(
        "artists",
        "Artists for you",
        status.artists.map((a) => ({ performerId: a.performerId, title: a.name, artist: a.name, sub: a.seeds?.length ? `Like ${a.seeds.slice(0, 2).join(", ")}` : "", why: a.because, imageKey: a.imageKey, round: true })),
        (item) => openWrappedPage({ page: "artist", performerId: item.performerId }),
        ban,
        "Artists new to you that sound like your favorites over all time and your library (by tags, not just the last few weeks like Discover)",
      ),
    );
  }
  if (status.newFromFavorites.length) rows.append(homeRow("favorites", "New albums from artists you listen to", status.newFromFavorites.map(albumItem), openHomeAlbum, ban, "Full albums (no singles or EPs) from the last year by the artists you listen to most, newest first"));
  if (status.newFromSuggested.length) rows.append(homeRow("suggested", "New albums from artists you may like", status.newFromSuggested.map(albumItem), openHomeAlbum, ban, "Full albums (no singles or EPs) from the last year by the artists suggested for you"));
  if (status.missed?.length) rows.append(homeRow("missed", "Newer albums from your favorite artists you may have missed", status.missed.map(albumItem), openHomeAlbum, ban, "Full albums from the last three years (not the last two months) by the artists you play most, that you haven't played a song of and don't have in your library. The artists you play most come first, three albums each at most"));
  // Refresh, top right of the page; when it was put together on hover
  (holder.parentElement || holder).querySelectorAll(".wrapped-home-corner").forEach((el) => el.remove());
  const corner = document.createElement("div");
  corner.className = "wrapped-home-corner";
  const again = document.createElement("button");
  again.className = "wrapped-button small";
  again.textContent = status.building ? "Refreshing..." : "Refresh";
  again.disabled = !!status.building;
  again.addEventListener("click", () => wrappedHome(holder, ticket, true));
  const tip = document.createElement("span");
  tip.className = "wrapped-home-corner-tip";
  tip.append(again);
  hoverTip(
    tip,
    `${status.builtAt ? `Put together ${historyWhen(status.builtAt)}. ` : ""}Refresh looks for artists for you and new albums again. New albums are also looked for daily, artists every two weeks.`,
  );
  corner.append(tip);
  // (with Home's This album / This artist button above the rows: on its
  // line, at the page's top, not pushed down with the rows)
  const bar = holder.parentElement?.querySelector(":scope > .wrapped-here-bar");
  if (bar) bar.append(corner);
  else holder.prepend(corner);
  holder.querySelector(".wrapped-home-rows")?.remove();
  // (between the rows from your listening: above, Your Wrapped Playlists
  // and Your week; below, Forgotten favorites and On this day)
  const bottom = holder.querySelector(".wrapped-home-bottom");
  if (bottom) holder.insertBefore(rows, bottom);
  else holder.append(rows);
}

// Home's rows from your own listening and your lists (home.rs
// wrapped_home_memories; the Discover and Deep Dive lists), drawn once per
// visit around the suggestion rows
async function homeMemories(holder, ticket) {
  let top = holder.querySelector(".wrapped-home-top");
  if (!top) {
    top = document.createElement("div");
    top.className = "wrapped-home-top";
    holder.insertBefore(top, holder.querySelector(".wrapped-home-rows"));
  }
  let bottom = holder.querySelector(".wrapped-home-bottom");
  if (!bottom) {
    bottom = document.createElement("div");
    bottom.className = "wrapped-home-bottom";
    holder.append(bottom);
  }
  const [memories, discover, dives] = await Promise.all([
    invoke("wrapped_home_memories", { tzOffsetMin: new Date().getTimezoneOffset() }).catch(() => null),
    wrappedSettings?.discovery === false || wrappedSettings?.discoverHere === false ? null : invoke("wrapped_discover_status").catch(() => null),
    invoke("wrapped_dive_status").catch(() => null),
  ]);
  if (ticket !== wrappedTicket) return;
  const dateOf = (ms) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const songs = (n) => `${n} song${n === 1 ? "" : "s"}`;
  const openMemory = (item) =>
    item.albumId != null ? openWrappedPage({ page: "album", albumId: item.albumId }) : openWrappedPage({ page: "search", query: `${item.artist} ${item.title}` });

  // Your Wrapped Playlists: the current Discover Weekly and Library
  // Rediscover, and the latest Deep Dives
  const lists = [];
  for (const which of ["weekly", "rediscover"]) {
    const c = discover?.[which]?.[0];
    if (c) lists.push({ title: c.name, sub: `Made ${c.date || dateOf(c.builtAt)}`, imageKey: c.playlist?.imageKey || c.covers?.[0], why: c.artists?.slice(0, 6).join(", "), open: () => openWrappedPage({ page: "discover" }) });
  }
  for (const d of (dives?.dives || []).slice(0, 8)) {
    lists.push({
      title: d.name,
      sub: `Deep Dive · ${dateOf(d.builtAt)}`,
      imageKey: d.playlist?.imageKey,
      why: d.request,
      open: () => {
        deepDiveTab = "dive";
        diveOpen.add(d.builtAt);
        openWrappedPage({ page: "deepdive" });
      },
    });
  }
  const topRows = [];
  if (lists.length) topRows.push(homeRow("lists", "Your Wrapped Playlists", lists, (item) => item.open(), null, "Your current Discover Weekly and Library Rediscover, and your latest Deep Dives"));

  // Your week
  const week = memories?.week;
  if (week?.plays) {
    const hours = Math.floor(week.seconds / 3600);
    const minutes = Math.round((week.seconds % 3600) / 60);
    const time = week.seconds ? `, ${hours ? `${hours} h ` : ""}${minutes} min` : "";
    topRows.push(
      homeRow(
        "week",
        "Your week",
        week.albums.map((a) => ({ albumId: a.albumId, title: a.title, artist: a.artist, sub: `${a.artist} · ${songs(a.plays)}`, imageKey: a.imageKey, why: `${songs(a.plays)} of it this week` })),
        openMemory,
        null,
        `${songs(week.plays)} from ${week.artists} artist${week.artists === 1 ? "" : "s"} in the last 7 days${time}`,
      ),
    );
  }
  top.replaceChildren(...topRows);

  const bottomRows = [];
  if (memories?.forgotten?.length) {
    bottomRows.push(
      homeRow(
        "forgotten",
        "Forgotten favorites",
        memories.forgotten.map((a) => ({ albumId: a.albumId, title: a.title, artist: a.artist, sub: `${a.artist} · last ${new Date(a.lastPlayed).getFullYear()}`, imageKey: a.imageKey, why: `${songs(a.plays)} played, the last on ${dateOf(a.lastPlayed)}` })),
        openMemory,
        null,
        "Albums you played a lot and haven't in a year or more",
      ),
    );
  }
  if (memories?.onThisDay?.length) {
    const today = new Date().toLocaleDateString(undefined, { month: "long", day: "numeric" });
    bottomRows.push(
      homeRow(
        "onthisday",
        "On this day, over the years",
        // (`badge`: the year it was played in, on its cover)
        memories.onThisDay.map((a) => ({ albumId: a.albumId, title: a.title, artist: a.artist, sub: a.artist, badge: String(a.year), imageKey: a.imageKey, why: `${songs(a.plays)} of it on ${dateOf(a.lastPlayed)}` })),
        openMemory,
        null,
        `What you played on ${today} in years past`,
      ),
    );
  }
  bottom.replaceChildren(...bottomRows);
}

// An explainer that shows on `el` after half a second of the mouse on it,
// and goes the moment it leaves
function hoverTip(el, text) {
  el.classList.add("has-tip");
  el.querySelector(":scope > .hover-tip")?.remove();
  const tip = document.createElement("span");
  tip.className = "hover-tip";
  tip.textContent = text;
  el.append(tip);
  return el;
}

// A Home row: one row of cards, as many as fit the width; its title opens
// it to three rows, and "Keep looking" three more at a time. Each card's
// X (on hover) bans the artist. `open` is remembered per row.
const homeOpen = {};
function homeRow(id, title, items, onOpen, ban, tip) {
  const box = document.createElement("section");
  box.className = "wrapped-home-row";
  const head = document.createElement("button");
  head.className = "wrapped-home-head";
  head.innerHTML = `<span class="wrapped-home-title"></span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
  const name = head.querySelector(".wrapped-home-title");
  name.textContent = title;
  // (what the row is: on the title, after half a second)
  if (tip) hoverTip(name, tip);
  const grid = document.createElement("div");
  grid.className = "wrapped-cards";
  const more = document.createElement("button");
  more.className = "wrapped-button wrapped-home-more";
  more.textContent = "Keep looking";
  box.append(head, grid, more);
  let rows = homeOpen[id] || 1;
  let cols = 0;
  const paint = () => {
    const width = grid.clientWidth;
    if (!width) return;
    const fit = Math.max(1, Math.floor((width + 14) / (150 + 14)));
    const shown = Math.min(items.length, fit * rows);
    if (fit === cols && grid.childElementCount === shown) return;
    cols = fit;
    grid.replaceChildren(
      ...items.slice(0, shown).map((item) => {
        const wrap = document.createElement("div");
        wrap.className = "wrapped-card-wrap";
        wrap.append(wrappedCard(item, () => onOpen(item)));
        if (item.badge) {
          const badge = document.createElement("span");
          badge.className = "wrapped-card-badge";
          badge.textContent = item.badge;
          wrap.append(badge);
        }
        if (item.artist && ban) {
          const x = document.createElement("button");
          x.className = "discover-ask-x wrapped-card-ban";
          x.innerHTML = CLOSE_ICON;
          x.title = "Add to ban list";
          x.setAttribute("aria-label", `Add ${item.artist} to the ban list`);
          x.addEventListener("click", (event) => {
            event.stopPropagation();
            ban(item.artist)();
          });
          wrap.append(x);
        }
        return wrap;
      }),
    );
    box.classList.toggle("open", rows > 1);
    more.hidden = rows <= 1 || shown >= items.length;
  };
  head.addEventListener("click", () => {
    rows = rows > 1 ? 1 : 3;
    homeOpen[id] = rows;
    paint();
  });
  more.addEventListener("click", () => {
    rows += 3;
    homeOpen[id] = rows;
    paint();
  });
  new ResizeObserver(paint).observe(grid);
  requestAnimationFrame(paint);
  return box;
}

// "2026-09-12" as "Sep 12, 2026" ("2026" alone when only the year is known)
function homeDate(d) {
  const [y, m, day] = (d || "").split("-").map(Number);
  if (!y) return "";
  if (!m) return String(y);
  const name = new Date(Date.UTC(y, m - 1, day || 1)).toLocaleDateString(undefined, { month: "short", day: day ? "numeric" : undefined, year: "numeric", timeZone: "UTC" });
  return name;
}

// Roon's play history, from Wrapped's own copy of it (wrapped.rs keeps it
// on disk and syncs it from the Core): the newest plays, and the most
// played artists, albums and tracks over a period
const HISTORY_PERIODS = [
  [28, "4 weeks"],
  [91, "3 months"],
  [365, "A year"],
  [null, "All time"],
];
let historyStatus = null;

function historyProgress(holder, p) {
  const n = (x) => x.toLocaleString();
  if (p.error) holder.replaceChildren(wrappedNote(p.error, "wrapped-note error"));
  else if (p.done) holder.replaceChildren();
  // (`profile`: whose, while every profile's is read in one pass)
  else if (!p.wanted) holder.replaceChildren(wrappedNote(p.profile ? `Checking Roon for ${p.profile}'s new plays...` : "Checking Roon for new plays..."));
  else holder.replaceChildren(wrappedNote(`Reading ${p.profile ? `${p.profile}'s` : "your"} history from Roon: ${n(p.loaded)} of ${n(p.wanted)} plays...`));
}

// ----- The library's artists and albums (the copy Settings reads) -----

// A list that fills in as you scroll (a library holds thousands):
// `make` turns an item into its element
function wrappedLazyList(items, make, className, batch = 240) {
  const holder = document.createElement("div");
  const grid = document.createElement("div");
  grid.className = className;
  const more = document.createElement("div");
  more.className = "wrapped-more-sentinel";
  let shown = 0;
  const fill = () => {
    const next = items.slice(shown, shown + batch);
    grid.append(...next.map(make));
    shown += next.length;
    if (shown >= items.length) more.remove();
  };
  fill();
  holder.append(grid, more);
  if (shown < items.length) {
    const watcher = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) fill();
        if (shown >= items.length) watcher.disconnect();
      },
      { root: wrappedBody, rootMargin: "600px" },
    );
    watcher.observe(more);
  }
  return holder;
}

function wrappedLazyGrid(items, onClick) {
  return wrappedLazyList(items, (item) => wrappedCard(item, () => onClick(item)), "wrapped-cards");
}

// The library read from Roon on first use (Settings' "Read the library"),
// with its progress; `done` runs once it is there
function wrappedLibraryRead(ticket, done) {
  const note = wrappedNote("Wrapped hasn't read your library yet.");
  const read = document.createElement("button");
  read.className = "wrapped-button";
  read.textContent = "Read the library";
  const progress = document.createElement("div");
  read.addEventListener("click", async () => {
    try {
      await invoke("wrapped_library_sync");
      read.disabled = true;
      progress.replaceChildren(wrappedNote("Reading..."));
    } catch (err) {
      wrappedToast(String(err));
    }
  });
  wrappedBody.append(note, read, progress);
  listen("wrapped-library", (event) => {
    if (ticket !== wrappedTicket) return;
    const p = event.payload;
    if (p.error) wrappedToast(p.error);
    if (p.done) done();
    else progress.replaceChildren(wrappedNote(`Reading: ${p.read.toLocaleString()} of ${p.total.toLocaleString()} ${p.what || "artists"}...`));
  }).then((unlisten) => {
    const stop = setInterval(() => {
      if (ticket !== wrappedTicket) {
        unlisten();
        clearInterval(stop);
      }
    }, 2000);
  });
}

// A filter box over a list, matching as you type
function wrappedFilter(placeholder, onChange) {
  const input = document.createElement("input");
  input.className = "wrapped-search wrapped-filter";
  input.type = "search";
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.spellcheck = false;
  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => onChange(input.value.trim().toLowerCase()), 150);
  });
  return input;
}

// The wrench and the grip of a list's headings: with the wrench on, a
// heading is dragged onto another to take its place (the rest shift over),
// and a click on one no longer sorts
const WRENCH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>';
const COLUMNS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>';
const GRIP_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="9" cy="5" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="9" cy="19" r="1.6"/><circle cx="15" cy="5" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="15" cy="19" r="1.6"/></svg>';

// A saved column order made whole: the saved one's known ids, then any it
// lacks (new columns) where the default order has them
function columnOrder(saved, defaults) {
  const order = (Array.isArray(saved) ? saved : []).filter((id, i, all) => defaults.includes(id) && all.indexOf(id) === i);
  defaults.forEach((id, i) => {
    if (order.includes(id)) return;
    const before = defaults.slice(0, i).reverse().find((d) => order.includes(d));
    order.splice(before ? order.indexOf(before) + 1 : 0, 0, id);
  });
  return order;
}

// `order` with `id` moved into `target`'s place
function columnMoved(order, id, target) {
  const next = order.slice();
  const from = next.indexOf(id);
  const to = next.indexOf(target);
  if (from < 0 || to < 0 || from === to) return next;
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

// Makes a heading draggable onto the others (the wrench is on): `onMove(id,
// target)` when it's dropped on one
function columnDraggable(cell, id, onMove) {
  // (with the pointer, not the browser's drag and drop: the window hands
  // drags to Tauri for dropped files, so the page never sees a drop)
  cell.classList.add("wrapped-column-grab");
  cell.dataset.columnId = id;
  const grip = document.createElement("span");
  grip.className = "wrapped-column-grip";
  grip.innerHTML = GRIP_ICON;
  cell.prepend(grip);
  cell.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const row = cell.parentElement;
    const startX = event.clientX;
    const startY = event.clientY;
    let moving = false;
    let over = null;
    let ghost = null;
    // (the heading under the pointer, else the nearest one across)
    const headingAt = (x) => {
      let best = null;
      let gap = Infinity;
      for (const other of row.querySelectorAll(":scope > .wrapped-column-grab")) {
        const box = other.getBoundingClientRect();
        const off = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
        if (off < gap) {
          gap = off;
          best = other;
        }
      }
      return best;
    };
    const move = (e) => {
      if (!moving && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
      if (!moving) {
        moving = true;
        ghost = dragGhost(cell, event);
        cell.classList.add("dragging");
        document.body.classList.add("wrapped-column-moving");
      }
      ghost.move(e);
      const target = headingAt(e.clientX);
      const next = target && target !== cell ? target : null;
      if (next !== over) {
        over?.classList.remove("drop");
        over = next;
        over?.classList.add("drop");
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      cell.classList.remove("dragging");
      ghost?.remove();
      over?.classList.remove("drop");
      document.body.classList.remove("wrapped-column-moving");
      if (moving && over) onMove(id, over.dataset.columnId);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

// The wrench button and, while it's on, "Reset order"
function wrappedWrench(on, onToggle, onReset) {
  const box = document.createElement("div");
  box.className = "wrapped-wrench";
  if (on) {
    const reset = document.createElement("button");
    reset.className = "wrapped-wrench-reset";
    reset.textContent = "Reset order";
    reset.addEventListener("click", onReset);
    box.append(reset);
  }
  const btn = document.createElement("button");
  btn.className = `wrapped-tool-btn${on ? " on" : ""}`;
  btn.innerHTML = WRENCH_ICON;
  btn.title = on ? "Done rearranging (drag a heading to move its column)" : "Rearrange columns";
  btn.setAttribute("aria-pressed", String(on));
  btn.addEventListener("click", onToggle);
  box.append(btn);
  return box;
}

// Albums and Artists as a grid of cards or a list of rows, and the grid's
// card size, each page remembering its own (a convenience, so storage may
// fail)
const SHELF_KEY = "wrapped-shelf-view";
const SHELF_SIZES = [
  ["s", "S", "Small cards"],
  ["m", "M", "Medium cards"],
  ["l", "L", "Large cards"],
];
const SHELF_GRID_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>';
const SHELF_LIST_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h.01"/><path d="M3 12h.01"/><path d="M3 19h.01"/><path d="M8 5h13"/><path d="M8 12h13"/><path d="M8 19h13"/></svg>';
let shelfViews = {};
try {
  shelfViews = JSON.parse(localStorage.getItem(SHELF_KEY) || "{}") || {};
} catch {}
function shelfView(page) {
  const saved = shelfViews[page] || {};
  return {
    view: saved.view === "list" ? "list" : "grid",
    size: SHELF_SIZES.some(([key]) => key === saved.size) ? saved.size : "m",
  };
}
function saveShelfView(page, view) {
  shelfViews[page] = { ...shelfViews[page], ...view };
  try {
    localStorage.setItem(SHELF_KEY, JSON.stringify(shelfViews));
  } catch {}
}

// The pages whose list has the wrench on (this session only)
const shelfEditing = new Set();

// The size and grid/list switches for a page (and, in the list, the
// wrench); `onChange` redraws it
function wrappedShelfControls(page, onChange) {
  const box = document.createElement("div");
  box.className = "wrapped-shelf-controls";
  const wrench = document.createElement("div");
  wrench.className = "wrapped-shelf-wrench";
  const sizes = document.createElement("div");
  sizes.className = "wrapped-tabs small wrapped-shelf-sizes";
  const views = document.createElement("div");
  views.className = "wrapped-tabs small wrapped-shelf-views";
  const paint = () => {
    const current = shelfView(page);
    for (const tab of sizes.children) tab.classList.toggle("selected", tab.dataset.size === current.size);
    for (const tab of views.children) tab.classList.toggle("selected", tab.dataset.view === current.view);
    // (the sizes are for the grid only, the wrench for the list)
    sizes.classList.toggle("wrapped-shelf-idle", current.view === "list");
    wrench.replaceChildren();
    if (current.view === "list") {
      wrench.append(
        wrappedWrench(
          shelfEditing.has(page),
          () => {
            if (!shelfEditing.delete(page)) shelfEditing.add(page);
            paint();
            onChange();
          },
          () => {
            saveShelfView(page, { order: null });
            onChange();
          },
        ),
      );
    }
  };
  for (const [size, label, title] of SHELF_SIZES) {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab";
    tab.dataset.size = size;
    tab.textContent = label;
    tab.title = title;
    tab.addEventListener("click", () => {
      // (picking a size shows the grid it's for)
      saveShelfView(page, { view: "grid", size });
      paint();
      onChange();
    });
    sizes.append(tab);
  }
  for (const [view, icon, title] of [
    ["grid", SHELF_GRID_ICON, "Show as a grid"],
    ["list", SHELF_LIST_ICON, "Show as a list"],
  ]) {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab wrapped-shelf-view";
    tab.dataset.view = view;
    tab.innerHTML = icon;
    tab.title = title;
    tab.setAttribute("aria-label", title);
    tab.addEventListener("click", () => {
      saveShelfView(page, { ...shelfView(page), view });
      paint();
      onChange();
    });
    views.append(tab);
  }
  paint();
  box.append(wrench, sizes, views);
  return box;
}

// A page's sort: a column and a way, remembered with its view. `first` says
// which way each column starts (names A to Z, years and counts biggest
// first); clicking the same column again reverses it.
function shelfSortStart(page, entry, sorts, first, fallback) {
  const saved = shelfViews[page] || {};
  entry.sort ||= sorts[saved.sort] ? saved.sort : fallback;
  entry.dir ||= entry.sort === saved.sort && (saved.dir === "up" || saved.dir === "down") ? saved.dir : first[entry.sort];
}
function shelfSortPick(page, entry, key, first) {
  if (entry.sort === key) entry.dir = entry.dir === "up" ? "down" : "up";
  else {
    entry.sort = key;
    entry.dir = first[key];
  }
  saveShelfView(page, { sort: entry.sort, dir: entry.dir });
}
// Sorts `list` in place; `missing` keeps rows without the value (no year, no
// label) at the end whichever way the column runs
function shelfSorted(list, entry, sorts, missing = {}) {
  const by = sorts[entry.sort];
  const flip = entry.dir === "down" ? -1 : 1;
  const end = missing[entry.sort];
  return list.sort((a, b) => (end && end(a, b)) || flip * by(a, b));
}
const shelfLast = (value) => (a, b) => !value(a) - !value(b);
function shelfArrow(entry, key) {
  return entry.sort === key ? (entry.dir === "up" ? "▴" : "▾") : "";
}

// The grid's sort tabs (the list sorts by its column headings instead);
// `paint` shows the choice, `onPick(key)` makes one
function wrappedShelfTabs(entry, options, onPick) {
  const tabs = document.createElement("div");
  tabs.className = "wrapped-tabs small";
  for (const [key, label] of options) {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab";
    tab.dataset.sort = key;
    const text = document.createElement("span");
    text.textContent = label;
    const dir = document.createElement("span");
    dir.className = "wrapped-sort-dir";
    tab.append(text, dir);
    tab.addEventListener("click", () => onPick(key));
    tabs.append(tab);
  }
  tabs.paint = (view) => {
    tabs.hidden = view === "list";
    for (const tab of tabs.children) {
      tab.classList.toggle("selected", tab.dataset.sort === entry.sort);
      tab.querySelector(".wrapped-sort-dir").textContent = shelfArrow(entry, tab.dataset.sort);
    }
  };
  return tabs;
}

// A page's items in its chosen view. `columns` are the list's columns
// ({ id, head, width, center, sort, title }): the `title` one shows the
// item's title, the others its `cells[id]`. Their order is the page's saved
// one (the wrench rearranges it). With `sorting` ({ entry, onSort }) a
// column with a `sort` key sorts the list when its heading is clicked.
// (`split`, for a row that is two buttons: `side(columnId or "art", item)`
// says "left" or "right" for each cell; a click on the left calls
// `onLeft(item, row, make)`, the right `onClick`; `decorate(item, cell,
// column)` adds to a cell. The rows keep their item and `make` for it.)
function wrappedShelf(page, items, onClick, columns, sorting, split) {
  const { view, size } = shelfView(page);
  if (view === "grid") {
    const holder = wrappedLazyGrid(items, onClick);
    holder.firstElementChild.classList.add(`wrapped-shelf-${size}`);
    return holder;
  }
  const byId = new Map(columns.map((c) => [c.id, c]));
  const order = columnOrder((shelfViews[page] || {}).order, columns.map((c) => c.id)).map((id) => byId.get(id));
  const editing = shelfEditing.has(page);
  const template = ["40px", ...order.map((c) => c.width)].join(" ");
  const box = document.createElement("div");
  box.className = `wrapped-shelf-list${editing ? " editing" : ""}`;
  box.style.setProperty("--shelf-columns", template);
  const head = document.createElement("div");
  head.className = "wrapped-shelf-row wrapped-shelf-head";
  head.append(document.createElement("span"));
  for (const column of order) {
    const sorts = column.sort && sorting && !editing;
    const cell = document.createElement(sorts || editing ? "button" : "span");
    cell.className = `wrapped-shelf-heading${column.center ? " wrapped-shelf-center" : ""}`;
    const text = document.createElement("span");
    text.className = "wrapped-shelf-heading-text";
    text.textContent = column.head;
    cell.append(text);
    if (sorts) {
      const on = sorting.entry.sort === column.sort;
      cell.classList.add("wrapped-sort-head");
      cell.classList.toggle("selected", on);
      const dir = document.createElement("span");
      dir.className = "wrapped-sort-dir";
      dir.textContent = shelfArrow(sorting.entry, column.sort);
      text.append(dir);
      cell.title = on ? "Click again to reverse" : `Sort by ${column.head.toLowerCase()}`;
      cell.addEventListener("click", () => sorting.onSort(column.sort));
    }
    if (editing) {
      cell.title = "Drag onto another heading to move this column";
      columnDraggable(cell, column.id, (from, to) => {
        saveShelfView(page, { order: columnMoved(order.map((c) => c.id), from, to) });
        box.replaceWith(wrappedShelf(page, items, onClick, columns, sorting, split));
      });
    }
    head.append(cell);
  }
  const make = (item) => {
    const row = document.createElement("button");
    row.className = "wrapped-shelf-row";
    const art = wrappedArt(item.imageKey, 80, item.title, item.round);
    row.append(art);
    if (split) {
      row.classList.add("split");
      art.dataset.side = split.side("art", item);
      row.shelfItem = item;
      row.shelfMake = make;
    }
    for (const column of order) {
      const cell = document.createElement("span");
      if (column.title) {
        cell.className = "wrapped-shelf-title";
        cell.textContent = item.title;
      } else {
        const text = (item.cells || {})[column.id] ?? "";
        cell.className = `wrapped-shelf-cell${column.center ? " wrapped-shelf-center" : ""}`;
        cell.textContent = text;
        if (text) cell.title = text;
      }
      if (split) {
        cell.dataset.side = split.side(column.id, item);
        split.decorate?.(item, cell, column);
      }
      row.append(cell);
    }
    if (split) {
      // (the side under the pointer anywhere in the row, gaps and padding
      // included: the cell it's over, else the nearest one across)
      const sideAt = (x) => {
        let best = null;
        let gap = Infinity;
        for (const cell of row.querySelectorAll(":scope > [data-side]")) {
          const box = cell.getBoundingClientRect();
          const off = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
          if (off < gap) {
            gap = off;
            best = cell.dataset.side;
          }
        }
        return best;
      };
      row.addEventListener("pointermove", (event) => {
        const side = sideAt(event.clientX);
        if (row.dataset.hot !== side) row.dataset.hot = side;
      });
      row.addEventListener("pointerleave", () => delete row.dataset.hot);
      row.addEventListener("click", (event) => {
        if (sideAt(event.clientX) === "left") split.onLeft(item, row, make);
        else onClick(item);
      });
    } else row.addEventListener("click", () => onClick(item));
    return row;
  };
  box.append(head, wrappedLazyList(items, make, "wrapped-shelf-rows", 400));
  return box;
}

WRAPPED_PAGES.artists = async function (entry) {
  wrappedHeading("Artists", "Every artist in your library");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  let artists;
  try {
    artists = await invoke("wrapped_library_artists");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  if (!artists.length) return wrappedLibraryRead(ticket, renderWrapped);
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const sorts = {
    artist: byArtistSort,
    label: (a, b) => byName(a.label || "", b.label || "") || byName(a.name, b.name),
    year: (a, b) => (a.began || 0) - (b.began || 0) || byName(a.name, b.name),
    albums: (a, b) => (a.albumCount || 0) - (b.albumCount || 0) || byName(a.name, b.name),
  };
  // (artists without a label or a start year go last)
  const missing = { label: shelfLast((a) => a.label), year: shelfLast((a) => a.began) };
  const first = { artist: "up", label: "up", year: "down", albums: "down" };
  shelfSortStart("artists", entry, sorts, first, "artist");
  entry.filter ||= "";
  wrappedHeading("Artists", `${artists.length.toLocaleString()} artists in your library`);
  const holder = document.createElement("div");
  const pick = (key) => {
    shelfSortPick("artists", entry, key, first);
    show();
  };
  const tabs = wrappedShelfTabs(
    entry,
    [
      ["artist", "By artist"],
      ["label", "By label"],
      ["year", "By year"],
      ["albums", "By albums"],
    ],
    pick,
  );
  const show = () => {
    tabs.paint(shelfView("artists").view);
    const f = entry.filter;
    const list = shelfSorted(f ? artists.filter((a) => a.name.toLowerCase().includes(f) || (a.label || "").toLowerCase().includes(f)) : artists.slice(), entry, sorts, missing);
    holder.replaceChildren(
      wrappedShelf(
        "artists",
        list.map((a) => {
          const albums = a.albumCount ? `${a.albumCount} album${a.albumCount === 1 ? "" : "s"}` : "";
          return {
            title: a.name,
            sub: albums,
            cells: { label: a.label || "", year: a.began ? String(a.began) : "", albums },
            imageKey: artistPictures(a),
            round: true,
            performerId: a.performerId,
          };
        }),
        (a) => openWrappedPage({ page: "artist", performerId: a.performerId, name: a.title }),
        [
          { id: "artist", head: "Artist", width: "minmax(0, 2fr)", sort: "artist", title: true },
          { id: "label", head: "Label", width: "minmax(0, 1.4fr)", sort: "label" },
          { id: "year", head: "Started", width: "76px", center: true, sort: "year" },
          { id: "albums", head: "Albums", width: "92px", center: true, sort: "albums" },
        ],
        { entry, onSort: pick },
      ),
    );
    if (!list.length) holder.replaceChildren(wrappedNote("No artist or label by that name."));
  };
  const filter = wrappedFilter("Filter artists or labels", (text) => {
    entry.filter = text;
    show();
  });
  filter.value = entry.filter;
  const row = document.createElement("div");
  row.className = "wrapped-tabs-row";
  row.append(tabs, filter, wrappedShelfControls("artists", show));
  wrappedBody.append(row, holder);
  show();
};

WRAPPED_PAGES.albums = async function (entry) {
  wrappedHeading("Albums", "Every album in your library");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  let albums;
  try {
    albums = await invoke("wrapped_library_albums");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  if (!albums.length) return wrappedLibraryRead(ticket, renderWrapped);
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const labelOf = (a) => (a.labels || [])[0] || "";
  const sorts = {
    title: (a, b) => byName(a.title, b.title) || byName(a.artist, b.artist),
    artist: (a, b) => byName(a.artist, b.artist) || (a.year || 0) - (b.year || 0) || byName(a.title, b.title),
    label: (a, b) => byName(labelOf(a), labelOf(b)) || byName(a.artist, b.artist) || (a.year || 0) - (b.year || 0),
    year: (a, b) => (a.year || 0) - (b.year || 0) || byName(a.artist, b.artist) || byName(a.title, b.title),
  };
  // (albums without a label or a year go last)
  const missing = { label: shelfLast(labelOf), year: shelfLast((a) => a.year) };
  const first = { title: "up", artist: "up", label: "up", year: "down" };
  shelfSortStart("albums", entry, sorts, first, "artist");
  entry.filter ||= "";
  wrappedHeading("Albums", `${albums.length.toLocaleString()} albums in your library`);
  const holder = document.createElement("div");
  const pick = (key) => {
    shelfSortPick("albums", entry, key, first);
    show();
  };
  const tabs = wrappedShelfTabs(
    entry,
    [
      ["artist", "By artist"],
      ["title", "By title"],
      ["label", "By label"],
      ["year", "By year"],
    ],
    pick,
  );
  const show = () => {
    tabs.paint(shelfView("albums").view);
    const f = entry.filter;
    const matches = (a) => a.title.toLowerCase().includes(f) || a.artist.toLowerCase().includes(f) || (a.labels || []).some((l) => l.toLowerCase().includes(f));
    const list = shelfSorted(f ? albums.filter(matches) : albums.slice(), entry, sorts, missing);
    holder.replaceChildren(
      wrappedShelf(
        "albums",
        list.map((a) => ({
          title: a.title,
          sub: [a.artist, a.year].filter(Boolean).join(" · "),
          cells: { artist: a.artist, label: labelOf(a), year: a.year ? String(a.year) : "" },
          imageKey: a.imageKey,
          albumId: a.albumId,
        })),
        (a) => openWrappedPage({ page: "album", albumId: a.albumId }),
        [
          { id: "title", head: "Album", width: "minmax(0, 2fr)", sort: "title", title: true },
          { id: "artist", head: "Artist", width: "minmax(0, 1.4fr)", sort: "artist" },
          { id: "label", head: "Label", width: "minmax(0, 1.1fr)", sort: "label" },
          { id: "year", head: "Year", width: "64px", center: true, sort: "year" },
        ],
        { entry, onSort: pick },
      ),
    );
    if (!list.length) holder.replaceChildren(wrappedNote("No album by that name."));
  };
  const filter = wrappedFilter("Filter albums, artists or labels", (text) => {
    entry.filter = text;
    show();
  });
  filter.value = entry.filter;
  const row = document.createElement("div");
  row.className = "wrapped-tabs-row";
  row.append(tabs, filter, wrappedShelfControls("albums", show));
  wrappedBody.append(row, holder);
  show();
};

// A library track's handle for this session (the copy keeps ids), then
// `then` with it; says so when Roon can't find the track
async function withTrackHandle(track, then) {
  if (track.handle == null && track.trackId == null) return wrappedToast("Roon gave no id for that track.");
  try {
    // (a list read this session carries its handle already)
    const handle = track.handle ?? (await invoke("library_track_handle", { trackId: track.trackId }));
    await then(handle);
  } catch (err) {
    wrappedToast(String(err));
  }
}

// ----- An artist's songs, on their page over the albums: Popular (the
// songs Roon offers for the artist, in the order of Last.fm's most played
// when Last.fm knows them) and My Library (their songs in the library, the
// ones this profile has played most first). Six show; More shows the rest.
// The tab picked is kept from one artist to the next -----
let artistTracksTab = "popular";
function wrappedArtistTracks(box, card, ticket) {
  const SHOWN = 6;
  const head = document.createElement("div");
  head.className = "wrapped-artist-tracks-head";
  const title = document.createElement("h3");
  title.className = "wrapped-section";
  title.textContent = "Tracks";
  const tabs = document.createElement("div");
  tabs.className = "wrapped-tabs small";
  const more = document.createElement("button");
  more.className = "wrapped-button small";
  const grid = document.createElement("div");
  grid.className = "wrapped-artist-tracks";
  const note = document.createElement("div");
  head.append(title, tabs, more);
  box.append(head, note, grid);
  let all = false;
  // (each list is asked for once, when its tab is first shown)
  const lists = {};
  const load = (tab) =>
    (lists[tab] ||= (
      tab === "popular"
        ? invoke("library_artist_popular", { handle: card.handle, name: card.name }).then((p) => ({ songs: p.tracks, by: p.by }))
        : invoke("wrapped_artist_library_tracks", { name: card.name, performerId: card.performerId ?? null }).then((songs) => ({ songs }))
    ).catch((err) => ({ songs: [], err: String(err) })));
  const rowOf = (song) => {
    const row = document.createElement("div");
    row.className = "wrapped-artist-track";
    // (the album's cover plays the song: a play mark shows over it under
    // the pointer)
    const play = wrappedArt(song.imageKey, 96, song.album || song.title);
    play.classList.add("wrapped-artist-track-art");
    play.title = "Play now";
    const mark = document.createElement("span");
    mark.className = "wrapped-artist-track-play";
    mark.innerHTML = WRAPPED_PLAY_ICON;
    play.append(mark);
    play.addEventListener("click", () => {
      if (!zone) return wrappedToast("Pick a zone first.");
      withTrackHandle(song, (handle) => send("library_play_track", { zoneId: zone.zoneId, handle }));
    });
    const text = document.createElement("span");
    text.className = "wrapped-artist-track-text";
    const name = document.createElement("span");
    name.className = "wrapped-artist-track-title link";
    name.textContent = song.title;
    name.addEventListener("click", (event) => {
      event.stopPropagation();
      withTrackHandle(song, (handle) =>
        wrappedPlayMenu(name, {
          what: "song",
          handle,
          seed: { kind: "song", handle, title: song.title, artist: card.name, album: song.album || "", imageKey: song.imageKey ?? card.imageKey },
          radio: { tracks: [handle] },
        }),
      );
    });
    const sub = document.createElement("span");
    sub.className = "wrapped-artist-track-sub";
    const on = document.createElement("span");
    on.textContent = song.album ? `on ${song.album}` : "";
    const open = song.albumId != null ? { page: "album", albumId: song.albumId } : song.albumHandle ? { page: "album", handle: song.albumHandle } : null;
    if (open) {
      on.classList.add("link");
      on.addEventListener("click", () => openWrappedPage(open));
    }
    sub.append(on);
    if (song.plays) sub.append(` \u00b7 ${song.plays} play${song.plays === 1 ? "" : "s"}`);
    text.append(name, sub);
    const length = document.createElement("span");
    length.className = "wrapped-track-length";
    length.textContent = song.lengthSeconds ? formatTime(song.lengthSeconds) : "";
    row.append(play, text, length);
    // (a click anywhere on the row is a click on the song: only its name took one before, with no
    // hand over the rest of the row and nothing lit under the pointer)
    wholeRowOpens(row, name);
    if (song.unavailable) markUnavailable(row, name);
    return row;
  };
  const show = async () => {
    const tab = artistTracksTab;
    for (const pill of tabs.children) pill.classList.toggle("selected", pill.dataset.tab === tab);
    const list = await load(tab);
    if (ticket !== wrappedTicket || tab !== artistTracksTab) return;
    const WORDS = {
      popular: list.by === "lastfm" ? "" : "In Roon's own order: Last.fm doesn't list these songs, or Last.fm is switched off (Wrapped's Settings, General, Advanced).",
      library: "",
    };
    const none = { popular: "Roon offers no songs for this artist.", library: "None of this artist's songs is in your library copy." };
    note.replaceChildren();
    if (list.err) note.append(wrappedNote(list.err, "wrapped-note error"));
    else if (!list.songs.length) note.append(wrappedNote(none[tab]));
    else if (WORDS[tab]) note.append(wrappedNote(WORDS[tab]));
    grid.replaceChildren(...list.songs.slice(0, all ? 30 : SHOWN).map(rowOf));
    more.hidden = list.songs.length <= SHOWN;
    more.textContent = all ? "Less" : "More";
  };
  for (const [tab, label] of [
    ["popular", "Popular"],
    ["library", "My Library"],
  ]) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.tab = tab;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      artistTracksTab = tab;
      show();
    });
    tabs.append(pill);
  }
  more.addEventListener("click", () => {
    all = !all;
    show();
  });
  more.hidden = true;
  show();
}

// A song's row (the Tracks page, playlists, tags, Listen Later). `opts`:
// `play` replaces what the play button does, `extra(row)` adds buttons at
// the end, `menu` adds to the song's menu
function libraryTrackRow(t, opts) {
  opts = opts && typeof opts === "object" ? opts : {};
  const row = document.createElement("div");
  row.className = "wrapped-track wrapped-library-track";
  row.append(
    wrappedIconButton(WRAPPED_PLAY_ICON, opts.playTitle || "Play now", () => {
      if (!zone) return wrappedToast("Pick a zone first.");
      if (opts.play) return opts.play(t);
      withTrackHandle(t, (handle) => send("library_play_track", { zoneId: zone.zoneId, handle }));
    }, "wrapped-track-play"),
  );
  row.append(wrappedArt(t.imageKey, 80, t.album || t.title));
  const title = document.createElement("span");
  title.className = "wrapped-track-title link";
  title.textContent = t.title;
  title.addEventListener("click", (event) => {
    event.stopPropagation();
    withTrackHandle(t, (handle) =>
      wrappedPlayMenu(title, {
        what: "song",
        handle,
        seed: { kind: "song", handle, title: t.title, artist: (t.artist || "").split(/ \/ |, /)[0], album: t.album || "", imageKey: t.imageKey },
        radio: { tracks: [handle] },
      }),
    );
  });
  const artist = document.createElement("span");
  artist.className = `wrapped-track-by${t.performerId != null ? " link" : ""}`;
  artist.textContent = t.artist;
  if (t.performerId != null) artist.addEventListener("click", () => openWrappedPage({ page: "artist", performerId: t.performerId, name: t.artist }));
  const album = document.createElement("span");
  album.className = `wrapped-track-on${t.albumId != null ? " link" : ""}`;
  album.textContent = t.album;
  if (t.albumId != null) album.addEventListener("click", () => openWrappedPage({ page: "album", albumId: t.albumId }));
  // The heart works on the copy's state and asks Roon for the handle on a
  // click (the row then remembers Roon's answer)
  // (a playlist's or tag's song that isn't in the library says so, `inLibrary` false: it has a + that adds
  // it, as on an album page; the Tracks page's songs, from the library's copy, are all in it)
  const heart = wrappedHeart({ inLibrary: t.inLibrary !== false, favorite: t.favorite }, async (favorite) => {
    const handle = t.handle ?? (await invoke("library_track_handle", { trackId: t.trackId }));
    const next = t.inLibrary === false ? await invoke("library_track_add", { handle }) : await invoke("library_track_heart", { handle, favorite });
    t.inLibrary = next.inLibrary;
    t.favorite = next.favorite;
    return { inLibrary: next.inLibrary, favorite: next.favorite };
  });
  const length = document.createElement("span");
  length.className = "wrapped-track-length";
  length.textContent = t.lengthSeconds ? formatTime(t.lengthSeconds) : "";
  // Date added: Roon's, or the first Last.fm scrobble when that's earlier
  // (marked); "Unknown" when neither says
  const added = document.createElement("span");
  added.className = "wrapped-track-added";
  if (t.addedAt) {
    added.textContent = new Date(t.addedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
    if (t.addedFrom === "lastfm") {
      const tag = document.createElement("span");
      tag.className = "wrapped-track-added-from";
      tag.textContent = "Last.fm";
      added.append(tag);
      added.title = "First scrobbled on Last.fm (earlier than Roon's import date)";
    } else added.title = "Added to Roon";
  } else {
    added.textContent = "Unknown";
    added.classList.add("unknown");
  }
  const year = document.createElement("span");
  year.className = "wrapped-track-year";
  year.textContent = t.year || "";
  if (opts.columns) {
    // The Tracks page: its chosen columns in its order, the heart last
    const text = (className, value, tip) => {
      const cell = document.createElement("span");
      cell.className = className;
      cell.textContent = value ?? "";
      if (tip && value) cell.title = value;
      return cell;
    };
    const day = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");
    const service = { qobuz: "Qobuz", tidal: "TIDAL", streaming: "Streaming" }[t.source] || "";
    const albumArtist = text(`wrapped-track-by${t.performerId != null ? " link" : ""}`, t.albumArtist, true);
    if (t.performerId != null) albumArtist.addEventListener("click", () => openWrappedPage({ page: "artist", performerId: t.performerId, name: t.albumArtist }));
    const cells = {
      number: () => text("wrapped-track-num", t.trackNumber ? (t.mediaNumber > 1 ? `${t.mediaNumber}-${t.trackNumber}` : String(t.trackNumber)) : ""),
      title: () => title,
      artist: () => artist,
      albumartist: () => albumArtist,
      composer: () => text("wrapped-track-by", t.composer, true),
      album: () => album,
      year: () => year,
      added: () => added,
      format: () => text("wrapped-track-small", t.format, true),
      dr: () => text("wrapped-track-small wrapped-track-center", t.dynamicRange != null ? String(Math.round(t.dynamicRange)) : ""),
      plays: () => text("wrapped-track-small wrapped-track-center", t.plays ? String(t.plays) : ""),
      lastplayed: () => text("wrapped-track-small", day(t.lastPlayed)),
      path: () => text("wrapped-track-by", t.path || service, true),
      length: () => length,
      heart: () => heart,
    };
    row.classList.add("wrapped-track-grid");
    for (const column of opts.columns) {
      const cell = cells[column.key]();
      if (column.key !== "heart") cell.classList.add("wrapped-track-cell");
      row.append(cell);
    }
  } else {
    row.append(title, artist, album, year, added, heart, length);
  }
  if (opts.extra) opts.extra(row);
  wholeRowOpens(row, title);
  title.append(trackEq());
  if (t.unavailable) markUnavailable(row, title);
  return row;
}

// A song Roon shows as "Unavailable" (its file is gone, or the streaming service dropped it; client.rs,
// track_unavailable): the same red word over its title, the row dimmed, and a click on it does nothing
// (but a playlist's X, which takes it out)
function markUnavailable(row, title) {
  if (!title || row.classList.contains("unavailable")) return;
  row.classList.add("unavailable");
  title.classList.add("unavailable-title");
  const tag = document.createElement("span");
  tag.className = "unavailable-tag";
  tag.textContent = "Unavailable";
  title.prepend(tag);
  row.addEventListener(
    "click",
    (event) => {
      if (event.target.closest?.(".wrapped-row-remove")) return;
      event.stopImmediatePropagation();
      event.preventDefault();
    },
    true,
  );
}

// A click anywhere on a song's row (not on its buttons or links) does what
// a click on its title does: the song's menu
function wholeRowOpens(row, title) {
  row.classList.add("clickable");
  row.addEventListener("click", (event) => {
    if (event.target.closest("button, a, input, .link")) return;
    event.stopPropagation();
    title.click();
  });
}

// Shuffle library (shuffle.rs): 50 songs as a fresh queue, kept topped up
// as you listen; the hearts switch makes it hearted songs only; "Skip
// played" leaves out what was played lately (today by default)
const SHUFFLE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-7.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.289 1.725l.359.45"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/></svg>';
const SHUFFLE_RECENT = [
  ["today", "Today"],
  ["3", "Last 3 days"],
  ["7", "Last 7 days"],
  ["30", "Last 30 days"],
  ["90", "Last 90 days"],
  ["off", "Off"],
];
function shuffleControls(entry, ticket) {
  const box = document.createElement("div");
  box.className = "wrapped-shuffle";
  const btn = document.createElement("button");
  btn.className = "wrapped-button small wrapped-shuffle-btn";
  const skip = document.createElement("label");
  skip.className = "wrapped-shuffle-skip";
  const select = document.createElement("select");
  select.className = "wrapped-shuffle-select";
  for (const [value, label] of SHUFFLE_RECENT) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    select.append(o);
  }
  select.value = entry.recent;
  select.addEventListener("change", () => {
    entry.recent = select.value;
    saveTracksView(entry);
  });
  const skipText = document.createElement("span");
  skipText.textContent = "Skip played:";
  skip.append(skipText, select);
  hoverTip(skip, "Songs played in this window are left out of the shuffle. Today: played since midnight. Off: anything goes. A song never comes twice in one shuffle, and no artist twice within 50 songs.");
  const note = document.createElement("span");
  note.className = "wrapped-shuffle-note";
  const paint = (st) => {
    const mine = st.running && (!zone || st.zoneId === zone.zoneId);
    btn.innerHTML = `${SHUFFLE_ICON}<span>${mine ? "Stop shuffle" : "Shuffle"}</span>`;
    btn.classList.toggle("on", mine);
    btn.title = mine ? "Stop adding songs (the queue stays)" : `Shuffle your ${entry.hearts ? "hearted tracks" : "library"}: 50 songs, topped up as you listen`;
    note.textContent = mine ? `Shuffling${st.heartsOnly ? " hearted tracks" : ""}: ${st.added} songs queued so far` : st.ended || "";
    note.title = note.textContent;
  };
  btn.addEventListener("click", async () => {
    if (btn.classList.contains("on")) {
      paint(await invoke("wrapped_shuffle_stop"));
      return;
    }
    if (!zone) return wrappedToast("Pick a zone first.");
    btn.disabled = true;
    note.textContent = "Picking songs...";
    try {
      const st = await invoke("wrapped_shuffle_start", {
        options: { zoneId: zone.zoneId, heartsOnly: !!entry.hearts, recent: entry.recent, tzOffsetMin: new Date().getTimezoneOffset() },
      });
      paint(st);
      wrappedToast(`Shuffling ${entry.hearts ? "your hearted tracks" : "your library"} on ${zone.name}`);
    } catch (err) {
      note.textContent = "";
      wrappedToast(String(err));
    } finally {
      btn.disabled = false;
    }
  });
  invoke("wrapped_shuffle_status").then(paint).catch(() => paint({}));
  listen("wrapped-shuffle", (event) => {
    if (ticket === wrappedTicket) paint(event.payload);
  }).then((unlisten) => {
    const stop = setInterval(() => {
      if (ticket !== wrappedTicket) {
        unlisten();
        clearInterval(stop);
      }
    }, 2000);
  });
  box.append(btn, skip, note);
  return box;
}

// The Tracks page's sort, direction and hearts switch, kept between visits
const TRACKS_VIEW_KEY = "wrapped-tracks-view";
function loadTracksView() {
  try {
    return JSON.parse(localStorage.getItem(TRACKS_VIEW_KEY)) || {};
  } catch {
    return {};
  }
}
function saveTracksView(entry) {
  try {
    localStorage.setItem(
      TRACKS_VIEW_KEY,
      JSON.stringify({ sort: entry.sort, dir: entry.dir, hearts: entry.hearts, recent: entry.recent, order: entry.order, shown: entry.shown, heartColumn: true }),
    );
  } catch {}
}

// The Tracks page's columns, in their default order: heading, name in the
// Columns list, grid width, sort (and which way it starts), and whether it
// shows to start with. Track name always shows.
const TRACK_COLUMNS = [
  { key: "number", head: "#", name: "Track number", width: "44px", first: "up", center: true },
  { key: "title", head: "Track", name: "Track name", width: "minmax(0, 2fr)", first: "up", on: true, locked: true },
  { key: "artist", head: "Artist", name: "Artist", width: "minmax(0, 1.2fr)", first: "up", on: true },
  { key: "albumartist", head: "Album artist", name: "Album artist", width: "minmax(0, 1.2fr)", first: "up" },
  { key: "composer", head: "Composer", name: "Composer", width: "minmax(0, 1.2fr)", first: "up" },
  { key: "album", head: "Album", name: "Album", width: "minmax(0, 1.2fr)", first: "up", on: true },
  { key: "year", head: "Year", name: "Year", width: "56px", first: "down", on: true },
  { key: "added", head: "Date added", name: "Date added", width: "132px", first: "down", on: true },
  { key: "format", head: "Format", name: "Format", width: "100px", first: "down" },
  { key: "dr", head: "DR", name: "Dynamic range", width: "48px", first: "down", center: true },
  { key: "plays", head: "Plays", name: "Plays", width: "56px", first: "down", center: true },
  { key: "lastplayed", head: "Last played", name: "Last played", width: "116px", first: "down" },
  { key: "path", head: "File name", name: "File name", width: "minmax(0, 1.4fr)", first: "up" },
  { key: "length", head: "Length", name: "Length", width: "64px", first: "down", on: true },
  { key: "heart", head: "\u2665", name: "Heart", width: "auto", first: "down", on: true, center: true },
];

// The Columns list: a switch per column; `onChange` redraws the page
function wrappedColumnsMenu(entry, onChange, save = saveTracksView) {
  const box = document.createElement("div");
  box.className = "wrapped-columns";
  const btn = document.createElement("button");
  btn.className = "wrapped-tool-btn";
  btn.innerHTML = `${COLUMNS_ICON}<span>Columns</span>`;
  btn.title = "Choose the columns";
  const menu = document.createElement("div");
  menu.className = "wrapped-columns-menu";
  menu.hidden = true;
  const paint = () => {
    menu.replaceChildren();
    for (const column of TRACK_COLUMNS) {
      const on = column.locked || entry.shown.includes(column.key);
      const item = document.createElement("button");
      item.className = `wrapped-columns-item${column.locked ? " locked" : ""}`;
      item.setAttribute("role", "switch");
      item.setAttribute("aria-checked", String(on));
      const name = document.createElement("span");
      name.textContent = column.name;
      const knob = document.createElement("span");
      knob.className = `wrapped-switch${on ? " on" : ""}`;
      item.append(name, knob);
      if (column.locked) item.title = "Always shown";
      else {
        item.addEventListener("click", () => {
          entry.shown = on ? entry.shown.filter((k) => k !== column.key) : [...entry.shown, column.key];
          save(entry);
          paint();
          onChange();
        });
      }
      menu.append(item);
    }
  };
  // (closes on a click anywhere else, or Escape)
  const close = (event) => {
    if (!box.isConnected) return document.removeEventListener("pointerdown", close, true);
    if (event.type === "keydown" ? event.key === "Escape" : !box.contains(event.target)) {
      menu.hidden = true;
      btn.classList.remove("on");
    }
  };
  btn.addEventListener("click", () => {
    menu.hidden = !menu.hidden;
    btn.classList.toggle("on", !menu.hidden);
    if (!menu.hidden) paint();
  });
  document.addEventListener("pointerdown", close, true);
  menu.addEventListener("keydown", close);
  box.append(btn, menu);
  return box;
}

WRAPPED_PAGES.tracks = async function (entry) {
  wrappedHeading("Tracks", "Every track in your library");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  let tracks;
  try {
    tracks = await invoke("wrapped_library_tracks");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  if (!tracks.length) return wrappedLibraryRead(ticket, renderWrapped);
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  // Each ascending (A to Z, oldest first); a direction flips it. Tracks
  // without a year or date stay at the end either way.
  const last = (key) => (a, b) => (a[key] ? 0 : 1) - (b[key] ? 0 : 1);
  const sorts = {
    title: (a, b) => byName(a.title, b.title) || byName(a.artist, b.artist),
    artist: (a, b) => byName(a.artist, b.artist) || (a.year || 0) - (b.year || 0) || byName(a.album, b.album) || byName(a.title, b.title),
    album: (a, b) => byName(a.album, b.album) || byName(a.artist, b.artist) || byName(a.title, b.title),
    year: (a, b) => (a.year || 0) - (b.year || 0) || byName(a.artist, b.artist) || byName(a.album, b.album),
    added: (a, b) => (a.addedAt || 0) - (b.addedAt || 0) || byName(a.artist, b.artist) || byName(a.album, b.album),
    length: (a, b) => (a.lengthSeconds || 0) - (b.lengthSeconds || 0) || byName(a.title, b.title),
    number: (a, b) => byName(a.album, b.album) || (a.mediaNumber || 0) - (b.mediaNumber || 0) || (a.trackNumber || 0) - (b.trackNumber || 0),
    albumartist: (a, b) => byName(a.albumArtist || "", b.albumArtist || "") || (a.year || 0) - (b.year || 0) || byName(a.album, b.album) || (a.trackNumber || 0) - (b.trackNumber || 0),
    composer: (a, b) => byName(a.composer || "", b.composer || "") || byName(a.title, b.title),
    format: (a, b) => byName(a.format || "", b.format || "") || byName(a.artist, b.artist),
    dr: (a, b) => (a.dynamicRange ?? 0) - (b.dynamicRange ?? 0) || byName(a.artist, b.artist),
    plays: (a, b) => (a.plays || 0) - (b.plays || 0) || byName(a.artist, b.artist),
    lastplayed: (a, b) => (a.lastPlayed || 0) - (b.lastPlayed || 0) || byName(a.artist, b.artist),
    path: (a, b) => byName(a.path || "", b.path || ""),
    heart: (a, b) => (a.favorite ? 1 : 0) - (b.favorite ? 1 : 0) || byName(b.artist, a.artist) || byName(b.title, a.title),
  };
  // (a column's empty rows stay at the end either way)
  const missing = {
    year: last("year"),
    added: last("addedAt"),
    number: last("trackNumber"),
    albumartist: last("albumArtist"),
    composer: last("composer"),
    format: last("format"),
    dr: (a, b) => (a.dynamicRange == null) - (b.dynamicRange == null),
    lastplayed: last("lastPlayed"),
    path: last("path"),
  };
  // How each sort starts: names A to Z, years and dates newest first
  const firstDir = Object.fromEntries(TRACK_COLUMNS.map((c) => [c.key, c.first]));
  const saved = loadTracksView();
  // The columns: the saved order and choice, new columns where they belong
  entry.order ||= columnOrder(saved.order, TRACK_COLUMNS.map((c) => c.key));
  entry.shown ||= Array.isArray(saved.shown) ? saved.shown.filter((k) => firstDir[k]) : TRACK_COLUMNS.filter((c) => c.on).map((c) => c.key);
  if (!entry.shown.includes("title")) entry.shown.push("title");
  // (the heart became a column in 1.5.0: shown for views saved before)
  if (Array.isArray(saved.shown) && !saved.heartColumn && !entry.shown.includes("heart")) entry.shown.push("heart");
  entry.sort ||= sorts[saved.sort] ? saved.sort : "artist";
  entry.dir ||= saved.dir === "up" || saved.dir === "down" ? saved.dir : firstDir[entry.sort];
  entry.hearts ??= !!saved.hearts;
  entry.recent ||= saved.recent || "today";
  entry.filter ||= "";
  const hearted = tracks.filter((t) => t.favorite).length;
  const total = tracks.length.toLocaleString();
  wrappedHeading("Tracks", hearted ? `${hearted.toLocaleString()} hearted tracks, of ${total} tracks in your library` : `${total} tracks in your library`);
  // Column headers, like Roon's: a click sorts by the column, again
  // reverses it (the arrow says which way); with the wrench on, a heading
  // is dragged onto another to move its column
  const header = document.createElement("div");
  const tracksBox = document.createElement("div");
  tracksBox.className = "wrapped-tracks-box";
  const spacer = (el) => {
    el.classList.add("wrapped-header-spacer");
    el.setAttribute("aria-hidden", "true");
    el.tabIndex = -1;
    return el;
  };
  const byKey = new Map(TRACK_COLUMNS.map((c) => [c.key, c]));
  const visible = () => entry.order.filter((k) => entry.shown.includes(k)).map((k) => byKey.get(k));
  const tools = document.createElement("div");
  tools.className = "wrapped-track-tools";
  // (the Columns list is made once, so it stays open while switches flip)
  const wrenchSlot = document.createElement("div");
  wrenchSlot.className = "wrapped-wrench-slot";
  tools.append(wrenchSlot, wrappedColumnsMenu(entry, () => show()));
  const paintTools = () => {
    wrenchSlot.replaceChildren(
      wrappedWrench(
        !!entry.editing,
        () => {
          entry.editing = !entry.editing;
          show();
        },
        () => {
          entry.order = TRACK_COLUMNS.map((c) => c.key);
          saveTracksView(entry);
          show();
        },
      ),
    );
  };
  const buildHeader = (columns) => {
    header.className = `wrapped-track wrapped-library-track wrapped-track-header wrapped-track-grid${entry.editing ? " editing" : ""}`;
    header.replaceChildren(spacer(wrappedIconButton(WRAPPED_PLAY_ICON, "", () => {}, "wrapped-track-play")), spacer(wrappedArt(null, 80, "")));
    for (const column of columns) {
      const cell = document.createElement("button");
      cell.className = `wrapped-track-cell wrapped-sort-head wrapped-track-head-${column.key}${column.center ? " wrapped-track-center" : ""}${column.key === "length" ? " wrapped-track-length" : ""}`;
      cell.dataset.sort = column.key;
      const text = document.createElement("span");
      text.textContent = column.head;
      if (column.head !== column.name) cell.setAttribute("aria-label", column.name);
      if (column.key === "heart") cell.classList.add("wrapped-track-head-heart");
      const dir = document.createElement("span");
      dir.className = "wrapped-sort-dir";
      cell.append(text, dir);
      const on = column.key === entry.sort;
      cell.classList.toggle("selected", on && !entry.editing);
      dir.textContent = on && !entry.editing ? (entry.dir === "up" ? "▴" : "▾") : "";
      if (entry.editing) {
        cell.title = "Drag onto another heading to move this column";
        columnDraggable(cell, column.key, (from, to) => {
          entry.order = columnMoved(entry.order, from, to);
          saveTracksView(entry);
          show();
        });
      } else {
        cell.title = on ? "Click again to reverse" : `Sort by ${column.name.toLowerCase()}`;
        cell.addEventListener("click", () => {
          if (entry.sort === column.key) entry.dir = entry.dir === "up" ? "down" : "up";
          else {
            entry.sort = column.key;
            entry.dir = firstDir[column.key];
          }
          saveTracksView(entry);
          show();
        });
      }
      header.append(cell);
    }
  };
  const holder = document.createElement("div");
  // Only the hearted ones (as the copy last saw them)
  const hearts = document.createElement("button");
  hearts.className = "wrapped-hearts-filter";
  hearts.innerHTML = HEART_ICONS;
  hearts.title = "Only hearted tracks";
  const show = () => {
    const columns = visible();
    tracksBox.style.setProperty("--track-columns", ["auto", "36px", ...columns.map((c) => c.width)].join(" "));
    tracksBox.classList.toggle("editing", !!entry.editing);
    buildHeader(columns);
    paintTools();
    hearts.classList.toggle("on", entry.hearts);
    const f = entry.filter;
    let list = entry.hearts ? tracks.filter((t) => t.favorite) : tracks.slice();
    if (f) {
      const has = (v) => (v || "").toLowerCase().includes(f);
      list = list.filter((t) => has(t.title) || has(t.artist) || has(t.album) || has(t.albumArtist) || has(t.composer));
    }
    const by = sorts[entry.sort];
    const flip = entry.dir === "down" ? -1 : 1;
    const end = missing[entry.sort];
    list.sort((a, b) => (end && end(a, b)) || flip * by(a, b));
    holder.replaceChildren(wrappedLazyList(list, (t) => libraryTrackRow(t, { columns }), "wrapped-tracks", 150));
    if (!list.length) holder.replaceChildren(wrappedNote(entry.hearts ? "No hearted track matches." : "No track by that name."));
  };
  hearts.addEventListener("click", () => {
    entry.hearts = !entry.hearts;
    saveTracksView(entry);
    show();
  });
  const filter = wrappedFilter("Filter tracks", (text) => {
    entry.filter = text;
    show();
  });
  filter.value = entry.filter;
  const row = document.createElement("div");
  row.className = "wrapped-tabs-row";
  row.append(shuffleControls(entry, ticket), hearts, filter, tools);
  tracksBox.append(header, holder);
  wrappedBody.append(row, tracksBox);
  show();
};


// ----- A playlist, Tags, Listen Later (Roon's own lists) -----

// A song list's "Play" from its start
function wrappedPlayAll(label, run) {
  const btn = document.createElement("button");
  btn.className = "wrapped-button small wrapped-play-all";
  btn.innerHTML = `${WRAPPED_PLAY_ICON}<span>${label}</span>`;
  btn.addEventListener("click", async () => {
    if (!zone) return wrappedToast("Pick a zone first.");
    btn.disabled = true;
    try {
      await run();
    } catch (err) {
      wrappedToast(String(err));
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

WRAPPED_PAGES.playlist = async function (entry) {
  const name = (entry.name || "Playlist").startsWith(WRAPPED_PREFIX) ? entry.name.slice(WRAPPED_PREFIX.length) : entry.name || "Playlist";
  wrappedHeading(name, "Playlist");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let songs;
  let card = null;
  let failed = null;
  [songs, card] = await Promise.all([
    invoke("library_playlist_tracks", { handle: entry.handle }).catch((err) => {
      failed = err;
      return null;
    }),
    invoke("library_playlists").then((all) => all.find((p) => p.handle === entry.handle) || null).catch(() => null),
  ]);
  if (ticket !== wrappedTicket) return;
  if (!songs) {
    // A smart playlist (rules, no list of its own) can't be read the way the others are yet: it plays
    if (card?.kind !== "smart") return wrappedFailed(failed);
    wrappedBody.replaceChildren();
    const actions = document.createElement("div");
    actions.className = "wrapped-actions";
    actions.append(
      wrappedPlayAll("Play", async () => {
        await invoke("library_play_playlist", { zoneId: zone.zoneId, handle: entry.handle });
        wrappedToast(`Playing ${name} on ${zone.name}`);
      }),
    );
    wrappedBody.append(actions, wrappedNote("This is a smart playlist: Roon fills it by its rules, and Wrapped can't list its songs yet. It plays from here, and Roon's own Playlists page shows what's in it."));
    return;
  }
  const editable = card ? !card.readOnly : true;
  const paint = () => {
    const length = songs.reduce((sum, s) => sum + (s.lengthSeconds || 0), 0);
    wrappedHeading(name, `${songs.length.toLocaleString()} song${songs.length === 1 ? "" : "s"}${length ? `, ${formatLongTime(length)}` : ""}`);
    wrappedBody.replaceChildren();
    const actions = document.createElement("div");
    actions.className = "wrapped-actions";
    actions.append(
      wrappedPlayAll("Play", async () => {
        await invoke("library_play_playlist_from", { zoneId: zone.zoneId, handle: entry.handle, item: null });
        wrappedToast(`Playing ${name} on ${zone.name}`);
      }),
    );
    // Whose it is (while "Only this profile's playlists" is on): Roon's word on who made it, or the
    // profile it was given to here; "Everyone" shows it to all
    if (card && wrappedSettings?.ownPlaylistsOnly && profileState.profiles.length > 1) {
      const whose = document.createElement("label");
      whose.className = "wrapped-playlist-whose";
      whose.title = "Which profile sees this playlist while \"Only this profile's playlists\" is on";
      const pick = document.createElement("select");
      pick.className = "wrapped-shuffle-select";
      const made = profileState.profiles.find((p) => p.id === card.profileId);
      pick.append(new Option(made ? `As Roon has it (${made.name})` : "As Roon has it (everyone)", "roon"));
      for (const p of profileState.profiles) pick.append(new Option(p.name, p.id));
      pick.append(new Option("Everyone", ""));
      const given = wrappedSettings.playlistProfiles?.[playlistKey(card)];
      pick.value = given == null ? "roon" : given;
      pick.addEventListener("change", async () => {
        const all = { ...(wrappedSettings.playlistProfiles || {}) };
        if (pick.value === "roon") delete all[playlistKey(card)];
        else all[playlistKey(card)] = pick.value;
        try {
          wrappedSettings = await invoke("wrapped_settings_update", { changes: { playlistProfiles: all } });
          wrappedToast(pick.value === "roon" ? "Back to what Roon says" : pick.value ? `Now ${pick.selectedOptions[0].textContent}'s playlist` : "Now everyone's playlist");
          if (!wrappedSide.hidden) fillWrappedSide();
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      whose.append("Assign to profile ", pick);
      actions.append(whose);
    }
    // (delete the playlist: two clicks, then back to where you came from)
    if (editable) {
      const del = wrappedIconButton(TRASH_ICON, "Delete this playlist", async () => {
        if (del.dataset.armed !== "1") {
          del.dataset.armed = "1";
          del.classList.add("armed");
          wrappedToast(`Click the bin again to delete "${name}"`);
          setTimeout(() => {
            delete del.dataset.armed;
            del.classList.remove("armed");
          }, 4000);
          return;
        }
        del.classList.add("busy");
        try {
          await invoke("library_delete_playlist", { handle: entry.handle });
          wrappedToast(`Deleted "${name}"`);
          fillWrappedSide();
          if (wrappedStack.length > 1) {
            wrappedBackPage();
            // (no way forward to a playlist that's gone)
            wrappedForward.pop();
          } else {
            openWrappedPage({ page: "playlists" });
          }
        } catch (err) {
          wrappedToast(String(err));
          del.classList.remove("busy");
        }
      }, "wrapped-delete");
      actions.append(del);
    }
    wrappedBody.append(actions);
    if (!songs.length) return wrappedBody.append(wrappedNote("This playlist is empty."));
    // Play goes on through the playlist from the song; X takes it out
    const remove = (song) =>
      wrappedIconButton(CLOSE_ICON, "Remove from this playlist", async () => {
        try {
          songs = await invoke("library_playlist_remove", { handle: entry.handle, items: [song.itemHandle] });
          wrappedToast(`Took "${song.title}" out of ${name}`);
          if (ticket === wrappedTicket) paint();
        } catch (err) {
          wrappedToast(String(err));
        }
      }, "wrapped-row-remove");
    // The songs, in columns as the Tracks page has them: chosen in Columns and moved with the wrench, the
    // same for every playlist (kept on this PC). A click on a heading sorts by it, again reverses it, and
    // a third time puts the playlist's own order back. A search box, and your Roon tags as a filter once
    // a song here carries one.
    const cols = playlistColumns();
    const byKey = new Map(TRACK_COLUMNS.map((c) => [c.key, c]));
    const value = {
      title: (t) => t.title,
      artist: (t) => t.artist,
      albumartist: (t) => t.albumArtist,
      composer: (t) => t.composer,
      album: (t) => t.album,
      format: (t) => t.format,
      path: (t) => t.path,
      year: (t) => t.year || 0,
      added: (t) => t.addedAt || 0,
      length: (t) => t.lengthSeconds || 0,
      number: (t) => (t.mediaNumber || 0) * 1000 + (t.trackNumber || 0),
      dr: (t) => t.dynamicRange ?? 0,
      plays: (t) => t.plays || 0,
      lastplayed: (t) => t.lastPlayed || 0,
      heart: (t) => (t.favorite ? 1 : 0),
    };
    const compare = (key) => (x, y) => {
      const [p, q] = [value[key](x), value[key](y)];
      return typeof p === "number" && typeof q === "number" ? p - q : String(p || "").localeCompare(String(q || ""), undefined, { sensitivity: "base", numeric: true });
    };
    entry.filter ||= "";
    const tagNames = [...new Set(songs.flatMap((t) => (t.tags || []).map((g) => g.name)))].sort((x, y) => x.localeCompare(y));
    if (!tagNames.includes(entry.tag)) entry.tag = "";
    const header = document.createElement("div");
    const box = document.createElement("div");
    box.className = "wrapped-tracks-box";
    const holder = document.createElement("div");
    const wrenchSlot = document.createElement("div");
    wrenchSlot.className = "wrapped-wrench-slot";
    const spacer = (el) => {
      el.classList.add("wrapped-header-spacer");
      el.setAttribute("aria-hidden", "true");
      el.tabIndex = -1;
      return el;
    };
    const show = () => {
      const columns = cols.order.filter((k) => cols.shown.includes(k)).map((k) => byKey.get(k));
      // (the play button, the cover, the columns, and the X of a playlist that can be changed)
      box.style.setProperty("--track-columns", ["auto", "36px", ...columns.map((c) => c.width), ...(editable ? ["auto"] : [])].join(" "));
      box.classList.toggle("editing", !!cols.editing);
      wrenchSlot.replaceChildren(
        wrappedWrench(
          !!cols.editing,
          () => {
            cols.editing = !cols.editing;
            show();
          },
          () => {
            cols.order = TRACK_COLUMNS.map((c) => c.key);
            savePlaylistColumns(cols);
            show();
          },
        ),
      );
      header.className = `wrapped-track wrapped-library-track wrapped-track-header wrapped-track-grid${cols.editing ? " editing" : ""}`;
      header.replaceChildren(spacer(wrappedIconButton(WRAPPED_PLAY_ICON, "", () => {}, "wrapped-track-play")), spacer(wrappedArt(null, 80, "")));
      for (const column of columns) {
        const cell = document.createElement("button");
        cell.className = `wrapped-track-cell wrapped-sort-head wrapped-track-head-${column.key}${column.center ? " wrapped-track-center" : ""}${column.key === "length" ? " wrapped-track-length" : ""}`;
        const text = document.createElement("span");
        text.textContent = column.head;
        if (column.key === "heart") cell.classList.add("wrapped-track-head-heart");
        const dir = document.createElement("span");
        dir.className = "wrapped-sort-dir";
        cell.append(text, dir);
        const on = column.key === entry.sort;
        cell.classList.toggle("selected", on && !cols.editing);
        dir.textContent = on && !cols.editing ? (entry.dir === "up" ? "\u25B4" : "\u25BE") : "";
        if (cols.editing) {
          cell.title = "Drag onto another heading to move this column";
          columnDraggable(cell, column.key, (from, to) => {
            cols.order = columnMoved(cols.order, from, to);
            savePlaylistColumns(cols);
            show();
          });
        } else {
          cell.title = on ? (entry.dir === column.first ? "Click again to reverse" : "Click again for the playlist's own order") : `Sort by ${column.name.toLowerCase()}`;
          cell.addEventListener("click", () => {
            if (entry.sort !== column.key) [entry.sort, entry.dir] = [column.key, column.first];
            else if (entry.dir === column.first) entry.dir = column.first === "up" ? "down" : "up";
            else entry.sort = null;
            show();
          });
        }
        header.append(cell);
      }
      const f = entry.filter;
      const has = (v) => (v || "").toLowerCase().includes(f);
      let list = songs.filter((t) => (!f || has(t.title) || has(t.artist) || has(t.album) || has(t.albumArtist) || has(t.composer)) && (!entry.tag || (t.tags || []).some((g) => g.name === entry.tag)));
      if (entry.sort && value[entry.sort]) {
        const flip = entry.dir === "down" ? -1 : 1;
        const by = compare(entry.sort);
        list = list.slice().sort((x, y) => flip * by(x, y));
      }
      wrappedTrackRows = [];
      if (!list.length) return holder.replaceChildren(wrappedNote("No song here matches."));
      holder.replaceChildren(
        wrappedLazyList(
          list,
          (song) => {
            const row = libraryTrackRow(song, {
              columns,
              playTitle: "Play from here",
              play: () =>
                invoke("library_play_playlist_from", { zoneId: zone.zoneId, handle: entry.handle, item: song.itemHandle })
                  .then(() => wrappedToast(`Playing ${name} from "${song.title}"`))
                  .catch((err) => wrappedToast(String(err))),
              extra: editable ? (row) => row.append(remove(song)) : null,
            });
            // (the playing song lit, as on an album page: the rows are made as the list is scrolled, so each
            // joins the ones markWrappedPlaying goes over as it comes)
            if (song.trackId != null) {
              const own = { row, ids: [song.trackId] };
              wrappedTrackRows.push(own);
              markWrappedPlaying([own]);
            }
            return row;
          },
          "wrapped-tracks",
          150,
        ),
      );
    };
    const find = wrappedFilter("Search this playlist", (text) => {
      entry.filter = text;
      show();
    });
    find.value = entry.filter;
    const tools = document.createElement("div");
    tools.className = "wrapped-track-tools";
    tools.append(wrenchSlot, wrappedColumnsMenu(cols, () => show(), savePlaylistColumns));
    const toolRow = document.createElement("div");
    toolRow.className = "wrapped-tabs-row wrapped-playlist-row";
    toolRow.append(find);
    if (tagNames.length) {
      const pick = document.createElement("select");
      pick.className = "wrapped-shuffle-select";
      pick.title = "Only the songs with this Roon tag";
      pick.append(new Option("Any tag", ""));
      for (const tag of tagNames) pick.append(new Option(tag, tag));
      pick.value = entry.tag;
      pick.addEventListener("change", () => {
        entry.tag = pick.value;
        show();
      });
      toolRow.append(pick);
    }
    toolRow.append(tools);
    box.append(header, holder);
    wrappedBody.append(toolRow, box);
    show();
  };
  paint();
};

// A playlist page's columns: which show and in what order, the same for every playlist (kept on this PC)
const PLAYLIST_COLUMNS_KEY = "wrapper.playlistColumns";
let playlistCols = null;
function playlistColumns() {
  if (playlistCols) return playlistCols;
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PLAYLIST_COLUMNS_KEY)) || {};
  } catch {
    // (none kept: the usual ones)
  }
  const keys = TRACK_COLUMNS.map((c) => c.key);
  const shown = Array.isArray(saved.shown) ? saved.shown.filter((k) => keys.includes(k)) : TRACK_COLUMNS.filter((c) => c.on).map((c) => c.key);
  if (!shown.includes("title")) shown.push("title");
  playlistCols = { order: columnOrder(saved.order, keys), shown, editing: false };
  return playlistCols;
}
function savePlaylistColumns(cols) {
  try {
    localStorage.setItem(PLAYLIST_COLUMNS_KEY, JSON.stringify({ order: cols.order, shown: cols.shown }));
  } catch {
    // (they hold for this run)
  }
}

WRAPPED_PAGES.tags = async function () {
  wrappedHeading("Tags", "Your Roon tags");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let tags;
  try {
    tags = await invoke("library_tags");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  wrappedHeading("Tags", `${tags.length.toLocaleString()} tag${tags.length === 1 ? "" : "s"}`);
  if (!tags.length) return wrappedBody.append(wrappedNote("You have no tags in Roon yet."));
  // The pinned ones first, in the order they were dragged into; each card has a pin in its corner.
  // As tiles, or as a list (the button in the corner; kept on this PC)
  // (the same grid and list switch as the Artists and Albums pages have, without their sizes and wrench)
  let asList = shelfView("tags").view === "list";
  const corner = document.createElement("div");
  corner.className = "wrapped-tabs-row wrapped-tags-row";
  // All of them, or only the ones that hold albums, or songs. Roon doesn't say which a tag is (a tag can
  // hold both), so each tag's contents are read the first time Albums or Songs is picked.
  const kindTabs = document.createElement("div");
  kindTabs.className = "wrapped-tabs small wrapped-tags-kinds";
  for (const [key, label] of [
    ["all", "All"],
    ["albums", "Album tags"],
    ["tracks", "Song tags"],
  ]) {
    const tab = document.createElement("button");
    tab.className = `wrapped-tab${tagsTab === key ? " selected" : ""}`;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      tagsTab = key;
      for (const other of kindTabs.children) other.classList.toggle("selected", other === tab);
      paint();
    });
    kindTabs.append(tab);
  }
  corner.append(
    kindTabs,
    wrappedShelfControls("tags", () => {
      asList = shelfView("tags").view === "list";
      paint();
    }),
  );
  const holder = document.createElement("div");
  wrappedBody.append(corner, holder);
  const togglePin = async (t, pinned) => {
    const key = tagKey(t);
    const keys = pinnedTagKeys();
    if (!(await savePinnedTags(pinned ? keys.filter((k) => k !== key) : [...keys, key]))) return;
    wrappedToast(pinned ? `Unpinned ${t.name}` : `Pinned ${t.name}`);
    paint();
  };
  const drag = { keys: pinnedTagKeys, save: async (keys) => (await savePinnedTags(keys)) && paint() };
  const countOf = (t) => (t.count != null ? `${t.count.toLocaleString()} item${t.count === 1 ? "" : "s"}` : "");
  const rows = (list, pinned) => {
    const box = document.createElement("div");
    box.className = "wrapped-tracks";
    for (const t of list) {
      const row = document.createElement("div");
      row.className = "wrapped-track";
      const art = wrappedArt(t.imageKey, 88, t.name);
      art.classList.add("small");
      if (!t.imageKey) {
        tagPictures(t).then((keys) => {
          if (keys.length && art.isConnected) {
            const cover = discoverCover(null, keys, 88, t.name);
            cover.classList.add("small");
            art.replaceWith(cover);
          }
        });
      }
      const text = document.createElement("span");
      text.className = "wrapped-track-text";
      const title = document.createElement("span");
      title.className = "wrapped-track-title link";
      title.textContent = t.name;
      title.addEventListener("click", () => openWrappedPage({ page: "tag", handle: t.handle, name: t.name }));
      const sub = document.createElement("span");
      sub.className = "wrapped-track-sub";
      sub.textContent = countOf(t);
      text.append(title, sub);
      row.append(art, text, wrappedIconButton(PIN_ICON, pinned ? "Unpin" : "Pin to the top of this page", () => togglePin(t, pinned), `wrapped-pin${pinned ? " on" : ""}`));
      if (pinned) {
        pinDraggable(row, tagKey(t), drag);
        row.title = "Drag to move it among the pinned tags";
      }
      box.append(row);
    }
    return box;
  };
  const card = (t, pinned) => {
    const wrap = document.createElement("div");
    wrap.className = "wrapped-card-wrap";
    const tile = wrappedCard({ title: t.name, sub: t.count != null ? `${t.count.toLocaleString()} item${t.count === 1 ? "" : "s"}` : "", imageKey: t.imageKey }, () =>
      openWrappedPage({ page: "tag", handle: t.handle, name: t.name }),
    );
    wrap.append(tile);
    // (a picture for it: Roon's own sample covers for the tag, four in a square, in place of the letters)
    if (!t.imageKey) {
      tagPictures(t).then((keys) => {
        if (keys.length && tile.isConnected) tile.querySelector(".wrapped-art")?.replaceWith(discoverCover(null, keys, 400, t.name));
      });
    }
    const pin = document.createElement("button");
    pin.className = `discover-ask-x wrapped-card-ban wrapped-card-pin${pinned ? " on" : ""}`;
    pin.innerHTML = PIN_ICON;
    pin.title = pinned ? "Unpin" : "Pin to the top of this page";
    pin.addEventListener("click", (event) => {
      event.stopPropagation();
      togglePin(t, pinned);
    });
    wrap.append(pin);
    if (pinned) {
      pinDraggable(wrap, tagKey(t), { grid: true, ...drag });
      wrap.title = "Drag to move it among the pinned tags";
    }
    return wrap;
  };
  const grid = (list, pinned) => {
    if (asList) return rows(list, pinned);
    const cards = document.createElement("div");
    cards.className = "wrapped-cards";
    cards.append(...list.map((t) => card(t, pinned)));
    return cards;
  };
  const paint = () => {
    if (ticket !== wrappedTicket) return;
    const keys = pinnedTagKeys();
    // (Albums or Songs: the tags known to hold some; the ones not read yet are, and the page fills in)
    let waiting = 0;
    const of = (list) => {
      if (tagsTab === "all") return list;
      return list.filter((t) => {
        const known = tagKinds.get(tagKey(t));
        if (known && typeof known.then !== "function") return known[tagsTab] > 0;
        waiting++;
        tagHolds(t).then(() => tagsTab !== "all" && paint());
        return false;
      });
    };
    // (two tags can share a name: without Roon's id for them, both go by it)
    const pinned = of(tags.filter((t) => keys.includes(tagKey(t))).sort((a, b) => keys.indexOf(tagKey(a)) - keys.indexOf(tagKey(b))));
    const rest = of(tags.filter((t) => !keys.includes(tagKey(t))));
    const at = wrappedBody.scrollTop;
    holder.replaceChildren();
    if (waiting) holder.append(wrappedNote(`Looking into ${waiting.toLocaleString()} tag${waiting === 1 ? "" : "s"}...`));
    else if (!pinned.length && !rest.length) holder.append(wrappedNote(tagsTab === "albums" ? "None of your tags holds an album." : "None of your tags holds a song."));
    if (pinned.length) {
      holder.append(wrappedSection("Pinned"), grid(pinned, true));
      if (rest.length) holder.append(wrappedSection("Your other tags"));
    }
    if (rest.length) holder.append(grid(rest, false));
    wrappedBody.scrollTop = at;
  };
  paint();
};

// The Tags page's tab ("all", "albums" or "tracks"), and what each tag holds (how many albums, songs and
// artists), read once per tag while Wrapped runs, two tags at a time
let tagsTab = "all";
const tagKinds = new Map(); // tag key -> { albums, tracks, artists }, or a promise of it
const tagKindsWaiting = [];
let tagKindsAsking = 0;
function tagHolds(t) {
  const key = tagKey(t);
  const known = tagKinds.get(key);
  if (known) return Promise.resolve(known);
  const asked = new Promise((resolve) => {
    const ask = () => {
      tagKindsAsking++;
      invoke("library_tag_contents", { handle: t.handle })
        .then((c) => ({ albums: c.albums?.length || 0, tracks: c.tracks?.length || 0, artists: c.artists?.length || 0 }))
        .catch(() => ({ albums: 0, tracks: 0, artists: 0 }))
        .then((holds) => {
          tagKindsAsking--;
          tagKinds.set(key, holds);
          resolve(holds);
          tagKindsWaiting.shift()?.();
        });
    };
    if (tagKindsAsking < 2) ask();
    else tagKindsWaiting.push(ask);
  });
  tagKinds.set(key, asked);
  return asked;
}

// A tag's pictures for its tile (Roon's sample covers for it, as image keys): asked for once per tag while
// Wrapped runs, four tags at a time
const tagImages = new Map(); // tag key -> a promise of its image keys
const tagWaiting = [];
let tagAsking = 0;
function tagPictures(t) {
  const key = tagKey(t);
  if (!tagImages.has(key)) {
    tagImages.set(
      key,
      new Promise((resolve) => {
        const ask = () => {
          tagAsking++;
          invoke("library_tag_images", { handle: t.handle })
            .catch(() => [])
            .then((keys) => {
              tagAsking--;
              resolve(Array.isArray(keys) ? keys : []);
              tagWaiting.shift()?.();
            });
        };
        if (tagAsking < 4) ask();
        else tagWaiting.push(ask);
      }),
    );
  }
  return tagImages.get(key);
}

// Pinned tags (Wrapped's settings, `pinnedTags`; the profile in use's own, as the pinned playlists are): they
// lead the Tags page, in the order they are dragged into. Known by Roon's own id for a tag.
const tagKey = (t) => t.tagId || `name:${t.name}`;
const pinnedTagKeys = () => (Array.isArray(wrappedSettings?.pinnedTags) ? wrappedSettings.pinnedTags : []);
async function savePinnedTags(keys) {
  try {
    wrappedSettings = await invoke("wrapped_settings_update", { changes: { pinnedTags: keys } });
    return true;
  } catch (err) {
    wrappedToast(String(err));
    return false;
  }
}

// The albums, artists and songs of a list (a tag, Listen Later), each kind
// its own section; `remove` (optional) puts an X on each
function wrappedMixedSections(albums, artists, tracks, remove) {
  const out = [];
  const withX = (card, item, kind) => {
    if (!remove) return card;
    const wrap = document.createElement("div");
    wrap.className = "wrapped-card-wrap";
    wrap.append(card);
    const x = document.createElement("button");
    x.className = "discover-ask-x wrapped-card-ban";
    x.innerHTML = CLOSE_ICON;
    x.title = remove.title;
    x.addEventListener("click", (event) => {
      event.stopPropagation();
      remove.run(kind, item, wrap);
    });
    wrap.append(x);
    return wrap;
  };
  if (albums.length) {
    out.push(wrappedSection(`Albums (${albums.length})`));
    const grid = document.createElement("div");
    grid.className = "wrapped-cards";
    for (const a of albums) {
      grid.append(withX(wrappedCard({ title: a.title, sub: [a.artist, a.year].filter(Boolean).join(" \u00b7 "), imageKey: a.imageKey }, () => openWrappedPage(a.albumId != null ? { page: "album", albumId: a.albumId } : { page: "album", handle: a.handle })), a, "album"));
    }
    out.push(grid);
  }
  if (artists.length) {
    out.push(wrappedSection(`Artists (${artists.length})`));
    const grid = document.createElement("div");
    grid.className = "wrapped-cards";
    for (const a of artists) {
      grid.append(withX(wrappedCard({ title: a.name, sub: a.albumCount ? `${a.albumCount} albums` : "", imageKey: artistPictures(a), round: true }, () => openWrappedPage({ page: "artist", handle: a.handle })), a, "artist"));
    }
    out.push(grid);
  }
  if (tracks.length) {
    out.push(wrappedSection(`Songs (${tracks.length})`));
    const list = document.createElement("div");
    list.className = "wrapped-tracks";
    for (const t of tracks) {
      list.append(
        libraryTrackRow(t, {
          extra: remove
            ? (row) =>
                row.append(
                  wrappedIconButton(CLOSE_ICON, remove.title, () => remove.run("track", t, row), "wrapped-row-remove"),
                )
            : null,
        }),
      );
    }
    out.push(list);
  }
  return out;
}

WRAPPED_PAGES.tag = async function (entry) {
  wrappedHeading(entry.name || "Tag", "Tag");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let tag;
  try {
    tag = await invoke("library_tag_contents", { handle: entry.handle });
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  if (tag.smart) return wrappedBody.append(wrappedNote("This is a smart tag (rules, not a list): Wrapped can't read those yet. Roon's Tags page shows it."));
  const n = tag.albums.length + tag.artists.length + tag.tracks.length;
  wrappedHeading(entry.name || tag.name, `${n.toLocaleString()} item${n === 1 ? "" : "s"}${tag.other ? `, and ${tag.other} of other kinds` : ""}`);
  if (!n) return wrappedBody.append(wrappedNote(tag.other ? "This tag holds only things Wrapped doesn't show yet (works, playlists)." : "Nothing in this tag."));
  wrappedBody.append(...wrappedMixedSections(tag.albums, tag.artists, tag.tracks, null));
};

WRAPPED_PAGES.listenlater = async function () {
  wrappedHeading("Listen Later", "What you put aside in Roon");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let list;
  try {
    list = await invoke("library_listen_later");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  wrappedHeading("Listen Later", `${list.length.toLocaleString()} waiting, newest first`);
  if (!list.length) return wrappedBody.append(wrappedNote("Nothing in Listen Later. In Roon, an album's, artist's or song's menu has Listen Later."));
  const albums = list.filter((e) => e.album).map((e) => e.album);
  const artists = list.filter((e) => e.artist).map((e) => e.artist);
  const tracks = list.filter((e) => e.track).map((e) => e.track);
  wrappedBody.append(
    ...wrappedMixedSections(albums, artists, tracks, {
      title: "Remove from Listen Later",
      run: async (kind, item, el) => {
        try {
          await invoke("library_listen_later_remove", { kind, handle: item.handle });
          // (an emptied section goes, heading and all)
          const parent = el.parentElement;
          el.remove();
          if (parent && !parent.children.length) {
            if (parent.previousElementSibling?.classList.contains("wrapped-section")) parent.previousElementSibling.remove();
            parent.remove();
          }
          wrappedToast(`Took "${item.title || item.name}" out of Listen Later`);
        } catch (err) {
          wrappedToast(String(err));
        }
      },
    }),
  );
};

// ----- Lost songs: what the library still lists but Roon can no longer
// play (the streaming service dropped it, or the file is gone), by album.
// Read from Wrapped's copy of the library; nothing here changes Roon. -----

const LOST_SOURCES = { qobuz: "Qobuz", tidal: "TIDAL", local: "your own files", streaming: "a streaming service", other: "elsewhere" };
let lostSort = "plays";

WRAPPED_PAGES.lostsongs = async function () {
  wrappedHeading("Lost Songs", "What your library can no longer play");
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let rows, status;
  try {
    [rows, status] = await Promise.all([invoke("wrapped_library_tracks"), invoke("wrapped_library_status").catch(() => null)]);
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  const n = (x) => x.toLocaleString();
  const songs = (x) => `${n(x)} song${x === 1 ? "" : "s"}`;
  const read = status?.syncedAt ? `Library read ${new Date(status.syncedAt).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}.` : "";
  if (!rows.length) return wrappedBody.append(wrappedNote("Wrapped has no copy of your library yet. It reads one when Hearts & Library is connected."));
  // (by album: the lost songs, and how many songs of the album the library has at all)
  const whole = new Map();
  const key = (r) => r.albumId ?? `${r.albumArtist || r.artist}|${r.album}`;
  for (const r of rows) whole.set(key(r), (whole.get(key(r)) || 0) + 1);
  const albums = new Map();
  for (const r of rows) {
    if (!r.unavailable) continue;
    let a = albums.get(key(r));
    if (!a) albums.set(key(r), (a = { albumId: r.albumId, title: r.album || "Unknown album", artist: r.albumArtist || r.artist || "", imageKey: r.imageKey, source: r.source, all: whole.get(key(r)), songs: [], plays: 0, hearts: 0 }));
    a.songs.push(r);
    a.plays += r.plays || 0;
    if (r.favorite) a.hearts++;
  }
  const list = [...albums.values()];
  const lost = list.reduce((sum, a) => sum + a.songs.length, 0);
  // A copy read before Wrapped knew what a lost song looks like has none
  // marked: the library is read again first (a few minutes), and the page
  // draws itself when that is done
  if (!lost && status && !status.lostKnown) {
    wrappedHeading("Lost Songs", "Your library needs to be read once more");
    const note = wrappedNote("Wrapped's copy of your library is from before it could tell which songs are lost. Reading it again takes a few minutes and changes nothing in Roon.");
    const go = document.createElement("button");
    go.className = "wrapped-button";
    go.textContent = "Read my library";
    const wait = () => {
      go.disabled = true;
      go.textContent = "Reading your library...";
      const watch = setInterval(async () => {
        if (ticket !== wrappedTicket) return clearInterval(watch);
        const now = await invoke("wrapped_library_status").catch(() => null);
        if (!now || now.syncing) return;
        clearInterval(watch);
        if (ticket !== wrappedTicket) return;
        wrappedBody.replaceChildren();
        if (now.lostKnown) return WRAPPED_PAGES.lostsongs();
        wrappedBody.append(wrappedNote("The library could not be read. Try again when Hearts & Library is connected.", "wrapped-note error"));
      }, 3000);
    };
    go.addEventListener("click", async () => {
      try {
        await invoke("wrapped_library_sync");
        wait();
      } catch (err) {
        wrappedToast(String(err));
      }
    });
    wrappedBody.append(note, go);
    // (already being read, for this or another reason)
    if (status.syncing) wait();
    return;
  }
  if (!lost) {
    wrappedHeading("Lost Songs", "Nothing lost");
    return wrappedBody.append(wrappedNote(`Everything in your library can still be played. ${read}`));
  }
  wrappedHeading("Lost Songs", `${songs(lost)} on ${n(list.length)} album${list.length === 1 ? "" : "s"} can no longer be played`);
  const by = {};
  for (const a of list) by[a.source] = (by[a.source] || 0) + a.songs.length;
  const from = Object.entries(by).sort((x, y) => y[1] - x[1]).map(([source, count]) => `${n(count)} from ${LOST_SOURCES[source] || source}`).join(", ");
  const hearts = list.reduce((sum, a) => sum + a.hearts, 0);
  const played = list.reduce((sum, a) => sum + a.songs.filter((r) => r.plays).length, 0);
  wrappedBody.append(
    wrappedNote(
      `Roon keeps these in your library, but they are gone: a streaming service stopped offering them, or a file is missing. ${from}. ${hearts ? `${n(hearts)} of them you hearted. ` : ""}${played ? `${n(played)} you had played. ` : ""}${read}`,
    ),
  );
  // How to sort them
  const tabs = document.createElement("div");
  tabs.className = "wrapped-tabs small lost-sort";
  const box = document.createElement("div");
  box.className = "lost-albums";
  const fill = () => {
    const order = {
      plays: (x, y) => y.plays - x.plays || y.hearts - x.hearts || x.artist.localeCompare(y.artist) || x.title.localeCompare(y.title),
      hearts: (x, y) => y.hearts - x.hearts || y.plays - x.plays || x.artist.localeCompare(y.artist),
      artist: (x, y) => x.artist.localeCompare(y.artist) || x.title.localeCompare(y.title),
      size: (x, y) => y.songs.length - x.songs.length || x.artist.localeCompare(y.artist),
    }[lostSort];
    box.replaceChildren(...list.slice().sort(order).map(one));
  };
  for (const [value, label] of [
    ["plays", "Most played"],
    ["hearts", "Hearted first"],
    ["artist", "By artist"],
    ["size", "Most songs lost"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${lostSort === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      lostSort = value;
      for (const other of tabs.children) other.classList.toggle("selected", other === pill);
      fill();
    });
    tabs.append(pill);
  }
  const one = (a) => {
    const item = document.createElement("div");
    item.className = "lost-album";
    const head = document.createElement("div");
    head.className = "lost-head";
    const art = wrappedArt(a.imageKey, 88, a.title);
    art.classList.add("small");
    const text = document.createElement("span");
    text.className = "lost-text";
    const title = document.createElement("span");
    title.className = "lost-title";
    title.textContent = a.title;
    const sub = document.createElement("span");
    sub.className = "lost-sub";
    const part = a.songs.length >= a.all ? (a.all === 1 ? "The song is gone" : `All ${n(a.all)} songs gone`) : `${n(a.songs.length)} of ${n(a.all)} songs gone`;
    sub.textContent = [a.artist, part, a.plays ? `${n(a.plays)} play${a.plays === 1 ? "" : "s"}` : "", a.hearts ? `${n(a.hearts)} hearted` : ""].filter(Boolean).join(" · ");
    text.append(title, sub);
    const source = document.createElement("span");
    source.className = "lost-source";
    source.textContent = { qobuz: "Qobuz", tidal: "TIDAL", local: "File" }[a.source] || "";
    // (where a copy can be bought: a search on Bandcamp, in the browser)
    const buy = document.createElement("button");
    buy.className = "lost-buy";
    buy.textContent = "Search Bandcamp";
    buy.title = `Looks for "${a.artist} ${a.title}" on Bandcamp, in your browser`;
    buy.addEventListener("click", (event) => {
      event.stopPropagation();
      invoke("plugin:opener|open_url", { url: `https://bandcamp.com/search?q=${encodeURIComponent(`${a.artist} ${a.title}`.trim())}&item_type=a` }).catch((err) => wrappedToast(String(err)));
    });
    const arrow = document.createElement("span");
    arrow.className = "lost-arrow";
    arrow.textContent = "›";
    head.append(art, text, source, buy, arrow);
    head.title = "Show the songs";
    const tracks = document.createElement("div");
    tracks.className = "lost-songs";
    tracks.hidden = true;
    head.addEventListener("click", () => {
      if (!tracks.children.length) {
        for (const r of a.songs.slice().sort((x, y) => (x.mediaNumber || 1) - (y.mediaNumber || 1) || (x.trackNumber || 0) - (y.trackNumber || 0))) {
          const row = document.createElement("div");
          row.className = "lost-song";
          const no = document.createElement("span");
          no.className = "lost-no";
          no.textContent = r.trackNumber || "";
          const name = document.createElement("span");
          name.className = "lost-name";
          name.textContent = r.title;
          const more = document.createElement("span");
          more.className = "lost-more";
          more.textContent = [r.favorite ? "♥" : "", r.plays ? `${n(r.plays)} play${r.plays === 1 ? "" : "s"}` : "", r.lengthSeconds ? formatTime(r.lengthSeconds) : ""].filter(Boolean).join("  ·  ");
          row.append(no, name, more);
          tracks.append(row);
        }
      }
      tracks.hidden = !tracks.hidden;
      item.classList.toggle("open", !tracks.hidden);
    });
    item.append(head, tracks);
    return item;
  };
  fill();
  wrappedBody.append(tabs, box, wrappedNote("To take them out of your library, Roon has its own clean-up under Settings, Library. Wrapped removes nothing.", "wrapped-note small"));
};

// ----- Genres: Wrapped's own (the tags tags.rs keeps for your artists) or
// Roon's (Settings' Genres picks). Both through genreBrowser below. -----

const GENRE_KINDS = [
  ["genre", "Genres"],
  ["style", "Styles"],
  ["scene", "Scenes"],
];

// Wrapped's genres: the library by the tags Wrapped keeps, a tab each for
// genres, styles and scenes. A tag that names another one ("melodic death
// metal", "death metal") is its sub-genre (tags.rs works that out), and
// counts take in the sub-genres' artists
WRAPPED_PAGES.genres = async function (entry) {
  if (wrappedSettings?.genres === "roon") return roonGenresPage(entry);
  wrappedHeading("Genres", "Your library by Wrapped's own tags, not Roon's");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  let rows;
  try {
    rows = await invoke("wrapped_genres");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  if (!rows.length) {
    wrappedBody.append(wrappedNote("Nothing tagged yet: Wrapped builds its genres from the tags it fetches for your artists. Read the library and start the tagging in Settings."));
    const open = document.createElement("button");
    open.className = "wrapped-button";
    open.textContent = "Open Settings";
    open.addEventListener("click", () => openWrappedPage({ page: "settings" }));
    wrappedBody.append(open);
    return;
  }
  entry.kind ||= "genre";
  const node = (r, depth, path) => ({
    name: r.name,
    kind: r.kind,
    depth,
    path: path ? `${path}\u0000${r.name}` : `${r.kind}\u0000${r.name}`,
    artists: r.artists,
    albums: r.albums,
    imageKey: r.imageKeys?.length ? r.imageKeys : r.imageKey,
    subCount: r.subgenres,
    examples: r.examples,
  });
  const kindName = () => GENRE_KINDS.find(([k]) => k === entry.kind)[1];
  const tabs = document.createElement("div");
  tabs.className = "wrapped-tabs small";
  const browser = genreBrowser({
    page: "genres",
    entry,
    // (filtered, every level matching shows, not just the top one)
    tops: (f) => rows.filter((r) => r.kind === entry.kind && (f ? r.name.includes(f) : !r.parent)).map((r) => node(r, 0, "")),
    subsOf: async (n) => rows.filter((r) => r.kind === n.kind && r.parent === n.name).map((r) => node(r, n.depth + 1, n.path)),
    openPage: (n) => openWrappedPage({ page: "ourgenre", name: n.name }),
    noun: () => kindName().replace(/s$/, "").toLowerCase(),
    heading: (count, f) => wrappedHeading("Genres", `${count.toLocaleString()} ${f ? "matching " : ""}${count === 1 ? kindName().replace(/s$/, "").toLowerCase() : kindName().toLowerCase()} across your library, by Wrapped's own tags`),
    examples: true,
    before: () => {
      for (const tab of tabs.children) tab.classList.toggle("selected", tab.dataset.kind === entry.kind);
    },
  });
  for (const [kind, label] of GENRE_KINDS) {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab";
    tab.dataset.kind = kind;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      entry.kind = kind;
      browser.show();
    });
    tabs.append(tab);
  }
  const row = document.createElement("div");
  row.className = "wrapped-tabs-row";
  row.append(tabs, browser.filter, wrappedShelfControls("genres", browser.show));
  wrappedBody.append(row, browser.holder);
  browser.show();
};

// Roon's genres (Settings' Genres: Roon): Roon's own Genres list, through
// the official browse service, with what the Library link knows about each
// (Roon's picture, its sub-genres; kept for the session). Genres with
// nothing in the library are left out.
const roonGenreInfo = new Map(); // genre name -> { imageKey, artists, albums, subgenres } (null: Roon didn't say)

// Asks the Library link about the genres it hasn't been asked about yet
async function roonGenreLoad(names) {
  const missing = [...new Set(names)].filter((name) => !roonGenreInfo.has(name));
  if (!missing.length || !libraryReady) return;
  let found = [];
  try {
    found = await invoke("library_genre_info", { names: missing });
  } catch {
    return;
  }
  for (const info of found || []) roonGenreInfo.set(info.name, info);
  for (const name of missing) if (!roonGenreInfo.has(name)) roonGenreInfo.set(name, null);
}

// ("1,607 Artists, 3,629 Albums")
function roonGenreCount(text, word) {
  const n = (text || "").match(new RegExp(`([\\d,.]+)\\s+${word}`, "i"))?.[1];
  return n == null ? null : Number(n.replace(/[,.]/g, ""));
}

// A Roon genre for the page: name, counts (the browse list's for the top
// level, else the Library link's), picture, sub-genre names, where it sits
function roonGenreNode(name, depth, path, counts = {}) {
  const info = roonGenreInfo.get(name);
  return {
    name,
    depth,
    path: path ? `${path}\u0000${name}` : name,
    artists: counts.artists ?? info?.artists ?? null,
    albums: counts.albums ?? info?.albums ?? null,
    imageKey: info?.imageKey || null,
    subgenres: info?.subgenres || [],
    subCount: (info?.subgenres || []).length,
  };
}

async function roonGenresPage(entry) {
  wrappedHeading("Genres", "Roon's genres");
  const ticket = ++wrappedTicket;
  wrappedBody.append(wrappedNote("Loading..."));
  let view;
  try {
    view = await invoke("roon_browse_path", { session: "wrapped-genres", hierarchy: "genres", path: [], count: 1000 });
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  const rows = (view.items || []).filter((item) => item.hint !== "header" && item.title);
  const counts = new Map(rows.map((r) => [r.title, { artists: roonGenreCount(r.subtitle, "Artists?"), albums: roonGenreCount(r.subtitle, "Albums?") }]));
  const all = () => rows.map((r) => roonGenreNode(r.title, 0, "", counts.get(r.title))).filter((node) => !genreEmpty(node));
  if (!all().length) {
    wrappedBody.append(wrappedNote("Roon didn't list any genres with music of yours in them."));
    return;
  }
  const browser = genreBrowser({
    page: "roongenres",
    entry,
    tops: (f) => all().filter((node) => !f || node.name.toLowerCase().includes(f)),
    subsOf: async (node) => {
      await roonGenreLoad(node.subgenres);
      return node.subgenres.map((name) => roonGenreNode(name, node.depth + 1, node.path));
    },
    openPage: (node) => openWrappedPage({ page: "genre", name: node.name }),
    noun: () => "genre",
    heading: (count, f) => wrappedHeading("Genres", `${count.toLocaleString()} ${f ? "matching " : ""}${count === 1 ? "genre" : "genres"}, as Roon has them`),
  });
  const controls = document.createElement("div");
  controls.className = "wrapped-tabs-row";
  controls.append(browser.filter, wrappedShelfControls("roongenres", browser.show));
  wrappedBody.append(controls, browser.holder);
  browser.show();
  // What the Library link knows (pictures, sub-genres, and which are
  // empty), the first time: the page fills in when it comes
  const unknown = rows.map((r) => r.title).filter((name) => !roonGenreInfo.has(name));
  if (unknown.length && libraryReady) {
    await roonGenreLoad(unknown);
    if (ticket === wrappedTicket) browser.show();
  }
}

// (nothing of yours in it: no artists and no albums, when that's known)
const genreEmpty = (node) => node.artists === 0 && node.albums === 0;
const genrePlural = (n, word) => (n == null ? "" : `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`);
const genreCounts = (node) => [genrePlural(node.artists, "artist"), genrePlural(node.albums, "album")].filter(Boolean).join(" · ");
const GENRE_TILE = { s: 120, m: 160, l: 220 }; // a small tile's width
const GENRE_GAP = 10;

// The genres, Wrapped's or Roon's, biggest first, as a grid or a list (the
// page's shelf view). Grid: tiles sized by their share of the artists,
// tinted with the accent; a tile's top half opens its sub-genres in a
// panel under it (and theirs in panels inside that, as deep as they go),
// its bottom half the genre's page. List: the name (with the picture and
// the sub-genre count) opens the sub-genres under it, the rest of the row
// the genre's page, wherever the columns are.
//   opts: page (the shelf's name), entry, tops(filter) and subsOf(node)
//   (the genres: { name, depth, path, artists, albums, imageKey, subCount,
//   examples }), openPage(node), noun(), heading(count, filter), examples
//   (an "Artists like" column), before() (on every redraw)
// Returns { holder, filter, show }.
function genreBrowser(opts) {
  const { page, entry } = opts;
  entry.filter ||= "";
  entry.open ||= new Set(); // the paths of the genres whose sub-genres are open
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  const sorts = {
    artists: (a, b) => (a.artists ?? -1) - (b.artists ?? -1) || (a.albums ?? -1) - (b.albums ?? -1) || byName(b, a),
    albums: (a, b) => (a.albums ?? -1) - (b.albums ?? -1) || (a.artists ?? -1) - (b.artists ?? -1) || byName(b, a),
    name: byName,
  };
  const firstDir = { artists: "down", albums: "down", name: "up" };
  entry.sorting ||= {};
  const sortEntry = entry.sorting;
  shelfSortStart(page, sortEntry, sorts, firstDir, "artists");
  const sorted = (nodes) => shelfSorted(nodes.filter((node) => !genreEmpty(node)), sortEntry, sorts);
  const subsOf = async (node) => sorted(await opts.subsOf(node));
  const holder = document.createElement("div");

  // ----- Grid -----
  const grid = (nodes) => {
    const box = document.createElement("div");
    box.className = "rgenre-grid";
    const total = nodes.reduce((sum, node) => sum + (node.artists || 0), 0);
    const totalAlbums = nodes.reduce((sum, node) => sum + (node.albums || 0), 0);
    for (const node of nodes) {
      // (its share of the artists here, or of the albums when no artists are
      // counted; at most a 2 by 2 tile, so one genre can't take the page)
      const share = total ? (node.artists || 0) / total : totalAlbums ? (node.albums || 0) / totalAlbums : 0;
      box.append(tile(node, share >= 0.2 ? "big" : share >= 0.05 ? "wide" : ""));
    }
    const layout = () => layoutGrid(box);
    new ResizeObserver(layout).observe(box);
    box.layout = layout;
    for (const node of nodes) if (entry.open.has(node.path) && node.subCount) togglePanel(box, node);
    return box;
  };
  // Rows in 2px steps (each tile or panel spans what its height needs, the
  // gap under it included), so a panel takes just its own height and two
  // small tiles stack exactly as tall as a big one
  const layoutGrid = (box) => {
    const width = box.clientWidth;
    if (!width) return;
    const target = GENRE_TILE[shelfView(page).size] || GENRE_TILE.m;
    const cols = Math.max(2, Math.floor((width + GENRE_GAP) / (target + GENRE_GAP)));
    const col = Math.floor((width - GENRE_GAP * (cols - 1)) / cols / 2) * 2;
    box.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    for (const el of box.children) {
      const panel = el.classList.contains("rgenre-panel");
      const height = panel ? el.scrollHeight : el.classList.contains("big") ? 2 * col + GENRE_GAP : col;
      if (!panel) el.style.height = `${height}px`;
      el.style.gridRow = `span ${Math.ceil((height + GENRE_GAP) / 2)}`;
    }
  };
  const tile = (node, size) => {
    const box = document.createElement("div");
    box.className = `rgenre-tile${size ? ` ${size}` : ""}`;
    box.dataset.path = node.path;
    // (a list of pictures is tried in turn, as some don't load)
    const keys = [node.imageKey].flat().filter(Boolean);
    if (keys.length) {
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      const load = (i) => (img.src = `${convertFileSrc(keys[i], "roonimg")}?width=${size === "big" ? 640 : 400}&height=${size ? 400 : 320}&src=broker${opts.squarePictures ? "&square=1" : ""}&v=2`);
      let at = 0;
      img.addEventListener("error", () => (++at < keys.length ? load(at) : img.remove()));
      load(0);
      box.append(img);
    }
    const tint = document.createElement("div");
    tint.className = "rgenre-tint";
    const shade = document.createElement("div");
    shade.className = "rgenre-shade";
    const subs = node.subCount;
    const top = document.createElement("button");
    top.className = "rgenre-half rgenre-top";
    const name = document.createElement("span");
    name.className = "rgenre-name";
    name.textContent = node.name;
    top.append(name);
    const bottom = document.createElement("button");
    bottom.className = "rgenre-half rgenre-bottom";
    const count = document.createElement("span");
    count.className = "rgenre-counts";
    count.textContent = genreCounts(node);
    const go = document.createElement("span");
    go.className = "rgenre-go";
    go.textContent = "Open artists →";
    bottom.append(count, go);
    bottom.title = `Open ${node.name}`;
    bottom.addEventListener("click", () => opts.openPage(node));
    if (subs) {
      const chip = document.createElement("span");
      chip.className = "rgenre-chip";
      const arrow = document.createElement("span");
      arrow.className = "rgenre-chip-arrow";
      arrow.textContent = "▾";
      chip.append(arrow, ` ${subs} sub-${opts.noun()}${subs === 1 ? "" : "s"}`);
      top.append(chip);
      top.title = `${node.name}'s sub-${opts.noun()}s`;
      top.addEventListener("click", () => {
        if (entry.open.has(node.path)) entry.open.delete(node.path);
        else entry.open.add(node.path);
        togglePanel(box.parentElement, node);
      });
    } else {
      // (nothing under it: the whole tile opens the genre)
      box.classList.add("whole");
      top.tabIndex = -1;
      top.addEventListener("click", () => opts.openPage(node));
    }
    box.append(tint, shade, top, bottom);
    return box;
  };
  // Opens or closes a genre's panel of sub-genres, right after its tile
  const togglePanel = (box, node) => {
    const tileEl = [...box.children].find((el) => el.dataset.path === node.path && !el.classList.contains("rgenre-panel"));
    const old = [...box.children].find((el) => el.classList.contains("rgenre-panel") && el.dataset.path === node.path);
    if (old) {
      old.remove();
      tileEl?.classList.remove("open");
      box.layout();
      return;
    }
    if (!tileEl) return;
    const panel = document.createElement("div");
    panel.className = `rgenre-panel${node.depth % 2 ? " odd" : ""}`;
    panel.dataset.path = node.path;
    const head = document.createElement("div");
    head.className = "rgenre-panel-head";
    const title = document.createElement("b");
    title.textContent = `${node.name}: sub-${opts.noun()}s`;
    const close = document.createElement("button");
    close.className = "wrapped-button small";
    close.textContent = "Close";
    close.addEventListener("click", () => {
      entry.open.delete(node.path);
      togglePanel(box, node);
    });
    head.append(title, close);
    const inner = document.createElement("div");
    inner.append(wrappedNote("Loading...", "wrapped-note small"));
    panel.append(head, inner);
    tileEl.after(panel);
    tileEl.classList.add("open");
    // (the panel's height can change with what opens inside it)
    new ResizeObserver(() => box.layout()).observe(panel);
    box.layout();
    subsOf(node).then((nodes) => {
      if (!panel.isConnected) return;
      inner.replaceChildren(nodes.length ? grid(nodes) : wrappedNote("None of these have music of yours in them.", "wrapped-note small"));
    });
  };

  // ----- List -----
  const columns = () => [
    { id: "name", head: opts.noun().replace(/^./, (c) => c.toUpperCase()), width: "minmax(0, 2fr)", sort: "name", title: true },
    ...(opts.examples ? [{ id: "examples", head: "Artists like", width: "minmax(0, 1.6fr)" }] : []),
    { id: "artists", head: "Artists", width: "92px", center: true, sort: "artists" },
    { id: "albums", head: "Albums", width: "92px", center: true, sort: "albums" },
    { id: "subs", head: `Sub-${opts.noun()}s`, width: "100px", center: true },
  ];
  const listItem = (node) => ({
    title: node.name,
    cells: {
      examples: (node.examples || []).join(", "),
      artists: node.artists == null ? "" : node.artists.toLocaleString(),
      albums: node.albums == null ? "" : node.albums.toLocaleString(),
      subs: node.subCount ? String(node.subCount) : "",
    },
    imageKey: node.imageKey,
    node,
  });
  // (the name, its picture and its sub-genre count open the sub-genres;
  // the rest, the genre's page; a genre with none is one button)
  const split = {
    side: (column, item) => (item.node.subCount && (column === "art" || column === "name" || column === "subs") ? "left" : "right"),
    decorate: (item, cell, column) => {
      if (!column.title) return;
      const arrow = document.createElement("span");
      arrow.className = "rgenre-arrow";
      arrow.textContent = item.node.subCount ? (entry.open.has(item.node.path) ? "▾" : "▸") : "";
      cell.prepend(arrow);
    },
    onLeft: (item, row, make) => toggleRows(item, row, make),
  };
  const toggleRows = async (item, row, make) => {
    const node = item.node;
    const arrow = row.querySelector(".rgenre-arrow");
    if (row.dataset.open) {
      // (everything under it, however deep)
      let next = row.nextElementSibling;
      while (next && next.dataset.path?.startsWith(`${node.path}\u0000`)) {
        const gone = next;
        next = next.nextElementSibling;
        gone.remove();
      }
      delete row.dataset.open;
      entry.open.delete(node.path);
      if (arrow) arrow.textContent = "▸";
      return;
    }
    row.dataset.open = "1";
    entry.open.add(node.path);
    if (arrow) arrow.textContent = "▾";
    const nodes = await subsOf(node);
    if (!row.isConnected || !row.dataset.open) return;
    let after = row;
    for (const sub of nodes) {
      const subRow = make(listItem(sub));
      subRow.dataset.path = sub.path;
      // (set in to the right, with a line per level to its left)
      subRow.classList.add("rgenre-sub");
      subRow.style.setProperty("--depth", sub.depth);
      after.after(subRow);
      after = subRow;
      if (entry.open.has(sub.path) && sub.subCount) await toggleRows(listItem(sub), subRow, make);
      // (its own open rows come before the next sibling)
      while (after.nextElementSibling?.dataset.path?.startsWith(`${sub.path}\u0000`)) after = after.nextElementSibling;
    }
  };

  const show = () => {
    opts.before?.();
    const f = entry.filter.toLowerCase();
    const list = sorted(opts.tops(f));
    opts.heading(list.length, f);
    if (!list.length) {
      holder.replaceChildren(wrappedNote("Nothing by that name."));
      return;
    }
    if (shelfView(page).view === "grid") {
      holder.replaceChildren(grid(list));
      return;
    }
    const shelf = wrappedShelf(
      page,
      list.map(listItem),
      (item) => opts.openPage(item.node),
      columns(),
      {
        entry: sortEntry,
        onSort: (key) => {
          shelfSortPick(page, sortEntry, key, firstDir);
          show();
        },
      },
      split,
    );
    shelf.classList.add("rgenre-list");
    holder.replaceChildren(shelf);
    // (the open ones open again; rows know their genre for that)
    for (const row of shelf.querySelectorAll(".wrapped-shelf-row.split")) {
      const item = row.shelfItem;
      if (!item) continue;
      row.dataset.path = item.node.path;
      if (entry.open.has(item.node.path) && item.node.subCount) toggleRows(item, row, row.shelfMake);
    }
  };
  const filter = wrappedFilter("Filter", (text) => {
    entry.filter = text;
    show();
  });
  filter.value = entry.filter;
  return { holder, filter, show };
}

// One of Wrapped's genres: the library's artists with the tag (or one of
// its sub-genres'), the strongest first, and their albums; like the
// library's own pages
WRAPPED_PAGES.ourgenre = async function (entry) {
  wrappedHeading(entry.name, "Artists in your library with this tag");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  let artists;
  let library;
  try {
    [artists, library] = await Promise.all([invoke("wrapped_genre_artists", { name: entry.name }), invoke("wrapped_library_albums")]);
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  if (!artists.length) return wrappedBody.append(wrappedNote("Nobody in your library carries this tag."));
  // (their albums: by the artist's id, else the name)
  const ids = new Set(artists.map((a) => a.performerId).filter((id) => id != null));
  const names = new Set(artists.map((a) => a.name.toLowerCase()));
  const albums = library.filter((a) => (a.performerId != null && ids.has(a.performerId)) || names.has((a.artist || "").toLowerCase()));
  entry.section ||= "artists";
  entry.sorts ||= { artists: {}, albums: {} };
  entry.filter ||= "";
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

  const sections = document.createElement("div");
  sections.className = "wrapped-tabs";
  const sectionTabs = [
    ["artists", "Artists in your library"],
    ["albums", "Albums in your library"],
  ].map(([key, label]) => {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab";
    tab.dataset.section = key;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      if (entry.section === key) return;
      entry.section = key;
      draw();
    });
    sections.append(tab);
    return tab;
  });
  const radio = document.createElement("button");
  radio.className = "wrapped-button small";
  radio.textContent = "Shuffle";
  radio.title = "Roon shuffles the songs of this tag's strongest artists (up to 12)";
  radio.addEventListener("click", async () => {
    try {
      const strongest = artists.slice(0, 12).filter((a) => a.performerId != null);
      const handles = [];
      for (const a of strongest) {
        const card = await invoke("library_artist_by_id", { performerId: a.performerId });
        handles.push(card.handle);
      }
      if (!handles.length) return wrappedToast("Roon gave no ids for these artists.");
      // (several artists need limitToSeed: the Core then queues their own
      // songs, shuffled; without it Roon's radio takes one artist only)
      await startRoonRadio("genre", { artists: handles, limitToSeed: true, libraryOnly: true }, radio);
    } catch (err) {
      wrappedToast(String(err));
    }
  });
  const head = document.createElement("div");
  head.className = "wrapped-tabs-row";
  head.append(sections, radio);
  const body = document.createElement("div");
  wrappedBody.append(head, body);

  const shelfRow = (tabs, placeholder, page, show) => {
    const filter = wrappedFilter(placeholder, (text) => {
      entry.filter = text;
      show();
    });
    filter.value = entry.filter;
    const row = document.createElement("div");
    row.className = "wrapped-tabs-row";
    row.append(tabs, filter, wrappedShelfControls(page, show));
    return row;
  };

  const drawArtists = () => {
    const sortEntry = entry.sorts.artists;
    const sorts = {
      strength: (a, b) => a.weight - b.weight || byName(b.name, a.name),
      artist: byArtistSort,
      albums: (a, b) => (a.albumCount || 0) - (b.albumCount || 0) || byName(b.name, a.name),
    };
    const first = { strength: "down", artist: "up", albums: "down" };
    shelfSortStart("ourgenreartists", sortEntry, sorts, first, "strength");
    const holder = document.createElement("div");
    const pick = (key) => {
      shelfSortPick("ourgenreartists", sortEntry, key, first);
      show();
    };
    const tabs = wrappedShelfTabs(
      sortEntry,
      [
        ["strength", "Strongest"],
        ["albums", "By albums"],
        ["artist", "By artist"],
      ],
      pick,
    );
    const show = () => {
      tabs.paint(shelfView("ourgenreartists").view);
      const f = entry.filter.toLowerCase();
      const list = shelfSorted(f ? artists.filter((a) => a.name.toLowerCase().includes(f)) : artists.slice(), sortEntry, sorts);
      wrappedHeading(entry.name, `${list.length.toLocaleString()} ${f ? "matching " : ""}artist${list.length === 1 ? "" : "s"} in your library with this tag`);
      holder.replaceChildren(
        wrappedShelf(
          "ourgenreartists",
          list.map((a) => {
            const count = a.albumCount ? `${a.albumCount} album${a.albumCount === 1 ? "" : "s"}` : "";
            return { title: a.name, sub: count, cells: { strength: String(a.weight), albums: count }, imageKey: artistPictures(a), round: true, performerId: a.performerId };
          }),
          (a) => openWrappedPage({ page: "artist", performerId: a.performerId, name: a.title }),
          [
            { id: "artist", head: "Artist", width: "minmax(0, 2fr)", sort: "artist", title: true },
            { id: "strength", head: "Tag strength", width: "110px", center: true, sort: "strength" },
            { id: "albums", head: "Albums", width: "92px", center: true, sort: "albums" },
          ],
          { entry: sortEntry, onSort: pick },
        ),
      );
      if (!list.length) holder.replaceChildren(wrappedNote("No artist by that name."));
    };
    body.append(shelfRow(tabs, "Filter artists", "ourgenreartists", show), holder);
    show();
  };

  const drawAlbums = () => {
    const sortEntry = entry.sorts.albums;
    const labelOf = (a) => (a.labels || [])[0] || "";
    const sorts = {
      title: (a, b) => byName(a.title, b.title) || byName(a.artist, b.artist),
      artist: (a, b) => byName(a.artist, b.artist) || (a.year || 0) - (b.year || 0) || byName(a.title, b.title),
      year: (a, b) => (a.year || 0) - (b.year || 0) || byName(a.artist, b.artist) || byName(a.title, b.title),
    };
    const missing = { year: shelfLast((a) => a.year) };
    const first = { title: "up", artist: "up", year: "down" };
    shelfSortStart("ourgenrealbums", sortEntry, sorts, first, "artist");
    const holder = document.createElement("div");
    const pick = (key) => {
      shelfSortPick("ourgenrealbums", sortEntry, key, first);
      show();
    };
    const tabs = wrappedShelfTabs(
      sortEntry,
      [
        ["artist", "By artist"],
        ["title", "By title"],
        ["year", "By year"],
      ],
      pick,
    );
    const show = () => {
      tabs.paint(shelfView("ourgenrealbums").view);
      const f = entry.filter.toLowerCase();
      const matches = (a) => a.title.toLowerCase().includes(f) || a.artist.toLowerCase().includes(f);
      const list = shelfSorted(f ? albums.filter(matches) : albums.slice(), sortEntry, sorts, missing);
      wrappedHeading(entry.name, `${list.length.toLocaleString()} ${f ? "matching " : ""}album${list.length === 1 ? "" : "s"} in your library by its artists`);
      holder.replaceChildren(
        wrappedShelf(
          "ourgenrealbums",
          list.map((a) => ({
            title: a.title,
            sub: [a.artist, a.year].filter(Boolean).join(" · "),
            cells: { artist: a.artist, label: labelOf(a), year: a.year ? String(a.year) : "" },
            imageKey: a.imageKey,
            albumId: a.albumId,
          })),
          (a) => openWrappedPage({ page: "album", albumId: a.albumId }),
          [
            { id: "title", head: "Album", width: "minmax(0, 2fr)", sort: "title", title: true },
            { id: "artist", head: "Artist", width: "minmax(0, 1.4fr)", sort: "artist" },
            { id: "label", head: "Label", width: "minmax(0, 1.1fr)" },
            { id: "year", head: "Year", width: "64px", center: true, sort: "year" },
          ],
          { entry: sortEntry, onSort: pick },
        ),
      );
      if (!list.length) holder.replaceChildren(wrappedNote(f ? "No album by that name." : "None of these artists' albums are in your library copy."));
    };
    body.append(shelfRow(tabs, "Filter albums or artists", "ourgenrealbums", show), holder);
    show();
  };

  const draw = () => {
    for (const tab of sectionTabs) tab.classList.toggle("selected", tab.dataset.section === entry.section);
    body.replaceChildren();
    (entry.section === "albums" ? drawAlbums : drawArtists)();
  };
  draw();
};

WRAPPED_PAGES.history = async function (entry) {
  wrappedHeading("History", "What Roon has logged for your profile");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  try {
    historyStatus = await invoke("wrapped_history_status");
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  const tabs = document.createElement("div");
  tabs.className = "wrapped-tabs";
  const progress = document.createElement("div");
  const holder = document.createElement("div");
  const views = [
    ["recent", "Recent"],
    ["artists", "Top artists"],
    ["albums", "Top albums"],
    ["tracks", "Top tracks"],
  ];
  // (what's banned for this profile, while the Ban button is on: the
  // Banned button, right of the tabs, puts these three in place
  // of the listening ones, and is then the History button that brings
  // those back)
  const BANNED_VIEWS = [
    ["banned-artist", "Banned artists"],
    ["banned-album", "Banned albums"],
    ["banned-song", "Banned songs"],
  ];
  const bannedTabs = document.createElement("div");
  bannedTabs.className = "wrapped-tabs";
  const inBanned = () => String(entry.view).startsWith("banned-");
  const swap = document.createElement("button");
  swap.className = "wrapped-button small";
  swap.hidden = !banButton;
  swap.addEventListener("click", () => {
    if (inBanned()) {
      entry.bannedView = entry.view;
      entry.view = entry.historyView || "recent";
    } else {
      entry.historyView = entry.view;
      entry.view = entry.bannedView || "banned-artist";
    }
    show();
  });
  if (!banButton && inBanned()) entry.view = "recent";
  entry.view ||= "recent";
  entry.days ??= 91;
  const heading = () => {
    const n = historyStatus.plays.toLocaleString();
    const when = historyStatus.syncedAt ? `, read ${historyWhen(historyStatus.syncedAt)}` : "";
    const scrobbles = historyStatus.scrobbles ? ` and ${historyStatus.scrobbles.toLocaleString()} Last.fm scrobbles from before Roon` : "";
    wrappedHeading("History", historyStatus.plays ? `${n} Roon plays${historyStatus.complete ? "" : " so far"}${scrobbles}${when}` : "Not read from Roon yet");
  };
  const show = async () => {
    for (const tab of tabsRow.querySelectorAll(".wrapped-tab[data-view]")) tab.classList.toggle("selected", tab.dataset.view === entry.view);
    tabs.hidden = inBanned();
    bannedTabs.hidden = !inBanned();
    swap.textContent = inBanned() ? "History" : "Banned";
    heading();
    holder.replaceChildren();
    if (String(entry.view).startsWith("banned-")) {
      const view = entry.view;
      const kind = view.slice("banned-".length);
      const list = await invoke("wrapped_banned_songs", { kind }).catch(() => []);
      if (ticket !== wrappedTicket || entry.view !== view) return;
      const who = currentProfile()?.name;
      const whose = who ? ` for ${who}` : "";
      const WORDS = {
        artist: `Artists banned${whose}: the ones banned with the Ban button on their page, and the ones on Wrapped's own ban list (a thumbs down in Discover). None of their songs is recommended. An artist banned only in Roon itself can't show here: Roon keeps no list of those.`,
        album: `Albums banned${whose} with the Ban button on their page. An album banned only in Roon itself can't show here: Roon keeps no list of those.`,
        song: `Songs banned${whose}: the ones banned with Toasted's Ban button, and the songs in your library that Roon has as banned. A song outside the library banned only in Roon itself can't show here: Roon keeps no list of those.`,
      };
      const note = wrappedNote(`${WORDS[kind]} To lift a ban, open it and press its red ban mark.`);
      if (!list.length) return holder.replaceChildren(note, wrappedNote("Nothing banned."));
      const when = (b) => (b.at ? `banned ${historyWhen(b.at)}` : "banned in Roon");
      const items = list.map((b) => ({
        b,
        title: b.title,
        sub: [kind === "artist" ? null : b.artist, when(b)].filter(Boolean).join(" · "),
        imageKey: b.imageKey,
        round: kind === "artist",
      }));
      const open = (item) => {
        const b = item.b;
        if (kind === "artist") return openFromHistory("artist", { name: b.title });
        if (b.albumId != null) return openWrappedPage({ page: "album", albumId: b.albumId });
        return openWrappedPage({ page: "search", query: `${b.artist} ${b.album || b.title}`.trim() });
      };
      holder.replaceChildren(note, wrappedGrid(items, open));
      return;
    }
    if (!historyStatus.plays) {
      if (!historyStatus.syncing) holder.append(wrappedNote("Nothing read yet."));
      return;
    }
    if (entry.view === "recent") {
      const plays = await invoke("wrapped_history_recent", { limit: 500, oldest: !!entry.oldest });
      if (ticket !== wrappedTicket || entry.view !== "recent") return;
      // (newest or oldest first, from the Played heading: for this visit
      // only, a new visit starts with the newest)
      holder.replaceChildren(
        historyRows(plays, {
          oldest: !!entry.oldest,
          flip: () => {
            entry.oldest = !entry.oldest;
            show();
          },
        }),
      );
    } else {
      const periods = document.createElement("div");
      periods.className = "wrapped-tabs small";
      for (const [days, label] of HISTORY_PERIODS) {
        const pill = document.createElement("button");
        pill.className = `wrapped-tab${entry.days === days ? " selected" : ""}`;
        pill.textContent = label;
        pill.addEventListener("click", () => {
          entry.days = days;
          show();
        });
        periods.append(pill);
      }
      const rows = await invoke("wrapped_history_top", { what: entry.view, days: entry.days, limit: 60 });
      if (ticket !== wrappedTicket || entry.view === "recent") return;
      holder.replaceChildren(periods, historyTop(rows, entry.view));
    }
  };
  for (const [group, list] of [
    [tabs, views],
    [bannedTabs, BANNED_VIEWS],
  ]) {
    for (const [view, label] of list) {
      const tab = document.createElement("button");
      tab.className = "wrapped-tab";
      tab.dataset.view = view;
      tab.textContent = label;
      tab.addEventListener("click", () => {
        entry.view = view;
        show();
      });
      group.append(tab);
    }
  }
  const sync = async (full) => {
    try {
      historyStatus = await invoke("wrapped_history_sync", { full });
    } catch (err) {
      progress.replaceChildren(wrappedNote(String(err), "wrapped-note error"));
      return;
    }
    historyProgress(progress, { loaded: 0, wanted: historyStatus.complete ? 0 : historyStatus.total || 0, done: false });
  };
  const reload = document.createElement("button");
  reload.className = "wrapped-button small reload";
  reload.textContent = historyStatus.plays ? "Check for new plays" : "Read from Roon";
  reload.addEventListener("click", () => sync(false));
  const tabsRow = document.createElement("div");
  tabsRow.className = "wrapped-tabs-row";
  // (the read's progress sits in the row, left of the button, so the list
  // doesn't move down while it runs)
  progress.classList.add("wrapped-history-progress");
  // (the Banned / History button right of the tabs it swaps)
  // (the year in review, any time of the year: between the tabs and the button)
  const jams = document.createElement("button");
  jams.className = "wrapped-button small tj-history-link";
  jams.textContent = `Toast & Jams ${tjDoneYear()}`;
  jams.title = "Your year in Roon";
  jams.hidden = !tjOn();
  jams.addEventListener("click", () => openWrappedPage({ page: "toastjams", year: tjDoneYear() }));
  tabsRow.append(tabs, bannedTabs, swap, jams, progress, reload);
  wrappedBody.append(tabsRow, holder);
  // Progress of a sync (started here or elsewhere), while this page shows
  const unlisten = await listen("wrapped-history", (event) => {
    if (ticket !== wrappedTicket) return unlisten();
    historyProgress(progress, event.payload);
    if (event.payload.done) {
      if (event.payload.status) historyStatus = event.payload.status;
      if (event.payload.added != null) {
        const n = event.payload.added;
        wrappedToast(n ? `${n.toLocaleString()} new play${n === 1 ? "" : "s"}` : "Nothing new since the last read");
      }
      reload.textContent = "Check for new plays";
      show();
    }
  });
  if (historyStatus.syncing) historyProgress(progress, { loaded: 0, wanted: historyStatus.complete ? 0 : historyStatus.total || 0, done: false });
  else if (!historyStatus.plays) sync(false);
  show();
};

// ----- Toast & Jams: the year in review. Plain lists for now (the numbers
// first, the looks later). The page does the counting from the plays of the
// year (`wrapped_year_plays`), since days, months and hours are this
// computer's own clock's -----

// A year here runs from December to December, as Spotify's does: 2026 is
// December 1, 2025 up to December 1, 2026. Counted from January, the year
// looked back on in December would always be short of its last month.
const tjFrom = (year) => new Date(year - 1, 11, 1).getTime();
const tjTo = (year) => new Date(year, 11, 1).getTime();
const tjYearOf = (ms) => new Date(ms).getFullYear() + (new Date(ms).getMonth() === 11 ? 1 : 0);
// (the year's months in its own order, December first)
const TJ_MONTHS = [11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const tjSpan = (year) => `December ${year - 1} to November ${year}`;

const TJ_TABS = [
  ["overview", "Overview"],
  ["artists", "Top artists"],
  ["albums", "Top albums"],
  ["songs", "Top songs"],
  ["genres", "Genres"],
  ["months", "Months"],
  ["days", "Days"],
  ["eras", "Eras"],
  ["years", "Years"],
  ["playlist", "Playlist"],
  ["card", "Your card"],
];
// (how many songs a year's playlist holds)
const TJ_PLAYLIST_SONGS = 100;
// (the sections in several parts, and how many songs of a section go in the Full experience's queue)
const TJ_PARTS = { artists: 2, songs: 2, genres: 2, days: 4, eras: 3 };
// (a section offers this many songs, best first; it gets the first three that no section before it has)
const TJ_SOUND_SONGS = 8;
// (parts that carry on with the song of the part before: the top artist's and the top song's own part)
const TJ_SOUND_SAME = new Set(["artists:1", "songs:1"]);

// Something is being worked on, big and in the middle: moving bars, what is
// happening, and a line under it for the step
function tjLoading(text, step = "") {
  const box = document.createElement("div");
  box.className = "tj-loading";
  const bars = document.createElement("div");
  bars.className = "tj-eq";
  for (let i = 0; i < 5; i++) bars.append(document.createElement("i"));
  const words = document.createElement("strong");
  words.textContent = text;
  const small = document.createElement("span");
  small.className = "tj-loading-step";
  small.textContent = step;
  box.append(bars, words, small);
  return box;
}
const TJ_SOURCES = { local: "Your own files", qobuz: "Qobuz", tidal: "TIDAL", streaming: "Streaming", other: "Other" };
const tjOn = () => wrappedSettings?.toastJams !== false;
// Toast & Jams has its own entry in the side menu and the top bar while the
// year is fresh, in December and January (the months the corner toaster
// shows). The rest of the year it lives on the History page, behind its button
const tjInMenus = () => tjOn() && [11, 0].includes(new Date().getMonth());
const lostOn = () => wrappedSettings?.lostSongs !== false;
const tjSoundOn = () => wrappedSettings?.toastJamsSound !== false;
const tjColorsOn = () => wrappedSettings?.toastJamsColors !== false;
const tjBackdropsOn = () => wrappedSettings?.toastJamsBackdrops !== false;
// What moves behind each page (drawn in CSS, in the accent color): the
// look's name, and how many pieces it is made of
const TJ_BACKDROPS = {
  start: ["glow", 3],
  overview: ["rings", 1],
  artists: ["rays", 2],
  albums: ["vinyl", 2],
  songs: ["bars", 30],
  genres: ["tags", 21],
  months: ["year", 12],
  days: ["clock", 2],
  eras: ["floor", 2],
  years: ["stars", 2],
  playlist: ["notes", 28],
  card: ["holo", 1],
};
const TJ_NOTES = ["♪", "♫", "♩", "♬", "♭", "♯", "♪", "♫"];
function tjBackdrop(box, view) {
  const [look, count] = (tjBackdropsOn() && TJ_BACKDROPS[view]) || ["", 0];
  if (box.dataset.look === look) return;
  box.dataset.look = look;
  box.className = `tj-bg ${look}`;
  const pieces = [];
  for (let n = 0; n < count; n++) {
    const piece = document.createElement("i");
    // (each piece its own pace and place, the same every time: no dice)
    const a = ((n * 37) % 17) / 17;
    const b = ((n * 53 + 5) % 23) / 23;
    piece.style.setProperty("--a", a.toFixed(3));
    piece.style.setProperty("--b", b.toFixed(3));
    piece.style.setProperty("--n", n);
    // (falling notes: each piece is a column of them, the same ones every time)
    if (look === "notes") piece.textContent = Array.from({ length: 9 + ((n * 5) % 8) }, (_, k) => TJ_NOTES[(n * 7 + k * 3 + ((n * k) % 5)) % TJ_NOTES.length]).join(String.fromCharCode(10));
    pieces.push(piece);
  }
  box.replaceChildren(...pieces);
  if (look) box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 600, easing: "ease-out" });
}
// (the visit to the page that has the album colors on, by its ticket)
let tjColorsOwner = 0;
// (a year's plays, kept while the page is open; a new visit reads again)
// A year's plays, once read, are kept for as long as Toasted runs: coming
// back to the page or to a year shows it at once. A year is read again only
// when its play counts have changed since (`tjYearStamps`, from the marks).
let tjYears = new Map();
const tjYearStamps = new Map();

function tjLoad(year) {
  if (!tjYears.has(year)) {
    const from = tjFrom(year);
    const to = tjTo(year);
    // (Living Queue's silent track is Toasted's own, not listening)
    tjYears.set(
      year,
      invoke("wrapped_year_plays", { from, to }).then((got) => ({ ...got, plays: got.plays.filter((p) => !(p.title === "Living Queue" && p.artist === "Roon: Toasted")) })),
    );
    // (a read that failed is not kept)
    tjYears.get(year).catch(() => tjYears.delete(year));
  }
  return tjYears.get(year);
}

// "1,234 min (20 h 34 min)"
function tjTime(seconds) {
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${min.toLocaleString()} min (${h.toLocaleString()} h ${min % 60} min)`;
}
const tjDate = (ms, year = true) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: year ? "numeric" : undefined });
const tjDayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const tjPercent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "");

// Everything counted from a year's plays. `plays` (the number) is the plays
// that count as a listen (60% of the song, pieces of one listen put
// together: `counted` in wrapped.rs); the time is everything heard
// Names Roon puts where a compilation has no one artist
const TJ_NO_ARTIST = new Set(["various artists", "various", "va", "unknown artist", "[unknown]"]);

function tjCount(plays) {
  const group = (keyOf, nameOf) => {
    const rows = new Map();
    for (const p of plays) {
      const key = keyOf(p);
      if (!key) continue;
      let row = rows.get(key);
      if (!row) rows.set(key, (row = { name: nameOf(p), artist: p.artist, plays: 0, seconds: 0, first: p.at, songs: new Set(), albumId: null, performerId: null, imageKey: null, artistFirst: p.artistFirst, songFirst: p.songFirst }));
      if (p.counts) row.plays += 1;
      row.seconds += p.seconds || 0;
      row.songs.add(`${p.title.toLowerCase()}\n${p.artist.toLowerCase()}`);
      row.albumId ??= p.albumId;
      row.performerId ??= p.performerId;
      row.imageKey ??= p.imageKey;
    }
    return [...rows.values()].filter((r) => r.plays > 0).sort((a, b) => b.plays - a.plays || b.seconds - a.seconds);
  };
  const lower = (s) => (s || "").toLowerCase();
  const out = {
    plays,
    counted: plays.filter((p) => p.counts).length,
    seconds: plays.reduce((n, p) => n + (p.seconds || 0), 0),
    noTime: plays.filter((p) => p.seconds == null).length,
    scrobbles: plays.filter((p) => p.scrobble).length,
    // ("Various Artists" is what Roon files a compilation under, not somebody played: its plays count
    // for the time, the albums and the songs, but it is no artist to rank)
    artists: group((p) => (TJ_NO_ARTIST.has(lower(p.artist).trim()) ? "" : lower(p.artist)), (p) => p.artist),
    albums: group((p) => (p.album ? `${lower(p.album)}\n${lower(p.artist)}` : ""), (p) => p.album),
    songs: group((p) => (p.title ? `${lower(p.title)}\n${lower(p.artist)}` : ""), (p) => p.title),
  };
  return out;
}
// A plain table: `heads` are the column names, a row is a list of cells; a
// cell is text, or { text, open } for one that opens a page, or { text,
// num: true } for a number (right-aligned)
function tjTable(heads, rows) {
  const table = document.createElement("table");
  table.className = "tj-table";
  const head = table.createTHead().insertRow();
  for (const h of heads) {
    const th = document.createElement("th");
    th.textContent = typeof h === "string" ? h : h.text;
    if (h.num) th.className = "num";
    if (h.tip) th.title = h.tip;
    head.append(th);
  }
  const body = table.createTBody();
  for (const cells of rows) {
    const tr = body.insertRow();
    for (const cell of cells) {
      const td = tr.insertCell();
      const c = cell != null && typeof cell === "object" ? cell : { text: cell };
      td.textContent = c.text == null ? "" : String(c.text);
      if (c.num) td.className = "num";
      if (c.lfm) td.append(" ", tjLfm());
      if (c.roon) td.append(" ", tjRoon());
      if (c.open) {
        td.classList.add("tj-open");
        td.addEventListener("click", c.open);
      }
      // (a cell filled in once its row is looked at: `later` gives { text, tip } or nothing)
      if (c.later) {
        td.classList.add("tj-late");
        const seen = new IntersectionObserver((hits) => {
          if (!hits.some((h) => h.isIntersecting)) return;
          seen.disconnect();
          c.later().then((late) => {
            if (!late) return;
            td.textContent = late.text;
            if (late.tip) td.title = late.tip;
          });
        });
        seen.observe(td);
      }
    }
  }
  return table;
}
// The mark on a year filled in from Last.fm
function tjLfm() {
  const mark = document.createElement("span");
  mark.className = "tj-lfm";
  mark.textContent = "L.FM";
  mark.title = "Filled in from your Last.fm scrobbles";
  return mark;
}
// (a year gets the mark when at least this much of it comes from Last.fm)
const TJ_LFM_SHARE = 0.2;
// The mark on a year that is Roon's own: Roon's wordmark in one color, the text's (white on a dark page,
// black on a light one)
const TJ_ROON_LOGO = '<svg viewBox="0 8.2 24 7.6" fill="currentColor" aria-hidden="true"><path d="M3.29045 9.19816c.138-.02376.23432-.17068.23432-.32064a.31246.31246 0 0 0-.18305-.299s-.0877-.05976-.5772-.05976C1.05931 8.51876 0 9.59844 0 11.3365v3.79832a.35555.35555 0 0 0 .71104 0v-3.79832c0-1.37753.84717-2.1881 2.1359-2.1362.08608.00351.3352.0243.4435-.00213zm17.89042-.69322c-1.64076 0-2.8316 1.19085-2.8316 2.83161v3.79832a.35555.35555 0 1 0 .71103 0v-3.79832c0-1.22151.89185-2.10808 2.12057-2.10808 1.22158 0 2.10815.88657 2.10815 2.10808v3.79832a.35549.35549 0 1 0 .71098 0v-3.79832c0-1.64076-1.18557-2.8316-2.81913-2.8316Zm-6.89807 0c-1.83654 0-3.3305 1.57798-3.3305 3.51768 0 1.91213 1.49402 3.4678 3.3305 3.4678 1.84333 0 3.34306-1.55567 3.34306-3.4678 0-1.9397-1.49967-3.51768-3.34306-3.51768zm2.61953 3.51768c0 1.53385-1.17514 2.78167-2.61953 2.78167-1.44438 0-2.61953-1.24788-2.61953-2.78167 0-1.56136 1.17515-2.83161 2.61953-2.83161 1.44439 0 2.61953 1.27024 2.61953 2.83161zM6.87328 8.50494c-1.83654 0-3.33063 1.57798-3.33063 3.51768 0 1.91213 1.49409 3.4678 3.33063 3.4678 1.84334 0 3.343-1.55567 3.343-3.4678 0-1.9397-1.49966-3.51768-3.343-3.51768zm2.61947 3.51768c0 1.53385-1.17514 2.78167-2.61953 2.78167-1.44438 0-2.61953-1.24788-2.61953-2.78167 0-1.56136 1.17515-2.83161 2.61953-2.83161 1.44439 0 2.61953 1.27024 2.61953 2.83161z"/></svg>';
function tjRoon() {
  const mark = document.createElement("span");
  mark.className = "tj-roon";
  mark.title = "From Roon's own play history";
  mark.innerHTML = TJ_ROON_LOGO;
  return mark;
}
function tjSection(title, ...children) {
  const box = document.createElement("section");
  box.className = "tj-section";
  const h = document.createElement("h3");
  h.textContent = title;
  box.append(h, ...children.filter(Boolean));
  return box;
}
const tjArtistCell = (row) => ({ text: row.artist ?? row.name, open: () => openFromHistory("artist", { name: row.artist ?? row.name, performerId: row.performerId }) });
const tjAlbumCell = (row, text = row.name) => (row.albumId ? { text, open: () => openFromHistory("album", { albumId: row.albumId }) } : text);
const tjNum = (n) => ({ text: typeof n === "number" ? n.toLocaleString() : n, num: true });
const tjTop = (rows) => (rows[0] ? `${rows[0].name} (${rows[0].plays.toLocaleString()})` : "");

// ----- The look: one thing big in the middle of a section (a number, or
// the first place with its picture), the next few under it, and everything
// else behind "Show everything" -----

// The library's artists by name, for their pictures (read once)
let tjArtistMap = null;
const tjArtists = () =>
  (tjArtistMap ??= invoke("wrapped_library_artists")
    .then((list) => new Map(list.map((a) => [a.name.toLowerCase(), a])))
    .catch(() => new Map()));
// A picture `size` wide: an album's cover (by its image key), or an artist's
// (by name): round, or with `wide` Roon's banner of the artist at its own
// shape (round after all when Roon has no banner)
function tjArt({ imageKey, artist, name }, size, wide) {
  const box = document.createElement("div");
  box.className = `tj-art${artist ? (wide ? " wide" : " round") : ""}`;
  box.style.setProperty("--tj-art", `${size}px`);
  if (!artist) {
    const art = wrappedArt(imageKey, size * 2, name, false);
    if (wide && imageKey) {
      // (a genre's picture as a banner, like the top artist's; square when Roon has no wide cut of it)
      box.classList.add("wide");
      const img = document.createElement("img");
      img.alt = "";
      img.addEventListener("error", () => {
        box.classList.remove("wide");
        box.style.setProperty("--tj-art", "190px");
        box.replaceChildren(art);
      });
      img.src = `${convertFileSrc(imageKey, "roonimg")}?width=1024&height=1024&src=broker&shape=16by7&v=1`;
      box.append(img);
      return box;
    }
    box.append(art);
    return box;
  }
  tjArtists().then((map) => {
    const a = map.get(artist.toLowerCase());
    const art = wrappedArt(a ? artistPictures(a) : null, size * 2, artist, true);
    // Roon's banner of the artist first (the wide picture at the top of its
    // artist page, nearly always the band itself where the avatar is often
    // a logo), its middle in the circle; the avatar when there is none
    const keys = a ? [artistPictures(a)].flat().filter(Boolean) : [];
    if (keys.length) {
      const img = document.createElement("img");
      img.alt = "";
      let at = 0;
      const load = () => (img.src = `${convertFileSrc(keys[at], "roonimg")}?width=1024&height=1024&src=broker&shape=16by7&v=1`);
      img.addEventListener("error", () => {
        if (++at < keys.length) return load();
        box.classList.replace("wide", "round");
        box.replaceChildren(art);
      });
      load();
      box.replaceChildren(img);
      return;
    }
    box.classList.replace("wide", "round");
    box.replaceChildren(art);
    // (an artist not in the library: a picture from outside, as on the artist pages)
    if (!a)
      outsidePicture(artist).then((url) => {
        if (!url) return;
        const img = document.createElement("img");
        img.alt = "";
        img.src = url;
        art.replaceChildren(img);
      });
  });
  return box;
}
// The middle of a section. `count`: a number that counts up into `big`
// (with `unit` after it); `open` makes the title a way to its page
function tjHero({ kicker, art, big, count, unit, title, open, openBig, sub }) {
  const box = document.createElement("div");
  box.className = "tj-hero";
  const add = (tag, className, text) => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    box.append(el);
    return el;
  };
  if (kicker) add("p", "tj-kicker", kicker);
  if (art) {
    box.append(art);
    // (the picture opens what the title under it opens)
    if (open && title) {
      art.classList.add("tj-open");
      art.addEventListener("click", open);
    }
  }
  if (count != null) {
    const el = add("div", "tj-big", "");
    const number = document.createElement("span");
    el.append(number);
    if (unit) {
      const u = document.createElement("small");
      u.textContent = unit;
      el.append(u);
    }
    // The number rolls up from the moment it is on the page (the hero is
    // made a little before it is shown: counting from its making left it
    // sitting at 0 and then jumping to the end)
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const made = performance.now();
    let started = null;
    let done = still;
    const tick = (now) => {
      if (done) return;
      if (!number.isConnected) {
        if (now - made < 6000) requestAnimationFrame(tick);
        return;
      }
      started ??= now;
      const t = Math.max(0, Math.min(1, (now - started) / 1400));
      number.textContent = Math.round(count * (1 - Math.pow(1 - t, 3))).toLocaleString();
      if (t < 1) requestAnimationFrame(tick);
      else done = true;
    };
    // (it starts a good way up, so that it is moving at first sight)
    number.textContent = still ? count.toLocaleString() : Math.round(count * 0.35).toLocaleString();
    requestAnimationFrame(tick);
    // (a window that isn't showing draws no frames: the number is there all the same)
    setTimeout(() => {
      if (started != null) return;
      done = true;
      number.textContent = count.toLocaleString();
    }, 2500);
  } else if (big) {
    const el = add("div", "tj-big", big);
    // (the big thing itself can be clicked, like the cards under it)
    if (openBig) {
      el.classList.add("tj-open");
      el.setAttribute("role", "button");
      el.addEventListener("click", openBig);
    }
  }
  if (title) {
    const el = add("h2", "tj-hero-title", title);
    if (open) {
      el.classList.add("tj-open");
      el.addEventListener("click", open);
    }
  }
  if (sub) add("p", "tj-hero-sub", sub);
  return box;
}
// The places after the first: `rows` of { place, art, title, sub, value, open }
function tjRanks(rows) {
  const list = document.createElement("div");
  list.className = "tj-ranks";
  for (const r of rows) {
    const row = document.createElement(r.open ? "button" : "div");
    row.className = "tj-rank";
    const place = document.createElement("span");
    place.className = "tj-rank-place";
    place.textContent = r.place;
    const words = document.createElement("span");
    words.className = "tj-rank-words";
    const title = document.createElement("strong");
    title.textContent = r.title;
    words.append(title);
    if (r.sub) {
      const sub = document.createElement("span");
      sub.textContent = r.sub;
      words.append(sub);
      // (a part that comes in later, like "35x the average listener")
      if (r.later)
        r.later.then((late) => {
          if (!late) return;
          const more = document.createElement("em");
          more.className = "tj-rank-late";
          more.textContent = late.text;
          if (late.tip) more.title = late.tip;
          sub.append(" · ", more);
        });
    }
    const value = document.createElement("span");
    value.className = "tj-rank-value";
    value.textContent = r.value;
    row.append(place, ...(r.art ? [r.art] : []), words, value);
    if (r.open) row.addEventListener("click", r.open);
    list.append(row);
  }
  return list;
}
// A row of small numbers under the middle: `tiles` of [value, label]
function tjTiles(tiles) {
  const row = document.createElement("div");
  row.className = "tj-tiles";
  for (const [value, label] of tiles) {
    const tile = document.createElement("div");
    tile.className = "tj-tile";
    const b = document.createElement("strong");
    b.textContent = value;
    const l = document.createElement("span");
    l.textContent = label;
    tile.append(b, l);
    row.append(tile);
  }
  return row;
}
// Everything else of a section, shown when asked for
function tjMore(label, ...nodes) {
  const box = document.createElement("div");
  box.className = "tj-more";
  const button = document.createElement("button");
  button.className = "tj-more-button";
  const words = document.createElement("span");
  words.textContent = label;
  const arrow = document.createElement("span");
  arrow.className = "tj-more-arrow";
  button.append(words, arrow);
  const inside = document.createElement("div");
  inside.className = "tj-more-inside";
  inside.hidden = true;
  inside.append(...nodes.filter(Boolean));
  button.addEventListener("click", () => {
    inside.hidden = !inside.hidden;
    words.textContent = inside.hidden ? label : "Show less";
    box.classList.toggle("open", !inside.hidden);
    // (a long list: from its button down)
    if (!inside.hidden) tjReveal(box, "start");
  });
  box.append(button, inside);
  return box;
}
const tjHours = (seconds) => {
  const min = Math.round(seconds / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60).toLocaleString()} h ${min % 60} min`;
};

function tjOverview(c, year) {
  const plays = c.plays;
  const from = tjFrom(year);
  const days = new Map();
  for (const p of plays) {
    const key = tjDayKey(p.at);
    let d = days.get(key);
    if (!d) days.set(key, (d = { at: p.at, seconds: 0, plays: 0 }));
    d.seconds += p.seconds || 0;
    if (p.counts) d.plays += 1;
  }
  const dayList = [...days.values()];
  const biggest = dayList.slice().sort((a, b) => b.seconds - a.seconds)[0];
  // (the longest run of days in a row with music)
  let streak = 0;
  let best = { n: 0, end: 0 };
  let last = null;
  for (const d of dayList.sort((a, b) => a.at - b.at)) {
    const noon = new Date(d.at).setHours(12, 0, 0, 0);
    streak = last != null && Math.round((noon - last) / 86400000) === 1 ? streak + 1 : 1;
    if (streak > best.n) best = { n: streak, end: noon };
    last = noon;
  }
  const end = Math.min(Date.now(), tjTo(year));
  const daysSoFar = Math.max(1, Math.round((end - from) / 86400000));
  const newArtists = c.artists.filter((a) => a.artistFirst >= from);
  const newSongs = c.songs.filter((s) => s.songFirst >= from);
  const first = plays[0];
  const hours = Array(24).fill(0);
  const weekdays = Array(7).fill(0);
  const months = Array(12).fill(0);
  for (const p of plays) {
    const d = new Date(p.at);
    hours[d.getHours()] += p.seconds || 0;
    weekdays[d.getDay()] += p.seconds || 0;
    months[d.getMonth()] += p.seconds || 0;
  }
  const most = (list) => list.indexOf(Math.max(...list));
  const hour = most(hours);
  const sources = new Map();
  let known = 0;
  for (const p of plays) {
    if (!p.source || !p.seconds) continue;
    sources.set(p.source, (sources.get(p.source) || 0) + p.seconds);
    known += p.seconds;
  }
  const sourceWords = [...sources.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([s, sec]) => `${TJ_SOURCES[s] || s} ${tjPercent(sec, known)}`)
    .join(", ");
  const weekday = (i) => new Date(2024, 0, 7 + i).toLocaleDateString(undefined, { weekday: "long" });
  const month = (i) => new Date(2024, i, 1).toLocaleDateString(undefined, { month: "long" });
  const rows = [
    ["Time listened", `${tjTime(c.seconds)}, or ${(c.seconds / 86400).toFixed(1)} days`],
    ["Plays", `${c.counted.toLocaleString()} listens (at least 60% of the song), ${plays.length.toLocaleString()} started`],
    ["Different artists", c.artists.length.toLocaleString()],
    ["Different albums", c.albums.length.toLocaleString()],
    ["Different songs", c.songs.length.toLocaleString()],
    ["Artists new to you", `${newArtists.length.toLocaleString()} of ${c.artists.length.toLocaleString()} (first heard in ${year})`],
    ["Songs new to you", `${newSongs.length.toLocaleString()} of ${c.songs.length.toLocaleString()}`],
    ["First song of the year", first ? `${first.title}, ${first.artist} (${tjDate(first.at, false)}, ${new Date(first.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })})` : ""],
    ["Top artist", tjTop(c.artists)],
    ["Top album", c.albums[0] ? `${c.albums[0].name}, ${c.albums[0].artist} (${c.albums[0].plays.toLocaleString()})` : ""],
    ["Top song", c.songs[0] ? `${c.songs[0].name}, ${c.songs[0].artist} (${c.songs[0].plays.toLocaleString()})` : ""],
    ["Biggest day", biggest ? `${tjDate(biggest.at, false)}: ${tjTime(biggest.seconds)}, ${biggest.plays.toLocaleString()} plays` : ""],
    ["Days with music", `${dayList.length.toLocaleString()} of ${daysSoFar.toLocaleString()}`],
    ["Longest run of days", best.n ? `${best.n.toLocaleString()} days in a row, ending ${tjDate(best.end, false)}` : ""],
    ["Biggest month", `${month(most(months))}: ${tjTime(months[most(months)])}`],
    ["Favorite weekday", `${weekday(most(weekdays))}: ${tjTime(weekdays[most(weekdays)])}`],
    ["Favorite hour", `${new Date(2024, 0, 1, hour).toLocaleTimeString(undefined, { hour: "numeric" })}: ${tjTime(hours[hour])}`],
    ["Where it came from", sourceWords ? `${sourceWords} (of the ${tjPercent(known, c.seconds)} of your listening that is in your library)` : "Not known: nothing played is in the library copy"],
  ];
  const out = [];
  if (c.scrobbles) out.push(wrappedNote(`${c.scrobbles.toLocaleString()} of these plays are filled in from Last.fm, where Roon's history has nothing. Last.fm doesn't say how long a song played, so each counts as heard in full, with the song's length where your library knows it.`, "wrapped-note small"));
  if (c.noTime) out.push(wrappedNote(`${c.noTime.toLocaleString()} plays have no time at all (no length known), so the time listened is a little short.`, "wrapped-note small"));
  const minutes = Math.round(c.seconds / 60);
  return [
    tjHero({ kicker: `In ${year} you listened for`, count: minutes, unit: "minutes", sub: `That's ${(c.seconds / 86400).toFixed(1)} days of music. You listened to music on ${dayList.length.toLocaleString()} of ${daysSoFar.toLocaleString()} days.` }),
    tjTiles([
      [c.counted.toLocaleString(), "listens"],
      [c.artists.length.toLocaleString(), "artists"],
      [c.albums.length.toLocaleString(), "albums"],
      [c.songs.length.toLocaleString(), "songs"],
      [newArtists.length.toLocaleString(), "artists new to you"],
    ]),
    tjMore("Show everything", tjTable(["", ""], rows), ...out),
  ];
}

// Genres and countries: Roon's own, per artist (`library_artist_facts`),
// asked once per artist and remembered here; and how Roon's genres nest
// (`library_genre_info`), with each genre's picture
const TJ_FACTS_KEY = "tj-artist-facts-1";
const TJ_GENRES_KEY = "tj-genre-tree-1";
let tjFacts = null;
let tjGenreTree = null;
let tjTagsRun = Promise.resolve();
// Whose genres count is the Genres setting's choice (Settings > General >
// Genres): Wrapped's own tags (Last.fm, MusicBrainz) or Roon's. Wrapped's
// are read fresh each time (`wrapped_year_tags`), since the tagging goes on.
const tjOwnGenres = () => wrappedSettings?.genres !== "roon";
let tjOwn = null;
let tjOwnArt = new Map();
// (Roon's widest genre sits on nearly every artist and says nothing)
const TJ_NO_GENRE = new Set(["Pop/Rock"]);
const tjGenreName = (name) => (tjOwnGenres() ? name.replace(/(^|[\s/-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()) : name);
const tjKept = (key) => {
  try {
    return new Map(Object.entries(JSON.parse(localStorage.getItem(key) || "{}")));
  } catch {
    return new Map();
  }
};
const tjKeep = (key, map) => {
  try {
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
  } catch (err) {
    console.warn("toast & jams keep", key, err);
  }
};

// Reads what is missing for these artists (rows of `tjCount`), a few at a
// time; `said(done, of)` hears how far it is. One run at a time.
// `gentle` is the reading in the background from Toasted's start: every
// artist Roon is asked about leaves about a hundred objects on the library
// link, which only lets go of them after two quiet minutes (1,759 artists
// in one go had Toasted at 522 MB). So a few hundred at a time, two at
// once, with a pause the link can empty itself in. A reading someone waits
// for (the Genres section open) hurries a gentle one along.
const TJ_GENTLE_BATCH = 300;
const TJ_GENTLE_PAUSE_MS = 150_000;
let tjTagsHurry = 0;
function tjTagsReady(artists, said, gentle = false) {
  tjFacts ??= tjKept(TJ_FACTS_KEY);
  tjGenreTree ??= tjKept(TJ_GENRES_KEY);
  if (!gentle) tjTagsHurry += 1;
  const run = tjTagsRun.then(async () => {
    const all = artists.filter((a) => a.performerId && !tjFacts.has(String(a.performerId)));
    let todo = all;
    let done = 0;
    const work = async () => {
      for (let a; (a = todo.pop()); ) {
        let fact = { g: [], c: "" };
        try {
          const card = await invoke("library_artist_by_id", { performerId: a.performerId });
          const f = await invoke("library_artist_facts", { handle: card.handle });
          fact = { g: f?.genres || [], c: f?.country || "" };
        } catch (err) {
          // (an artist Roon no longer has is remembered as empty; with the
          // library link down, only for this visit, to be asked again)
          if (/not connected|switched off|supported|timed out/i.test(String(err))) fact.gone = true;
        }
        tjFacts.set(String(a.performerId), fact);
        done += 1;
        if (done % 25 === 0) said?.(done, done + todo.length);
        if (done % 200 === 0) tjKeep(TJ_FACTS_KEY, new Map([...tjFacts].filter(([, f]) => !f.gone)));
      }
    };
    const keep = () => tjKeep(TJ_FACTS_KEY, new Map([...tjFacts].filter(([, f]) => !f.gone)));
    if (gentle && all.length) {
      console.info(`[toast & jams] reading Roon's genres and countries for ${all.length} artists in the background`);
      for (let at = 0; at < all.length; ) {
        // (someone is waiting: the rest in one go)
        const size = tjTagsHurry ? all.length : TJ_GENTLE_BATCH;
        todo = all.slice(at, at + size);
        at += size;
        await Promise.all(Array.from({ length: tjTagsHurry ? 6 : 2 }, work));
        keep();
        const until = Date.now() + TJ_GENTLE_PAUSE_MS;
        while (at < all.length && !tjTagsHurry && Date.now() < until) await new Promise((r) => setTimeout(r, 1000));
      }
      console.info("[toast & jams] genres and countries read");
    } else if (todo.length) {
      await Promise.all(Array.from({ length: 6 }, work));
      keep();
    }
    const names = new Set();
    for (const a of artists) for (const g of tjFacts.get(String(a.performerId))?.g || []) if (!tjGenreTree.has(g)) names.add(g);
    if (names.size) {
      const list = [...names];
      for (let i = 0; i < list.length; i += 40) {
        const found = await invoke("library_genre_info", { names: list.slice(i, i + 40) }).catch(() => []);
        for (const g of found) tjGenreTree.set(g.name, { s: g.subgenres || [], i: g.imageKey || null });
        said?.(i + 40, list.length, "genres");
      }
      for (const n of list) if (!tjGenreTree.has(n)) tjGenreTree.set(n, { s: [], i: null });
      tjKeep(TJ_GENRES_KEY, tjGenreTree);
      tjUnderKept.clear();
    }
    if (tjOwnGenres()) {
      const found = await invoke("wrapped_year_tags", { names: artists.map((a) => a.name) });
      tjOwn = new Map(artists.map((a, i) => [a.name.toLowerCase(), found[i]]));
      if (!tjOwnArt.size) tjOwnArt = new Map((await invoke("wrapped_genres").catch(() => [])).map((g) => [g.name, g.imageKey]));
    }
  });
  tjTagsRun = run.catch((err) => console.warn("toast & jams genres", err)).finally(() => {
    if (!gentle) tjTagsHurry -= 1;
  });
  return tjTagsRun;
}

// From Toasted's start, with the page switched on: this year's artists are
// read in the background, so that the Genres section has them when it is
// opened. A minute after the library link is up, out of the start's way.
let tjWarmed = false;
function tjWarm() {
  // (the Wrapper's own page does this, not the standalone window's copy)
  if (SOLO || tjWarmed || !libraryReady || !tjOn()) return;
  tjWarmed = true;
  setTimeout(async () => {
    try {
      wrappedSettings ??= await invoke("wrapped_settings_get").catch(() => null);
      if (!libraryReady || !wrappedSettings || !tjOn()) return (tjWarmed = false);
      // (the year that is out: the last one over; for a history younger than that, the running one)
      const now = tjYearOf(Date.now());
      let data = await tjLoad(now - 1);
      if (!data.plays.length) data = await tjLoad(now);
      if (data.plays.length) await tjTagsReady(tjCount(data.plays).artists, null, true);
    } catch (err) {
      console.warn("toast & jams warm", err);
    }
  }, 60_000);
}

// What is known about an artist row: its genres, without the broad ones
// that only repeat a narrower genre of the same artist (Pop/Rock and Heavy
// Metal beside Death Metal), and its country. Null before `tjTagsReady`.
// (everything under a genre, however deep: Roon's own list of a genre's
// sub-genres stops at a hundred and misses the deeper ones)
const tjUnderKept = new Map();
function tjUnder(name, above = new Set()) {
  if (tjUnderKept.has(name)) return tjUnderKept.get(name);
  const all = new Set();
  above.add(name);
  for (const sub of tjGenreTree.get(name)?.s || []) {
    if (above.has(sub)) continue;
    all.add(sub);
    for (const deeper of tjUnder(sub, above)) all.add(deeper);
  }
  above.delete(name);
  if (!above.size) tjUnderKept.set(name, all);
  return all;
}

function tjTagsOf(row) {
  const f = tjFacts?.get(String(row.performerId));
  if (!f || !tjGenreTree) return null;
  const genres = tjOwnGenres() ? tjOwn?.get(row.name.toLowerCase()) || [] : f.g.filter((g) => !TJ_NO_GENRE.has(g) && !f.g.some((h) => h !== g && tjUnder(g).has(h)));
  return { genres, country: f.c || "" };
}

// The year's plays by genre and by country: rows of { name, plays,
// seconds, artists (rows, most played first), part (the plays) }
function tjTagged(c) {
  const tags = new Map();
  for (const a of c.artists) tags.set(a.name.toLowerCase(), tjTagsOf(a));
  const group = (namesOf) => {
    const rows = new Map();
    let known = 0;
    const seen = new Map();
    for (const p of c.plays) {
      const t = tags.get(p.artist.toLowerCase());
      const names = t ? namesOf(t) : [];
      if (!names.length) continue;
      if (p.counts) known += 1;
      for (const name of names) {
        let row = rows.get(name);
        if (!row) rows.set(name, (row = { name, plays: 0, seconds: 0, part: [], artists: new Map() }));
        if (p.counts) row.plays += 1;
        row.seconds += p.seconds || 0;
        row.part.push(p);
        if (p.counts) row.artists.set(p.artist, (row.artists.get(p.artist) || 0) + 1);
      }
    }
    const list = [...rows.values()].filter((r) => r.plays > 0).sort((a, b) => b.plays - a.plays || b.seconds - a.seconds);
    for (const r of list) r.artists = [...r.artists.entries()].sort((a, b) => b[1] - a[1]).map(([name, plays]) => ({ name, plays }));
    return { list, known };
  };
  return { genres: group((t) => t.genres), countries: group((t) => (t.country ? [t.country] : [])) };
}

function tjGenres(c) {
  const { genres, countries } = tjTagged(c);
  const own = tjOwnGenres();
  const artOf = (g, size, wide) => tjArt({ imageKey: own ? tjOwnArt.get(g.name) : tjGenreTree.get(g.name)?.i, name: g.name }, size, wide);
  const named = tjGenreName;
  const openOf = (g) => () => openWrappedPage({ page: "genre", name: g.name });
  const lead = (r) => (r.artists[0] ? r.artists[0].name : "");
  const first = genres.list[0];
  const one = !first
    ? [wrappedNote(own ? "None of the artists you played is tagged yet. Wrapped tags your library's artists in the background (Settings > Your music), or pick Roon's genres in Settings > General > Genres." : "Roon has no genres for the artists you played.")]
    : [
        tjHero({
          kicker: "Your top genre",
          art: artOf(first, 640, true),
          title: named(first.name),
          open: openOf(first),
          sub: `${tjPercent(first.plays, genres.known)} of your listening was ${named(first.name)}, from ${first.artists.length.toLocaleString()} artists${lead(first) ? `, with ${lead(first)} leading the charge` : ""}. You explored ${genres.list.length.toLocaleString()} genres this year.`,
        }),
        tjRanks(genres.list.slice(1, 5).map((g, i) => ({ place: i + 2, art: artOf(g, 44), title: named(g.name), sub: `${g.artists.length.toLocaleString()} artists${lead(g) ? `, mostly ${lead(g)}` : ""}`, value: `${g.plays.toLocaleString()} plays`, open: openOf(g) }))),
        tjMore(
          `Show all ${genres.list.length}`,
          tjTable(
            ["#", "Genre", { text: "Plays", num: true }, { text: "Share", num: true }, { text: "Time", num: true }, { text: "Artists", num: true }, "Top artist"],
            genres.list.map((g, i) => [tjNum(i + 1), named(g.name), tjNum(g.plays), tjNum(tjPercent(g.plays, genres.known)), tjNum(tjTime(g.seconds)), tjNum(g.artists.length), lead(g) ? `${lead(g)} (${g.artists[0].plays})` : ""]),
          ),
          wrappedNote(
            `${own ? "Genres are Wrapped's own, from the tags it keeps for your artists (Last.fm and MusicBrainz)" : "Genres are Roon's"}, by artist, as chosen in Settings > General > Genres. An artist in several genres counts for each of them, so the shares add up to more than 100%. A broad genre is left out where the artist also has a narrower one${own ? "" : ", and Pop/Rock is left out altogether"}. ${tjPercent(genres.known, c.counted)} of your listens are by an artist with a genre.`,
            "wrapped-note small",
          ),
        ),
        tjCardLink("genres"),
      ];
  const home = countries.list[0];
  // ("the United States", "the Netherlands")
  const the = (name) => (/^(United|Netherlands|Czech Republic|Philippines|Faroe)/.test(name) ? `the ${name}` : name);
  const { one: slice, show } = tjOne();
  const top = countries.list.slice(0, 10);
  const two = !home
    ? [wrappedNote("Roon doesn't say where the artists you played are from.")]
    : [
        tjHero({
          kicker: "Your sound country",
          big: home.name,
          sub: `${tjPercent(home.plays, countries.known)} of your listening came out of ${the(home.name)}, from ${home.artists.length.toLocaleString()} artists${lead(home) ? `. ${lead(home)} did most of the work` : ""}. Your music came from ${countries.list.length.toLocaleString()} countries in all.`,
        }),
        tjRanks(top.slice(1).map((r, i) => ({ place: i + 2, title: r.name, sub: `${r.artists.length.toLocaleString()} artists${lead(r) ? `, mostly ${lead(r)}` : ""}`, value: `${r.plays.toLocaleString()} plays`, open: () => show(tjSlice(r.name, r.part, c)) }))),
        slice,
        tjMore(
          `Show all ${countries.list.length}`,
          tjTable(
            ["#", "Country", { text: "Plays", num: true }, { text: "Share", num: true }, { text: "Time", num: true }, { text: "Artists", num: true }, "Top artist"],
            countries.list.map((r, i) => [tjNum(i + 1), r.name, tjNum(r.plays), tjNum(tjPercent(r.plays, countries.known)), tjNum(tjTime(r.seconds)), tjNum(r.artists.length), lead(r) ? `${lead(r)} (${r.artists[0].plays})` : ""]),
          ),
        ),
      ];
  return [one, two];
}

// The year with the top artist or the top song: when it peaked, on how many
// days it was played, the longest run of days in a row, month by month
// How the user stands against the artist's average Last.fm listener, over
// everything ever played ("35x"): Last.fm has an artist's listeners and plays
// for all time only, so it is all time on both sides. Shows once the numbers
// are in; stays away under 2x, without Last.fm, or when it doesn't answer.
// (the answers are kept a day)
const TJ_STANDING_KEY = "tj-standing-1";
// The numbers for one artist, with `times` and its words ("35x"); null when
// there is nothing to show
// (a table asks for a hundred of them: three at a time, one artist once)
const tjStandingAsked = new Map();
let tjStandingBusy = 0;
const tjStandingLine = [];
function tjStandingAsk(name) {
  const key = name.toLowerCase();
  if (tjStandingAsked.has(key)) return tjStandingAsked.get(key);
  const asked = new Promise((done, fail) => {
    const run = () => {
      tjStandingBusy += 1;
      invoke("wrapped_artist_standing", { name })
        .then(done, fail)
        .finally(() => {
          tjStandingBusy -= 1;
          tjStandingAsked.delete(key);
          const next = tjStandingLine.shift();
          if (next) next();
        });
    };
    if (tjStandingBusy < 3) run();
    else tjStandingLine.push(run);
  });
  tjStandingAsked.set(key, asked);
  return asked;
}
async function tjStandingOf(name) {
  let kept = {};
  try {
    kept = JSON.parse(localStorage.getItem(TJ_STANDING_KEY) || "{}");
  } catch {}
  const key = name.toLowerCase();
  let st = kept[key] && Date.now() - kept[key].at < 864e5 ? kept[key] : null;
  if (!st) {
    try {
      st = { ...(await tjStandingAsk(name)), at: Date.now() };
    } catch (err) {
      console.warn("artist standing", err);
      return null;
    }
    // (read again: other artists may have come in meanwhile)
    try {
      kept = JSON.parse(localStorage.getItem(TJ_STANDING_KEY) || "{}");
    } catch {}
    kept[key] = st;
    try {
      localStorage.setItem(TJ_STANDING_KEY, JSON.stringify(kept));
    } catch {}
  }
  if (!st.listeners || !st.plays || !st.mine) return null;
  const times = st.mine / (st.plays / st.listeners);
  if (times < 2) return null;
  return {
    ...st,
    times,
    words: `${times >= 10 ? Math.round(times).toLocaleString() : times.toLocaleString(undefined, { maximumFractionDigits: 1 })}x`,
    tip: `Your ${st.mine.toLocaleString()} plays of ${name} over all time, against the average of their ${st.listeners.toLocaleString()} listeners on Last.fm`,
  };
}
function tjStanding(name) {
  const box = document.createElement("div");
  box.className = "tj-standing";
  box.hidden = true;
  tjStandingOf(name).then((st) => {
    if (!st) return;
    const big = document.createElement("strong");
    big.textContent = st.words;
    const words = document.createElement("span");
    words.textContent = `Count every listen you've ever logged, all ${st.mine.toLocaleString()} of them, and that's how far ahead of the average ${name} listener you are.`;
    box.title = st.tip;
    box.replaceChildren(big, words);
    box.hidden = false;
  });
  return box;
}

function tjStory(c, what, first, year) {
  const lower = (s) => (s || "").toLowerCase();
  const song = what === "songs";
  const mine = c.plays.filter((p) => lower(p.artist) === lower(song ? first.artist : first.name) && (!song || lower(p.title) === lower(first.name)));
  const heard = mine.filter((p) => p.counts);
  if (!heard.length) return [wrappedNote("Nothing played far enough to count.")];
  // (days as whole numbers, by the user's own clock, so that a run of days is a run of numbers)
  const dayOf = (ms) => {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5;
  };
  const days = new Map();
  for (const p of heard) {
    const d = days.get(dayOf(p.at)) || { at: p.at, plays: 0 };
    d.plays += 1;
    days.set(dayOf(p.at), d);
  }
  let run = 0;
  let longest = 0;
  let before = null;
  for (const d of [...days.keys()].sort((a, b) => a - b)) {
    run = before != null && d === before + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    before = d;
  }
  const bestDay = [...days.values()].sort((a, b) => b.plays - a.plays)[0];
  const months = TJ_MONTHS.map((m) => {
    const part = mine.filter((p) => new Date(p.at).getMonth() === m);
    return { m, part, plays: part.filter((p) => p.counts).length, name: new Date(year, m, 1).toLocaleDateString(undefined, { month: "long" }), short: new Date(year, m, 1).toLocaleDateString(undefined, { month: "short" }) };
  });
  const peak = months.slice().sort((a, b) => b.plays - a.plays)[0];
  const from = tjFrom(year);
  const long = (ms) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric" });
  const seconds = mine.reduce((n, p) => n + (p.seconds || 0), 0);
  const { one, show } = tjOne();
  const bars = (pick) => tjBars(months.map((mo) => ({ label: mo.short, value: mo.plays, top: mo === peak, tip: `${mo.name}: ${mo.plays.toLocaleString()} plays`, pick: pick && mo.plays ? (on) => show(on ? tjSlice(`${first.name} in ${mo.name}`, mo.part, c) : null) : null })));
  if (song) {
    const fresh = first.songFirst >= from;
    return [
      tjHero({
        kicker: "Your year with your top song",
        art: tjArt({ imageKey: first.imageKey, name: first.name }, 150),
        title: `${first.name}, ${first.artist}`,
        open: first.albumId ? () => openFromHistory("album", { albumId: first.albumId }) : null,
        sub: fresh
          ? `You found ${first.name} on ${long(heard[0].at)} and haven't let go since. ${heard.length.toLocaleString()} plays overall.`
          : `You've known ${first.name} since ${tjDate(first.songFirst)}. This year you really vibed with it in ${peak.name}. ${heard.length.toLocaleString()} plays overall.`,
      }),
      tjTiles([
        [peak.name, `its biggest month: ${peak.plays.toLocaleString()} plays`],
        [long(bestDay.at), `its biggest day: ${bestDay.plays.toLocaleString()} plays`],
        [days.size.toLocaleString(), "days you played it"],
        [longest.toLocaleString(), longest === 1 ? "day in a row at most" : "days in a row"],
        [tjHours(seconds), "listened"],
      ]),
      bars(false),
    ];
  }
  const fresh = first.artistFirst >= from;
  const theirs = tjCount(mine).songs.slice(0, 5);
  return [
    tjHero({
      kicker: `Your year with ${first.name}`,
      big: peak.name,
      sub: `${peak.name} was your month together: ${peak.plays.toLocaleString()} of your ${heard.length.toLocaleString()} plays. ${fresh ? `And to think you only found them on ${long(heard[0].at)}.` : `You've known them since ${tjDate(first.artistFirst)}.`}`,
    }),
    tjStanding(first.name),
    tjTiles([
      [days.size.toLocaleString(), "days you played them"],
      [longest.toLocaleString(), longest === 1 ? "day in a row at most" : "days in a row"],
      [long(bestDay.at), `your biggest day with them: ${bestDay.plays.toLocaleString()} plays`],
      [first.songs.size.toLocaleString(), "songs of theirs"],
    ]),
    bars(true),
    one,
    tjRanks(theirs.map((r, i) => ({ place: i + 1, art: tjArt({ imageKey: r.imageKey, name: r.name }, 44), title: r.name, sub: tjHours(r.seconds), value: `${r.plays.toLocaleString()} plays`, open: r.albumId ? () => openFromHistory("album", { albumId: r.albumId }) : null }))),
  ];
}

function tjTopList(c, what, year) {
  const from = tjFrom(year);
  const firstWords = (at) => (at >= from ? `New: ${tjDate(at, false)}` : tjDate(at));
  const rows = c[what].slice(0, 100);
  if (!rows.length) return [wrappedNote("Nothing played far enough to count.")];
  // The first place big, the four after it under it, the whole hundred behind a button
  const first = rows[0];
  const openOf = (r) => (what === "artists" ? () => openFromHistory("artist", { name: r.name, performerId: r.performerId }) : r.albumId ? () => openFromHistory("album", { albumId: r.albumId }) : null);
  const artOf = (r, size) => tjArt(what === "artists" ? { artist: r.name } : { imageKey: r.imageKey, name: r.name }, size);
  const plays = (r) => `${r.plays.toLocaleString()} plays`;
  const top = [
    tjHero({
      kicker: what === "artists" ? "Your top artist" : what === "albums" ? "Your top album" : "Your top song",
      art: what === "artists" ? tjArt({ artist: first.name }, 640, true) : artOf(first, 190),
      title: first.name,
      open: openOf(first),
      sub:
        what === "artists"
          ? `Nobody came close: ${plays(first)}, ${tjHours(first.seconds)} across ${first.songs.size.toLocaleString()} songs.`
          : what === "albums"
            ? `By ${first.artist}. You kept coming back to this one: ${plays(first)}, ${tjHours(first.seconds)}.`
            : `By ${first.artist}. You played it ${first.plays.toLocaleString()} times, ${tjHours(first.seconds)} in all.`,
    }),
    tjRanks(rows.slice(1, 5).map((r, i) => ({ place: i + 2, art: artOf(r, 44), title: r.name, sub: what === "artists" ? tjHours(r.seconds) : r.artist, later: what === "artists" ? tjStandingOf(r.name).then((st) => st && { text: `${st.words} the average listener`, tip: st.tip }) : null, value: plays(r), open: openOf(r) }))),
  ];
  // (artists and songs have a second part: the year with the first of them)
  const all = (table) => {
    const list = [...top, tjMore(`Show all ${rows.length}`, table), tjCardLink(what)];
    return what === "albums" ? list : [list, tjStory(c, what, first, year)];
  };
  if (what === "artists")
    return all(
      tjTable(
        ["#", "Artist", { text: "Plays", num: true }, { text: "Time", num: true }, { text: "Songs", num: true }, "First heard", ...(lastfmOn() ? [{ text: "Vs. average", num: true, tip: "Your plays of the artist over all time, against their average listener on Last.fm" }] : [])],
        rows.map((r, i) => [tjNum(i + 1), tjArtistCell({ name: r.name, performerId: r.performerId }), tjNum(r.plays), tjNum(tjTime(r.seconds)), tjNum(r.songs.size), firstWords(r.artistFirst), ...(lastfmOn() ? [{ text: "", num: true, later: () => tjStandingOf(r.name).then((st) => st && { text: st.words, tip: st.tip }) }] : [])]),
      ),
    );
  if (what === "albums")
    return all(
      tjTable(
        ["#", "Album", "Artist", { text: "Plays", num: true }, { text: "Time", num: true }, { text: "Songs", num: true }],
        rows.map((r, i) => [tjNum(i + 1), tjAlbumCell(r), tjArtistCell({ artist: r.artist }), tjNum(r.plays), tjNum(tjTime(r.seconds)), tjNum(r.songs.size)]),
      ),
    );
  return all(
    tjTable(
      ["#", "Song", "Artist", { text: "Plays", num: true }, { text: "Time", num: true }, "First heard"],
      rows.map((r, i) => [tjNum(i + 1), tjAlbumCell(r), tjArtistCell({ artist: r.artist }), tjNum(r.plays), tjNum(tjTime(r.seconds)), firstWords(r.songFirst)]),
    ),
  );
}

// A row of standing bars: `items` of { label, value, tip, top (the one to
// light up), pick (called when the bar is clicked: the bar gets an outline,
// a second click takes it away again and calls pick(false)) }
function tjBars(items) {
  const box = document.createElement("div");
  box.className = "tj-bars";
  const most = Math.max(1, ...items.map((i) => i.value || 0));
  items.forEach((item, n) => {
    const col = document.createElement("div");
    col.className = `tj-bar${item.top ? " top" : ""}`;
    if (item.tip) col.title = item.tip;
    if (item.pick) {
      col.classList.add("can-pick");
      col.tabIndex = 0;
      col.setAttribute("role", "button");
      const press = () => {
        const on = !col.classList.contains("picked");
        for (const other of box.children) other.classList.remove("picked");
        col.classList.toggle("picked", on);
        item.pick(on);
      };
      col.addEventListener("click", press);
      col.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        press();
      });
    }
    const fill = document.createElement("span");
    fill.className = "tj-bar-fill";
    fill.style.height = `${Math.max(item.value ? 2 : 0, ((item.value || 0) / most) * 100)}%`;
    fill.style.animationDelay = `${0.25 + n * 0.02}s`;
    const track = document.createElement("div");
    track.className = "tj-bar-track";
    track.append(fill);
    const label = document.createElement("span");
    label.className = "tj-bar-label";
    label.textContent = item.label ?? "";
    col.append(track, label);
    box.append(col);
  });
  return box;
}

// The place under a row of bars where the clicked bar's own numbers show:
// `show(nodes)` fills it, `show(null)` hides it again
// What a click has just opened is scrolled into view, smoothly: all of it
// when it fits, else from its top
function tjReveal(el, block = "nearest") {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  requestAnimationFrame(() => el.scrollIntoView({ block, behavior: calm ? "auto" : "smooth" }));
}

function tjOne() {
  const one = document.createElement("div");
  one.className = "tj-one";
  one.hidden = true;
  const show = (nodes) => {
    one.hidden = !nodes;
    if (!nodes) return;
    one.replaceChildren(...nodes);
    tjReveal(one);
  };
  // (for a row that is clicked: `of` says which one, a second click on the same one hides it again)
  let shown = null;
  const flip = (of, make) => {
    shown = shown === of ? null : of;
    show(shown == null ? null : make());
  };
  return { one, show, flip };
}

// One bar's plays (a month, a weekday, an hour, a decade) as a heading, four
// tiles and its top artist, album and song. `c` is the whole year, for the share.
function tjSlice(title, plays, c) {
  const pc = tjCount(plays);
  const head = document.createElement("h3");
  head.textContent = title;
  const rows = [];
  const a = pc.artists[0];
  if (a) rows.push({ place: "", art: tjArt({ artist: a.name }, 44), title: a.name, sub: "Top artist", value: `${a.plays.toLocaleString()} plays`, open: () => openFromHistory("artist", { name: a.name, performerId: a.performerId }) });
  const al = pc.albums[0];
  if (al) rows.push({ place: "", art: tjArt({ imageKey: al.imageKey, name: al.name }, 44), title: `${al.name}, ${al.artist}`, sub: "Top album", value: `${al.plays.toLocaleString()} plays`, open: al.albumId ? () => openFromHistory("album", { albumId: al.albumId }) : null });
  const so = pc.songs[0];
  if (so) rows.push({ place: "", art: tjArt({ imageKey: so.imageKey, name: so.name }, 44), title: `${so.name}, ${so.artist}`, sub: "Top song", value: `${so.plays.toLocaleString()} plays`, open: so.albumId ? () => openFromHistory("album", { albumId: so.albumId }) : null });
  return [
    head,
    tjTiles([
      [tjHours(pc.seconds), "listened"],
      [pc.counted.toLocaleString(), "listens"],
      [pc.artists.length.toLocaleString(), "artists"],
      [tjPercent(pc.seconds, c.seconds), "of your year"],
    ]),
    tjRanks(rows),
  ];
}

function tjMonths(c, year) {
  const rows = [];
  const months = [];
  for (const m of TJ_MONTHS) {
    const part = c.plays.filter((p) => new Date(p.at).getMonth() === m);
    const name = new Date(year, m, 1).toLocaleDateString(undefined, { month: "long" });
    const short = new Date(year, m, 1).toLocaleDateString(undefined, { month: "short" });
    if (!part.length) {
      months.push({ m, name, short, seconds: 0, part });
      continue;
    }
    const pc = tjCount(part);
    months.push({ m, name, short, seconds: pc.seconds, pc, part });
    rows.push([
      name,
      tjNum(tjTime(pc.seconds)),
      tjNum(pc.counted),
      tjNum(pc.artists.length),
      tjTop(pc.artists),
      pc.albums[0] ? `${pc.albums[0].name}, ${pc.albums[0].artist} (${pc.albums[0].plays})` : "",
      pc.songs[0] ? `${pc.songs[0].name}, ${pc.songs[0].artist} (${pc.songs[0].plays})` : "",
    ]);
  }
  // (among the months with plays: with no play's length known, all are at 0 seconds, and the most listens decide)
  const played = months.filter((mo) => mo.pc);
  const best = (played.length ? played : months).slice().sort((a, b) => b.seconds - a.seconds || (b.pc?.counted || 0) - (a.pc?.counted || 0))[0];
  const { one, show } = tjOne();
  return [
    tjHero({ kicker: "Your biggest month", big: best.name, sub: `You couldn't stop in ${best.name}: ${tjHours(best.seconds)}, ${(best.pc?.counted || 0).toLocaleString()} listens${best.pc?.artists[0] ? `, and a lot of ${best.pc.artists[0].name}` : ""}.` }),
    tjBars(months.map((mo) => ({ label: mo.short, value: mo.seconds, top: mo === best, tip: mo.pc ? `${mo.name}: ${tjHours(mo.seconds)}, ${mo.pc.counted.toLocaleString()} listens${mo.pc.artists[0] ? `, most of all ${mo.pc.artists[0].name}` : ""}` : `${mo.name}: nothing played`, pick: mo.pc ? (on) => show(on ? tjSlice(mo.name, mo.part, c) : null) : null }))),
    one,
    tjMore("Show everything", tjTable(["Month", { text: "Time", num: true }, { text: "Plays", num: true }, { text: "Artists", num: true }, "Top artist", "Top album", "Top song"], rows)),
  ];
}

function tjDays(c, year) {
  const from = tjFrom(year);
  const days = new Map();
  for (const p of c.plays) {
    const key = tjDayKey(p.at);
    let d = days.get(key);
    if (!d) days.set(key, (d = { at: p.at, plays: [], seconds: 0, fresh: new Set() }));
    d.plays.push(p);
    d.seconds += p.seconds || 0;
    // (an artist counts as found on the day of their very first play)
    if (p.artistFirst >= from && tjDayKey(p.artistFirst) === key && !TJ_NO_ARTIST.has(p.artist.toLowerCase().trim())) d.fresh.add(p.artist.toLowerCase());
  }
  const list = [...days.values()];
  const dayName = (d) => new Date(d.at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const dayLong = (d) => new Date(d.at).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  const counts = new Map();
  const countOf = (d) => counts.get(d) ?? counts.set(d, tjCount(d.plays)).get(d);
  const dayRow = (d) => [dayName(d), tjNum(tjTime(d.seconds)), tjNum(countOf(d).counted), tjNum(d.fresh.size), tjTop(countOf(d).artists)];
  const heads = ["Day", { text: "Time", num: true }, { text: "Plays", num: true }, { text: "New artists", num: true }, "Top artist"];
  const byTime = list.slice().sort((a, b) => b.seconds - a.seconds).slice(0, 15);
  const byNew = list.filter((d) => d.fresh.size).sort((a, b) => b.fresh.size - a.fresh.size || b.seconds - a.seconds).slice(0, 10);
  const hours = Array.from({ length: 24 }, () => ({ seconds: 0, plays: 0 }));
  const weekdays = Array.from({ length: 7 }, () => ({ seconds: 0, plays: 0 }));
  for (const p of c.plays) {
    const d = new Date(p.at);
    for (const slot of [hours[d.getHours()], weekdays[d.getDay()]]) {
      slot.seconds += p.seconds || 0;
      if (p.counts) slot.plays += 1;
    }
  }
  const share = (slot) => tjNum(tjPercent(slot.seconds, c.seconds));
  // (the week starts on Monday)
  const week = [1, 2, 3, 4, 5, 6, 0];
  const weekdayName = (i, width = "long") => new Date(2024, 0, 7 + i).toLocaleDateString(undefined, { weekday: width });
  const hourName = (i) => new Date(2024, 0, 1, i).toLocaleTimeString(undefined, { hour: "numeric" });
  const bestOf = (slots) => slots.indexOf(slots.slice().sort((a, b) => b.seconds - a.seconds)[0]);
  const bestDay = bestOf(weekdays);
  const bestHour = bestOf(hours);
  const mostly = (d) => (countOf(d).artists[0] ? `Mostly ${countOf(d).artists[0].name}` : "");
  const first = byTime[0];
  const ofDay = tjOne();
  const ofHour = tjOne();
  const ofBig = tjOne();
  const ofNew = tjOne();
  // (a day's card, clicked: that day's own numbers under the cards)
  const openDay = (box, d) => () => box.flip(d, () => tjSlice(dayLong(d), d.plays, c));
  // (a section in several parts: one thing per part)
  return [
    [
      tjHero({ kicker: "Your biggest day", big: dayLong(first), openBig: openDay(ofBig, first), sub: `${tjHours(first.seconds)} of music in a single day, ${countOf(first).counted.toLocaleString()} listens.${countOf(first).artists[0] ? ` It was ${/^[aeiou]/i.test(countOf(first).artists[0].name) ? "an" : "a"} ${countOf(first).artists[0].name} kind of day.` : ""}` }),
      tjRanks(byTime.slice(1, 5).map((d, i) => ({ place: i + 2, title: dayLong(d), sub: mostly(d), value: tjHours(d.seconds), open: openDay(ofBig, d) }))),
      ofBig.one,
      tjMore(`Show the top ${byTime.length}`, tjTable(heads, byTime.map(dayRow))),
    ],
    byNew.length
      ? [
          tjHero({ kicker: "The day you found the most new artists", big: dayLong(byNew[0]), openBig: openDay(ofNew, byNew[0]), sub: `You went exploring: ${byNew[0].fresh.size.toLocaleString()} artists you had never played before, in ${tjHours(byNew[0].seconds)} of music.` }),
          tjRanks(byNew.slice(1, 5).map((d, i) => ({ place: i + 2, title: dayLong(d), sub: mostly(d), value: `${d.fresh.size.toLocaleString()} new`, open: openDay(ofNew, d) }))),
          ofNew.one,
          tjMore(`Show the top ${byNew.length}`, tjTable(heads, byNew.map(dayRow))),
        ]
      : [wrappedNote("No artist was new this year.")],
    [
      tjHero({ kicker: "Your day of the week", big: weekdayName(bestDay), sub: `No day gets more of your music: ${tjPercent(weekdays[bestDay].seconds, c.seconds)} of your listening, ${tjHours(weekdays[bestDay].seconds)} over the year.` }),
      tjBars(week.map((i) => ({ label: weekdayName(i, "short"), value: weekdays[i].seconds, top: i === bestDay, tip: `${weekdayName(i)}: ${tjHours(weekdays[i].seconds)}, ${weekdays[i].plays.toLocaleString()} listens`, pick: weekdays[i].seconds ? (on) => ofDay.show(on ? tjSlice(weekdayName(i), c.plays.filter((p) => new Date(p.at).getDay() === i), c) : null) : null }))),
      ofDay.one,
      tjMore("Show everything", tjTable(["Weekday", { text: "Time", num: true }, { text: "Plays", num: true }, { text: "Share", num: true }], week.map((i) => [weekdayName(i), tjNum(tjTime(weekdays[i].seconds)), tjNum(weekdays[i].plays), share(weekdays[i])]))),
    ],
    [
      tjHero({ kicker: "Your hour of the day", big: hourName(bestHour), sub: `When ${hourName(bestHour)} comes around, the music is on: ${tjPercent(hours[bestHour].seconds, c.seconds)} of your listening, ${tjHours(hours[bestHour].seconds)} over the year.` }),
      tjBars(hours.map((h, i) => ({ label: i % 3 === 0 ? hourName(i) : "", value: h.seconds, top: i === bestHour, tip: `${hourName(i)}: ${tjHours(h.seconds)}, ${h.plays.toLocaleString()} listens`, pick: h.seconds ? (on) => ofHour.show(on ? tjSlice(hourName(i), c.plays.filter((p) => new Date(p.at).getHours() === i), c) : null) : null }))),
      ofHour.one,
      tjMore("Show everything", tjTable(["Hour", { text: "Time", num: true }, { text: "Plays", num: true }, { text: "Share", num: true }], hours.map((h, i) => [hourName(i), tjNum(tjTime(h.seconds)), tjNum(h.plays), share(h)]))),
    ],
  ];
}

// Release years: the decades, the middle year, and a rough "listening age"
// (Spotify's rule of thumb: you were about 16 to 21 when the five years of
// music you play most came out; here without the comparison against other
// listeners that Spotify adds)
function tjEras(c, year) {
  // (a release year after the year looked at is a joke of the album's own, like the 2077 of Cyberpunk's
  // SAMURAI: left out)
  const dated = c.plays.filter((p) => p.counts && p.year && p.year <= year);
  if (!dated.length) return [wrappedNote("No release years known: none of the albums played is in the library copy.")];
  const decades = new Map();
  const years = new Map();
  for (const p of dated) {
    const dec = Math.floor(p.year / 10) * 10;
    decades.set(dec, (decades.get(dec) || 0) + 1);
    years.set(p.year, (years.get(p.year) || 0) + 1);
  }
  const sorted = dated.map((p) => p.year).sort((a, b) => a - b);
  const middle = sorted[Math.floor(sorted.length / 2)];
  let span = { start: 0, plays: -1 };
  for (const y of years.keys()) {
    let n = 0;
    for (let i = 0; i < 5; i++) n += years.get(y + i) || 0;
    if (n > span.plays) span = { start: y, plays: n };
  }
  const age = year - (span.start + 2) + 18;
  const byYear = [...years.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  const byDecade = [...decades.entries()].sort((a, b) => a[0] - b[0]);
  const topDecade = byDecade.slice().sort((a, b) => b[1] - a[1])[0];
  const total = c.counted;
  const ofDecade = tjOne();
  const ofYear = tjOne();
  return [
    [
      tjHero({ kicker: "Your listening age", count: age, sub: `As if you had just become an adult when your favorite music was coming out: most of what you play is from ${span.start} to ${span.start + 4}.` }),
      tjTiles([
        [String(middle), "middle release year"],
        [tjPercent(span.plays, dated.length), `of plays are from ${span.start} to ${span.start + 4}`],
        [String(sorted[0]), "the oldest music you played"],
      ]),
      tjMore(
        "Show everything",
        tjTable(
          ["", ""],
          [
            ["Middle release year", `${middle} (half of your plays are older, half newer)`],
            ["Your five years", `${span.start} to ${span.start + 4}: ${span.plays.toLocaleString()} plays, ${tjPercent(span.plays, dated.length)} of the dated ones`],
            ["Listening age, roughly", `${age} (as if you were 18 in ${span.start + 2})`],
            ["Plays with a release year", `${dated.length.toLocaleString()} of ${total.toLocaleString()} (${tjPercent(dated.length, total)}): only albums in your library have one`],
          ],
        ),
      ),
    ],
    [
      tjHero({ kicker: "Your decade", big: `${topDecade[0]}s`, sub: `${tjPercent(topDecade[1], dated.length)} of what you played came out in the ${topDecade[0]}s, clearly your favorite era.` }),
      tjBars(byDecade.map(([dec, n]) => ({ label: `${dec}s`, value: n, top: dec === topDecade[0], tip: `${dec}s: ${n.toLocaleString()} listens, ${tjPercent(n, dated.length)}`, pick: (on) => ofDecade.show(on ? tjSlice(`${dec}s`, c.plays.filter((p) => p.year && p.year <= year && Math.floor(p.year / 10) * 10 === dec), c) : null) }))),
      ofDecade.one,
      tjMore("Show everything", tjTable(["Decade", { text: "Plays", num: true }, { text: "Share", num: true }], byDecade.map(([dec, n]) => [`${dec}s`, tjNum(n), tjNum(tjPercent(n, dated.length))]))),
    ],
    [
      tjHero({ kicker: "The release year you played most", big: String(byYear[0][0]), sub: `If your plays are anything to go by, ${byYear[0][0]} was a very good year for music: ${byYear[0][1].toLocaleString()} listens, ${tjPercent(byYear[0][1], dated.length)} of everything with a release year.` }),
      tjRanks(byYear.slice(1, 5).map(([y, n], i) => ({ place: i + 2, title: String(y), sub: tjPercent(n, dated.length), value: `${n.toLocaleString()} listens`, open: () => ofYear.flip(y, () => tjSlice(`Music from ${y}`, c.plays.filter((p) => p.year === y), c)) }))),
      ofYear.one,
      tjMore(`Show the top ${byYear.length}`, tjTable(["Year", { text: "Plays", num: true }, { text: "Share", num: true }], byYear.map(([y, n]) => [String(y), tjNum(n), tjNum(tjPercent(n, dated.length))]))),
    ],
  ];
}

// The summary card: the year on one tall picture (1080 x 1920, the story
// shape), drawn on a canvas so it can be saved or copied as it is. The top
// five artists as five cards (picture, name, plays, and how they stand
// against the average Last.fm listener while Last.fm is on), under them the
// top five artists and songs as lists. In the page's own colors.
const TJ_CARD_W = 1080;
const TJ_CARD_H = 1920;
function tjCardImg(url) {
  return new Promise((done) => {
    const img = new Image();
    // (so the canvas can still be read after the picture is drawn on it)
    img.crossOrigin = "anonymous";
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = url;
  });
}
// An artist's picture as tjArt picks it: Roon's banner first, then the avatar, then one from outside
async function tjCardArtist(name) {
  const a = (await tjArtists()).get(name.toLowerCase());
  const keys = a ? [artistPictures(a)].flat().filter(Boolean) : [];
  for (const key of keys) {
    const img = await tjCardImg(`${convertFileSrc(key, "roonimg")}?width=1024&height=1024&src=broker&shape=16by7&v=1`);
    if (img) return img;
  }
  for (const key of keys) {
    const img = await tjCardImg(`${convertFileSrc(key, "roonimg")}?width=600&height=600`);
    if (img) return img;
  }
  if (!a) {
    const url = await outsidePicture(name);
    if (url) return tjCardImg(url);
  }
  return null;
}
// What a card shows. `kind`: "summary" (the year: the top artists as cards,
// artists and songs as lists) or one section's ("artists", "albums", "songs",
// "genres": its top five as cards and as a list). An item: { name, pic (a
// promise of a picture, or nothing), round, stats (two of [label, value];
// a third entry lights the value) }
async function tjCardSpec(kind, c, year) {
  const cover = (key) => (key ? tjCardImg(`${convertFileSrc(key, "roonimg")}?width=600&height=600`) : null);
  const hours = (seconds) => (seconds / 3600).toLocaleString(undefined, { maximumFractionDigits: seconds < 36000 ? 1 : 0 });
  const plays = (r) => `${r.plays.toLocaleString()} plays`;
  const artistItems = async () => {
    const top = c.artists.slice(0, 5);
    const fmOn = lastfmOn();
    const stands = await Promise.all(top.map((a) => (fmOn ? tjStandingOf(a.name) : null)));
    return top.map((r, i) => ({ name: r.name, pic: tjCardArtist(r.name), round: true, stats: [["PLAYS", r.plays.toLocaleString()], stands[i] ? ["VS. AVERAGE", stands[i].words, true] : ["HOURS", hours(r.seconds)]] }));
  };
  if (kind === "albums") {
    const top = c.albums.slice(0, 5);
    return {
      kicker: `TOAST & JAMS ${year}`,
      title: "My Top Albums",
      tab: "TOP ALBUM",
      items: top.map((r) => ({ name: r.name, pic: cover(r.imageKey), stats: [["PLAYS", r.plays.toLocaleString()], ["HOURS", hours(r.seconds)]] })),
      lists: [{ rows: top.map((r) => ({ title: r.name, sub: r.artist, value: plays(r) })) }],
    };
  }
  if (kind === "songs") {
    const top = c.songs.slice(0, 5);
    return {
      kicker: `TOAST & JAMS ${year}`,
      title: "My Top Songs",
      tab: "TOP SONG",
      items: top.map((r) => ({ name: r.name, pic: cover(r.imageKey), stats: [["PLAYS", r.plays.toLocaleString()], ["MINUTES", Math.round(r.seconds / 60).toLocaleString()]] })),
      lists: [{ rows: top.map((r) => ({ title: r.name, sub: r.artist, value: plays(r) })) }],
    };
  }
  if (kind === "genres") {
    const own = tjOwnGenres();
    const top = tjTagged(c).genres.list.slice(0, 5);
    return {
      kicker: `TOAST & JAMS ${year}`,
      title: "My Top Genres",
      tab: "TOP GENRE",
      items: top.map((g) => ({ name: tjGenreName(g.name), pic: cover(own ? tjOwnArt.get(g.name) : tjGenreTree.get(g.name)?.i), stats: [["PLAYS", g.plays.toLocaleString()], ["ARTISTS", g.artists.length.toLocaleString()]] })),
      lists: [{ rows: top.map((g) => ({ title: tjGenreName(g.name), sub: g.artists[0] ? `mostly ${g.artists[0].name}` : "", value: plays(g) })) }],
    };
  }
  if (kind === "all") {
    // (everything on one wide card: the first artist as a card, the four top fives as lists, the year's numbers)
    const items = await artistItems();
    const five = (rows, titleOf, subOf) => rows.slice(0, 5).map((r) => ({ title: titleOf(r), sub: subOf(r) }));
    const days = new Set(c.plays.map((p) => tjDayKey(p.at))).size;
    const seconds = c.plays.reduce((n, p) => n + (p.seconds || 0), 0);
    return {
      wide: true,
      kicker: "MY YEAR IN MUSIC",
      title: `Toast & Jams ${year}`,
      tab: "TOP ARTIST",
      items,
      lists: [
        { title: "TOP ARTISTS", rows: five(c.artists, (r) => r.name, plays) },
        { title: "TOP ALBUMS", rows: five(c.albums, (r) => r.name, (r) => r.artist) },
        { title: "TOP SONGS", rows: five(c.songs, (r) => r.name, (r) => r.artist) },
        { title: "TOP GENRES", rows: five(tjTagged(c).genres.list, (g) => tjGenreName(g.name), plays) },
      ],
      stats: [
        [Math.round(seconds / 3600).toLocaleString(), "HOURS LISTENED"],
        [c.counted.toLocaleString(), "LISTENS"],
        [c.artists.length.toLocaleString(), "ARTISTS"],
        [days.toLocaleString(), "DAYS WITH MUSIC"],
      ],
    };
  }
  const items = await artistItems();
  const artistRows = c.artists.slice(0, 5).map((r) => ({ title: r.name, sub: `${hours(r.seconds)} hours`, value: plays(r) }));
  if (kind === "artists") return { kicker: `TOAST & JAMS ${year}`, title: "My Top Artists", tab: "TOP ARTIST", items, lists: [{ rows: artistRows }] };
  return {
    kicker: "MY YEAR IN MUSIC",
    title: `Toast & Jams ${year}`,
    tab: "TOP ARTIST",
    items,
    lists: [
      { title: "TOP ARTISTS", rows: artistRows.map((r) => ({ title: r.title, sub: r.value })) },
      { title: "TOP SONGS", rows: c.songs.slice(0, 5).map((r) => ({ title: r.name, sub: r.artist })) },
    ],
  };
}
// A picture's own color: its pixels' average, the colorful ones counting most
function tjCardTint(img) {
  if (!img) return null;
  try {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    ctx.canvas.width = ctx.canvas.height = 24;
    ctx.drawImage(img, 0, 0, 24, 24);
    const px = ctx.getImageData(0, 0, 24, 24).data;
    const sum = [0, 0, 0];
    let weight = 0;
    for (let i = 0; i < px.length; i += 4) {
      const max = Math.max(px[i], px[i + 1], px[i + 2]);
      const min = Math.min(px[i], px[i + 1], px[i + 2]);
      // (near black and near white say little about the picture's color)
      const sat = (max - min) / 255;
      const w = sat * sat * 4 + sat + 0.02 + (max < 30 || min > 235 ? -0.015 : 0);
      for (let k = 0; k < 3; k++) sum[k] += px[i + k] * w;
      weight += w;
    }
    return sum.map((x) => Math.round(x / weight));
  } catch (err) {
    console.warn("card tint", err);
    return null;
  }
}
const tjHsl = ([r, g, b]) => {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
};
const tjRgb = ([h, s, l]) => {
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
};
const tjHex = (c3) => `#${c3.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
const tjUnhex = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const tjClamp = (x, low, high) => Math.min(high, Math.max(low, x));
// The cards' colors, chosen on the Your card page, three ways: "auto" (each
// card's own, from its five pictures), "preset" (one of TJ_CARD_PRESETS, by
// name) or "pick" (a primary and a secondary color of the user's own, as
// "#rrggbb"). Kept for all cards; the picked colors stay when another way is
// chosen, so going back to Pick finds them again.
const TJ_CARD_COLORS_KEY = "tj-card-colors";
const TJ_CARD_PRESETS = [
  ["Toast", "#e6bd4f", "#8a4a12"],
  ["Ember", "#ff8552", "#9a1f1f"],
  ["Rose", "#ff8fb4", "#a3215f"],
  ["Violet", "#b9a2ff", "#5a2fb0"],
  ["Ocean", "#72c9ff", "#12579a"],
  ["Aurora", "#7fe6c4", "#2a4bd0"],
  ["Forest", "#a9e27c", "#1f6e3d"],
  ["Steel", "#e4e6ee", "#566070"],
];
function tjCardChoice() {
  try {
    const got = JSON.parse(localStorage.getItem(TJ_CARD_COLORS_KEY) || "{}");
    const ok = (hex) => (/^#[0-9a-f]{6}$/i.test(hex || "") ? hex : null);
    const primary = ok(got.primary);
    const secondary = ok(got.secondary);
    // (colors kept before there were three ways: they were picked)
    const mode = ["auto", "preset", "pick"].includes(got.mode) ? got.mode : primary || secondary ? "pick" : "auto";
    return { mode, preset: TJ_CARD_PRESETS.some((p) => p[0] === got.preset) ? got.preset : TJ_CARD_PRESETS[0][0], primary, secondary, holo: got.holo !== false };
  } catch {
    return { mode: "auto", preset: TJ_CARD_PRESETS[0][0], primary: null, secondary: null, holo: true };
  }
}
const tjCardChoose = (changes) => localStorage.setItem(TJ_CARD_COLORS_KEY, JSON.stringify({ ...tjCardChoice(), ...changes }));
// (the two colors to draw with; nothing for one the card finds itself)
function tjCardColors() {
  const choice = tjCardChoice();
  if (choice.mode === "pick") return { primary: choice.primary, secondary: choice.secondary };
  if (choice.mode === "preset") {
    const preset = TJ_CARD_PRESETS.find((p) => p[0] === choice.preset);
    return { primary: preset[1], secondary: preset[2] };
  }
  return {};
}
// `kept` holds what a card shows and its pictures between two drawings (a
// color change draws again). The canvas says which colors it used (`used`).
async function tjCardDraw(kind, c, year, kept = {}) {
  kept[kind] ??= (async () => {
    const spec = await tjCardSpec(kind, c, year);
    return { spec, pics: await Promise.all(spec.items.map((item) => item.pic)) };
  })();
  const { spec, pics } = await kept[kind];
  const canvas = document.createElement("canvas");
  // (the wide card lies on its side)
  const W = spec.wide ? TJ_CARD_H : TJ_CARD_W;
  const H = spec.wide ? TJ_CARD_W : TJ_CARD_H;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const family = getComputedStyle(document.body).fontFamily || "sans-serif";
  const of = (c3, alpha = 1) => `rgba(${c3[0]}, ${c3[1]}, ${c3[2]}, ${alpha})`;
  const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
  const font = (size, weight = 700) => `${weight} ${Math.round(size)}px ${family}`;
  await Promise.all([400, 700, 900].map((w) => document.fonts.load(font(40, w)).catch(() => {})));

  // The colors. The cards have a look of their own, the same whatever the
  // app wears: a dark ground with the five pictures' colors flowing through
  // it, and the most colorful of them as the accent. A picked primary color
  // takes the accent's place, a picked secondary one the flow's.
  const picked = tjCardColors();
  // (the holographic look can be switched off: its parts then wear the primary color)
  const holoOn = tjCardChoice().holo;
  const tints = pics.map(tjCardTint).filter(Boolean).map(tjHsl);
  if (!tints.length) tints.push([44, 0.62, 0.55]);
  const vivid = tints.slice().sort((a, b) => b[1] - a[1])[0];
  const accent = picked.primary ? tjUnhex(picked.primary) : tjRgb([vivid[0], tjClamp(vivid[1], 0.5, 0.8), 0.68]);
  let flow;
  if (picked.secondary) {
    const [h, s, l] = tjHsl(tjUnhex(picked.secondary));
    flow = [-24, 12, 0, -10, 26].map((turn, i) => [(h + turn + 360) % 360, s, tjClamp(l * (0.7 + i * 0.15), 0.1, 0.75)]);
  } else {
    // (a gray picture stays gray; a colorful one neither glaring nor muddy)
    flow = tints.map(([h, s, l]) => [h, s < 0.1 ? s : tjClamp(s * 1.25, 0.55, 0.9), tjClamp(l, 0.4, 0.56)]);
    while (flow.length < 5) flow.push(flow[flow.length % tints.length]);
  }
  const col = { bg: [14, 13, 18], card: [24, 23, 30], text: [245, 243, 239], muted: [182, 178, 188], accent };
  // (a dark picked accent: small words in it get a lighter shade of it, and the lit card light words)
  const [ah, as, al] = tjHsl(accent);
  col.bright = al < 0.6 ? tjRgb([ah, as, 0.66]) : accent;
  const accentDark = (0.2126 * accent[0] + 0.7152 * accent[1] + 0.0722 * accent[2]) / 255 < 0.42;
  const holoHue = ah;
  canvas.used = { primary: tjHex(accent), secondary: picked.secondary || tjHex(tjRgb(flow[0])) };

  const artists = spec.items;

  const text = (words, x, y, { size, weight = 700, color, align = "left", spacing = 0, base = "alphabetic" }) => {
    ctx.font = font(size, weight);
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = base;
    ctx.letterSpacing = `${spacing}px`;
    ctx.fillText(words, x, y);
    ctx.letterSpacing = "0px";
  };
  // (cut to a width, with an ellipsis; the font is set by the caller)
  const cut = (words, width) => {
    if (ctx.measureText(words).width <= width) return words;
    let out = words;
    while (out.length > 1 && ctx.measureText(`${out}…`).width > width) out = out.slice(0, -1);
    return `${out.trimEnd()}…`;
  };

  // The ground: five ribbons, one per color, waving across a dark ground and
  // blurred into each other (drawn small, then stretched: the blur is cheap
  // that way), darkened toward the bottom where the list is read
  ctx.fillStyle = of(col.bg);
  ctx.fillRect(0, 0, W, H);
  const small = document.createElement("canvas");
  small.width = 270;
  small.height = 480;
  const sm = small.getContext("2d");
  sm.fillStyle = of(col.bg);
  sm.fillRect(0, 0, 270, 480);
  // (each ribbon: where it enters on the left, where it leaves on the right, how thick, how far it swings)
  const ribbons = [
    [40, 150, 120, 70],
    [210, 40, 110, -80],
    [250, 330, 130, 60],
    [400, 250, 120, -70],
    [470, 420, 110, 50],
  ];
  ribbons.forEach(([y0, y1, thick, swing], i) => {
    sm.fillStyle = of(tjRgb(flow[i]), 0.95);
    sm.beginPath();
    sm.moveTo(-40, y0 - thick / 2);
    sm.bezierCurveTo(70, y0 - thick / 2 + swing, 200, y1 - thick / 2 - swing, 310, y1 - thick / 2);
    sm.lineTo(310, y1 + thick / 2);
    sm.bezierCurveTo(200, y1 + thick / 2 - swing, 70, y0 + thick / 2 + swing, -40, y0 + thick / 2);
    sm.closePath();
    sm.fill();
  });
  ctx.save();
  ctx.filter = "blur(70px)";
  ctx.drawImage(small, -80, -80, W + 160, H + 160);
  ctx.restore();
  // (on the wide card the lists are on the right, so it darkens that way)
  const shade = spec.wide ? ctx.createLinearGradient(0, 0, W, 0) : ctx.createLinearGradient(0, 0, 0, H);
  if (spec.wide) {
    shade.addColorStop(0, of(col.bg, 0.3));
    shade.addColorStop(0.28, of(col.bg, 0.4));
    shade.addColorStop(0.4, of(col.bg, 0.66));
    shade.addColorStop(1, of(col.bg, 0.72));
  } else {
    shade.addColorStop(0, of(col.bg, 0.3));
    shade.addColorStop(0.6, of(col.bg, 0.28));
    shade.addColorStop(0.74, of(col.bg, 0.62));
    shade.addColorStop(1, of(col.bg, 0.78));
  }
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, W, H);

  if (spec.wide) {
    text(spec.kicker, 96, 104, { size: 26, color: of(col.muted), spacing: 9 });
    text(spec.title, 92, 186, { size: 78, weight: 900, color: of(col.accent) });
  } else {
    text(spec.kicker, 540, 118, { size: 26, color: of(col.muted), align: "center", spacing: 9 });
    text(spec.title, 540, 204, { size: 78, weight: 900, color: of(col.accent), align: "center" });
  }

  const ordinal = ["1ST", "2ND", "3RD", "4TH", "5TH"];
  // The holographic look: silver with pastel colors running through it,
  // along the line given. The colors start at the accent's own; `shift`
  // moves them along (each card a little differently).
  const holo = (x0, y0, x1, y1, shift = 0) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    const silver = [[188, 194, 203], [146, 154, 165], [212, 217, 224], [164, 171, 181]];
    const stops = [];
    [0, 70, 150, 215, 290].forEach((turn, n) => stops.push(silver[n % silver.length], tjRgb([(holoHue + turn + shift) % 360, 0.7, 0.62])));
    stops.push(silver[1]);
    stops.forEach((c3, n) => g.addColorStop(n / (stops.length - 1), of(c3)));
    return g;
  };
  const one = (i, cx, cy, w, h, turn, lit) => {
    const r = artists[i];
    if (!r) return;
    const ground = lit ? col.accent : mix(col.card, col.bg, 0.25);
    const ink = lit && !accentDark ? col.bg : col.text;
    const soft = lit ? (accentDark ? mix(col.text, col.accent, 0.3) : mix(col.bg, col.accent, 0.1)) : col.muted;
    const tabW = w * 0.15;
    const pad = w * 0.075;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((turn * Math.PI) / 180);
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 40;
    ctx.shadowOffsetY = 16;
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, w * 0.09);
    ctx.fillStyle = of(ground);
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.clip();
    // (the lit card is not flat: its color swirls like ink stirred into
    // water, with darker streams through it that take the brightness down a
    // little. Worked out point by point on a small picture, which is then
    // stretched over the card: each point is pushed around by a few waves,
    // one after the other, and what it lands on says how dark it is.)
    if (lit) {
      const fw = 110;
      const fh = Math.round((fw * h) / w);
      const fluid = document.createElement("canvas");
      fluid.width = fw;
      fluid.height = fh;
      const fctx = fluid.getContext("2d");
      const px = fctx.createImageData(fw, fh);
      for (let v = 0; v < fh; v++) {
        for (let u = 0; u < fw; u++) {
          let x = (u / fw) * 2.6;
          let y = (v / fh) * 3.4;
          for (let k = 1; k <= 4; k++) {
            x += (0.62 / k) * Math.sin(k * y * 1.25 + 1.7 * k);
            y += (0.62 / k) * Math.cos(k * x * 1.15 + 0.9 * k);
          }
          const wave = 0.5 + 0.5 * Math.sin(x * 2.1 + y * 1.6);
          const at = (v * fw + u) * 4;
          // (the troughs dark, the crests a little lighter than the plain color)
          const bright = wave > 0.8;
          const tone = bright ? 255 : 0;
          px.data[at] = px.data[at + 1] = px.data[at + 2] = tone;
          px.data[at + 3] = Math.round(255 * (bright ? (wave - 0.8) * 1.1 : 0.06 + Math.pow(0.8 - wave, 1.4) * 0.62));
        }
      }
      fctx.putImageData(px, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(fluid, -w / 2, -h / 2, w, h);
    }
    // The tab down the right side: whose year it is, and the place
    // (holographic: pastel colors running into each other down its length,
    // starting at the accent's own, with streaks of light across it and a
    // bright line where it meets the card)
    const tx = w / 2 - tabW;
    let tab = holo(tx, -h / 2, w / 2, h / 2, i * 35);
    if (!holoOn) {
      // (plain: the primary color running a little lighter, dark on the lit card so it still shows)
      tab = ctx.createLinearGradient(0, -h / 2, 0, h / 2);
      tab.addColorStop(0, of(lit ? col.bg : col.accent));
      tab.addColorStop(1, of(lit ? mix(col.bg, col.accent, 0.25) : mix(col.accent, col.text, 0.45)));
    }
    ctx.fillStyle = tab;
    ctx.fillRect(tx, -h / 2, tabW, h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(tx, -h / 2, tabW, h);
    ctx.clip();
    for (let n = 0; holoOn && n < 5; n++) {
      const y = -h / 2 + h * (0.08 + n * 0.21 + ((i * 7 + n * 3) % 5) * 0.012);
      const band = h * (n % 2 ? 0.035 : 0.07);
      const sheen = ctx.createLinearGradient(0, y - band, 0, y + band);
      sheen.addColorStop(0, "rgba(255, 255, 255, 0)");
      sheen.addColorStop(0.5, `rgba(255, 255, 255, ${n % 2 ? 0.34 : 0.2})`);
      sheen.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = sheen;
      ctx.save();
      ctx.translate(tx + tabW / 2, y);
      ctx.rotate(-0.5);
      ctx.fillRect(-tabW * 1.5, -band, tabW * 3, band * 2);
      ctx.restore();
    }
    const edge = ctx.createLinearGradient(tx, 0, tx + tabW * 0.3, 0);
    edge.addColorStop(0, "rgba(255, 255, 255, 0.4)");
    edge.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = edge;
    if (holoOn) ctx.fillRect(tx, -h / 2, tabW * 0.3, h);
    ctx.restore();
    ctx.save();
    ctx.translate(w / 2 - tabW / 2, -h / 2 + pad);
    ctx.rotate(Math.PI / 2);
    const onTab = holoOn ? col.bg : lit ? col.bright : accentDark ? col.text : col.bg;
    text(`TOAST & JAMS ${year}`, 0, 0, { size: tabW * 0.36, weight: 900, color: of(onTab), base: "middle", spacing: 1 });
    ctx.restore();
    ctx.save();
    ctx.translate(w / 2 - tabW / 2, h / 2 - pad);
    ctx.rotate(Math.PI / 2);
    text(`${ordinal[i]} ${spec.tab}`, 0, 0, { size: tabW * 0.24, weight: 700, color: of(onTab, 0.85), base: "middle", align: "right", spacing: 2 });
    ctx.restore();
    // The picture, round
    const left = -w / 2 + pad;
    const room = w - tabW - pad * 2;
    // The numbers at the bottom, the name over them
    const stats = r.stats;
    const bottom = h / 2 - pad;
    const valueSize = w * 0.105;
    const labelSize = w * 0.036;
    stats.forEach(([label, value, bright], n) => {
      const x = left + n * room * 0.46;
      text(value, x, bottom, { size: valueSize, weight: 900, color: of(!lit && bright ? col.bright : ink) });
      text(label, x, bottom - valueSize * 1.02, { size: labelSize, color: of(soft), spacing: 2 });
    });
    const lineY = bottom - valueSize * 1.02 - labelSize * 1.6;
    ctx.fillStyle = of(ink, 0.35);
    ctx.fillRect(left, lineY, room, 2);
    // (the name as big as fits on one line; a long one on two)
    let size = w * 0.15;
    ctx.font = font(size, 900);
    while (size > w * 0.085 && ctx.measureText(r.name).width > room) ctx.font = font((size -= 2), 900);
    let lines = [r.name];
    if (ctx.measureText(r.name).width > room) {
      const words = r.name.split(" ");
      let best = null;
      for (let n = 1; n < words.length; n++) {
        const pair = [words.slice(0, n).join(" "), words.slice(n).join(" ")];
        const wide = Math.max(...pair.map((line) => ctx.measureText(line).width));
        if (!best || wide < best.wide) best = { pair, wide };
      }
      lines = best ? best.pair.map((line) => cut(line, room)) : [cut(r.name, room)];
    }
    const nameTop = lineY - size * 0.38 - (lines.length - 1) * size * 1.05 - size;
    // (the picture under the place badge and over the name, as big as
    // that room allows, in the middle of it both ways)
    const placeSize = w * 0.19;
    const placeTop = -h / 2 + pad * 0.6;
    const roomTop = placeTop + placeSize * 0.96;
    const roomBottom = nameTop - h * 0.02;
    const pr = Math.max(w * 0.14, Math.min(room * 0.42, h * 0.27, (roomBottom - roomTop) / 2));
    const px = left + room / 2;
    const py = (roomTop + roomBottom) / 2;
    const outline = () => {
      ctx.beginPath();
      if (r.round) ctx.arc(px, py, pr, 0, Math.PI * 2);
      else ctx.roundRect(px - pr, py - pr, pr * 2, pr * 2, pr * 0.16);
    };
    ctx.save();
    outline();
    ctx.clip();
    ctx.fillStyle = of(mix(ground, ink, 0.12));
    ctx.fillRect(px - pr, py - pr, pr * 2, pr * 2);
    const pic = pics[i];
    if (pic) {
      const scale = Math.max((pr * 2) / pic.naturalWidth, (pr * 2) / pic.naturalHeight);
      const dw = pic.naturalWidth * scale;
      const dh = pic.naturalHeight * scale;
      ctx.drawImage(pic, px - dw / 2, py - dh / 2, dw, dh);
    } else {
      const firsts = r.name.split(/\s+/).map((word) => word.match(/[\p{L}\p{N}]/u)?.[0]).filter(Boolean).slice(0, 2).join("").toUpperCase() || "♪";
      text(firsts, px, py, { size: pr * 0.8, weight: 900, color: of(ink, 0.6), align: "center", base: "middle" });
    }
    ctx.restore();
    outline();
    ctx.lineWidth = 4;
    ctx.strokeStyle = of(lit ? col.bg : col.text, 0.5);
    ctx.stroke();
    // The place, in a round badge in the top corner: the number is cut out
    // of it, so the card shows through
    // (the badge is holographic, or the primary color without that; dark on
    // the lit card then, so it still shows. Made on its own small picture,
    // twice the size, since cutting the number out of the card itself would
    // cut through the card too.)
    {
      const d = placeSize;
      const up = 2;
      const badge = document.createElement("canvas");
      badge.width = badge.height = Math.ceil(d * up);
      const bctx = badge.getContext("2d");
      bctx.scale(up, up);
      bctx.beginPath();
      bctx.arc(d / 2, d / 2, d / 2, 0, Math.PI * 2);
      bctx.fillStyle = holoOn ? holo(0, 0, d, d, i * 35 + 60) : of(lit ? col.bg : col.bright);
      bctx.fill();
      bctx.font = font(d * 0.5, 900);
      bctx.textAlign = "center";
      bctx.textBaseline = "alphabetic";
      const place = `#${i + 1}`;
      const m = bctx.measureText(place);
      // (centered on the letters themselves, not on the line they stand on)
      const py2 = d / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
      bctx.globalCompositeOperation = "destination-out";
      bctx.fillText(place, d / 2, py2);
      // (a black glow inside the number, dark at its edges and clear in the
      // middle: everything but the number, drawn with a black shadow, and of
      // that only what falls inside the number is kept)
      const side = badge.width;
      const around = document.createElement("canvas");
      around.width = around.height = side;
      const actx = around.getContext("2d");
      actx.fillRect(0, 0, side, side);
      actx.globalCompositeOperation = "destination-out";
      actx.scale(up, up);
      actx.font = bctx.font;
      actx.textAlign = "center";
      actx.fillText(place, d / 2, py2);
      const glow = document.createElement("canvas");
      glow.width = glow.height = side;
      const gctx = glow.getContext("2d");
      gctx.shadowColor = "#000";
      gctx.shadowBlur = d * 0.04 * up;
      gctx.drawImage(around, 0, 0);
      gctx.shadowColor = "transparent";
      gctx.globalCompositeOperation = "destination-in";
      gctx.scale(up, up);
      gctx.font = bctx.font;
      gctx.textAlign = "center";
      gctx.fillText(place, d / 2, py2);
      bctx.globalCompositeOperation = "source-over";
      bctx.setTransform(1, 0, 0, 1, 0, 0);
      // (only with the holographic look: a plain badge keeps a plain number)
      if (holoOn) bctx.drawImage(glow, 0, 0);
      const bx = -w / 2 + pad * 0.7;
      // (the badge's shadow only around it: left to itself it would also
      // fall through the cut out number and darken it. With the holographic
      // look that is wanted, as part of the glow inside the number.)
      ctx.save();
      if (!holoOn) {
        ctx.beginPath();
        ctx.rect(-w / 2, -h / 2, w, h);
        ctx.arc(bx + d / 2, placeTop + d / 2, d / 2 - 0.5, 0, Math.PI * 2);
        ctx.clip("evenodd");
      }
      ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 3;
      ctx.drawImage(badge, bx, placeTop, d, d);
      ctx.restore();
      if (!holoOn) ctx.drawImage(badge, bx, placeTop, d, d);
    }
    // (holographic too: the name itself on a dark card, its outline on the lit one)
    const shine = holoOn ? holo(left, nameTop, left + room, lineY, i * 35 + 120) : of(col.bright);
    lines.forEach((line, n) => {
      const y = lineY - size * 0.38 - (lines.length - 1 - n) * size * 1.05;
      if (lit && holoOn) {
        ctx.font = font(size, 900);
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(4, size * 0.13);
        ctx.strokeStyle = shine;
        ctx.strokeText(line, left, y);
      }
      // (black inside a holographic outline, whatever the card's color)
      text(line, left, y, { size, weight: 900, color: lit ? of(holoOn ? col.bg : ink) : shine });
    });
    // (the card's edge, last so nothing covers it; the half inside the card shows)
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, w * 0.09);
    ctx.lineWidth = Math.max(6, w * 0.02);
    ctx.strokeStyle = holoOn ? holo(-w / 2, -h / 2, w / 2, h / 2, i * 35 + 200) : of(col.accent, lit ? 0 : 0.6);
    ctx.stroke();
    ctx.restore();
  };
  // (the first one big, lit and in front, the second and third leaning out
  // from behind it, the fourth and fifth under them leaning in)
  if (spec.wide) {
    // The wide card: the first artist's card on the left, the four lists
    // beside it, the year's numbers along the bottom
    one(0, 306, 548, 420, 560, 0, true);
    const x0 = 590;
    const gap = 36;
    const width = (W - 96 - x0 - gap * 3) / 4;
    spec.lists.forEach(({ title, rows }, n) => {
      const x = x0 + n * (width + gap);
      text(title, x, 296, { size: 22, color: of(col.muted), spacing: 5 });
      ctx.fillStyle = of(col.accent, 0.5);
      ctx.fillRect(x, 314, width, 2);
      rows.forEach((row, i) => {
        const y = 380 + i * 96;
        text(String(i + 1), x, y, { size: 28, weight: 900, color: of(col.bright) });
        ctx.font = font(29, 900);
        text(cut(row.title, width - 40), x + 40, y, { size: 29, weight: 900, color: of(col.text) });
        ctx.font = font(21, 400);
        if (row.sub) text(cut(row.sub, width - 40), x + 40, y + 30, { size: 21, weight: 400, color: of(col.muted) });
      });
    });
    spec.stats.forEach(([value, label], n) => {
      const x = 96 + n * 300;
      text(value, x, 974, { size: 66, weight: 900, color: of(n ? col.text : col.bright) });
      text(label, x, 1012, { size: 20, color: of(col.muted), spacing: 4 });
    });
    text("ROON: TOASTED", W - 96, 972, { size: 30, weight: 900, color: of(col.bright), spacing: 5, align: "right" });
    text(tjSpan(year), W - 96, 1012, { size: 22, weight: 400, color: of(col.muted), align: "right" });
    return canvas;
  }
  one(1, 190, 552, 318, 416, -5, false);
  one(2, 894, 552, 318, 416, 5, false);
  one(3, 322, 1022, 336, 436, 3, false);
  one(4, 758, 1022, 336, 436, -3, false);
  one(0, 540, 520, 388, 544, 0, true);

  // (two lists side by side with a heading each, or one over the whole width with its numbers on the right)
  const list = ({ title, rows }, x, width) => {
    if (title) text(title, x, 1326, { size: 24, color: of(col.muted), spacing: 6 });
    ctx.fillStyle = of(col.accent, 0.5);
    ctx.fillRect(x, title ? 1344 : 1310, width, 2);
    rows.forEach((row, i) => {
      const y = (title ? 1412 : 1386) + i * (title ? 76 : 84);
      const big = title ? 34 : 38;
      text(String(i + 1), x, y, { size: big - 2, weight: 900, color: of(col.bright) });
      let room = width - 50;
      if (row.value) {
        ctx.font = font(26, 700);
        room -= ctx.measureText(row.value).width + 30;
        text(row.value, x + width, y, { size: 26, color: of(col.bright), align: "right" });
      }
      ctx.font = font(big, 900);
      text(cut(row.title, room), x + 50, y, { size: big, weight: 900, color: of(col.text) });
      ctx.font = font(22, 400);
      if (row.sub) text(cut(row.sub, room), x + 50, y + 31, { size: 22, weight: 400, color: of(col.muted) });
    });
  };
  if (spec.lists.length > 1) {
    list(spec.lists[0], 84, 430);
    list(spec.lists[1], 566, 430);
  } else list(spec.lists[0], 84, 912);

  text("ROON: TOASTED", 84, 1856, { size: 30, weight: 900, color: of(col.bright), spacing: 5 });
  text(tjSpan(year), 996, 1856, { size: 22, weight: 400, color: of(col.muted), align: "right" });
  return canvas;
}
// The last section: the cards, one picked at a time (the year's, or one
// section's), with a button to save it and one to copy it. `tags` is done
// when the genres are in (the Genres card waits for it).
const TJ_CARDS = [
  ["summary", "The year"],
  ["artists", "Artists"],
  ["albums", "Albums"],
  ["songs", "Songs"],
  ["genres", "Genres"],
  ["all", "Everything"],
];
let tjCardPick = "summary";
function tjCards(c, year, tags) {
  if (!c.artists.length) return [wrappedNote("Nothing played far enough to count.")];
  const box = document.createElement("div");
  box.className = "tj-cards";
  const picks = document.createElement("div");
  picks.className = "tj-card-picks";
  const frame = document.createElement("div");
  frame.className = "tj-card-frame";
  const buttons = document.createElement("div");
  buttons.className = "tj-card-buttons";
  const save = document.createElement("button");
  save.className = "wrapped-button";
  save.textContent = "Save picture";
  const copy = document.createElement("button");
  copy.className = "wrapped-button";
  copy.textContent = "Copy";
  buttons.append(save, copy);
  const said = wrappedNote("", "wrapped-note small");
  said.hidden = true;
  const say = (words, bad) => {
    said.className = bad ? "wrapped-note error" : "wrapped-note small";
    said.textContent = words;
    said.hidden = false;
  };
  let shown = null;
  const names = new Map(TJ_CARDS);
  const kept = {};
  // The colors, three ways: Auto, Presets, Pick. The last two open a row of
  // their own under the switch (the presets as swatches; a picker each for
  // the primary and the secondary color, showing what the card wears)
  const colors = document.createElement("div");
  colors.className = "tj-card-colors";
  const ways = document.createElement("div");
  ways.className = "tj-card-ways";
  const presets = document.createElement("div");
  presets.className = "tj-card-sub tj-card-presets";
  const pickers = document.createElement("div");
  pickers.className = "tj-card-sub";
  const paintWays = () => {
    const choice = tjCardChoice();
    for (const b of ways.children) b.classList.toggle("selected", b.dataset.mode === choice.mode);
    presets.hidden = choice.mode !== "preset";
    pickers.hidden = choice.mode !== "pick";
    for (const b of presets.children) b.classList.toggle("selected", b.dataset.name === choice.preset);
  };
  for (const [mode, label, title] of [
    ["auto", "Auto", "Each card's own colors, taken from its five pictures"],
    ["preset", "Presets", "A ready-made pair of colors"],
    ["pick", "Pick", "Your own primary and secondary color"],
  ]) {
    const b = document.createElement("button");
    b.className = "tj-card-way";
    b.dataset.mode = mode;
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", () => {
      tjCardChoose({ mode });
      paintWays();
      show(tjCardPick, true);
    });
    ways.append(b);
  }
  for (const [name, first, second] of TJ_CARD_PRESETS) {
    const b = document.createElement("button");
    b.className = "tj-card-preset";
    b.dataset.name = name;
    b.title = name;
    const dot = document.createElement("span");
    dot.style.background = `linear-gradient(135deg, ${first} 0 50%, ${second} 50% 100%)`;
    b.append(dot, name);
    b.addEventListener("click", () => {
      tjCardChoose({ mode: "preset", preset: name });
      paintWays();
      show(tjCardPick, true);
    });
    presets.append(b);
  }
  const picker = (label, which, title) => {
    const wrap = document.createElement("label");
    wrap.className = "tj-card-color";
    wrap.title = title;
    const input = document.createElement("input");
    input.type = "color";
    let wait = 0;
    input.addEventListener("input", () => {
      tjCardChoose({ mode: "pick", [which]: input.value });
      clearTimeout(wait);
      wait = setTimeout(() => show(tjCardPick, true), 120);
    });
    wrap.append(input, label);
    pickers.append(wrap);
    return input;
  };
  const primary = picker("Primary", "primary", "The cards' accent: the title, the first card and the numbers");
  const secondary = picker("Secondary", "secondary", "The color flowing through the background");
  // (the holographic look, on unless switched off: off, its parts wear the primary color)
  const top = document.createElement("div");
  top.className = "tj-card-top";
  const holoSwitch = document.createElement("button");
  holoSwitch.className = "tj-card-pick";
  holoSwitch.textContent = "Holographic";
  holoSwitch.title = "The shimmering edges, strips and names. Off, they wear the primary color.";
  const paintHolo = () => {
    const on = tjCardChoice().holo;
    holoSwitch.classList.toggle("selected", on);
    holoSwitch.setAttribute("aria-pressed", String(on));
  };
  holoSwitch.addEventListener("click", () => {
    tjCardChoose({ holo: !tjCardChoice().holo });
    paintHolo();
    show(tjCardPick, true);
  });
  paintHolo();
  top.append(ways, holoSwitch);
  colors.append(top, presets, pickers);
  paintWays();
  let turn = 0;
  const show = async (kind, again) => {
    const mine = ++turn;
    tjCardPick = kind;
    for (const b of picks.children) b.classList.toggle("selected", b.dataset.kind === kind);
    said.hidden = true;
    // (a color change: the card on show stays until the new one is drawn)
    if (!again) {
      shown = null;
      save.disabled = copy.disabled = true;
      frame.replaceChildren(wrappedNote(kind === "genres" ? "Reading your genres..." : "Drawing your card...", "wrapped-note small"));
    }
    try {
      if (kind === "genres" || kind === "all") await tags;
      const canvas = await tjCardDraw(kind, c, year, kept);
      // (another card was picked meanwhile)
      if (mine !== turn) return;
      canvas.className = canvas.width > canvas.height ? "tj-card wide" : "tj-card";
      frame.replaceChildren(canvas);
      shown = canvas;
      save.disabled = copy.disabled = false;
      primary.value = canvas.used.primary;
      secondary.value = canvas.used.secondary;
    } catch (err) {
      console.error("card", err);
      if (mine === turn) frame.replaceChildren(wrappedNote(`Couldn't draw the card: ${err}`, "wrapped-note error"));
    }
  };
  for (const [kind, label] of TJ_CARDS) {
    const b = document.createElement("button");
    b.className = "tj-card-pick";
    b.dataset.kind = kind;
    b.textContent = label;
    b.addEventListener("click", () => show(kind));
    picks.append(b);
  }
  save.addEventListener("click", async () => {
    if (!shown) return;
    save.disabled = true;
    try {
      const name = tjCardPick === "summary" ? `Toast & Jams ${year}` : tjCardPick === "all" ? `Toast & Jams ${year}, everything` : `Toast & Jams ${year}, top ${names.get(tjCardPick).toLowerCase()}`;
      const path = await invoke("wrapped_card_save", { name, data: shown.toDataURL("image/png").split(",")[1] });
      if (path) say(`Saved as ${path}`);
    } catch (err) {
      say(String(err), true);
    }
    save.disabled = false;
  });
  copy.addEventListener("click", async () => {
    if (!shown) return;
    try {
      const blob = await new Promise((done) => shown.toBlob(done, "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      say("Copied. Paste it wherever you like.");
    } catch (err) {
      console.warn("card copy", err);
      say("Couldn't copy the picture. Save it instead.", true);
    }
  });
  // (the buttons first: the card is taller than most windows)
  box.append(picks, colors, buttons, said, frame);
  // (after the box is on the page)
  setTimeout(() => show(names.has(tjCardPick) ? tjCardPick : "summary"));
  return [box];
}
// On a section with a card of its own: a button that goes to it
function tjCardLink(kind) {
  const b = document.createElement("button");
  b.className = "tj-card-link";
  b.textContent = "Save as a card";
  b.title = "Opens this section's card in Your card, to save or copy as a picture";
  b.addEventListener("click", () => {
    tjCardPick = kind;
    [...document.querySelectorAll(".tj-tab")].find((t) => t.textContent.startsWith("Your card"))?.click();
  });
  return b;
}

// The year's top songs as a Roon playlist, made only when asked for
function tjPlaylist(c, year) {
  const songs = c.songs.slice(0, TJ_PLAYLIST_SONGS);
  if (!songs.length) return [wrappedNote("Nothing played far enough to count.")];
  const name = `Toast & Jams ${year}`;
  const box = document.createElement("div");
  box.className = "tj-playlist";
  const ask = document.createElement("h3");
  ask.textContent = `Want a Toast & Jams playlist of your favorite songs of ${year}?`;
  const words = wrappedNote(`Your top ${songs.length.toLocaleString()} songs of ${year}, most played first, saved in Roon as "${name}".`, "wrapped-note small");
  const make = document.createElement("button");
  make.className = "wrapped-button";
  make.textContent = "Make the playlist";
  const said = wrappedNote("", "wrapped-note small");
  said.hidden = true;
  make.addEventListener("click", async () => {
    const again = make.textContent;
    make.disabled = true;
    make.textContent = "Making it...";
    said.hidden = true;
    try {
      const made = await invoke("wrapped_year_playlist", {
        name,
        description: `Your top songs of ${year}, from Roon: Toasted.`,
        songs: songs.map((r) => ({ title: r.name, artist: r.artist })),
      });
      make.textContent = "Made";
      said.className = "wrapped-note small";
      said.textContent = `"${made.name}" is in your Roon playlists with ${made.made.toLocaleString()} songs.${made.missing.length ? ` ${made.missing.length.toLocaleString()} left out, since Roon no longer has them: ${made.missing.slice(0, 8).join("; ")}${made.missing.length > 8 ? "; and more" : ""}.` : ""}`;
    } catch (err) {
      make.disabled = false;
      make.textContent = again;
      said.className = "wrapped-note error";
      said.textContent = String(err);
    }
    said.hidden = false;
  });
  box.append(ask, words, make, said);
  // (one by that name is there already: said before a second one is made)
  invoke("library_playlists")
    .then((all) => {
      if (make.disabled || !all.some((p) => p.name === name)) return;
      make.textContent = "Make it again";
      said.className = "wrapped-note small";
      said.textContent = `"${name}" is already in your Roon playlists. Making it again adds a second one beside it.`;
      said.hidden = false;
    })
    .catch(() => {});
  // (the songs as the same rows the top lists use: place, cover, song and artist, plays)
  const list = tjRanks(songs.map((r, i) => ({ place: i + 1, art: tjArt({ imageKey: r.imageKey, name: r.name }, 44), title: r.name, sub: r.artist, value: `${r.plays.toLocaleString()} plays`, open: r.albumId ? () => openFromHistory("album", { albumId: r.albumId }) : null })));
  return [box, list];
}

// Every year side by side, newest first. Counting twenty years takes a
// while, so a year's numbers are kept (in the window's own storage) with the
// number of plays they were counted from: a year is only counted again when
// that number has changed, which for a year gone by is as good as never
const TJ_SUMS_KEY = "tj-year-sums-4";
let tjSums = null;
let tjSumRun = null;
let tjSumSaid = null;
function tjSumsKept() {
  if (!tjSums) {
    tjSums = new Map();
    try {
      for (const [y, sum] of Object.entries(JSON.parse(localStorage.getItem(TJ_SUMS_KEY) || "{}"))) tjSums.set(Number(y), sum);
    } catch (err) {
      console.warn("year sums", err);
    }
  }
  return tjSums;
}
// Counts the years not yet counted (or changed since), one after the other;
// one run at a time, which goes on when the page is left. `stampOf` says how
// many plays a year has now, `said` hears which year is being counted
function tjSumYears(years, stampOf, said) {
  const kept = tjSumsKept();
  tjSumRun ??= (async () => {
    // (so the run is in `tjSumRun` before its first step)
    await null;
    try {
      for (const y of years) {
        const stamp = stampOf(y);
        if (stamp && kept.get(y)?.stamp === stamp) continue;
        tjSumSaid?.(y);
        // (read apart from the page's own years, so twenty years of plays aren't all held at once)
        const got = await (tjYears.get(y) ?? invoke("wrapped_year_plays", { from: tjFrom(y), to: tjTo(y) }));
        const c = tjCount(got.plays.filter((p) => !(p.title === "Living Queue" && p.artist === "Roon: Toasted")));
        const from = tjFrom(y);
        kept.set(y, {
          stamp,
          seconds: c.seconds,
          counted: c.counted,
          scrobbles: c.scrobbles,
          artists: c.artists.length,
          fresh: c.artists.filter((a) => a.artistFirst >= from).length,
          topArtist: tjTop(c.artists),
          topAlbum: c.albums[0] ? `${c.albums[0].name}, ${c.albums[0].artist} (${c.albums[0].plays})` : "",
          topSong: c.songs[0] ? `${c.songs[0].name}, ${c.songs[0].artist} (${c.songs[0].plays})` : "",
        });
        try {
          localStorage.setItem(TJ_SUMS_KEY, JSON.stringify(Object.fromEntries(kept)));
        } catch (err) {
          console.warn("year sums", err);
        }
      }
    } finally {
      tjSumRun = null;
    }
  })();
  tjSumSaid = said;
  return tjSumRun;
}
function tjAllYears(years, lfm) {
  const kept = tjSumsKept();
  const rows = [];
  const bars = [];
  let scrobbled = false;
  let best = null;
  for (const y of years) {
    const sum = kept.get(y);
    if (!sum || !sum.counted) continue;
    scrobbled ||= sum.scrobbles > 0;
    if (!best || sum.counted > best.sum.counted) best = { y, sum };
    bars.unshift({ y, sum });
    rows.push([{ text: String(y), lfm: lfm(y), roon: !lfm(y) }, tjNum(tjTime(sum.seconds)), tjNum(sum.counted), tjNum(sum.artists), tjNum(sum.fresh), sum.topArtist, sum.topAlbum, sum.topSong]);
  }
  const table = tjTable(["Year", { text: "Time", num: true }, { text: "Plays", num: true }, { text: "Artists", num: true }, { text: "New artists", num: true }, "Top artist", "Top album", "Top song"], rows);
  if (!best) return [wrappedNote("Nothing played far enough to count.")];
  // A click on a year's bar shows that year alone under the bars
  const one = document.createElement("div");
  one.className = "tj-one";
  one.hidden = true;
  const show = (y, sum) => {
    one.hidden = !sum;
    if (!sum) return;
    const head = document.createElement("h3");
    head.textContent = String(y);
    if (lfm(y)) {
      const mark = document.createElement("span");
      mark.className = "tj-lfm";
      mark.textContent = "L.FM";
      head.append(" ", mark);
    }
    // ("Name (12)" as the name and its plays)
    const top = (label, text) => {
      if (!text) return null;
      const m = text.match(/^(.*) \(([\d,.\s]+)\)$/);
      return { place: "", title: m ? m[1] : text, sub: label, value: m ? `${m[2]} plays` : "" };
    };
    one.replaceChildren(
      head,
      tjTiles([
        [tjHours(sum.seconds), "listened"],
        [sum.counted.toLocaleString(), "listens"],
        [sum.artists.toLocaleString(), "artists"],
        [sum.fresh.toLocaleString(), "new artists"],
      ]),
      tjRanks([top("Top artist", sum.topArtist), top("Top album", sum.topAlbum), top("Top song", sum.topSong)].filter(Boolean)),
    );
    tjReveal(one);
  };
  const out = [
    tjHero({ kicker: "Your biggest year", big: String(best.y), sub: `${best.y === years[0] ? "This one is your biggest yet" : `Nothing has topped ${best.y} so far`}: ${best.sum.counted.toLocaleString()} listens to ${best.sum.artists.toLocaleString()} artists${best.sum.topArtist ? `, most of all ${best.sum.topArtist.replace(/ \([\d,.\s]+\)$/, "")}` : ""}.` }),
    tjBars(bars.map(({ y, sum }) => ({ label: `'${String(y).slice(2)}`, value: sum.counted, top: y === best.y, tip: `${y}: ${sum.counted.toLocaleString()} listens${lfm(y) ? ", filled in from Last.fm" : ""}`, pick: (on) => show(y, on ? sum : null) }))),
    one,
    tjMore("Show everything", table),
  ];
  if (scrobbled) out.push(wrappedNote("Years marked L.FM are filled in from your Last.fm scrobbles, where Roon's history has nothing. Last.fm doesn't say how long a song played, so their time only counts the songs your library knows the length of, and is too low.", "wrapped-note small"));
  return out;
}

// The songs a section plays in the "Full experience" (null: whatever plays
// goes on). Each is what the section is about: the top artist's songs on
// Top artists, the biggest day's on Days 1, and so on
function tjSongsFor(view, part, c, year) {
  // (a track that is only silence, the gap before a hidden song, is nothing to play for a section)
  const pick = (rows, n = 10) => rows.filter((r) => !/^\W*silence\W*$/i.test(r.name)).slice(0, n).map((r) => ({ title: r.name, artist: r.artist }));
  const top = (plays, n) => pick(tjCount(plays).songs, n);
  const lower = (s) => (s || "").toLowerCase();
  const most = (map) => [...map.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const tally = (plays, keyOf, amount = (p) => p.seconds || 0) => {
    const map = new Map();
    for (const p of plays) map.set(keyOf(p), (map.get(keyOf(p)) || 0) + amount(p));
    return map;
  };
  if (view === "overview") {
    // (the first song of the year, then the year's favorites)
    const first = c.plays[0];
    // (not the very top ones: those are the Top songs section's own)
    return [...(first ? [{ title: first.title, artist: first.artist }] : []), ...pick(c.songs.slice(5))];
  }
  if (view === "artists") {
    const a = c.artists[0];
    return a ? top(c.plays.filter((p) => lower(p.artist) === lower(a.name))) : null;
  }
  if (view === "albums") {
    const a = c.albums[0];
    return a ? top(c.plays.filter((p) => lower(p.album) === lower(a.name) && lower(p.artist) === lower(a.artist)), 20) : null;
  }
  if (view === "genres") {
    // (the top genre's and the top country's songs, once Roon's genres are read)
    if (!tjFacts || !tjGenreTree) return null;
    const { genres, countries } = tjTagged(c);
    const best = (part === 0 ? genres : countries).list[0];
    if (!best) return null;
    // (the artist the section names as leading it comes first: the genre's most played songs alone
    // gave Tool for a genre that Gojira leads, Gojira's top songs being spread over more titles)
    const leads = lower(best.artists[0]?.name);
    const theirs = top(best.part.filter((p) => lower(p.artist) === leads), 5);
    return [...theirs, ...top(best.part).filter((song) => lower(song.artist) !== leads)];
  }
  // (the top song's own part plays the top song)
  if (view === "songs" && part === 1) return pick(c.songs, 1);
  // (the playlist starts on its first song, which is the top song again)
  if (view === "playlist" || view === "card") return pick(c.songs, 1);
  if (view === "songs") return pick(c.songs, 25);
  if (view === "months") {
    // (each month's top song, the year's first month first)
    const out = [];
    for (const m of TJ_MONTHS) {
      const song = tjCount(c.plays.filter((p) => new Date(p.at).getMonth() === m)).songs[0];
      if (song) out.push({ title: song.name, artist: song.artist });
    }
    return out;
  }
  if (view === "days") {
    if (part === 0) {
      const day = most(tally(c.plays, (p) => tjDayKey(p.at)));
      return top(c.plays.filter((p) => tjDayKey(p.at) === day));
    }
    if (part === 1) {
      const from = tjFrom(year);
      return top(c.plays.filter((p) => p.artistFirst >= from));
    }
    const of = part === 2 ? (p) => new Date(p.at).getDay() : (p) => new Date(p.at).getHours();
    const best = most(tally(c.plays, of));
    return top(c.plays.filter((p) => of(p) === best));
  }
  if (view === "eras") {
    const dated = c.plays.filter((p) => p.counts && p.year && p.year <= year);
    if (!dated.length) return null;
    const one = () => 1;
    if (part === 1) {
      const decade = most(tally(dated, (p) => Math.floor(p.year / 10) * 10, one));
      return top(dated.filter((p) => Math.floor(p.year / 10) * 10 === decade));
    }
    const years = tally(dated, (p) => p.year, one);
    if (part === 2) {
      const y = most(years);
      return top(dated.filter((p) => p.year === y));
    }
    let span = { start: 0, plays: -1 };
    for (const y of years.keys()) {
      let n = 0;
      for (let i = 0; i < 5; i++) n += years.get(y + i) || 0;
      if (n > span.plays) span = { start: y, plays: n };
    }
    return top(dated.filter((p) => p.year >= span.start && p.year < span.start + 5));
  }
  return null;
}

const TJ_ARROW = (way) => `<span class="tj-side-arrow"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${way < 0 ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6"}"/></svg></span>`;

// A Full experience whose page is one step back (an artist or album was
// opened from it): it plays on for as long as that page stays up. Back takes
// it up again (the page finds it on its entry); anything else ends it.
function tjSoundAway(entry) {
  const watch = setInterval(() => {
    const top = wrappedStack.at(-1);
    if (!wrapped.hidden && top === entry) return clearInterval(watch);
    // (the page on top is told by its place, right above this one: an artist's entry is swapped for another
    // once Roon has named it. A page opened from there is one step further, and ends it)
    if (!wrapped.hidden && wrappedStack.at(-2) === entry) return;
    clearInterval(watch);
    delete entry.sound;
    invoke("wrapped_jams_end").catch((err) => wrappedToast(String(err)));
  }, 500);
}

// Where the page was when it was handed to its own window (read by that
// window as it opens)
const TJ_HANDOVER = "tj-handover";

// What the page inside Wrapped shows while the window has it
function tjAway() {
  const box = document.createElement("div");
  box.className = "tj-away";
  const title = document.createElement("h2");
  title.textContent = "Toast & Jams is open in its own window";
  const text = document.createElement("p");
  text.textContent = "It comes back here when that window is closed.";
  const row = document.createElement("div");
  row.className = "tj-away-row";
  const showIt = document.createElement("button");
  showIt.className = "wrapped-button";
  showIt.textContent = "Show the window";
  showIt.addEventListener("click", () => invoke("open_window", { window: "toastjams" }).catch((err) => wrappedToast(String(err))));
  const back = document.createElement("button");
  back.className = "wrapped-button";
  back.textContent = "Bring it back here";
  back.addEventListener("click", () => invoke("jams_window_close").catch((err) => wrappedToast(String(err))));
  row.append(showIt, back);
  box.append(title, text, row);
  return box;
}

// Where the window is (year, section, a Full experience under way), kept up
// to date by it for the page in Wrapped to carry on from when it closes
const TJ_WINDOW_AT = "tj-window-at";

if (!SOLO) {
  // (an artist or album clicked in the window: it opens here)
  listen("tj-open", (event) => {
    if (wrapped.hidden) setWrappedOpen(true);
    openFromHistory(event.payload.kind, event.payload.row);
  });
  // (the window opened while the page is up in Wrapped: the page goes blank)
  listen("toastjams-open", () => {
    if (!wrapped.hidden && wrappedStack.at(-1)?.page === "toastjams") renderWrapped();
  });
  // The window closed: the page comes back in Wrapped where the window was,
  // and with Wrapped up on that page a Full experience plays on here. (Else
  // Rust ends it a moment later: nobody said they keep it.)
  listen("toastjams-closed", async () => {
    let at = null;
    try {
      at = JSON.parse(localStorage.getItem(TJ_WINDOW_AT) || "null");
    } catch {}
    localStorage.removeItem(TJ_WINDOW_AT);
    const entry = wrappedStack.at(-1);
    if (wrapped.hidden || entry?.page !== "toastjams") return;
    if (at) {
      entry.year = at.year;
      entry.view = at.view;
      entry.part = at.part;
      const shown = await appWindow.isVisible().catch(() => false);
      if (at.sound && shown && (await invoke("wrapped_jams_keep").catch(() => false))) entry.sound = at.sound;
    }
    renderWrapped();
  });
}

// ----- The corner toaster: Toast & Jams' invitation. A small toaster at
// the bottom right of Wrapped's pages, the year on a slice of toast bobbing
// in it, from the day the year is out (December 1) through January. A click
// drops a plate into the middle of the page (Dig in opens Toast & Jams,
// Later closes it); its X hides it. Opened, put off or hidden, it is gone
// until the next year's toast -----
// (the year that is over: Toast & Jams' years run December to November)
function tjDoneYear() {
  const now = new Date();
  return now.getMonth() === 11 ? now.getFullYear() : now.getFullYear() - 1;
}
const tjInviteOn = () => wrappedSettings?.toastJamsInvite !== false;
let tjInviteEl = null;
let tjInviteTitle = "";
function tjInviteDone(year) {
  localStorage.setItem("tj-invite-done", String(year));
  tjInvitePaint();
}
// Put off with Later: it is gone for the day and back the next, when Wrapped
// is first opened, on each of the three days after the first Later. After
// those, or once Toast & Jams has been opened, it stays away
const TJ_INVITE_DAYS = 3;
const tjDay = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
function tjInviteLater(year) {
  let kept = null;
  try {
    kept = JSON.parse(localStorage.getItem("tj-invite-later"));
  } catch {
    // (unreadable: as if never put off)
  }
  const first = kept?.year === year && kept.first ? kept.first : Date.now();
  localStorage.setItem("tj-invite-later", JSON.stringify({ year, first, last: tjDay() }));
  tjInvitePaint();
}
// (whether a toaster put off with Later is away: for today, or for good once its days are over)
function tjInviteAway(year) {
  let kept = null;
  try {
    kept = JSON.parse(localStorage.getItem("tj-invite-later"));
  } catch {
    return false;
  }
  if (!kept || kept.year !== year) return false;
  if (kept.last === tjDay()) return true;
  const start = new Date(kept.first);
  start.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((today - start) / 86400000) > TJ_INVITE_DAYS;
}
// Toast & Jams' entry in the side menu and in the top bar glows three
// times, to say where the toaster went. The menu and the bar are drawn
// again when a page opens, so the glow is kept up for its whole length: an
// entry drawn anew joins in where the glow is by then
const TJ_GLOW_MS = 1400;
const TJ_GLOW_TIMES = 3;
let tjGlowWatch = null;
function tjGlow() {
  const began = performance.now();
  clearInterval(tjGlowWatch);
  for (const el of document.querySelectorAll(".tj-glow")) el.classList.remove("tj-glow");
  const tick = () => {
    const at = performance.now() - began;
    const over = at >= TJ_GLOW_MS * TJ_GLOW_TIMES;
    for (const el of document.querySelectorAll(".wrapped-side-btn, .wrapped-nav-link")) {
      if ((el.textContent || "").trim() !== "Toast & Jams") continue;
      if (over) {
        el.classList.remove("tj-glow");
        el.style.animationDelay = "";
      } else if (!el.classList.contains("tj-glow")) {
        el.style.animationDelay = `${-Math.round(at)}ms`;
        el.classList.add("tj-glow");
      }
    }
    if (over) clearInterval(tjGlowWatch);
  };
  tick();
  tjGlowWatch = setInterval(tick, 120);
}
function tjInvitePaint(title) {
  // Put off with Later: the next page opened makes Toast & Jams' entry in
  // the menu (and in the bar) glow a few times, once
  if (title !== undefined && title !== tjInviteTitle && localStorage.getItem("tj-invite-glow") === "1" && title !== "Toast & Jams") {
    localStorage.removeItem("tj-invite-glow");
    setTimeout(tjGlow, 500);
  }
  if (title !== undefined) tjInviteTitle = title;
  const month = new Date().getMonth();
  const year = tjDoneYear();
  // (Toast & Jams opened, by any way to it: the invitation has done its work)
  if (!SOLO && title === "Toast & Jams" && (month === 11 || month === 0)) localStorage.setItem("tj-invite-done", String(year));
  const show = !SOLO && (month === 11 || month === 0) && tjOn() && tjInviteOn() && tjInviteTitle !== "Toast & Jams" && localStorage.getItem("tj-invite-done") !== String(year) && !tjInviteAway(year);
  if (!show) {
    tjInviteEl?.remove();
    tjInviteEl = null;
    return;
  }
  if (tjInviteEl?.dataset.year === String(year)) return;
  tjInviteEl?.remove();
  const box = document.createElement("div");
  box.className = "tj-invite";
  box.dataset.year = String(year);
  const open = document.createElement("button");
  open.className = "tj-invite-toaster";
  open.title = `Toast & Jams ${year}: your year in Roon`;
  open.setAttribute("aria-label", open.title);
  open.innerHTML = `<svg viewBox="0 0 124 112" aria-hidden="true">
    <g class="tj-invite-slice">
      <path d="M40 6c-9 0-13 5-13 11 0 4 2 7 6 8v41h58V25c4-1 6-4 6-8 0-6-4-11-13-11z" fill="#e6b672" stroke="#a9692c" stroke-width="3" stroke-linejoin="round"/>
      <text x="62" y="43" text-anchor="middle" font-size="17" font-weight="800" fill="#7a4513">${year}</text>
    </g>
    <rect class="tj-invite-body" x="12" y="54" width="94" height="50" rx="13"/>
    <rect class="tj-invite-slot" x="28" y="54" width="62" height="7" rx="3.5"/>
    <rect class="tj-invite-lever" x="106" y="66" width="10" height="6" rx="3"/>
    <rect class="tj-invite-foot" x="24" y="103" width="14" height="5" rx="2.5"/>
    <rect class="tj-invite-foot" x="80" y="103" width="14" height="5" rx="2.5"/>
    <text class="tj-invite-name" x="59" y="86" text-anchor="middle" font-size="11.5" font-weight="800">Toast &amp; Jams</text>
  </svg>`;
  const hide = document.createElement("button");
  hide.className = "tj-invite-x";
  hide.title = "Hide the toaster";
  hide.setAttribute("aria-label", "Hide the toaster");
  hide.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  hide.addEventListener("click", (event) => {
    event.stopPropagation();
    // (hidden for good, so no glow to say where it went)
    localStorage.removeItem("tj-invite-glow");
    tjInviteDone(year);
  });
  open.addEventListener("click", () => tjPlate(year));
  box.append(open, hide);
  wrapped.append(box);
  tjInviteEl = box;
}
// The plate: toast with jam, what it is, and the two ways on
function tjPlate(year) {
  wrapped.querySelector(".tj-plate-shade")?.remove();
  const shade = document.createElement("div");
  shade.className = "tj-plate-shade";
  const card = document.createElement("div");
  card.className = "tj-plate";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", `Toast & Jams ${year}`);
  const toast = document.createElement("button");
  toast.className = "tj-plate-toast";
  toast.title = "Dig in";
  toast.setAttribute("aria-label", "Dig in");
  toast.innerHTML = `<svg viewBox="0 0 260 190" aria-hidden="true">
    <ellipse class="tj-plate-shadow" cx="130" cy="166" rx="112" ry="16"/>
    <ellipse class="tj-plate-rim" cx="130" cy="150" rx="122" ry="30"/>
    <ellipse class="tj-plate-well" cx="130" cy="148" rx="92" ry="20"/>
    <g class="tj-plate-slice" transform="rotate(-7 130 90)">
      <path d="M92 22c-17 0-25 9-25 21 0 8 4 13 11 15v84h104V58c7-2 11-7 11-15 0-12-8-21-25-21z" fill="#e6b672" stroke="#a9692c" stroke-width="5" stroke-linejoin="round"/>
      <path class="tj-plate-jam" d="M88 62c8-9 20-4 28-8 10-5 22-9 33-2 9 6 22 2 25 14 3 11-6 16-4 27 2 12-6 22-18 22-10 0-15 8-26 8-12 0-16-9-27-10-12-1-18-10-16-21 2-10-5-19 5-30z"/>
      <path class="tj-plate-shine" d="M98 70c7-6 16-3 24-6" fill="none" stroke-width="5" stroke-linecap="round"/>
    </g>
  </svg>`;
  const title = document.createElement("h2");
  title.textContent = `Toast & Jams ${year}`;
  const tag = document.createElement("p");
  tag.className = "tj-plate-tag";
  tag.textContent = "Here's the spread on your year, slice by slice.";
  const words = document.createElement("p");
  words.className = "tj-plate-words";
  words.textContent = "Your year in Roon is ready: your top artists, albums and songs, your biggest days, and a card to share.";
  const row = document.createElement("div");
  row.className = "tj-plate-row";
  const dig = document.createElement("button");
  dig.className = "wrapped-button tj-plate-dig";
  dig.textContent = "Dig in";
  const later = document.createElement("button");
  later.className = "wrapped-button tj-plate-later";
  later.textContent = "Later";
  row.append(dig, later);
  card.append(toast, title, tag, words, row);
  shade.append(card);
  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    shade.remove();
  };
  // (Escape and a click beside the plate only close it: the toaster stays)
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    // (Wrapped closed with the plate up: the key is not the plate's any more)
    if (!shade.isConnected || wrapped.hidden) return close();
    event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", onKey, true);
  shade.addEventListener("click", (event) => {
    if (event.target === shade) close();
  });
  const go = () => {
    close();
    tjInviteDone(year);
    openWrappedPage({ page: "toastjams", year });
  };
  toast.addEventListener("click", go);
  dig.addEventListener("click", go);
  later.addEventListener("click", () => {
    close();
    // (the next page opened points at where Toast & Jams is: see tjInvitePaint)
    localStorage.setItem("tj-invite-glow", "1");
    tjInviteLater(year);
    // (and right away, on the page that is open)
    tjGlow();
  });
  wrapped.append(shade);
  dig.focus();
}
listen("wrapped-settings-changed", () => setTimeout(() => tjInvitePaint(), 0));

WRAPPED_PAGES.toastjams = async function (entry) {
  wrappedHeading("Toast & Jams", "Here's the spread on your year, slice by slice");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  // Handed to its own window (the expand button, or opened from the tray):
  // the page here stays blank for as long as that window is open
  if (!SOLO && (await invoke("jams_window_open").catch(() => false))) {
    if (ticket !== wrappedTicket) return;
    wrappedBody.replaceChildren(tjAway());
    return;
  }
  if (ticket !== wrappedTicket) return;
  // The page is in the playing album's colors, also when the app isn't (its
  // sections match the song they play); the app's own come back when it is left
  if (tjColorsOn()) {
    tjColorsOwner = ticket;
    if (!colorsForced) {
      colorsForced = true;
      applyColors();
    }
    const watch = setInterval(() => {
      if (ticket === wrappedTicket && !wrapped.hidden) return;
      clearInterval(watch);
      // (unless the page was opened again meanwhile: that visit keeps them)
      if (tjColorsOwner !== ticket) return;
      colorsForced = false;
      applyColors();
    }, 500);
  } else if (colorsForced) {
    colorsForced = false;
    applyColors();
  }
  // A year comes out when it is over, on December 1, as Spotify's does: the
  // one running now stays out of sight until then. (Someone whose history
  // starts in the running year sees that one, marked "so far".)
  const thisYear = tjYearOf(Date.now());
  entry.year ??= thisYear - 1;
  entry.view ||= "start";
  let got;
  try {
    historyStatus = await invoke("wrapped_history_status");
    got = await tjLoad(entry.year);
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  wrappedBody.replaceChildren();
  if (!historyStatus.plays) {
    wrappedBody.append(wrappedNote("Roon's play history hasn't been read yet. Open History once and it is read from Roon."));
    return;
  }
  const firstYear = got.oldest ? tjYearOf(got.oldest) : thisYear;
  const newest = Math.max(firstYear, thisYear - 1);
  const years = [];
  for (let y = newest; y >= firstYear; y--) years.push(y);
  if (entry.year > newest || entry.year < firstYear) {
    entry.year = newest;
    got = await tjLoad(entry.year);
    if (ticket !== wrappedTicket) return;
  }
  // Which years are filled in from Last.fm (their L.FM mark)
  let marks = [];
  try {
    marks = await invoke("wrapped_year_marks", { bounds: [...years.map((y) => tjFrom(y)).reverse(), tjTo(newest)] });
  } catch (err) {
    console.warn("year marks", err);
  }
  if (ticket !== wrappedTicket) return;
  // (the marks come back oldest year first)
  const markOf = (y) => marks[y - firstYear];
  // (a remembered year whose plays have changed since is read again)
  for (const y of years) {
    const stamp = markOf(y) ? `${markOf(y).roon}:${markOf(y).lastfm}` : "";
    if (tjYears.has(y) && tjYearStamps.has(y) && tjYearStamps.get(y) !== stamp) tjYears.delete(y);
    tjYearStamps.set(y, stamp);
  }
  const lfmYear = (y) => {
    const m = markOf(y);
    return !!m && m.lastfm > 0 && m.lastfm / (m.lastfm + m.roon) >= TJ_LFM_SHARE;
  };
  // The years side by side are counted from the moment the page is opened,
  // so they are there (or well on the way) when their section is reached
  let counting = null;
  const yearsDone = tjSumYears(years, (y) => (markOf(y) ? `${markOf(y).roon}:${markOf(y).lastfm}` : ""), (y) => {
    counting = y;
    wrappedBody.querySelector(".tj-counting")?.replaceChildren(`Counting the years... ${y}`);
  }).catch((err) => console.warn("year sums", err));
  const yearName = (y, into) => {
    into.replaceChildren(String(y));
    into.append(" ", lfmYear(y) ? tjLfm() : tjRoon());
  };
  const yearRow = document.createElement("div");
  yearRow.className = "tj-year";
  const yearButton = document.createElement("button");
  yearButton.className = "wrapped-button small tj-year-button";
  const yearText = document.createElement("span");
  yearButton.append(yearText);
  yearButton.insertAdjacentHTML("beforeend", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>');
  yearButton.addEventListener("click", (event) => {
    event.stopPropagation();
    if (wrapped.querySelector(".tj-year-menu")) return closePlayMenu();
    closePlayMenu();
    const menu = document.createElement("div");
    menu.className = "wrapped-popmenu tj-year-menu";
    for (const y of years) {
      const m = markOf(y);
      if (m && !m.roon && !m.lastfm) continue;
      const item = document.createElement("button");
      item.className = `tj-year-item${y === entry.year ? " selected" : ""}`;
      yearName(y, item);
      if (m?.lastfm) item.title = `${m.lastfm.toLocaleString()} plays from Last.fm, ${m.roon.toLocaleString()} from Roon`;
      item.addEventListener("click", () => {
        closePlayMenu();
        entry.year = y;
        show();
      });
      menu.append(item);
    }
    wrapped.append(menu);
    const a = yearButton.getBoundingClientRect();
    const w = wrapped.getBoundingClientRect();
    menu.style.left = `${a.left - w.left}px`;
    menu.style.top = `${a.bottom - w.top + 4}px`;
    menu.style.maxHeight = `${Math.max(120, w.height - (a.bottom - w.top) - 16)}px`;
    menu.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  });
  yearRow.append(yearButton);
  // The sections across the top, the one being looked at big: it is the
  // page's title
  const tabs = document.createElement("div");
  tabs.className = "tj-tabs";
  const holder = document.createElement("div");
  holder.className = "tj-page";
  // Back and Next: the whole left and right side of the section
  const side = (way, label) => {
    const button = document.createElement("button");
    button.className = `tj-side ${way < 0 ? "back" : "next"}`;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = TJ_ARROW(way);
    return button;
  };
  const back = side(-1, "Back");
  const next = side(1, "Next");
  let step = { back: null, next: null };
  back.addEventListener("click", () => step.back?.());
  next.addEventListener("click", () => step.next?.());
  // (which way the next section comes in from: 1 from the right, -1 from the left, 0 just fades)
  let slide = 0;
  // The "Full experience": the sections' songs play on the zone, whose queue
  // is remembered at the start and put back when it ends (stopped, back at
  // the start page, or the page left)
  let sound = null;
  // (when the page itself was last clicked: tells a page opened from it from one opened in the menu)
  let clickedInside = -1e9;
  // (and the last click anywhere else, the menu or the top bar: a page opened by that one is not one of
  // this page's own)
  let clickedBeside = -1e9;
  const beside = (event) => {
    if (!holder.isConnected) return document.removeEventListener("click", beside, true);
    if (!stage.contains(event.target)) clickedBeside = performance.now();
  };
  document.addEventListener("click", beside, true);
  const soundRow = document.createElement("div");
  soundRow.className = "tj-sound";
  soundRow.hidden = true;
  const soundText = document.createElement("span");
  const soundStop = document.createElement("button");
  soundStop.className = "wrapped-button small";
  soundStop.textContent = "Stop the sound";
  soundRow.append(soundText, soundStop);
  const endSound = async () => {
    if (!sound) return;
    clearInterval(sound.watch);
    sound = null;
    soundRow.hidden = true;
    try {
      await invoke("wrapped_jams_end");
    } catch (err) {
      wrappedToast(String(err));
    }
  };
  soundStop.addEventListener("click", endSound);
  // (a Full experience under way is taken on as it is: begun here, or handed over by the page in Wrapped)
  const takeSound = (from) => {
    sound = {
      zoneId: from.zoneId,
      keys: from.keys,
      at: from.at,
      says: from.says,
      watch: setInterval(() => {
        // (Wrapped closed, Back from its first page: left like any other way)
        if (ticket === wrappedTicket && holder.isConnected && !wrapped.hidden) return;
        // Something opened from the page itself (an artist, an album, a
        // genre: a click inside it a moment ago, not one in the menu): the
        // music plays on while that page is up, and Back carries on here
        if (!wrapped.hidden && wrappedStack.at(-2) === entry && performance.now() - clickedInside < 6000 && clickedInside > clickedBeside) {
          const carried = { zoneId: sound.zoneId, keys: sound.keys, at: sound.at, says: sound.says };
          clearInterval(sound.watch);
          sound = null;
          entry.sound = carried;
          return tjSoundAway(entry);
        }
        // (the page left any other way: its queue goes back)
        endSound();
      }, 500),
    };
    soundText.textContent = from.says;
    soundRow.hidden = false;
  };
  const beginSound = async () => {
    if (!zone) return wrappedToast("Pick a zone first.");
    // Every section's songs go into the queue at once, in the sections'
    // order, and the sections then jump between them: adding songs as the
    // pages turn made a sound at every change
    const said = (step) => {
      const el = holder.querySelector(".tj-loading-step");
      if (el) el.textContent = step;
    };
    holder.replaceChildren(tjLoading(`Getting your ${entry.year} ready`, "Reading what you played..."));
    const data = await tjLoad(entry.year);
    const c = tjCount(data.plays);
    // (the Genres section's songs need Roon's genres: waited for a moment, left out when they take longer)
    said("Sorting it by genre...");
    await Promise.race([tjTagsReady(c.artists), new Promise((r) => setTimeout(r, 4000))]);
    said(`Lining up the songs${zone.name ? ` on ${zone.name}` : ""}...`);
    const keys = [];
    const sections = [];
    for (const [view] of TJ_TABS) {
      for (let part = 0; part < (TJ_PARTS[view] || 1); part++) {
        if (TJ_SOUND_SAME.has(`${view}:${part}`)) continue;
        const songs = (tjSongsFor(view, part, c, entry.year) || []).slice(0, TJ_SOUND_SONGS);
        if (!songs.length) continue;
        keys.push(`${view}:${part}`);
        sections.push(songs);
      }
    }
    if (!sections.length) throw "Nothing played far enough to count.";
    const has = await invoke("wrapped_jams_begin", { zoneId: zone.zoneId, sections });
    takeSound({
      zoneId: zone.zoneId,
      // (a section Roon has none of the songs of keeps the song before it)
      keys: keys.map((k, i) => (has[i] ? k : "")),
      // (the queue starts on the first section's song)
      at: 0,
      says: `Playing on ${zone.name || "your zone"}`,
    });
  };
  // (handed over with the music playing: it carries on in this window)
  if (entry.sound) {
    takeSound(entry.sound);
    delete entry.sound;
  }
  // (the window says where it is, for the page in Wrapped to carry on from)
  if (SOLO) {
    const say = setInterval(() => {
      if (ticket !== wrappedTicket) return clearInterval(say);
      localStorage.setItem(TJ_WINDOW_AT, JSON.stringify({ year: entry.year, view: entry.view, part: entry.part || 0, sound: sound && { zoneId: sound.zoneId, keys: sound.keys, at: sound.at, says: sound.says } }));
    }, 300);
  }
  const playFor = (view, at, c, year) => {
    if (!sound || !c) return;
    const index = sound.keys.indexOf(TJ_SOUND_SAME.has(`${view}:${at}`) ? `${view}:0` : `${view}:${at}`);
    if (index < 0 || index === sound.at) return;
    sound.at = index;
    invoke("wrapped_jams_go", { index }).catch((err) => wrappedToast(String(err)));
  };
  // The page Toast & Jams opens on: the year, and the two ways through it
  const startPage = () => {
    const box = document.createElement("div");
    box.className = "tj-start";
    const title = document.createElement("h2");
    title.textContent = "Your year in Roon";
    const choices = document.createElement("div");
    choices.className = "tj-choices";
    const choice = (name, words, warn, run, big) => {
      const button = document.createElement("button");
      button.className = `tj-choice${big ? " big" : ""}`;
      const b = document.createElement("strong");
      b.textContent = name;
      const w = document.createElement("span");
      w.textContent = words;
      if (big) {
        // (the bars of a song that is playing, as beside the playing song in a queue, only bigger)
        const bars = document.createElement("div");
        bars.className = "tj-eq";
        for (let i = 0; i < 7; i++) bars.append(document.createElement("i"));
        button.append(bars);
      }
      button.append(b, w);
      if (warn) {
        const small = document.createElement("small");
        small.textContent = warn;
        button.append(small);
      }
      button.addEventListener("click", async () => {
        try {
          await run();
        } catch (err) {
          wrappedToast(String(err));
          // (back to the choices, unless the page was left meanwhile)
          return ticket === wrappedTicket ? show() : undefined;
        }
        // (left while it was getting ready: the other page stays as it is; a Full experience begun ends by its watch)
        if (ticket !== wrappedTicket) return;
        go("overview", 0, 1);
      });
      return button;
    };
    if (tjSoundOn()) choices.append(choice("Full experience", `The year's songs play as you go${zone?.name ? `, on ${zone.name}` : ""}.`, "May interrupt your queue", beginSound, true));
    choices.append(
      choice("Look through", "Just the pages, no sound.", "", async () => {
        if (!tjYears.has(entry.year)) holder.replaceChildren(tjLoading(`Getting your ${entry.year} ready`, "Reading what you played..."));
      }),
    );
    box.append(title, yearRow, choices);
    return box;
  };
  const go = (toView, toPart, way) => {
    slide = way;
    entry.view = toView;
    entry.part = toPart;
    show();
  };
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  // One section leaves and the next comes in, a short way from the side it was asked from
  const turn = async (nodes, way, alive) => {
    if (calm.matches || !holder.childElementCount) {
      holder.replaceChildren(...nodes);
      wrappedBody.scrollTop = 0;
      return;
    }
    try {
      await holder.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateX(${-way * 36}px)` }], { duration: 130, easing: "ease-in" }).finished;
    } catch {
      // (cut short by the next one)
    }
    if (!alive()) return;
    holder.replaceChildren(...nodes);
    wrappedBody.scrollTop = 0;
    holder.animate([{ opacity: 0, transform: `translateX(${way * 36}px)` }, { opacity: 1, transform: "none" }], { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  };
  const show = async () => {
    yearName(entry.year, yearText);
    for (const tab of tabs.children) {
      tab.classList.toggle("selected", tab.dataset.view === entry.view);
      tab.textContent = tab.dataset.label;
    }
    entry.part ||= 0;
    const { view, year, part } = entry;
    const index = TJ_TABS.findIndex(([v]) => v === view);
    const alive = () => ticket === wrappedTicket && entry.view === view && entry.year === year && entry.part === part;
    const read = historyStatus.syncedAt ? `History read ${historyWhen(historyStatus.syncedAt)}` : "";
    wrappedHeading("Toast & Jams", view === "years" ? "Every year side by side, each December to November" : `${tjSpan(year)}${year === thisYear ? ", so far" : ""}. ${read}`);
    const starting = view === "start";
    // (on the opening page only the expand button is left of the top row)
    tabs.hidden = starting;
    restart.hidden = starting;
    top.classList.toggle("starting", starting);
    stage.classList.toggle("starting", starting);
    tjBackdrop(backdrop, view);
    if (starting) {
      // (also a queue still remembered from a visit the page lost track of, after a reload)
      if (sound) endSound();
      else invoke("wrapped_jams_end").catch(() => {});
      step = { back: null, next: null };
      const way = slide;
      slide = 0;
      await turn([startPage()], way, alive);
      return;
    }
    // (while a section is read, the sides lead to the sections beside it)
    step = { back: index > 0 ? () => go(TJ_TABS[index - 1][0], 99, -1) : () => go("start", 0, -1), next: index < TJ_TABS.length - 1 ? () => go(TJ_TABS[index + 1][0], 0, 1) : null };
    back.disabled = !step.back;
    next.disabled = !step.next;
    let parts;
    let counted = null;
    try {
      if (view === "years") {
        if (tjSumRun) {
          const note = wrappedNote(counting ? `Counting the years... ${counting}` : "Counting the years...");
          note.classList.add("tj-counting");
          holder.replaceChildren(note);
        }
        await yearsDone;
        if (!alive()) return;
        parts = tjAllYears(years, lfmYear);
      } else {
        // (a year not read yet takes a while: said clearly)
        if (!tjYears.has(year)) holder.replaceChildren(tjLoading(`Getting your ${year} ready`, "Reading what you played..."));
        const data = await tjLoad(year);
        if (!alive()) return;
        if (!data.plays.length) parts = [wrappedNote(`Nothing played in ${year}.`)];
        else {
          const c = (counted = tjCount(data.plays));
          // (Roon's genres for the year's artists: read in the background on any section, waited for on Genres)
          const tags = tjTagsReady(c.artists, (done, of, what) => {
            const note = holder.querySelector(".tj-counting");
            if (note && alive()) note.textContent = what ? "Reading Roon's genres..." : `Reading Roon's genres for your artists... ${done.toLocaleString()} of ${of.toLocaleString()}`;
          });
          if (view === "genres") {
            const note = wrappedNote("Reading Roon's genres for your artists...");
            note.classList.add("tj-counting");
            holder.replaceChildren(note);
            await tags;
            if (!alive()) return;
          }
          parts = view === "genres" ? tjGenres(c) : view === "overview" ? tjOverview(c, year) : view === "months" ? tjMonths(c, year) : view === "days" ? tjDays(c, year) : view === "eras" ? tjEras(c, year) : view === "playlist" ? tjPlaylist(c, year) : view === "card" ? tjCards(c, year, tags) : tjTopList(c, view, year);
        }
      }
    } catch (err) {
      parts = [wrappedNote(String(err), "wrapped-note error")];
    }
    if (!alive()) return;
    // A section in several parts (each a list of its own) shows one at a
    // time, and its tab says which: "Days 2"
    const pages = Array.isArray(parts[0]) ? parts : [parts];
    const at = Math.min(part, pages.length - 1);
    entry.part = at;
    if (pages.length > 1) tabs.children[index].textContent = `${TJ_TABS[index][1]} ${at + 1}`;
    // (back from a section's first part lands on the last part of the one before: a part number that is
    // too high is brought down to the last)
    if (at > 0) step.back = () => go(view, at - 1, -1);
    if (at < pages.length - 1) step.next = () => go(view, at + 1, 1);
    back.disabled = !step.back;
    next.disabled = !step.next;
    playFor(view, at, counted, year);
    const way = slide;
    slide = 0;
    await turn(pages[at], way, () => ticket === wrappedTicket && entry.view === view && entry.year === year && entry.part === at);
  };
  for (const [view, label] of TJ_TABS) {
    const tab = document.createElement("button");
    tab.className = "tj-tab";
    tab.dataset.view = view;
    tab.dataset.label = label;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      if (view === entry.view && !entry.part) return;
      const from = TJ_TABS.findIndex(([v]) => v === entry.view);
      const to = TJ_TABS.findIndex(([v]) => v === view);
      go(view, 0, Math.sign(to - from) || -1);
    });
    tabs.append(tab);
  }
  const top = document.createElement("div");
  top.className = "tj-top";
  top.append(tabs, soundRow);
  // Top left: back to the page it opens on (which ends a Full experience, as
  // going back to it step by step does). Not shown on that page itself
  const restart = document.createElement("button");
  restart.className = "tj-expand tj-restart";
  restart.title = "Start over";
  restart.setAttribute("aria-label", "Start over");
  restart.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';
  restart.addEventListener("click", () => go("start", 0, -1));
  top.append(restart);
  // Inside Wrapped, the page can move to a window of its own: it opens there
  // on the section being looked at, and the page here goes blank
  if (!SOLO) {
    const expand = document.createElement("button");
    expand.className = "tj-expand";
    expand.title = "Open in its own window";
    expand.setAttribute("aria-label", "Open in its own window");
    expand.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/></svg>';
    expand.addEventListener("click", async () => {
      expand.disabled = true;
      // (a Full experience goes with it: the music plays on, and the window takes it over)
      const carried = sound && { zoneId: sound.zoneId, keys: sound.keys, at: sound.at, says: sound.says };
      if (sound) {
        clearInterval(sound.watch);
        sound = null;
        soundRow.hidden = true;
      }
      localStorage.setItem(TJ_HANDOVER, JSON.stringify({ year: entry.year, view: entry.view, part: entry.part || 0, sound: carried || null, at: Date.now() }));
      try {
        await invoke("open_window", { window: "toastjams" });
      } catch (err) {
        localStorage.removeItem(TJ_HANDOVER);
        if (carried) takeSound(carried);
        expand.disabled = false;
        wrappedToast(String(err));
      }
    });
    top.append(expand);
  }
  const stage = document.createElement("div");
  stage.className = "tj-stage";
  const backdrop = document.createElement("div");
  backdrop.className = "tj-bg";
  backdrop.setAttribute("aria-hidden", "true");
  stage.append(back, holder, next);
  stage.addEventListener("click", () => (clickedInside = performance.now()), true);
  // (the backdrop lies behind the whole page, the top row too: see .tj-bg)
  wrappedBody.append(backdrop, top, stage);
  show();
};

function historyWhen(ms) {
  // (Floored, as Roon's own History page counts)
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: d > 300 ? "numeric" : undefined });
}

// Opens an album or artist page from a play or a top row: by the Core's
// ids, which outlive the session (the handles don't)
// Roon's photo (and handle) for cards that only have a name, one search
// at a time in the background; what it finds is kept on the row
const roonArtistCache = new Map(); // lower-cased name -> ArtistCard or null
let photoQueue = Promise.resolve();
function wrappedFillPhotos(rows, cards, ticket) {
  const tiles = [...cards.querySelectorAll(".wrapped-card")];
  rows.forEach((row, i) => {
    if (row.imageKey && row.performerId) return;
    const tile = tiles[i];
    photoQueue = photoQueue.then(async () => {
      if (ticket !== wrappedTicket || !tile.isConnected) return;
      const key = row.name.toLowerCase();
      let hit = roonArtistCache.get(key);
      if (hit === undefined) {
        try {
          const hits = await invoke("library_search", { query: row.name });
          hit = hits.artists.find((a) => a.name.toLowerCase() === key) || null;
        } catch {
          hit = null;
        }
        roonArtistCache.set(key, hit);
      }
      if (!hit) return;
      row.handle = hit.handle;
      if (hit.performerId) row.performerId = hit.performerId;
      if (hit.imageKey && !row.imageKey) {
        row.imageKey = hit.imageKey;
        const art = tile.querySelector(".wrapped-art");
        if (art) art.replaceWith(wrappedArt(hit.imageKey, 400, row.name, true));
      }
    });
  });
}

async function openFromHistory(kind, row) {
  // The Toast & Jams window has no pages of its own for these: they open in
  // Roon: Wrapped, when the Wrapper is switched on
  if (SOLO) {
    const on = (await invokeRaw("get_settings").catch(() => null))?.wrapperEnabled;
    if (!on) return wrappedToast("Artists and albums open in Roon: Wrapped, which is switched off.");
    await invokeRaw("open_window", { window: "wrapper" }).catch(() => {});
    return window.__TAURI__.event.emit("tj-open", { kind, row });
  }
  if (kind === "artist" && row.handle) return openWrappedPage({ page: "artist", handle: row.handle });
  if (kind === "artist" && row.performerId) return openWrappedPage({ page: "artist", performerId: row.performerId });
  if (row.albumId) return openWrappedPage({ page: kind, albumId: row.albumId });
  // Nothing of Roon's for it yet (a Discover pick): Roon's search finds it
  if (kind === "artist" && row.name) {
    wrappedToast(`Looking up ${row.name} in Roon...`);
    try {
      const hits = await invoke("library_search", { query: row.name });
      const hit = hits.artists.find((a) => a.name.toLowerCase() === row.name.toLowerCase()) || hits.artists[0];
      if (hit) return openWrappedPage({ page: "artist", handle: hit.handle });
    } catch (err) {
      console.warn("discover lookup", err);
    }
    return openWrappedPage({ page: "search", query: row.name });
  }
  wrappedToast("Roon didn't keep an id for that one.");
}

// Recent plays laid out like Roon's History and the Tracks page: columns
// art, track, artist, album, heart, how much was heard, when; the headings
// only name the columns, except Played: a click turns the list round
// (newest first or oldest first), its arrow in the accent color
function historyRows(plays, order = {}) {
  const rows = document.createElement("div");
  rows.className = "wrapped-tracks wrapped-history-plays";
  if (!plays.length) {
    rows.append(wrappedNote("Roon has no plays logged yet."));
    return rows;
  }
  const header = document.createElement("div");
  header.className = "wrapped-track wrapped-library-track wrapped-track-header wrapped-history-track";
  const spacer = (el) => {
    el.classList.add("wrapped-header-spacer");
    el.setAttribute("aria-hidden", "true");
    el.tabIndex = -1;
    return el;
  };
  header.append(spacer(wrappedArt(null, 80, "")));
  for (const [label, className] of [
    ["Track", "wrapped-track-title"],
    ["Artist", "wrapped-track-by"],
    ["Album", "wrapped-track-on"],
    [null, "heart"],
    ["Heard", "wrapped-history-heard"],
    ["Played", "wrapped-history-played"],
  ]) {
    if (!label) {
      header.append(spacer(document.createElement("span")));
      header.lastChild.className = "wrapped-history-heart-gap wrapped-header-spacer";
      continue;
    }
    if (className === "wrapped-history-played" && order.flip) {
      const cell = document.createElement("button");
      cell.className = `${className} wrapped-col-head wrapped-col-sort`;
      cell.title = order.oldest ? "Oldest first: click for the newest first" : "Newest first: click for the oldest first";
      const text = document.createElement("span");
      text.textContent = label;
      const dir = document.createElement("span");
      dir.className = "wrapped-col-dir";
      dir.textContent = order.oldest ? "\u25B4" : "\u25BE";
      cell.append(text, dir);
      cell.addEventListener("click", order.flip);
      header.append(cell);
      continue;
    }
    const cell = document.createElement("span");
    cell.className = `${className} wrapped-col-head`;
    cell.textContent = label;
    header.append(cell);
  }
  rows.append(header);
  for (const play of plays) {
    const row = document.createElement("div");
    row.className = "wrapped-track wrapped-library-track wrapped-history-track";
    row.append(wrappedArt(play.imageKey, 80, play.album || play.title));
    // The title: the song's menu when it's in the library, else its album
    const title = document.createElement("span");
    title.className = "wrapped-track-title link";
    title.textContent = play.title;
    title.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (play.libraryTrackId == null) return openFromHistory("album", play);
      let handle;
      try {
        handle = await invoke("library_track_handle", { trackId: play.libraryTrackId });
      } catch (err) {
        return wrappedToast(String(err));
      }
      wrappedPlayMenu(title, {
        what: "song",
        handle,
        seed: { kind: "song", handle, title: play.title, artist: (play.artist || "").split(/ \/ |, /)[0], album: play.album || "", imageKey: play.imageKey },
        radio: { tracks: [handle] },
      });
    });
    const artist = document.createElement("span");
    artist.className = `wrapped-track-by${play.performerId != null ? " link" : ""}`;
    artist.textContent = play.artist;
    if (play.performerId != null) artist.addEventListener("click", () => openWrappedPage({ page: "artist", performerId: play.performerId, name: play.artist }));
    const album = document.createElement("span");
    album.className = `wrapped-track-on${play.albumId != null ? " link" : ""}`;
    album.textContent = play.album;
    if (play.albumId != null) album.addEventListener("click", () => openFromHistory("album", play));
    // The song's heart, when it's in the library (a gap otherwise)
    let heart;
    if (play.inLibrary && play.libraryTrackId != null) {
      heart = wrappedHeart({ inLibrary: true, favorite: play.favorite }, async (favorite) => {
        const handle = await invoke("library_track_handle", { trackId: play.libraryTrackId });
        const next = await invoke("library_track_heart", { handle, favorite });
        play.favorite = next.favorite;
        invoke("wrapped_library_favorite", { trackId: play.libraryTrackId, favorite: next.favorite }).catch(() => {});
        return { inLibrary: true, favorite: next.favorite };
      });
    } else {
      heart = document.createElement("span");
      heart.className = "wrapped-history-heart-gap";
    }
    // How much was heard, like Roon's "15% / 5:43" (100% for the whole song)
    const heard = document.createElement("span");
    heard.className = "wrapped-history-heard";
    const pct = play.secondsPlayed != null && play.lengthSeconds ? Math.min(100, Math.round((play.secondsPlayed / play.lengthSeconds) * 100)) : null;
    const length = play.lengthSeconds ? formatTime(play.lengthSeconds) : "";
    heard.textContent = pct != null ? `${pct >= 99 ? 100 : pct}%${length ? ` / ${length}` : ""}` : length;
    if (pct != null && pct < 99) heard.title = `Stopped or skipped after ${pct}% of the song`;
    const when = document.createElement("span");
    when.className = "wrapped-history-played";
    when.textContent = historyWhen(play.playedAt);
    when.title = new Date(play.playedAt).toLocaleString();
    row.append(title, artist, album, heart, heard, when);
    wholeRowOpens(row, title);
    rows.append(row);
  }
  return rows;
}

function historyTop(rows, what) {
  if (!rows.length) return wrappedNote("Nothing played far enough to count in that time.");
  const items = rows.map((row) => {
    const times = `${row.plays} play${row.plays === 1 ? "" : "s"}`;
    if (what === "artists") return { row, title: row.name, sub: times, imageKey: row.imageKey, round: true };
    return { row, title: row.name, sub: `${row.artist} · ${times}`, imageKey: row.imageKey };
  });
  return wrappedGrid(items, (item) => openFromHistory(what === "artists" ? "artist" : "album", item.row));
}

// A settings card's i (its words on hover)
const INFO_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>';

// Start here's X: closed once, it stays closed
const START_CLOSED_KEY = "wrapped-start-closed";

// Wrapped's own settings: the Last.fm key, how "Similar by" starts out,
// and the state of Wrapped's records (history copy, tag cache)
const SIMILAR_BY = [
  ["roon", "Roon"],
  ["genre", "Genre"],
  ["style", "Style"],
  ["blend", "Genre + Style"],
  ["scene", "Scene"],
  ["era", "Era"],
];
// Where the tag rows look: in the library, or only outside it
const SIMILAR_SCOPES = [
  ["library", "Library"],
  ["discover", "Discover"],
];

// ----- Page size (Wrapped's Settings): the pages scaled, not the top bar,
// side menu or player (they stay lined up with Roon). A fixed percent, or
// "auto": the page's width over PAGE_AUTO_WIDTH, never under PAGE_AUTO_MIN
// (narrower than that, the page reflows as before) nor over PAGE_AUTO_MAX.
// CSS zoom on the scrolling body, so the page column's widths grow too -----
const PAGE_SIZES = ["auto", "90", "100", "110", "125", "150"];
const PAGE_AUTO_WIDTH = 1100;
const PAGE_AUTO_MIN = 0.9;
const PAGE_AUTO_MAX = 1.6;
let pageSizeWatch = null;
function pageZoomFor(width) {
  return Math.round(Math.min(PAGE_AUTO_MAX, Math.max(PAGE_AUTO_MIN, width / PAGE_AUTO_WIDTH)) * 100) / 100;
}
function setPageZoom(zoom) {
  const now = Number(wrappedBody.style.zoom) || 1;
  if (Math.abs(now - zoom) < 0.005) return;
  wrappedBody.style.zoom = zoom === 1 ? "" : String(zoom);
}
function applyPageSize() {
  const size = PAGE_SIZES.includes(wrappedSettings?.pageSize) ? wrappedSettings.pageSize : "100";
  if (size === "auto") {
    // (the body's width on screen doesn't change with its zoom, so this
    // never feeds itself)
    if (!pageSizeWatch) {
      pageSizeWatch = new ResizeObserver(() => {
        const width = wrappedBody.getBoundingClientRect().width;
        if (width > 0) setPageZoom(pageZoomFor(width));
      });
      pageSizeWatch.observe(wrappedBody);
    }
    const width = wrappedBody.getBoundingClientRect().width;
    if (width > 0) setPageZoom(pageZoomFor(width));
    return;
  }
  pageSizeWatch?.disconnect();
  pageSizeWatch = null;
  setPageZoom(Number(size) / 100);
}

WRAPPED_PAGES.settings = async function () {
  wrappedHeading("Settings", "Wrapped's own settings");
  const ticket = ++wrappedTicket;
  let tagCount = 0;
  try {
    [wrappedSettings, historyStatus, tagCount] = await Promise.all([
      invoke("wrapped_settings_get"),
      invoke("wrapped_history_status").catch(() => null),
      invoke("wrapped_tags_count").catch(() => 0),
      fetchSoundState(),
    ]);
  } catch (err) {
    if (ticket === wrappedTicket) wrappedFailed(err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  // Ollama chosen for tier 2: the page draws with what's known and asks
  // where the setup stands on the side, drawing again if that changed
  if (wrappedSettings?.discovery !== false && wrappedSettings?.llmProvider === "ollama") {
    if (!ollamaFetching && (!ollamaState || Date.now() - ollamaStateAt > 3000)) {
      fetchOllamaState().then((changed) => {
        if (changed) redrawSettingsInPlace();
      });
    }
  }
  wrappedBody.replaceChildren();
  // Pages, one showing at a time, picked from a list on the left (it
  // stays put while the page scrolls). The list opens with the profile (a
  // taller entry), then the pages that follow the profile (Your Music,
  // Wrapped Discovery with its keys and picking tiers), then General, and
  // at its end the way to Toasted's own settings (`pageOf`: each page's
  // column, for the cards below)
  const columns = document.createElement("div");
  columns.className = "wrapped-settings-pages";
  const pageNav = document.createElement("nav");
  pageNav.className = "settings-nav";
  const navLink = (label, icon) => {
    const link = document.createElement("button");
    link.className = "settings-nav-link";
    link.innerHTML = WRAPPED_ICONS[icon] ?? "";
    const name = document.createElement("span");
    name.textContent = label;
    link.append(name);
    link.title = label;
    pageNav.append(link);
    return link;
  };
  // The profile, at the very top of the list, as a split button: its
  // picture and name (painted by paintSettingsProfile, and again whenever
  // it changes) pick another profile when the account has more than one;
  // the wrench beside them opens the Profile page, with what's set per
  // profile
  const profileEntry = document.createElement("div");
  profileEntry.className = "settings-nav-profile";
  const profilePick = document.createElement("button");
  profilePick.className = "settings-profile-pick";
  const profilePic = document.createElement("span");
  profilePic.className = "settings-profile-pic";
  const profileText = document.createElement("div");
  profileText.className = "settings-profile-text";
  const profileName = document.createElement("div");
  profileName.className = "settings-profile-name";
  const profileNote = document.createElement("div");
  profileNote.className = "settings-profile-note";
  profileText.append(profileName, profileNote);
  profilePick.append(profilePic, profileText);
  profilePick.addEventListener("click", () => toggleProfileMenu(profilePick));
  const profileWrench = document.createElement("button");
  profileWrench.className = `settings-profile-wrench${wrappedSettingsPage === "profile" ? " current" : ""}`;
  profileWrench.dataset.page = "profile";
  profileWrench.innerHTML = WRENCH_ICON;
  profileWrench.title = "This profile's settings";
  profileWrench.setAttribute("aria-label", "This profile's settings");
  profileWrench.addEventListener("click", () => {
    showWrappedSettingsPage("profile");
    wrappedBody.scrollTop = 0;
  });
  profileEntry.append(profilePick, profileWrench);
  pageNav.append(profileEntry);
  const pageOf = {};
  const pageHolder = document.createElement("div");
  pageHolder.className = "settings-pages-holder";
  let followed = true;
  for (const [name, label, icon, follows] of WRAPPED_SETTINGS_PAGES) {
    // (a line between the pages that follow the profile and the rest)
    if (followed && !follows) {
      const sep = document.createElement("span");
      sep.className = "settings-nav-sep";
      pageNav.append(sep);
    }
    followed = follows;
    if (icon) {
      const link = navLink(label, icon);
      link.dataset.page = name;
      link.classList.toggle("current", name === wrappedSettingsPage);
      link.addEventListener("click", () => {
        showWrappedSettingsPage(name);
        wrappedBody.scrollTop = 0;
      });
    }
    const column = document.createElement("div");
    column.className = "wrapped-settings-column settings-page";
    column.dataset.page = name;
    column.hidden = name !== wrappedSettingsPage;
    pageOf[name] = column;
    pageHolder.append(column);
  }
  const navSep = document.createElement("span");
  navSep.className = "settings-nav-sep";
  pageNav.append(navSep);
  navLink("Toasted's Settings", "settings").addEventListener("click", () => send("open_window", { window: "settings" }));
  columns.append(pageNav, pageHolder);
  wrappedBody.append(columns);
  paintSettingsProfile();
  const left = pageOf.general;
  // Each tier and whether it's working, for General's line of them
  const tierStates = [];
  // The General settings the page shows and changes: the ones in use (a
  // Custom profile's own, or the shared ones), or after "Edit Default" the
  // shared ones behind a Custom profile's
  const sharedMode = () => settingsEditShared && !!wrappedSettings?.sharedGeneral;
  const gen = () => (sharedMode() ? { ...wrappedSettings, ...wrappedSettings.sharedGeneral } : wrappedSettings);
  if (!wrappedSettings?.sharedGeneral) settingsEditShared = false;
  const save = async (changes) => {
    try {
      wrappedSettings = await invoke("wrapped_settings_update", { changes, shared: sharedMode() });
      wrappedToast("Saved");
    } catch (err) {
      wrappedToast(String(err));
    }
  };
  const field = (label, text, where = left) => {
    const block = document.createElement("div");
    block.className = "wrapped-setting";
    const h = document.createElement("div");
    h.className = "wrapped-setting-label";
    h.textContent = label;
    const p = document.createElement("div");
    p.className = "wrapped-setting-text";
    if (typeof text === "string") p.textContent = text;
    else p.append(...text);
    block.append(h, p);
    where.append(block);
    return block;
  };
  // A link that opens in the browser, not in this window
  const link = (href, label) => {
    const a = document.createElement("a");
    a.href = href;
    a.className = "wrapped-link-text";
    a.textContent = label;
    a.addEventListener("click", (event) => {
      event.preventDefault();
      invoke("plugin:opener|open_url", { url: href });
    });
    return a;
  };


  // Wrapped Discovery on or off: the weekly lists, the thumbs and the
  // zone watching behind them (the menu, pages and radio stay either way)
  const discovery = field(
    "Wrapped Discovery",
    "Discover Weekly and Library Rediscover, rating their songs, and \"Suggested because\" in the player. Off, none of it shows or runs; your ratings and the lists in Roon are kept.",
    pageOf.discovery,
  );
  const onOff = document.createElement("div");
  onOff.className = "wrapped-tabs small";
  const discoveryOn = wrappedSettings.discovery !== false;
  // (On glows while at least one tier is working)
  let discoveryOnPill = null;
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${discoveryOn === value ? " selected" : ""}`;
    pill.textContent = label;
    if (value) discoveryOnPill = pill;
    pill.addEventListener("click", async () => {
      if (discoveryOn === value) return;
      await save({ discovery: value });
      loadDiscoverRatings();
      redrawSettingsInPlace();
    });
    onOff.append(pill);
  }
  // Live albums, small on the same row (it's for everything Wrapped picks:
  // Home's rows, Discover's lists, Deep Dive and the radio; off by default)
  const liveBox = document.createElement("div");
  liveBox.className = "settings-live";
  const liveLabel = document.createElement("span");
  liveLabel.textContent = "Live albums";
  const livePills = document.createElement("div");
  livePills.className = "wrapped-tabs small";
  const liveOn = wrappedSettings.liveAlbums === true;
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${liveOn === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (liveOn === value) return;
      await save({ liveAlbums: value });
      redrawSettingsInPlace();
    });
    livePills.append(pill);
  }
  liveBox.append(liveLabel, livePills);
  hoverTip(liveBox, "Live albums and songs in what Wrapped picks for you: Home's new albums and suggestions, Discover's lists, Deep Dive and the radio. Off leaves them all out.");
  const discoveryRow = document.createElement("div");
  discoveryRow.className = "settings-discovery-row";
  discoveryRow.append(onOff, liveBox);
  discovery.append(discoveryRow);

  // A Last.fm key of the user's own: optional since Toasted has access of its own (lastfm.rs), and only
  // of use with a Last.fm Pro account. It sits in the Advanced card on General, behind "Use my own key".
  const lastfmRow = document.createElement("div");
  lastfmRow.className = "wrapped-setting-row";
  const input = document.createElement("input");
  input.className = "wrapped-search";
  input.type = "password";
  input.placeholder = "32 characters";
  input.value = wrappedSettings.lastfmKey || "";
  input.autocomplete = "off";
  const show = document.createElement("button");
  show.className = "wrapped-button";
  show.textContent = "Show";
  show.addEventListener("click", () => {
    input.type = input.type === "password" ? "text" : "password";
    show.textContent = input.type === "password" ? "Show" : "Hide";
  });
  const saveKey = document.createElement("button");
  saveKey.className = "wrapped-button";
  saveKey.textContent = "Save";
  saveKey.addEventListener("click", async () => {
    await save({ lastfmKey: input.value.trim() });
    // (a key Last.fm turned away is tried anew once it's saved again)
    await invoke("lastfm_key_state", { clear: true }).catch(() => null);
    redrawSettingsInPlace();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveKey.click();
  });
  lastfmRow.append(input, show, saveKey);
  // A key of the user's that Last.fm turns away falls back to Toasted's own access: this line under it
  // says so (lastfm.rs)
  const lastfmRefused = wrappedNote("", "wrapped-note small wrapped-key-refused");
  lastfmRefused.hidden = true;
  invoke("lastfm_key_state", {})
    .then((st) => {
      if (!st?.refused) return;
      const said = st.message ? ` ("${st.message}")` : "";
      lastfmRefused.textContent =
        st.using === "shared"
          ? `Last.fm doesn't accept this key${said}. Toasted has had its own Last.fm key since November 30, 2026 and is using that instead, so you no longer need a key of your own. Nothing for you to do. A key of your own only works with a Last.fm Pro account.`
          : `Last.fm doesn't accept this key${said}. A key of your own only works with a Last.fm Pro account.`;
      lastfmRefused.hidden = false;
    })
    .catch(() => {});

  // A tier's setup, folding open and shut under a button: open while the
  // tier isn't working yet, folded once it is; kept as it was while the
  // page redraws
  // (`ready` null: not known yet, shut for now and decided when it is)
  const setupFold = (name, ready, ...content) => {
    if (settingsFolds[name] === undefined && ready !== null) settingsFolds[name] = !ready;
    const toggle = document.createElement("button");
    toggle.className = "wrapped-button small llm-setup-toggle";
    const fold = document.createElement("div");
    fold.className = `llm-fold${settingsFolds[name] ? " open" : ""}`;
    const inner = document.createElement("div");
    inner.className = "llm-fold-inner";
    inner.append(...content);
    fold.append(inner);
    const label = () => {
      toggle.textContent = settingsFolds[name] ? "Hide setup" : ready ? "Change setup" : "Set up";
      toggle.setAttribute("aria-expanded", settingsFolds[name] ? "true" : "false");
    };
    label();
    toggle.addEventListener("click", () => {
      settingsFolds[name] = !settingsFolds[name];
      fold.classList.toggle("open", settingsFolds[name]);
      label();
    });
    return [toggle, fold];
  };

  // How the Discover lists pick: three tiers, each adding to the one below
  if (discoveryOn) {
    // (right under Discovery's Off / On, no heading of their own)
    const tiers = document.createElement("div");
    tiers.className = "wrapped-setting tiers-close";
    pageOf.discovery.append(tiers);
    const tierCards = document.createElement("div");
    tierCards.className = "picking-tiers";
    // Each tier is a section; the ones switched on, from tier 1 down, share
    // one card (a line between them), the rest stand on their own
    const sections = [];
    const tier = (level, title, text, state, stateClass) => {
      const card = document.createElement("div");
      card.className = `picking-tier-section ${stateClass}`;
      sections.push({ el: card, on: stateClass === "on" });
      tierStates.push({ level, title, state, on: stateClass === "on" });
      const head = document.createElement("div");
      head.className = "picking-tier-head";
      const name = document.createElement("span");
      name.className = "picking-tier-name";
      name.textContent = `Tier ${level}: ${title}`;
      const badge = document.createElement("span");
      badge.className = "picking-tier-state";
      badge.textContent = state;
      head.append(name, badge);
      card.append(head, wrappedNote(text, "wrapped-note small"));
      return card;
    };
    // (Toasted has its own Last.fm access, so tier 1 works without any setup; off only when Last.fm is
    // switched off under General, Advanced)
    const fmOn = lastfmOn();
    const tagsCard = tier(
      1,
      "Tags",
      fmOn
        ? "Artists your favorites' listeners also play, kept to the ones whose Last.fm genre tags sound like the artist they came from. Nothing to set up."
        : "Artists your favorites' listeners also play, kept to the ones whose Last.fm genre tags sound like the artist they came from. Last.fm is switched off (General, Advanced), so this tier rests.",
      fmOn ? "Activated" : "Last.fm is off",
      fmOn ? "on" : "setup",
    );
    const scanRow = document.createElement("div");
    scanRow.className = "wrapped-setting-row tier-actions";
    const scan = document.createElement("button");
    scan.className = "wrapped-button small";
    scan.textContent = "Scan all";
    scan.title = "Read your new plays from Roon, read your library's artists again, then tag them (the tagging carries on in the background)";
    const scanText = document.createElement("span");
    scanText.className = "llm-test-out";
    const describe = async () => {
      const [h, l, t] = await Promise.all([
        invoke("wrapped_history_status").catch(() => null),
        invoke("wrapped_library_status").catch(() => null),
        invoke("wrapped_tags_status").catch(() => null),
      ]);
      const n = (x) => (x ?? 0).toLocaleString();
      return [h ? `${n(h.plays)} plays` : null, l ? `${n(l.artists)} library artists` : null, t ? `${n(t.tagged)} of ${n(t.artists)} tagged${t.filling ? " (tagging...)" : ""}` : null]
        .filter(Boolean)
        .join(" · ");
    };
    describe().then((text) => {
      if (!scan.disabled) scanText.textContent = text;
    });
    scan.addEventListener("click", async () => {
      scan.disabled = true;
      try {
        scanText.textContent = "Reading your new plays from Roon...";
        await wrappedScanStep("wrapped-history", () => invoke("wrapped_history_sync", { full: false }), (p) => {
          if (p.error) throw new Error(p.error);
          if (!p.done) scanText.textContent = `Reading your new plays from Roon... ${(p.loaded ?? 0).toLocaleString()}`;
          return p.done;
        });
        scanText.textContent = "Reading your library's artists...";
        await wrappedScanStep("wrapped-library", () => invoke("wrapped_library_sync"), (p) => {
          if (p.error) throw new Error(p.error);
          if (!p.done) scanText.textContent = `Reading your library's artists... ${(p.read ?? 0).toLocaleString()} of ${(p.total ?? 0).toLocaleString()}`;
          return p.done;
        });
        await invoke("wrapped_tags_fill", { stop: false });
        scanText.textContent = await describe();
        wrappedToast("Scanned. Tagging carries on in the background (Wrapped's Settings shows how far it got).");
      } catch (err) {
        scanText.textContent = String(err?.message || err);
      }
      scan.disabled = false;
    });
    scanRow.append(scan, scanText);
    tagsCard.append(scanRow);
    // Ollama on this PC, in three steps (install, a model, a test), each
    // ticked off once it's done; ollama.rs does the work and reports back
    const ollamaSteps = () => {
      const st = ollamaState || {};
      const busy = ollamaRunning();
      const box = document.createElement("div");
      box.className = "ollama-steps";
      const step = (n, title, done, now, state) => {
        const el = document.createElement("div");
        el.className = `ollama-step ${done ? "done" : now ? "now" : "later"}`;
        const head = document.createElement("div");
        head.className = "ollama-step-head";
        const mark = document.createElement("span");
        mark.className = "ollama-step-mark";
        mark.textContent = done ? "\u2713" : String(n);
        const name = document.createElement("span");
        name.className = "ollama-step-title";
        name.textContent = title;
        head.append(mark, name);
        if (state) {
          const s = document.createElement("span");
          s.className = "ollama-step-state";
          s.textContent = state;
          head.append(s);
        }
        const body = document.createElement("div");
        body.className = "ollama-step-body";
        el.append(head, body);
        box.append(el);
        return body;
      };
      const button = (label, onClick, go = false) => {
        const b = document.createElement("button");
        b.className = `wrapped-button small${go ? " ollama-go" : ""}`;
        b.textContent = label;
        b.disabled = busy;
        b.addEventListener("click", onClick);
        return b;
      };
      const row = (...items) => {
        const r = document.createElement("div");
        r.className = "wrapped-setting-row ollama-row";
        r.append(...items);
        return r;
      };
      const note = (text) => wrappedNote(text, "wrapped-note small");
      // The running job's bar, with Stop while it downloads
      const progress = (job) => {
        const view = document.createElement("div");
        view.className = "ollama-progress";
        const track = document.createElement("div");
        track.className = "ollama-bar";
        const fill = document.createElement("div");
        fill.className = "ollama-bar-fill";
        track.append(fill);
        const label = document.createElement("span");
        label.className = "ollama-progress-label";
        const stop = document.createElement("button");
        stop.className = "wrapped-button small";
        stop.textContent = "Stop";
        stop.addEventListener("click", () => invoke("ollama_cancel"));
        view.append(track, row(label, stop));
        ollamaProgressViews[job] = { box: view, fill, label, stop };
        return view;
      };
      // How the step's last job ended, when it didn't work out
      const ended = (job) => {
        if (!ollamaJob || ollamaJob.job !== job || !["error", "stopped"].includes(ollamaJob.stage)) return null;
        return wrappedNote(ollamaJob.label, `wrapped-note small${ollamaJob.stage === "error" ? " ollama-error" : ""}`);
      };

      // 1. Ollama installed (Wrapped starts it when needed), or answering
      const up = !!st.running;
      // (Wrapped runs Ollama unless "Leave Ollama to me" is ticked)
      const auto = !wrappedSettings.ollamaManual && st.local !== false;
      const there = up || (auto && !!st.installed);
      // (not known yet: the first answer, or Windows' details, on the way)
      const unsure = !ollamaState || (!up && st.checking && !st.installed);
      const one = step(
        1,
        "Install Ollama",
        there,
        !there,
        up
          ? `Ollama ${st.version || ""} is running${st.local === false ? ` at ${st.url}` : ""}`
          : unsure
            ? "Checking..."
            : there
              ? "Installed. Wrapped starts it when needed"
              : st.installed
                ? "Installed, not running"
                : "",
      );
      if (!there && !unsure) {
        if (st.local === false) {
          one.append(note(`Nothing answers at ${st.url}. Check that Ollama is running on that computer and lets other computers in (OLLAMA_HOST set to 0.0.0.0 there).`));
        } else if (st.installed) {
          one.append(note("Ollama is on this PC but isn't running."));
          const start = button(
            "Start Ollama",
            async () => {
              start.disabled = true;
              start.textContent = "Starting...";
              try {
                await invoke("ollama_start");
                ollamaJob = null;
              } catch (err) {
                ollamaJob = { job: "install", stage: "error", label: String(err) };
              }
              refreshOllama();
            },
            true,
          );
          one.append(row(start));
        } else {
          one.append(note("Ollama runs the model on this PC: nothing leaves it, and there's no key or account. Pick the drive for Ollama and its models (each model is 5 to 20 GB):"));
          const drives = st.drives || [];
          if (!drives.some((d) => d.letter === ollamaDrive)) {
            ollamaDrive = drives.reduce((best, d) => (!best || d.freeGb > best.freeGb ? d : best), null)?.letter || null;
          }
          if (drives.length) {
            const pills = document.createElement("div");
            pills.className = "wrapped-tabs small ollama-pills";
            for (const d of drives) {
              const pill = document.createElement("button");
              pill.className = `wrapped-tab${d.letter === ollamaDrive ? " selected" : ""}`;
              pill.textContent = `${d.letter} ${ollamaGb(d.freeGb)} free`;
              if (d.label) pill.title = d.label;
              pill.disabled = busy;
              pill.addEventListener("click", () => {
                ollamaDrive = d.letter;
                redrawSettingsInPlace();
              });
              pills.append(pill);
            }
            one.append(pills);
          }
          if (ollamaDrive) {
            one.append(
              note(
                st.modelsDir
                  ? `Ollama goes in ${ollamaDrive}\\Ollama\\app. Models go where you've set them already (${st.modelsDir}).`
                  : `Ollama goes in ${ollamaDrive}\\Ollama\\app, its models in ${ollamaDrive}\\Ollama\\models.`,
              ),
            );
          }
          const install = button(
            "Download and install",
            () => {
              ollamaJob = { job: "install", stage: "download", label: "Downloading Ollama", done: 0, total: 0 };
              redrawSettingsInPlace();
              invoke("ollama_install", { drive: ollamaDrive }).catch(ollamaNotStarted);
            },
            true,
          );
          install.disabled = busy || !ollamaDrive;
          one.append(row(install));
          one.append(
            note(
              auto
                ? "Ollama's installer shows a small window of its own while it works. Then Wrapped closes Ollama again and starts it whenever it's needed, so there's nothing else to do."
                : "Ollama's installer shows a small window of its own while it works. When it's done, Ollama opens its own window asking you to create an account: none is needed, so choose \"No thanks, I'll use Ollama locally\" and close that window.",
            ),
          );
        }
      }
      if (!there && busy && ollamaJob.job === "install") one.append(progress("install"));
      const oneEnded = ended("install");
      if (oneEnded && !there) one.append(oneEnded);

      // 2. A model Ollama has, tier 2's choice (read from Ollama's folder
      // while it's closed)
      const ready = there && !!st.modelReady;
      const two = step(2, "Get a model", ready, there && !ready, ready ? st.model : "");
      if (there) {
        const have = st.models || [];
        if (have.length) {
          const menu = document.createElement("select");
          menu.className = "ollama-select";
          if (!ready) menu.append(new Option("Choose one...", ""));
          for (const m of have) {
            const same = m.name === st.model || m.name === `${st.model}:latest`;
            menu.append(new Option(`${m.name} (${ollamaGb(m.gb)})`, m.name, false, same));
          }
          menu.disabled = busy;
          menu.addEventListener("change", async () => {
            if (!menu.value) return;
            await save({ llmModel: menu.value });
            ollamaTest = null;
            refreshOllama();
          });
          two.append(row(labeled(ready ? "Using" : "Or use one Ollama has", menu)));
        }
        if ((!ready || ollamaMore) && st.checking) {
          two.append(note("Checking your graphics card..."));
        } else if (!ready || ollamaMore) {
          const sizes = st.sizes || [];
          if (!sizes.some((z) => z.name === ollamaPick)) ollamaPick = st.suggested || sizes[0]?.name;
          const gpu = st.gpu;
          two.append(
            note(
              st.local === false
                ? "Ollama is on another computer: pick a size that fits its graphics card's memory."
                : gpu && gpu.gb >= 7
                  ? `Your ${gpu.name} has ${ollamaGb(gpu.gb)} of memory, so ${st.suggested} is the one to get.`
                  : "No graphics card with enough memory was found, so the model will run on the processor and a build can take a long while. The smallest is suggested.",
            ),
          );
          const pills = document.createElement("div");
          pills.className = "wrapped-tabs small ollama-pills";
          for (const z of sizes) {
            const pill = document.createElement("button");
            pill.className = `wrapped-tab${z.name === ollamaPick ? " selected" : ""}`;
            pill.textContent = `${z.name} \u00b7 ${ollamaGb(z.downloadGb)}${z.name === st.suggested ? " (suggested)" : ""}`;
            if (st.local !== false) pill.title = z.fits ? "Fits your graphics card" : "More than your graphics card holds: it would run slowly";
            pill.disabled = busy;
            pill.addEventListener("click", () => {
              ollamaPick = z.name;
              redrawSettingsInPlace();
            });
            pills.append(pill);
          }
          two.append(pills);
          const get = button(
            `Download ${ollamaPick}`,
            () => {
              ollamaJob = { job: "pull", stage: "pull", label: `Downloading ${ollamaPick}`, done: 0, total: 0 };
              ollamaTest = null;
              ollamaMore = false;
              redrawSettingsInPlace();
              invoke("ollama_pull", { model: ollamaPick }).catch(ollamaNotStarted);
            },
            true,
          );
          get.disabled = busy || !ollamaPick;
          two.append(row(get));
        } else {
          const more = button("Download another size", () => {
            ollamaMore = true;
            redrawSettingsInPlace();
          });
          two.append(row(more));
        }
        if (busy && ollamaJob.job === "pull") two.append(progress("pull"));
        const twoEnded = ended("pull");
        if (twoEnded) two.append(twoEnded);
      }

      // 3. A test: the model answers
      const tried = ollamaTest && ollamaTest.model === st.model ? ollamaTest : null;
      const three = step(3, "Test", !!tried?.ok, ready && !tried?.ok, "");
      if (ready) {
        const out = document.createElement("span");
        out.className = "llm-test-out";
        const go = button(tried?.ok ? "Test again" : "Test", () => runOllamaTest(st.model), !tried?.ok);
        if (tried?.running) {
          go.disabled = true;
          out.textContent = up
            ? "Asking (the first answer loads the model into the graphics card, which can take a moment)..."
            : "Starting Ollama and asking (the first answer loads the model into the graphics card, which can take a moment)...";
        } else if (tried) {
          out.textContent = tried.text;
          if (!tried.ok) out.classList.add("ollama-error");
        }
        const r = row(go, out);
        r.classList.add("llm-test");
        three.append(r);
      }
      // (a job's bar starts from what's known so far)
      queueMicrotask(paintOllamaProgress);
      return box;
    };
    // Ollama on another computer (a server at home): its address
    // Who runs Ollama: Wrapped (unticked, the default), or the user
    const ollamaChoice = () => {
      const label = document.createElement("label");
      label.className = "ollama-manual";
      const tick = document.createElement("input");
      tick.type = "checkbox";
      tick.checked = !!wrappedSettings.ollamaManual;
      tick.disabled = ollamaRunning();
      tick.addEventListener("change", async () => {
        await save({ ollamaManual: tick.checked });
        refreshOllama();
      });
      const words = document.createElement("span");
      words.textContent = "Leave Ollama to me (Wrapped won't start or stop it)";
      label.append(tick, words);
      label.hidden = ollamaState?.local === false;
      return label;
    };
    const ollamaAddress = () => {
      const input = document.createElement("input");
      input.className = "wrapped-search";
      input.type = "text";
      input.autocomplete = "off";
      input.placeholder = "http://localhost:11434";
      input.value = wrappedSettings.llmUrl || "";
      const saveUrl = document.createElement("button");
      saveUrl.className = "wrapped-button";
      saveUrl.textContent = "Save";
      saveUrl.addEventListener("click", async () => {
        await save({ llmUrl: input.value.trim() });
        ollamaTest = null;
        refreshOllama();
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") saveUrl.click();
      });
      const r = document.createElement("div");
      r.className = "wrapped-setting-row llm-key-row";
      r.append(labeled("Ollama on another computer? Its address (optional)", input), saveUrl);
      return r;
    };
    // Tier 2: a service and its key (or Ollama's address), the model, Light
    // or Heavy, and a Test button
    const llmProvider = wrappedSettings.llmProvider || "anthropic";
    const onPc = llmProvider === "ollama";
    // (Ollama: answering, or installed for Wrapped to start, with the model)
    const ollamaThere = !!(ollamaState?.running || (!wrappedSettings.ollamaManual && ollamaState?.local !== false && ollamaState?.installed));
    const llmReady = onPc ? ollamaThere && !!ollamaState?.modelReady : !!wrappedSettings.llmKey;
    const llmCard = tier(
      2,
      "Language model",
      "Reads what's written about each pick (Roon's reviews and bios, Last.fm, Wikipedia, and Discogs' styles with a token) against the albums you played of the artist it came from, drops the ones that don't fit, and picks the song to open with. Light: tier 1 decides the order. Heavy: also brings in artists of its own (checked like the rest) and puts the list in order.",
      llmReady ? "Activated" : onPc ? (ollamaState ? "Needs setup" : "Checking") : "Needs a key",
      llmReady ? "on" : "setup",
    );
    const llmBox = document.createElement("div");
    llmBox.className = "llm-setup";
    const providers = [
      ["anthropic", "Anthropic"],
      ["openai", "OpenAI"],
      ["gemini", "Gemini"],
      ["ollama", "Ollama (on this PC)"],
    ];
    const defaults = { anthropic: "claude-haiku-5-5", openai: "gpt-4o-mini", gemini: "gemini-2.5-flash", ollama: "gemma4:12b" };
    const providerRow = document.createElement("div");
    providerRow.className = "wrapped-tabs small";
    for (const [value, label] of providers) {
      const pill = document.createElement("button");
      pill.className = `wrapped-tab${llmProvider === value ? " selected" : ""}`;
      pill.textContent = label;
      pill.addEventListener("click", async () => {
        if (llmProvider === value) return;
        // (lit at once; the card follows when the page is drawn again)
        for (const other of providerRow.children) other.classList.toggle("selected", other === pill);
        // (a model name only means something to its own service)
        await save({ llmProvider: value, llmModel: "" });
        redrawSettingsInPlace();
      });
      // (Ollama's status asks Windows about the graphics card and drives,
      // which takes a moment the first time: started on the way to a click)
      if (value === "ollama" && llmProvider !== "ollama") {
        pill.addEventListener("pointerenter", () => fetchOllamaState(), { once: true });
      }
      providerRow.append(pill);
    }
    // Two parts: the model (service, key, model, Light / Heavy, Test), and
    // the optional extra reading (Discogs), each with its own heading
    const section = (title, text) => {
      const box = document.createElement("div");
      box.className = "llm-section";
      const h = document.createElement("div");
      h.className = "llm-section-title";
      h.textContent = title;
      box.append(h);
      if (text) box.append(wrappedNote(text, "wrapped-note small"));
      return box;
    };
    // An input with its name above it
    const labeled = (label, input) => {
      const box = document.createElement("label");
      box.className = "llm-field";
      const name = document.createElement("span");
      name.className = "llm-field-label";
      name.textContent = label;
      box.append(name, input);
      return box;
    };
    const modelSection = section("Model", "The service that reads the picks, and your key for it.");
    modelSection.append(providerRow);
    llmBox.append(modelSection);
    const keyRow = document.createElement("div");
    keyRow.className = "wrapped-setting-row";
    const keyInput = document.createElement("input");
    keyInput.className = "wrapped-search";
    keyInput.autocomplete = "off";
    if (llmProvider === "ollama") {
      keyInput.type = "text";
      keyInput.placeholder = "http://localhost:11434";
      keyInput.value = wrappedSettings.llmUrl || "";
    } else {
      keyInput.type = "password";
      keyInput.placeholder = `${providers.find((p) => p[0] === llmProvider)[1]} API key`;
      keyInput.value = wrappedSettings.llmKey || "";
    }
    const modelInput = document.createElement("input");
    modelInput.className = "wrapped-search llm-model";
    modelInput.type = "text";
    modelInput.placeholder = `model (default ${defaults[llmProvider]})`;
    modelInput.value = wrappedSettings.llmModel || "";
    modelInput.autocomplete = "off";
    const saveLlm = document.createElement("button");
    saveLlm.className = "wrapped-button";
    saveLlm.textContent = "Save";
    saveLlm.addEventListener("click", async () => {
      const changes = { llmModel: modelInput.value.trim() };
      if (llmProvider === "ollama") changes.llmUrl = keyInput.value.trim();
      else changes.llmKey = keyInput.value.trim();
      await save(changes);
      redrawSettingsInPlace();
    });
    for (const input of [keyInput, modelInput]) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") saveLlm.click();
      });
    }
    keyRow.classList.add("llm-key-row");
    keyRow.append(
      labeled(llmProvider === "ollama" ? "Ollama's address" : `${providers.find((p) => p[0] === llmProvider)[1]} API key`, keyInput),
      labeled("Model (optional)", modelInput),
      saveLlm,
    );
    if (onPc) modelSection.append(ollamaSteps(), ollamaChoice(), ollamaAddress());
    else modelSection.append(keyRow);
    if (llmProvider === "openai") {
      modelSection.append(wrappedNote("OpenAI hasn't been tested yet (no account to test with). If it misbehaves, please report it.", "wrapped-note small"));
    } else if (llmProvider === "gemini") {
      modelSection.append(wrappedNote("Gemini's free tier allows a few calls a minute, so a build takes longer, and Google may use free-tier prompts to train its models.", "wrapped-note small"));
    }
    // Discogs (optional): styles per album, chosen by the people who
    // catalogue them
    const discogsRow = document.createElement("div");
    discogsRow.className = "wrapped-setting-row";
    const discogsInput = document.createElement("input");
    discogsInput.className = "wrapped-search";
    discogsInput.type = "password";
    discogsInput.autocomplete = "off";
    discogsInput.placeholder = "not set";
    discogsInput.value = wrappedSettings.discogsToken || "";
    const saveDiscogs = document.createElement("button");
    saveDiscogs.className = "wrapped-button";
    saveDiscogs.textContent = "Save";
    saveDiscogs.addEventListener("click", () => save({ discogsToken: discogsInput.value.trim() }));
    discogsInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveDiscogs.click();
    });
    discogsRow.classList.add("llm-key-row");
    discogsRow.append(labeled("Discogs token", discogsInput), saveDiscogs);
    const discogsNote = document.createElement("p");
    discogsNote.className = "wrapped-note small";
    discogsNote.append(
      "Discogs lists styles for each album (\"Melodic Death Metal\" on one record, \"Power Metal\" on another), which helps pick the right era. A personal token is free: ",
      link("https://www.discogs.com/settings/developers", "generate one here"),
      " (tick \"I have read and agree to the Discogs API Terms of Use\" first, then Generate token, and paste it below).",
    );
    const readingSection = section("Extra reading (optional)", null);
    readingSection.append(discogsNote, discogsRow);
    const modeRow = document.createElement("div");
    modeRow.className = "wrapped-tabs small";
    const llmMode = wrappedSettings.llmMode === "heavy" ? "heavy" : "light";
    for (const [value, label, soon] of [
      ["light", "Light", false],
      ["heavy", "Heavy", false],
    ]) {
      const pill = document.createElement("button");
      pill.className = `wrapped-tab${llmMode === value ? " selected" : ""}`;
      pill.textContent = label;
      pill.disabled = soon;
      pill.addEventListener("click", async () => {
        if (llmMode === value) return;
        await save({ llmMode: value });
        redrawSettingsInPlace();
      });
      modeRow.append(pill);
    }
    const testRow = document.createElement("div");
    testRow.className = "wrapped-setting-row llm-test";
    const test = document.createElement("button");
    test.className = "wrapped-button small";
    test.textContent = "Test";
    test.disabled = !llmReady;
    const testOut = document.createElement("span");
    testOut.className = "llm-test-out";
    test.addEventListener("click", async () => {
      test.disabled = true;
      testOut.textContent = "Asking...";
      try {
        testOut.textContent = await invoke("wrapped_llm_test");
      } catch (err) {
        testOut.textContent = String(err);
      }
      test.disabled = false;
    });
    if (onPc) testRow.append(modeRow);
    else testRow.append(modeRow, test, testOut);
    modelSection.append(testRow);
    // Deep Dive's own model (optional): it reads far more per playlist, so
    // a bigger model pays off there
    const diveSection = section(
      "Deep Dive's model (optional)",
      onPc
        ? "Deep Dive reads a lot more per playlist than the weekly lists. Another model you've downloaded can do it (empty: the one above)."
        : "Deep Dive reads a lot more per playlist than the weekly lists, so a bigger model pays off there: on Anthropic, claude-sonnet-5-5 or claude-opus-5-5 know far more bands and albums than Haiku, at a few times the cost. Empty: the model above.",
    );
    const diveRow = document.createElement("div");
    diveRow.className = "wrapped-setting-row llm-key-row";
    const diveInput = document.createElement("input");
    diveInput.className = "wrapped-search";
    diveInput.type = "text";
    diveInput.autocomplete = "off";
    diveInput.placeholder = onPc ? "same as above" : "same as above, e.g. claude-sonnet-5-5";
    diveInput.value = wrappedSettings.diveModel || "";
    const saveDive = document.createElement("button");
    saveDive.className = "wrapped-button";
    saveDive.textContent = "Save";
    saveDive.addEventListener("click", async () => {
      await save({ diveModel: diveInput.value.trim() });
      wrappedToast(diveInput.value.trim() ? `Deep Dive uses ${diveInput.value.trim()}.` : "Deep Dive uses the model above.");
    });
    diveInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveDive.click();
    });
    diveRow.append(labeled("Model for Deep Dive", diveInput), saveDive);
    diveSection.append(diveRow);
    // Breakdown, Deep Dive's third button: off takes it away
    const breakRow = document.createElement("div");
    breakRow.className = "wrapped-setting-row settings-live";
    const breakLabel = document.createElement("span");
    breakLabel.textContent = "Breakdown";
    const breakPills = document.createElement("div");
    breakPills.className = "wrapped-tabs small";
    for (const [value, label] of [
      [false, "Off"],
      [true, "On"],
    ]) {
      const pill = document.createElement("button");
      pill.className = `wrapped-tab${(wrappedSettings.diveBreakdown !== false) === value ? " selected" : ""}`;
      pill.textContent = label;
      pill.addEventListener("click", async () => {
        if ((wrappedSettings.diveBreakdown !== false) === value) return;
        await save({ diveBreakdown: value });
        for (const other of breakPills.children) other.classList.toggle("selected", other === pill);
      });
      breakPills.append(pill);
    }
    breakRow.append(breakLabel, breakPills);
    hoverTip(breakRow, "Deep Dive's Breakdown button: before anything is asked, it puts into words what your pick is about, or what several picks share beyond their genre. With tier 3 it listens to them first.");
    diveSection.append(breakRow);
    // Deep Dive's other switches, each Off or On (`fallback`: what it is
    // until it's set)
    const diveSwitch = (label, key, tip, fallback = true) => {
      const isOn = () => (wrappedSettings[key] ?? fallback) === true;
      const row = document.createElement("div");
      row.className = "wrapped-setting-row settings-live";
      const name = document.createElement("span");
      name.textContent = label;
      const pills = document.createElement("div");
      pills.className = "wrapped-tabs small";
      for (const [value, text] of [
        [false, "Off"],
        [true, "On"],
      ]) {
        const pill = document.createElement("button");
        pill.className = `wrapped-tab${isOn() === value ? " selected" : ""}`;
        pill.textContent = text;
        pill.addEventListener("click", async () => {
          if (isOn() === value) return;
          await save({ [key]: value });
          for (const other of pills.children) other.classList.toggle("selected", other === pill);
          row.dispatchEvent(new CustomEvent("switched", { detail: value }));
        });
        pills.append(pill);
      }
      row.append(name, pills);
      hoverTip(row, tip);
      return row;
    };
    diveSection.append(
      diveSwitch("Show what's settled first", "diveSettled", "After a Deeper Dive's or a Breakdown's questions, what the talk settled is shown before the playlist is made, in the words it's made from, for you to check or change. Off: it's made as soon as the questions are done."),
      diveSwitch("Thumbs and Swap on its songs", "diveThumbs", "On each song of a Deep Dive made, and in the player while one of them plays: a thumb up for a hit, a thumb down for a miss, which the next one (Talk it over) goes by, and Swap, which takes the song off the playlist and puts the next best spare at its end."),
      diveSwitch("Top up a short list", "diveTopup", "When fewer songs fit than you asked for, more artists are taken from the ones held in reserve and it's tried again, twice at most. Off: the list is left as short as it came out."),
      diveSwitch("Look further for new artists", "diveLeads", "For music new to you, artists are also looked for around your picks: the ones Last.fm's listeners share with them, and from MusicBrainz the bands on the same small labels and the other bands of their members. Off: the model's own suggestions and Last.fm's nearest only."),
    );
    llmBox.append(diveSection);
    llmBox.append(readingSection);
    llmCard.append(...setupFold("llm", onPc && !ollamaState ? null : llmReady, llmBox));
    // Tier 3: two models to download once (sound.rs), then songs are heard
    // from your own files through Roon, else from their previews
    const soundOn = !!soundState?.ready;
    const soundCard = tier(
      3,
      "Sound",
      "Listens to the songs with two models that run on this PC, so songs are compared by how they actually sound, not only by what's written about them: all of each song from your own files, wherever Roon keeps them, and the rest from their 30-second previews (Deezer's, else Apple's). To try it: Sound check on Deep Dive's page, with a song and an album picked.",
      soundOn ? "Activated" : soundRunning() ? "Downloading" : soundState ? "Needs download" : "Checking",
      soundOn ? "on" : "setup",
    );
    const soundBox = document.createElement("div");
    soundBox.className = "llm-setup";
    const soundSection = document.createElement("div");
    soundSection.className = "llm-section";
    const soundTitle = document.createElement("div");
    soundTitle.className = "llm-section-title";
    soundTitle.textContent = "The models";
    const soundMb = Math.round((soundState?.bytes || 36664655) / 1e6);
    const soundAbout = document.createElement("p");
    soundAbout.className = "wrapped-note small";
    soundAbout.append(
      "Discogs-EffNet, from the Music Technology Group at Universitat Pompeu Fabra (",
      link("https://essentia.upf.edu/models.html#discogs-effnet", "Essentia's models"),
      `), trained on Discogs: one knows 400 styles of music, the other which artists a song sounds like. A one-time download of ${soundMb} MB. They're free for non-commercial use (CC BY-NC-SA 4.0), as Toasted is.`,
    );
    soundSection.append(soundTitle, soundAbout);
    // (the library's sound map, under the models once they're working)
    let soundMapSection = null;
    if (soundRunning()) {
      // The bar while it downloads, with Stop
      const view = document.createElement("div");
      view.className = "ollama-progress";
      const track = document.createElement("div");
      track.className = "ollama-bar";
      const fill = document.createElement("div");
      fill.className = "ollama-bar-fill";
      track.append(fill);
      const label = document.createElement("span");
      label.className = "ollama-progress-label";
      const stop = document.createElement("button");
      stop.className = "wrapped-button small";
      stop.textContent = "Stop";
      stop.addEventListener("click", () => invoke("sound_cancel"));
      const stopRow = document.createElement("div");
      stopRow.className = "wrapped-setting-row ollama-row";
      stopRow.append(label, stop);
      view.append(track, stopRow);
      soundView = { box: view, fill, label, stop };
      soundSection.append(view);
      paintSoundProgress();
    } else if (soundOn) {
      const n = soundState.heard || 0;
      const files = soundState.files || 0;
      const heard = n
        ? `${n.toLocaleString()} song${n === 1 ? "" : "s"} heard so far${files ? ` (${files === n ? "all" : files.toLocaleString()} from your own files)` : ""}`
        : "No songs heard yet";
      soundSection.append(wrappedNote(`Downloaded and working. ${heard}; this PC hears ${soundState.workers} previews at a time.`, "wrapped-note small"));
      soundSection.append(musicFolderSection());
      // The library's sound map (soundmap.rs): off until switched on, then
      // "Hear my library" starts it; it can be stopped and picked up again
      const mapSection = document.createElement("div");
      mapSection.className = "llm-section";
      const mapTitle = document.createElement("div");
      mapTitle.className = "llm-section-title";
      mapTitle.textContent = "Your library's sound map";
      const mapRow = diveSwitch("Sound map", "soundMap", "Hears two songs of every album in your library, once, from their 30-second previews (or your music folder, when the song is there), and keeps how each album sounds (under a kilobyte an album). A Deep Dive from your library then starts from the albums that sound closest to your picks, where otherwise tier 2 goes through your artists by name and has to know each one. An album with no preview anywhere stays unheard; its artist is still offered by name.", false);
      const mapState = document.createElement("div");
      mapState.className = "wrapped-setting-row ollama-row";
      const mapLabel = document.createElement("span");
      mapLabel.className = "ollama-progress-label";
      const mapGo = document.createElement("button");
      mapGo.className = "wrapped-button small";
      mapState.append(mapLabel, mapGo);
      const paintMap = (s) => {
        const on = wrappedSettings.soundMap === true;
        mapState.hidden = !on;
        if (!s) {
          mapLabel.textContent = "Checking...";
          mapGo.hidden = true;
          return;
        }
        const n = (x) => (x ?? 0).toLocaleString();
        const none = s.covered - s.heard;
        const have = `${n(s.covered)} of ${n(s.library)} albums gone through${none > 0 ? ` (${n(none)} with nothing to hear)` : ""}`;
        // (about how long is left, at the pace so far)
        const left = (secs) => {
          const mins = Math.round(secs / 60);
          return mins >= 90 ? `about ${Math.round(mins / 30) / 2} hours left` : mins >= 2 ? `about ${mins} minutes left` : "about a minute left";
        };
        mapLabel.textContent = s.running ? s.note || [`Hearing your library: ${n(s.done)} of ${n(s.total)} albums`, s.leftSecs ? left(s.leftSecs) : null].filter(Boolean).join(", ") : [have, s.note].filter(Boolean).join(". ");
        mapGo.hidden = false;
        mapGo.textContent = s.running ? "Stop" : "Hear my library";
        mapGo.disabled = !s.running && s.covered >= s.library;
      };
      mapGo.addEventListener("click", async () => {
        try {
          soundMapState = { ...(soundMapState || {}), ...(await invoke("soundmap_scan", { stop: soundMapState?.running ? true : null })) };
          paintMap(soundMapState);
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      mapRow.addEventListener("switched", () => paintMap(soundMapState));
      soundMapPaint = paintMap;
      paintMap(soundMapState);
      invoke("soundmap_status")
        .then((s) => {
          soundMapState = s;
          if (mapSection.isConnected) paintMap(s);
        })
        .catch(() => {});
      mapSection.append(
        mapTitle,
        wrappedNote("Hearing a whole library takes about an hour and a half for 4,000 albums and keeps this PC busy meanwhile: that's why it's off until you turn it on. It runs in the background, can be stopped, and picks up where it left off.", "wrapped-note small"),
        mapRow,
        mapState,
      );
      soundMapSection = mapSection;
    } else {
      if (soundJob?.stage === "error") soundSection.append(wrappedNote(soundJob.error, "wrapped-note small ollama-error"));
      const goRow = document.createElement("div");
      goRow.className = "wrapped-setting-row tier-actions";
      const go = document.createElement("button");
      go.className = "wrapped-button small";
      go.textContent = soundJob ? "Try again" : `Download (${soundMb} MB)`;
      go.addEventListener("click", () => {
        soundJob = { stage: "download", done: 0, total: 0, error: "" };
        redrawSettingsInPlace();
        // (its events report how it goes and how it ends)
        invoke("sound_download").catch((err) => {
          if (String(err).includes("already")) wrappedToast(String(err));
        });
      });
      goRow.append(go);
      soundSection.append(goRow);
    }
    soundBox.append(soundSection);
    if (soundMapSection) soundBox.append(soundMapSection);
    soundCard.append(...setupFold("sound", soundState ? soundOn : null, soundBox));
    // The on ones from the top together, then one card each
    let i = 0;
    const group = [];
    while (i < sections.length && sections[i].on) group.push(sections[i++]);
    const cards = group.length ? [group] : [];
    for (; i < sections.length; i++) cards.push([sections[i]]);
    for (const members of cards) {
      const card = document.createElement("div");
      const on = members.every((m) => m.on);
      card.className = `picking-tier${on ? " on" : ""}${members.length > 1 ? " combined" : ""}`;
      if (!on) card.classList.add(members[0].el.classList.contains("setup") ? "setup" : "soon");
      card.append(...members.map((m) => m.el));
      tierCards.append(card);
    }
    discoveryOnPill?.classList.toggle("glow", sections.some((m) => m.on));
    tiers.append(tierCards);
  }

  // ----- The cards, each onto its page (General unless it says another):
  // what Wrapped reads from Roon and Hearts & Library (Toasted's setting,
  // shared) on Your Music, and the page size, the colors, the menu, the
  // genres, the Similar rows and Onboarding on General (put in order at
  // the end of this function) -----
  // (compact: the title's line has the title, an i with the words on
  // hover, and room on the right for the card's control, as box.head;
  // `plain`: the words stay under the title)
  const card = (title, text, where = left, plain = false) => {
    const box = document.createElement("section");
    box.className = "settings-card";
    const h = document.createElement("div");
    h.className = "settings-card-title";
    h.textContent = title;
    if (!plain) {
      const head = document.createElement("div");
      head.className = "settings-card-head";
      const name = document.createElement("div");
      name.className = "settings-card-name";
      name.append(h);
      if (text) {
        const info = document.createElement("span");
        info.className = "settings-card-info";
        info.innerHTML = INFO_ICON;
        hoverTip(info, text);
        name.append(info);
      }
      head.append(name);
      box.append(head);
      box.head = head;
      where.append(box);
      return box;
    }
    box.append(h);
    if (text) {
      const p = document.createElement("div");
      p.className = "wrapped-setting-text";
      p.textContent = text;
      box.append(p);
    }
    where.append(box);
    return box;
  };
  // One line in a card: a name and what it says now on the left, its
  // button (or pills) on the right (`tipOnly`: the words only on the
  // name's hover, so the row is one line)
  const cardRow = (box, name, status, control, tipOnly = false) => {
    const row = document.createElement("div");
    row.className = "settings-card-row";
    const text = document.createElement("div");
    text.className = "settings-card-row-text";
    const h = document.createElement("div");
    h.className = "settings-card-row-name";
    h.textContent = name;
    text.append(h);
    if (status && tipOnly === "icon") {
      // (the words behind an info mark after the name, as a card's own title has them)
      const info = document.createElement("span");
      info.className = "settings-card-info";
      info.innerHTML = INFO_ICON;
      hoverTip(info, status.textContent);
      h.classList.add("with-info");
      h.append(info);
      status = null;
    } else if (status && tipOnly) {
      hoverTip(h, status.textContent);
      status = null;
    }
    if (status) text.append(status);
    row.append(text);
    if (control) row.append(control);
    box.append(row);
    return row;
  };
  const statusLine = (words = "") => {
    const el = document.createElement("div");
    el.className = "settings-card-status";
    el.textContent = words;
    return el;
  };
  const button = (label, run) => {
    const b = document.createElement("button");
    b.className = "wrapped-button small";
    b.textContent = label;
    b.addEventListener("click", run);
    return b;
  };
  const n = (x) => (x ?? 0).toLocaleString();

  // Your music: the history, the library and the artists' tags
  const music = card("Your music", "What Wrapped reads from Roon (and Last.fm) to work from. It's kept up to date as you listen; read it again after big changes.", pageOf.music);
  // History, with its progress while it's read (from here, the banner or
  // the History page)
  const historyText = statusLine();
  const paintHistory = (st) => {
    historyText.textContent = st?.plays
      ? `${n(st.plays)} Roon plays${st.scrobbles ? `, ${n(st.scrobbles)} Last.fm scrobbles from before` : ""}${st.syncedAt ? `, read ${historyWhen(st.syncedAt)}` : ""}`
      : "Not read yet";
  };
  paintHistory(historyStatus);
  const historyButton = button(historyStatus?.plays ? "Read it all again" : "Read it", async () => {
    try {
      historyText.textContent = "Starting...";
      await invoke("wrapped_history_sync", { full: !!historyStatus?.plays });
    } catch (err) {
      wrappedToast(String(err));
    }
  });
  cardRow(music, "Listening history", historyText, historyButton);
  const unlistenHistory = await listen("wrapped-history", (event) => {
    if (ticket !== wrappedTicket) return unlistenHistory();
    const p = event.payload;
    if (p.error) historyText.textContent = p.error;
    else if (p.done) {
      if (p.status) historyStatus = p.status;
      paintHistory(historyStatus);
      historyButton.textContent = historyStatus?.plays ? "Read it all again" : "Read it";
      paintStart();
    } else {
      const whose = p.profile ? `${p.profile}'s` : "";
      historyText.textContent = p.wanted ? `Reading${whose ? ` ${whose} plays` : ""}: ${n(p.loaded)} of ${n(p.wanted)}${whose ? "" : " plays"}...` : `Checking Roon for ${whose ? `${whose} ` : ""}new plays...`;
      startBusy(true);
    }
  });
  // Your Last.fm scrobbles reach back before Roon's history. Whose they
  // are is set on the Profile page (it goes with the profile); reading
  // them again stays here, with the rest of what Wrapped reads
  const userState = statusLine();
  // (a read that stopped, or one to do over)
  const again = button("Rescan", async () => {
    if (!wrappedSettings.lastfmUser?.trim()) return;
    paintScrobbles(await invoke("wrapped_scrobbles_sync", { again: true }).catch(() => null));
  });
  again.title = "Read the whole history from Last.fm again";
  const paintScrobbles = (st) => {
    again.disabled = !wrappedSettings.lastfmUser?.trim();
    if (!st || !st.user) return (userState.textContent = "No Last.fm username yet: it's set on the Profile page (the wrench by your profile).");
    const count = st.plays.toLocaleString();
    const from = st.oldest ? ` back to ${new Date(st.oldest).toLocaleDateString()}` : "";
    userState.textContent = st.error
      ? st.error
      : st.syncing
        ? `Reading ${st.user}'s scrobbles... ${count} so far${from}`
        : st.plays
          ? `${count} scrobbles of ${st.user}${from}${st.complete ? "" : " (not all read yet: it goes on by itself, or Rescan reads now)"}`
          : `Nothing read from ${st.user} yet.`;
  };
  cardRow(music, "Last.fm scrobbles", userState, again);
  paintScrobbles(null);
  invoke("wrapped_scrobbles_status").then(paintScrobbles).catch(() => {});
  scrobblesPaint = paintScrobbles;

  // ----- The Profile page (the wrench by the profile): the profile in
  // use, and what's set per profile. So far that's its Last.fm username
  // (one for every profile until each has its own listening history) -----
  const whoCard = card("Profile", "The Roon profile Wrapped uses. Hearts, bans and listening history are kept per profile; the library and the playlists are shared. Picking another here doesn't change the profile Roon's own app is on.", pageOf.profile);
  whoCard.classList.add("settings-profile-card");
  const whoPic = document.createElement("span");
  whoPic.className = "settings-profile-pic big";
  const whoName = document.createElement("div");
  whoName.className = "settings-profile-card-name";
  const whoChange = button("Change", () => toggleProfileMenu(whoChange));
  const whoRow = document.createElement("div");
  whoRow.className = "settings-profile-card-row";
  whoRow.append(whoPic, whoName, whoChange);
  whoCard.append(whoRow);

  const fmCard = card("Last.fm", "If this profile scrobbles to Last.fm, its plays from before Roon's history count too (Home, History's tops). The username is the one the profile is signed in with in Roon, or one you type here; with neither, the profile has no scrobbles. They're read once, then new ones daily; Your Music has the read and Rescan. Profiles on the same Last.fm account share one read.", pageOf.profile);
  const userRow = document.createElement("div");
  userRow.className = "wrapped-setting-row settings-lastfm-row";
  const userInput = document.createElement("input");
  userInput.className = "wrapped-search";
  userInput.placeholder = "No Last.fm username for this profile";
  userInput.value = wrappedSettings.lastfmUser || "";
  userInput.autocomplete = "off";
  const saveUser = button("Save", async () => {
    await save({ lastfmUser: userInput.value.trim() });
    paintRoonFm();
    if (userInput.value.trim()) paintScrobbles(await invoke("wrapped_scrobbles_sync", { again: false }).catch(() => null));
    else paintScrobbles(null);
  });
  userInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveUser.click();
  });
  userRow.append(userInput, saveUser);
  // What Roon has for this profile, and a way to take it over
  const roonFm = statusLine();
  const useRoonFm = button("Use it", () => {
    userInput.value = currentProfile()?.lastfmUser || "";
    saveUser.click();
  });
  const roonFmRow = document.createElement("div");
  roonFmRow.className = "settings-lastfm-roon";
  roonFmRow.append(roonFm, useRoonFm);
  const paintRoonFm = () => {
    const theirs = currentProfile()?.lastfmUser || "";
    const ours = (wrappedSettings.lastfmUser || "").trim();
    roonFmRow.hidden = !currentProfile();
    roonFm.textContent = theirs ? `In Roon, this profile is on Last.fm as ${theirs}.` : "In Roon, this profile isn't signed in to Last.fm.";
    useRoonFm.hidden = !theirs || theirs.toLowerCase() === ours.toLowerCase();
  };
  fmCard.append(userRow, roonFmRow);
  // (the Colors card further down, once it's there)
  let paintOwnColors = null;
  settingsProfilePaint = () => {
    if (ticket !== wrappedTicket) return (settingsProfilePaint = null);
    paintOwnColors?.();
    const profile = currentProfile();
    if (profile) paintProfilePic(whoPic, profile, 120);
    else whoPic.innerHTML = WRAPPED_ICONS.artist;
    whoName.textContent = profile ? profile.name : "No profile: Hearts & Library is off or not connected";
    whoChange.hidden = profileState.profiles.length < 2;
    paintRoonFm();
  };
  settingsProfilePaint();

  // Library
  const libText = statusLine("...");
  const libButton = button("Read the library", async () => {
    try {
      showLibrary(await invoke("wrapped_library_sync"));
    } catch (err) {
      wrappedToast(String(err));
    }
  });
  const showLibrary = (st) => {
    libButton.textContent = st.syncing ? "Reading..." : st.artists ? "Read again" : "Read the library";
    libButton.disabled = st.syncing;
    libText.textContent = st.artists
      ? `${n(st.artists)} artists, ${n(st.albums)} albums, ${n(st.tracks)} tracks${st.syncedAt ? `, read ${historyWhen(st.syncedAt)}` : ""}`
      : "Not read yet";
  };
  cardRow(music, "Library", libText, libButton);
  invoke("wrapped_library_status").then(showLibrary).catch(() => {});
  const unlistenLibrary = await listen("wrapped-library", (event) => {
    if (ticket !== wrappedTicket) return unlistenLibrary();
    const p = event.payload;
    if (p.error) wrappedToast(p.error);
    if (p.done) {
      invoke("wrapped_library_status").then(showLibrary).catch(() => {});
      paintStart();
      // The library's artists join the ones to tag
      invoke("wrapped_tags_status").then(showTagging).catch(() => {});
    } else {
      libText.textContent = `Reading: ${p.read.toLocaleString()} of ${p.total.toLocaleString()} ${p.what || "artists"}...`;
      startBusy(true);
    }
  });
  // Tags
  const tagText = statusLine("...");
  const tagButton = button("Tag my artists", async () => {
    const st = await invoke("wrapped_tags_status");
    showTagging(await invoke("wrapped_tags_fill", { stop: st.filling }));
  });
  const showTagging = (st) => {
    tagButton.textContent = st.filling ? "Stop" : st.tagged >= st.artists ? "All tagged" : "Tag my artists";
    tagButton.disabled = !st.filling && st.tagged >= st.artists;
    tagText.textContent = `${n(st.tagged)} of ${n(st.artists)} artists tagged${st.filling ? ", one a second in the background" : ""}`;
  };
  const tagRow = cardRow(music, "Artist tags", tagText, tagButton);
  tagRow.title = "Genres, styles and scenes for each artist (Last.fm, MusicBrainz): the Genres page, Similar by Genre, Style, Scene and Era, and Discover use them. Most played first; stop and start as you like, it carries on where it left off.";
  invoke("wrapped_tags_status").then(showTagging).catch(() => {});
  const unlistenTags = await listen("wrapped-tags", (event) => {
    if (ticket !== wrappedTicket) return unlistenTags();
    invoke("wrapped_tags_status").then(showTagging).catch(() => {});
  });

  // Start here: on a fresh setup (the history or the library not read
  // yet), one button reads both; it goes once both are in
  const start = document.createElement("section");
  start.className = "settings-start";
  const startText = document.createElement("div");
  startText.className = "settings-start-text";
  const startTitle = document.createElement("div");
  startTitle.className = "settings-card-title";
  startTitle.textContent = "Start here";
  const startWords = statusLine("Wrapped works from your listening history and library in Roon. Read them once (a few minutes, in the background) and everything else fills in from there.");
  startText.append(startTitle, startWords);
  const startGo = document.createElement("button");
  startGo.className = "wrapped-play";
  startGo.textContent = "Read my history and library";
  startGo.addEventListener("click", async () => {
    startGo.disabled = true;
    startGo.textContent = "Reading...";
    try {
      const lib = await invoke("wrapped_library_status");
      if (!historyStatus?.plays) await invoke("wrapped_history_sync", { full: false });
      if (!lib.artists && !lib.syncing) showLibrary(await invoke("wrapped_library_sync"));
    } catch (err) {
      wrappedToast(String(err));
      startGo.disabled = false;
      startGo.textContent = "Read my history and library";
    }
  });
  // (an X to put it away by hand, remembered)
  const startClose = document.createElement("button");
  startClose.className = "discover-ask-x settings-start-x";
  startClose.innerHTML = CLOSE_ICON;
  startClose.title = "Close";
  startClose.setAttribute("aria-label", "Close Start here");
  startClose.addEventListener("click", () => {
    try {
      localStorage.setItem(START_CLOSED_KEY, "1");
    } catch {}
    start.hidden = true;
  });
  start.append(startText, startGo, startClose);
  start.hidden = true;
  columns.before(start);
  async function paintStart() {
    // (both asked afresh: a read may have ended while this page was away)
    const [lib, hist] = await Promise.all([invoke("wrapped_library_status").catch(() => null), invoke("wrapped_history_status").catch(() => null)]);
    if (ticket !== wrappedTicket) return;
    if (hist) historyStatus = hist;
    let closed = false;
    try {
      closed = localStorage.getItem(START_CLOSED_KEY) === "1";
    } catch {}
    try {
      paintHistory(historyStatus);
      historyButton.textContent = historyStatus?.plays ? "Read it all again" : "Read it";
      start.hidden = closed || (!!historyStatus?.plays && !!lib?.artists);
      startBusy(!!historyStatus?.syncing || !!lib?.syncing);
    } catch {
      // (an event before the banner was made)
    }
  }
  // (Reading... while either read runs, from here or its own row)
  function startBusy(on) {
    try {
      startGo.disabled = on;
      startGo.textContent = on ? "Reading..." : "Read my history and library";
    } catch {
      // (before the banner was made)
    }
  }
  paintStart();

  // Similar artists: how the row under artists and albums opens
  const similarCard = card("Similar artists", 'How the "Similar" row under artists and albums opens; it has the same switches, so this is only where it starts.');
  const pillRow = (options, current, key) => {
    const row = document.createElement("div");
    row.className = "wrapped-tabs small";
    for (const [value, label] of options) {
      const pill = document.createElement("button");
      pill.className = `wrapped-tab${current === value ? " selected" : ""}`;
      pill.textContent = label;
      pill.addEventListener("click", async () => {
        await save({ [key]: value });
        for (const other of row.children) other.classList.toggle("selected", other === pill);
      });
      row.append(pill);
    }
    return row;
  };
  cardRow(similarCard, "Matched by", statusLine("Roon's own picks, or artists sharing the tags"), pillRow(SIMILAR_BY, gen().similarBy, "similarBy"), true);
  cardRow(similarCard, "Which it shows", statusLine("Artists you have, or ones you don't"), pillRow(SIMILAR_SCOPES, gen().similarScope || "library", "similarScope"), true);

  // Page size: Wrapped's pages bigger or smaller, or with the window
  const sizeCard = card("Page size", "How big Wrapped's pages are, wider too; the top bar, side menu and player keep Roon's size. Scale with window follows the window's width, down to 90%.");
  const sizeRow = document.createElement("div");
  sizeRow.className = "wrapped-tabs small page-size";
  const sizeNow = PAGE_SIZES.includes(gen().pageSize) ? gen().pageSize : "100";
  for (const value of PAGE_SIZES) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${sizeNow === value ? " selected" : ""}`;
    pill.textContent = value === "auto" ? "Scale with window" : `${value}%`;
    pill.addEventListener("click", async () => {
      if ((PAGE_SIZES.includes(gen().pageSize) ? gen().pageSize : "100") === value) return;
      await save({ pageSize: value });
      applyPageSize();
      sizeRow.querySelectorAll(".wrapped-tab").forEach((t) => t.classList.toggle("selected", t === pill));
    });
    sizeRow.append(pill);
  }
  sizeCard.head.append(sizeRow);

  // Album pages: the songs' Roon tags in their rows
  const albumCard = card("Album pages", "What an album's page shows beside its songs.");
  const tagsRow = document.createElement("div");
  tagsRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${(wrappedSettings.trackTags !== false) === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if ((wrappedSettings.trackTags !== false) === value) return;
      await save({ trackTags: value });
      for (const other of tagsRow.children) other.classList.toggle("selected", other === pill);
    });
    tagsRow.append(pill);
  }
  cardRow(albumCard, "Roon tags", statusLine("Your Roon tags on the album and on each song, up to two lines a song. The rest are in the song's menu (click the song)"), tagsRow, true);

  // "+ Tag" on an album's page: on unless switched off
  const tagEditRow = document.createElement("div");
  tagEditRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${(wrappedSettings.tagEdit !== false) === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if ((wrappedSettings.tagEdit !== false) === value) return;
      await save({ tagEdit: value });
      for (const other of tagEditRow.children) other.classList.toggle("selected", other === pill);
    });
    tagEditRow.append(pill);
  }
  cardRow(albumCard, "Add and remove tags", statusLine("\"+ Tag\" after the album's tags puts the album on one of your Roon tags, or takes it off. Shows with Roon tags on"), tagEditRow, true);

  // Lost songs: the page of what the library can no longer play, on unless switched off
  const lostCard = card("Lost Songs", "Songs your library still lists but Roon can no longer play, because the streaming service dropped them or the file is gone.");
  const lostRow = document.createElement("div");
  lostRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${lostOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (lostOn() === value) return;
      await save({ lostSongs: value });
      for (const other of lostRow.children) other.classList.toggle("selected", other === pill);
      fillWrappedSide();
    });
    lostRow.append(pill);
  }
  cardRow(lostCard, "Show the page", statusLine("Lost Songs in the menu, under Your library. Off, the page is gone; nothing in Roon changes either way"), lostRow, true);
  // Toast & Jams: the year in review's page, on unless switched off
  const jamsCard = card("Toast & Jams", "Your year in review, from Roon's play history. In December and January it has its own entry in the menu and the bar; the rest of the year it opens from the History page. Off, it is gone from all three; nothing is deleted. The same switch is in Toasted's Settings.");
  const jamsRow = document.createElement("div");
  jamsRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${tjOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (tjOn() === value) return;
      await save({ toastJams: value });
      for (const other of jamsRow.children) other.classList.toggle("selected", other === pill);
      jamsFold.classList.toggle("off", !value);
      fillWrappedSide();
      fillWrappedNav();
      tjInvitePaint();
    });
    jamsRow.append(pill);
  }
  // The card is one line: its name, an arrow that opens its options, and
  // the switch for all of Toast & Jams (the one Toasted's Settings has).
  // The options fold away under it, and stay as they were left
  const jamsFold = document.createElement("div");
  jamsFold.className = `settings-card-fold${tjOn() ? "" : " off"}`;
  const jamsSoundRow = document.createElement("div");
  jamsSoundRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${tjSoundOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (tjSoundOn() === value) return;
      await save({ toastJamsSound: value });
      for (const other of jamsSoundRow.children) other.classList.toggle("selected", other === pill);
    });
    jamsSoundRow.append(pill);
  }
  const jamsColorsRow = document.createElement("div");
  jamsColorsRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${tjColorsOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (tjColorsOn() === value) return;
      await save({ toastJamsColors: value });
      for (const other of jamsColorsRow.children) other.classList.toggle("selected", other === pill);
    });
    jamsColorsRow.append(pill);
  }
  cardRow(jamsCard, "Album colors", statusLine("While Toast & Jams is open it takes its colors from the playing album, also when the app is on other colors, and gives them back when you leave. Off, it stays in the app's colors"), jamsColorsRow, true);
  const jamsBackRow = document.createElement("div");
  jamsBackRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${tjBackdropsOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (tjBackdropsOn() === value) return;
      await save({ toastJamsBackdrops: value });
      for (const other of jamsBackRow.children) other.classList.toggle("selected", other === pill);
    });
    jamsBackRow.append(pill);
  }
  const jamsInviteRow = document.createElement("div");
  jamsInviteRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${tjInviteOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (tjInviteOn() === value) return;
      await save({ toastJamsInvite: value });
      for (const other of jamsInviteRow.children) other.classList.toggle("selected", other === pill);
      tjInvitePaint();
    });
    jamsInviteRow.append(pill);
  }
  cardRow(jamsCard, "Corner toaster", statusLine("In December and January a small toaster sits at the bottom right of Wrapped's pages with the year on its toast, and a click on it invites you to Toast & Jams. It goes away once you open Toast & Jams or close it with its X. Put off with Later, it comes back once a day for the next three days. Off, it never shows"), jamsInviteRow, true);
  cardRow(jamsCard, "Moving backgrounds", statusLine("Something moves slowly behind each page of Toast & Jams, a different thing on every page. Off, the pages have no background"), jamsBackRow, true);
  cardRow(jamsCard, "Full experience", statusLine("Offers to play the year's songs while you go through the pages. It takes over the zone's queue and puts it back afterwards. Off, the pages are only looked through"), jamsSoundRow, true);
  const jamsFadeRow = document.createElement("div");
  jamsFadeRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${(wrappedSettings.toastJamsFade !== false) === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if ((wrappedSettings.toastJamsFade !== false) === value) return;
      await save({ toastJamsFade: value });
      for (const other of jamsFadeRow.children) other.classList.toggle("selected", other === pill);
    });
    jamsFadeRow.append(pill);
  }
  cardRow(jamsCard, "Fade songs", statusLine("The Full experience fades the music out and back in when it changes song, so it doesn't start with a jolt. It moves the zone's volume for a moment and puts it back. Off, the change is a plain mute"), jamsFadeRow, true);
  jamsFold.append(...[...jamsCard.children].filter((c) => c.classList.contains("settings-card-row")));
  const jamsOpen = document.createElement("button");
  jamsOpen.className = "settings-card-toggle";
  jamsOpen.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  const jamsShow = (open) => {
    jamsFold.hidden = !open;
    jamsCard.classList.toggle("open", open);
    jamsOpen.title = open ? "Hide the options" : "Show the options";
    jamsOpen.setAttribute("aria-label", jamsOpen.title);
    jamsOpen.setAttribute("aria-expanded", String(open));
  };
  jamsShow(localStorage.getItem("tj-settings-open") === "1");
  const jamsFlip = () => {
    const open = jamsFold.hidden;
    localStorage.setItem("tj-settings-open", open ? "1" : "0");
    jamsShow(open);
  };
  jamsOpen.addEventListener("click", jamsFlip);
  // (the card's name opens it too)
  jamsCard.head.querySelector(".settings-card-title").classList.add("folds");
  jamsCard.head.querySelector(".settings-card-title").addEventListener("click", jamsFlip);
  const jamsEnd = document.createElement("div");
  jamsEnd.className = "settings-card-end";
  jamsEnd.append(jamsOpen, jamsRow);
  jamsCard.head.append(jamsEnd);
  jamsCard.append(jamsFold);

  // Playlists: only the profile in use's own (off unless switched on)
  const ownListsCard = card("Playlists", "Which of Roon's playlists Wrapped shows.");
  const ownRow = document.createElement("div");
  ownRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${!!wrappedSettings.ownPlaylistsOnly === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (!!wrappedSettings.ownPlaylistsOnly === value) return;
      await save({ ownPlaylistsOnly: value });
      for (const other of ownRow.children) other.classList.toggle("selected", other === pill);
      if (!wrappedSide.hidden) fillWrappedSide();
    });
    ownRow.append(pill);
  }
  cardRow(ownListsCard, "Only this profile's playlists", statusLine("Shows the playlists the profile in use made (as Roon has it) and the ones nobody made, and hides the other profiles'. A playlist's own page then has Assign to profile, to give it to someone else or to everyone"), ownRow, true);

  // Colors: Wrapped's own, or the playing album's (Toasted's setting,
  // shared with the Toaster)
  const toastedNow = await invoke("get_settings").catch(() => ({}));
  if (ticket !== wrappedTicket) return;
  const toastedPills = (options, current, change, after) => {
    const row = document.createElement("div");
    row.className = "wrapped-tabs small";
    for (const [value, label] of options) {
      const pill = document.createElement("button");
      pill.className = `wrapped-tab${current === value ? " selected" : ""}`;
      pill.textContent = label;
      pill.addEventListener("click", async () => {
        if (pill.classList.contains("selected")) return;
        try {
          await invoke("update_settings", { changes: change(value), shared: sharedMode() });
          for (const other of row.children) other.classList.toggle("selected", other === pill);
          wrappedToast("Saved");
          after?.(value);
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      row.append(pill);
    }
    return row;
  };
  const colorsCard = card(
    "Colors",
    "Toasted keeps Toasted's own colors; Album art takes them from the album that's playing; Custom uses an accent you pick. The Toaster, the widget and the toasts follow it too.",
  );
  // (the colors in use, or after Edit Default the shared ones)
  const colorsOf = sharedMode()
    ? { colors: toastedNow.toasterColors, accent: toastedNow.toasterAccent, background: toastedNow.toasterBackground }
    : { colors: toastedNow.shownColors ?? toastedNow.toasterColors, accent: toastedNow.shownAccent ?? toastedNow.toasterAccent, background: toastedNow.shownColors ? toastedNow.shownBackground : toastedNow.toasterBackground };
  const colorsNow = ["album", "custom"].includes(colorsOf.colors) ? colorsOf.colors : "default";
  // Custom's accent: a swatch with its hex, beside the pills; clicked, the
  // color picker. The page shows the color while it's dragged, and it's
  // saved when let go.
  // The swatch is split: the accent, and the background (its own, or the
  // one tinted from the accent).
  let accentNow = colorsOf.accent || APP_ACCENT;
  let backgroundNow = colorsOf.background ?? null;
  const tintedBackground = () => cssToHex(customPalette(accentNow, null, darkScheme.matches)["--bg"]);
  const accentBtn = document.createElement("button");
  accentBtn.className = "settings-accent";
  accentBtn.title = "Pick the accent and background colors";
  const showAccent = () => {
    accentBtn.style.setProperty("--swatch", accentNow);
    accentBtn.style.setProperty("--swatch-bg", backgroundNow || tintedBackground());
    accentBtn.textContent = accentNow.toUpperCase();
  };
  showAccent();
  accentBtn.hidden = colorsNow !== "custom";
  const pickAccent = () =>
    openColorPopover(accentBtn, accentNow, {
      tabs: [
        { key: "accent", label: "Accent", value: accentNow },
        {
          key: "background",
          label: "Background color",
          value: backgroundNow || tintedBackground(),
          follows: !backgroundNow,
          followValue: tintedBackground,
          followNote: "Following the accent",
          followLabel: "Follow the accent",
        },
      ],
      onInput: (hex, key) => {
        if (key === "accent") accentNow = hex;
        else backgroundNow = hex;
        showAccent();
        // (shown while it's dragged, unless these aren't the colors in use)
        if (!sharedMode()) paintColors(document.documentElement, customPalette(accentNow, backgroundNow, darkScheme.matches));
      },
      onChange: async (hex, key) => {
        if (key === "background") backgroundNow = hex;
        showAccent();
        try {
          await invoke("update_settings", { changes: key === "accent" ? { toasterAccent: hex } : { toasterBackground: hex }, shared: sharedMode() });
        } catch (err) {
          wrappedToast(String(err));
        }
      },
    });
  accentBtn.addEventListener("click", pickAccent);
  const colorsControls = document.createElement("div");
  colorsControls.className = "settings-colors-controls";
  colorsControls.append(
    toastedPills(
      [
        ["default", "Toasted"],
        ["album", "Album art"],
        ["custom", "Custom"],
      ],
      colorsNow,
      (value) => ({ toasterColors: value }),
      (value) => {
        accentBtn.hidden = value !== "custom";
        if (value === "custom") pickAccent();
        else closeColorPopover();
      },
    ),
    accentBtn,
  );
  colorsCard.head.append(colorsControls);

  // ----- The profile's settings, on the Profile page: Default (the shared
  // General settings; every profile starts there) or Custom (its own copy
  // of them, colors included, which the General page then shows and
  // changes). wrapped.rs: wrapped_profile_custom -----
  const ownCard = card(
    "Settings",
    "Default uses the shared settings on the General page. Custom gives this profile its own: they start as a copy of the shared ones, and the General page then shows and changes this profile's. Going back to Default keeps them for the next time.",
    pageOf.profile,
  );
  fmCard.before(ownCard);
  let customIds = [...(toastedNow.customProfiles || [])];
  const ownPills = document.createElement("div");
  ownPills.className = "wrapped-tabs small";
  const paintOwn = () => {
    const custom = !!profileState.current && customIds.includes(profileState.current);
    for (const pill of ownPills.children) pill.classList.toggle("selected", (pill.dataset.value === "custom") === custom);
    ownPills.hidden = !profileState.current;
  };
  for (const [value, label] of [
    ["default", "Default"],
    ["custom", "Custom"],
  ]) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.value = value;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      const id = profileState.current;
      if (!id || pill.classList.contains("selected")) return;
      try {
        await invoke("wrapped_profile_custom", { id, custom: value === "custom" });
        wrappedToast(value === "custom" ? "This profile has its own settings now: see General" : "Back on the shared settings");
        settingsEditShared = false;
        redrawSettingsInPlace();
      } catch (err) {
        wrappedToast(String(err));
      }
    });
    ownPills.append(pill);
  }
  // (and the way to those settings: the General page, which shows this
  // profile's own or the shared ones, whichever it's on)
  const ownEnd = document.createElement("div");
  ownEnd.className = "settings-own-end";
  ownEnd.append(ownPills, button("Open Settings", () => showWrappedSettingsPage("general")));
  ownCard.head.append(ownEnd);
  // ----- Discover's weekly lists for this profile: on for the account's
  // first profile, off for the others until switched on here
  // (wrapped.rs: wrapped_profile_discover) -----
  const listsCard = card(
    "Discover lists",
    "Discover Weekly and Library Rediscover, made for this profile every week from its own listening and ratings. On for the account's first profile; any other profile gets them by switching this on. With lists for more than one profile, each playlist carries whose it is in Roon (\"Discover Weekly: Name\"), since Roon's playlists are shared by every profile.",
    pageOf.profile,
  );
  fmCard.after(listsCard);
  const listsPills = document.createElement("div");
  listsPills.className = "wrapped-tabs small";
  const paintLists = () => {
    const on = wrappedSettings?.discoverHere !== false;
    for (const pill of listsPills.children) pill.classList.toggle("selected", (pill.dataset.value === "on") === on);
    listsPills.hidden = !profileState.current;
  };
  for (const [value, label] of [
    ["off", "Off"],
    ["on", "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.value = value;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      const id = profileState.current;
      if (!id || pill.classList.contains("selected")) return;
      try {
        wrappedSettings = await invoke("wrapped_profile_discover", { id, on: value === "on" });
        paintLists();
      } catch (err) {
        wrappedToast(String(err));
      }
    });
    listsPills.append(pill);
  }
  listsCard.head.append(listsPills);

  // ----- Scanning, for this profile: Rescan reads its new plays and
  // scrobbles now (and the library everyone shares, with the tags of new
  // artists); "Rescan daily" has that done once a day without anyone
  // asking (wrapped.rs: wrapped_rescan, schedule_rescan) -----
  const scanCard = card(
    "Scanning",
    "Rescan reads this profile's new plays from Roon and its new Last.fm scrobbles, then the library (shared by every profile) and the tags of artists new to it. With Rescan daily on, that happens by itself once a day while Toasted runs; a small line at the bottom right of Wrapped shows whenever something is being scanned.",
    pageOf.profile,
  );
  fmCard.after(scanCard);
  const scanText = statusLine("...");
  const paintScan = async () => {
    try {
      const st = await invoke("wrapped_history_status");
      const fm = await invoke("wrapped_scrobbles_status").catch(() => null);
      if (!scanText.isConnected) return;
      const parts = [`${n(st.plays)} ${st.plays === 1 ? "play" : "plays"}`];
      if (fm?.user && fm.count) parts.push(`${n(fm.count)} ${fm.count === 1 ? "scrobble" : "scrobbles"}`);
      scanText.textContent = st.syncedAt ? `Last scanned ${historyWhen(st.syncedAt)}: ${parts.join(", ")}` : "Not scanned yet";
    } catch {
      scanText.textContent = "";
    }
  };
  const scanButton = button("Rescan", async () => {
    scanButton.disabled = true;
    scanText.textContent = "Scanning...";
    try {
      await invoke("wrapped_rescan");
    } catch (err) {
      wrappedToast(String(err));
    }
    scanButton.disabled = false;
    paintScan();
  });
  cardRow(scanCard, "This profile", scanText, scanButton);
  const dailyPills = document.createElement("div");
  dailyPills.className = "wrapped-tabs small";
  const paintDaily = () => {
    const on = wrappedSettings?.rescanHere !== false;
    for (const pill of dailyPills.children) pill.classList.toggle("selected", (pill.dataset.value === "on") === on);
  };
  for (const [value, label] of [
    ["off", "Off"],
    ["on", "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = "wrapped-tab";
    pill.dataset.value = value;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      const id = profileState.current;
      if (!id || pill.classList.contains("selected")) return;
      try {
        wrappedSettings = await invoke("wrapped_profile_rescan_daily", { id, on: value === "on" });
        paintDaily();
      } catch (err) {
        wrappedToast(String(err));
      }
    });
    dailyPills.append(pill);
  }
  cardRow(scanCard, "Rescan daily", statusLine("New plays and scrobbles for this profile, once a day"), dailyPills);
  scanCard.hidden = !profileState.current;
  // (another profile picked: its choices show here)
  paintOwnColors = () => {
    paintOwn();
    paintLists();
    paintDaily();
    paintScan();
    scanCard.hidden = !profileState.current;
  };
  paintOwn();
  paintLists();
  paintDaily();
  paintScan();

  // Default Menu: what shows when Wrapped opens (see applyDefaultMenu),
  // and which side menu comes with a Wrapped page
  const sideCard = card("Default Menu", "What shows when Wrapped opens: Wrapped's side menu and Home page, or Roon's own sidebar and page. Opening a Wrapped page brings this side menu with it too. The arrow next to the Wrapped button switches menus any time.");
  sideCard.head.append(pillRow(
    [
      ["wrapped", "Wrapped"],
      ["roon", "Roon"],
    ],
    gen().sideMenu === "wrapped" ? "wrapped" : "roon",
    "sideMenu",
  ));

  // Genres: whose genres the Genres page shows
  const genresCard = card("Genres", "Whose genres the Genres page shows: Wrapped's own, from the tags it keeps for your artists (Last.fm and MusicBrainz, with styles and scenes), or Roon's own genres.");
  genresCard.head.append(pillRow(
    [
      ["wrapped", "Wrapped"],
      ["roon", "Roon"],
    ],
    gen().genres === "roon" ? "roon" : "wrapped",
    "genres",
  ));

  // Hearts & Library: the link to Roon's library that the hearts, Add to
  // library, the quality light and Wrapped's pages run on; and what Add to
  // library adds
  const heartsCard = card("Hearts & Library", "The link to Roon's library that hearts, Add to library, the quality light and Wrapped's own pages run on. It uses a part of Roon that isn't open to apps, so a Roon update can stop it for a while.", pageOf.music);
  const heartsState = statusLine();
  const LINK_WORDS = {
    off: "Off: Wrapped's pages can't read your library.",
    connecting: "Connecting to the Roon Core...",
    ready: "Connected.",
    unsupported: "Not available with this Roon version.",
    unavailable: "Waiting for the Roon Core...",
  };
  const paintLink = (st) => {
    if (!st) return;
    const words = LINK_WORDS[st.state] ?? st.state;
    heartsState.textContent = st.reason && st.state !== "ready" && st.state !== "off" ? `${words} ${st.reason}` : words;
  };
  let addRow = null;
  let lqSetLink = null;
  // (Off / On on the title's line, whether the Core takes the link under it)
  heartsCard.head.append(
    toastedPills(
      [
        [false, "Off"],
        [true, "On"],
      ],
      !!toastedNow.libraryControls,
      (on) => {
        addRow?.classList.toggle("off", !on);
        return { libraryControls: on };
      },
      (on) => lqSetLink?.(on),
    ),
  );
  heartsCard.append(heartsState);
  addRow = cardRow(
    heartsCard,
    "Add to library",
    statusLine("What the + adds: the song that's playing, or its whole album"),
    toastedPills(
      [
        ["track", "Single song"],
        ["album", "Whole album"],
      ],
      toastedNow.libraryAddMode === "album" ? "album" : "track",
      (value) => ({ libraryAddMode: value }),
    ),
  );
  addRow.classList.toggle("off", !toastedNow.libraryControls);
  // (the Ban button: off unless switched on; Toasted's Settings has the
  // same switch)
  cardRow(
    heartsCard,
    "Ban button",
    statusLine("A button after Queue that bans the song that's playing"),
    toastedPills(
      [
        [false, "Off"],
        [true, "On"],
      ],
      !!toastedNow.banButton,
      (on) => ({ banButton: on }),
    ),
  );
  // (where Now Playing's album and artist links go)
  const linksCard = card("Now Playing links", "Where the song's album and artist take you when clicked in Now Playing: Roon's own page, or Wrapped's. Set to Roon, a Roon window that's on another zone than the player is searched for the right page.");
  linksCard.head.append(
    toastedPills(
      [
        [false, "Roon"],
        [true, "Wrapped"],
      ],
      !!toastedNow.playerLinksWrapped,
      (on) => ({ playerLinksWrapped: on }),
    ),
  );
  // (the album art as a link too: on unless switched off)
  cardRow(
    linksCard,
    "Album art",
    statusLine("A click on the album art in Now Playing opens the playing album too"),
    toastedPills(
      [
        [false, "Off"],
        [true, "On"],
      ],
      toastedNow.artOpensAlbum !== false,
      (on) => ({ artOpensAlbum: on }),
    ),
  );
  invoke("library_status").then(paintLink).catch(() => {});
  const unlistenLink = await listen("library-status", (event) => {
    if (ticket !== wrappedTicket) return unlistenLink();
    paintLink(event.payload);
  });

  // The living queue (Toasted's own setting, shared; livequeue.rs), on a
  // page of its own: the switch, then how each zone takes part. The zones
  // are Roon's, live; one that took part and isn't there right now (a
  // phone whose Roon app is closed) stays listed under the name it had.
  const lqCard = card(
    "Living Queue",
    "One queue that follows you. Zones that take part all carry the queue of whichever one is playing. Press play on another of them and it carries on at the same song and the same second, and the zone you left is paused. Toasted has to be running for it to work.",
    pageOf.livequeue,
  );
  const lqModes = [
    ["off", "Off", "This zone takes no part. Toasted never touches its queue."],
    [
      "mirrored",
      "Mirrored",
      "The zone always shows the song that's playing, ready to carry on. Its queue is replaced at every song change, which can keep the zone's device awake for as long as music plays on another zone that takes part.",
    ],
    [
      "hide",
      "Hide Current",
      "The zone is left alone, so its device can sleep. Once the music has moved on from the song it was left in, it shows a silent Living Queue track in its place. Press play on it and it jumps to the song and second you were at.",
    ],
  ];
  const lqNow = { on: !!toastedNow.livingQueue, zones: { ...(toastedNow.livingQueueZones || {}) }, names: { ...(toastedNow.livingQueueNames || {}) } };
  let lqLive = [];
  let lqLink = !!toastedNow.libraryControls;
  // (the silent Living Queue track Hide Current shows, silenttrack.rs: until it's "ready", in Roon's
  // library, Hide Current can't be chosen; when Toasted can't put it there itself, the card says how to)
  let lqTrack = await invoke("living_queue_track_status").catch(() => ({ state: "unknown", message: "", file: "" }));
  const lqTrackBox = document.createElement("div");
  lqTrackBox.className = "settings-lq-track";
  // (the line under the switch: what the living queue is doing, livequeue.rs)
  const lqStatusBox = document.createElement("div");
  lqStatusBox.className = "settings-lq-status";
  lqStatusBox.hidden = true;
  const paintLqStatus = (st) => {
    lqStatusBox.hidden = !st || st.state === "off";
    if (lqStatusBox.hidden) return;
    const songs = (n) => `${n} song${n === 1 ? "" : "s"}`;
    const parts =
      st.state === "waiting"
        ? [["Waiting for a zone taking part to play."]]
        : st.state === "paused"
          ? [["Paused on "], [st.leader, true], [`: ${st.title}. Press play on any zone taking part to carry on.`]]
          : [["Following "], [st.leader, true], [`: ${st.title}${st.after != null ? `, ${songs(st.after)} after it` : ""}`]];
    lqStatusBox.replaceChildren();
    for (const [text, bold] of parts) {
      const part = document.createElement(bold ? "b" : "span");
      part.textContent = text;
      lqStatusBox.append(part);
    }
    if (st.note) {
      const note = document.createElement("span");
      note.className = `settings-lq-status-note${st.warn ? " warn" : ""}`;
      note.textContent = st.note;
      lqStatusBox.append(note);
    }
  };
  const lqRows = document.createElement("div");
  lqRows.className = "settings-lq-zones";
  // (phones with the companion app: Roon ARC as a zone, companion.rs, under a divider, Off or Hide Current)
  let lqPhones = await invoke("companion_devices").catch(() => []);
  // (pairing in dev builds only while the companion app is unreleased: a release says "Coming soon")
  const lqPairing = await invoke("companion_open").catch(() => false);
  let lqPairCode = null;
  const lqArcModes = [
    ["off", "Off", "ARC takes no part."],
    [
      "hide",
      "Hide Current",
      "ARC is left alone. Tap the Living Queue playlist in ARC and it carries on at the song and second you were at. (Mirrored can't be offered for ARC: changing its queue from outside starts it playing.)",
    ],
  ];
  const lqClock = (ms) => {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const lqPhoneLine = (phone, mode) => {
    const arc = phone.arc;
    const song = arc && arc.title ? `${arc.title} at ${lqClock(arc.positionMs)}` : "";
    if (!phone.online) {
      if (!phone.lastSeen) return "Not heard from yet. Open the companion app on the phone.";
      return song ? `Away, last on ${song}` : "Away";
    }
    if (mode === "hide" && lqTrack.state !== "ready") return "Waiting for the Living Queue track";
    if (!arc || !arc.title || arc.state === "none" || arc.state === "stopped") return "Connected, ARC isn't playing";
    const state = { playing: "Playing", paused: "Paused", buffering: "Loading" }[arc.state] || "Connected";
    return `${state}, ${song}`;
  };
  const saveLqZone = async (id, name, value) => {
    const zones = { ...lqNow.zones };
    const names = { ...lqNow.names };
    if (value === "off") {
      delete zones[id];
      delete names[id];
    } else {
      zones[id] = value;
      names[id] = name;
    }
    try {
      await invoke("update_settings", { changes: { livingQueueZones: zones, livingQueueNames: names }, shared: true });
      lqNow.zones = zones;
      lqNow.names = names;
      paintLq();
      wrappedToast("Saved");
    } catch (err) {
      wrappedToast(String(err));
    }
  };
  const paintLqPhones = () => {
    const divider = document.createElement("div");
    divider.className = "settings-lq-divider";
    divider.textContent = lqPairing || lqPhones.length ? "Roon ARC, through the companion app" : "Roon ARC";
    lqRows.append(divider);
    for (const phone of lqPhones) {
      const mode = lqNow.zones[phone.zoneId] === "hide" ? "hide" : "off";
      const pills = document.createElement("div");
      pills.className = "wrapped-tabs small";
      for (const [value, label, hint] of lqArcModes) {
        const pill = document.createElement("button");
        pill.className = `wrapped-tab${value === mode ? " selected" : ""}`;
        pill.textContent = label;
        const blocked = value === "hide" && lqNow.on && lqLink && lqTrack.state !== "ready";
        if (blocked) pill.classList.add("unavailable");
        hoverTip(pill, blocked ? "Not available yet: Hide Current needs the silent Living Queue track in your Roon library. See the note at the top of this card." : hint);
        pill.addEventListener("click", () => {
          if (value !== mode && !blocked) saveLqZone(phone.zoneId, phone.name, value);
        });
        pills.append(pill);
      }
      const forget = document.createElement("button");
      forget.className = "wrapped-button small settings-lq-forget";
      forget.textContent = "Forget";
      hoverTip(forget, "Unpairs the phone. It has to be paired again to take part.");
      forget.addEventListener("click", async () => {
        try {
          lqPhones = await invoke("companion_forget", { zoneId: phone.zoneId });
          paintLq();
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      const side = document.createElement("div");
      side.className = "settings-lq-side";
      side.append(pills, forget);
      const line = cardRow(lqRows, `ARC on ${phone.name}`, statusLine(lqPhoneLine(phone, mode)), side);
      line.classList.toggle("away", !phone.online);
    }
    if (!lqPairing) {
      if (!lqPhones.length) {
        const soon = document.createElement("div");
        soon.className = "settings-lq-pair";
        soon.textContent = "Coming soon";
        lqRows.append(soon);
      }
      return;
    }
    const pair = document.createElement("div");
    pair.className = "settings-lq-pair";
    const text = document.createElement("span");
    const code = document.createElement("span");
    code.className = "settings-lq-pair-code";
    const shown = lqPairCode && lqPairCode.until > Date.now() ? lqPairCode.code : "";
    code.textContent = shown ? `${shown.slice(0, 3)} ${shown.slice(3)}` : "...";
    text.append(lqPhones.length ? "Pair another phone: in the companion app, enter " : "Pair a phone: in the companion app, enter ", code);
    const fresh = document.createElement("button");
    fresh.className = "wrapped-button small";
    fresh.textContent = "New code";
    fresh.addEventListener("click", () => lqFetchCode(true));
    pair.append(text, fresh);
    lqRows.append(pair);
    if (!shown) lqFetchCode(false);
  };
  const lqFetchCode = async (fresh) => {
    try {
      const got = await invoke("companion_pair_code", { fresh });
      lqPairCode = { code: got.code, until: Date.now() + got.seconds * 1000 };
      paintLq();
    } catch (err) {
      console.error(err);
    }
  };
  // (a change made elsewhere: in Toasted's Settings, or from the phone's own switch)
  const unlistenLqSettings = await listen("settings-changed", (event) => {
    if (ticket !== wrappedTicket) return unlistenLqSettings();
    const s = event.payload || {};
    lqNow.on = !!s.livingQueue;
    lqNow.zones = { ...(s.livingQueueZones || {}) };
    lqNow.names = { ...(s.livingQueueNames || {}) };
    if (lqSetLink) lqSetLink(!!s.libraryControls);
    else paintLq();
  });
  const unlistenPhones = await listen("companion-devices", (event) => {
    if (ticket !== wrappedTicket) return unlistenPhones();
    lqPhones = event.payload || [];
    paintLq();
  });
  const paintLq = () => {
    lqRows.replaceChildren();
    lqRows.classList.toggle("off", !lqNow.on || !lqLink);
    const rows = lqLive.map((zone) => ({ id: zone.zoneId, name: zone.name, zone }));
    for (const id of Object.keys(lqNow.zones).filter((id) => !id.startsWith("arc:"))) {
      if (!rows.some((row) => row.id === id)) rows.push({ id, name: lqNow.names[id] || "A zone that's gone", zone: null });
    }
    if (!rows.length) {
      lqRows.append(statusLine("No zones yet. They show here once Roon is connected."));
    }
    for (const row of rows) {
      const mode = lqNow.zones[row.id] || "off";
      const state = !row.zone ? "Not available right now" : mode === "off" ? "Not taking part" : row.zone.state === "playing" ? "Playing" : mode === "hide" && lqTrack.state !== "ready" ? "Waiting for the Living Queue track" : mode === "mirrored" ? "Mirrored" : "Hidden until you press play";
      const pills = document.createElement("div");
      pills.className = "wrapped-tabs small";
      for (const [value, label, hint] of lqModes) {
        const pill = document.createElement("button");
        pill.className = `wrapped-tab${value === mode ? " selected" : ""}`;
        pill.textContent = label;
        const blocked = value === "hide" && lqNow.on && lqLink && lqTrack.state !== "ready";
        if (blocked) pill.classList.add("unavailable");
        hoverTip(pill, blocked ? "Not available yet: Hide Current needs the silent Living Queue track in your Roon library. See the note at the top of this card." : hint);
        pill.addEventListener("click", async () => {
          if (value === mode || blocked) return;
          const zones = { ...lqNow.zones };
          const names = { ...lqNow.names };
          if (value === "off") {
            delete zones[row.id];
            delete names[row.id];
          } else {
            zones[row.id] = value;
            names[row.id] = row.name;
          }
          try {
            await invoke("update_settings", { changes: { livingQueueZones: zones, livingQueueNames: names }, shared: true });
            lqNow.zones = zones;
            lqNow.names = names;
            paintLq();
            wrappedToast("Saved");
          } catch (err) {
            wrappedToast(String(err));
          }
        });
        pills.append(pill);
      }
      const line = cardRow(lqRows, row.name, statusLine(state), pills);
      line.classList.toggle("away", !row.zone);
    }
    paintLqPhones();
  };
  const lqSwitch = toastedPills(
    [
      [false, "Off"],
      [true, "On"],
    ],
    lqNow.on,
    (on) => ({ livingQueue: on }),
    (on) => {
      lqNow.on = on;
      paintLqTrack();
    },
  );
  // (it runs on the Hearts & Library link, which Wrapped can be used
  // without: with the link off the switch is greyed, shows Off and says why)
  const lqNote = document.createElement("span");
  lqNote.className = "settings-lq-requires";
  lqNote.textContent = "Requires Hearts & Library";
  lqSetLink = (on) => {
    lqLink = !!on;
    lqSwitch.classList.toggle("needs-link", !lqLink);
    lqNote.hidden = lqLink;
    const shown = lqNow.on && lqLink;
    [...lqSwitch.children].forEach((pill, i) => pill.classList.toggle("selected", (i === 1) === shown));
    paintLqTrack();
  };
  const lqSide = document.createElement("div");
  lqSide.className = "settings-lq-side";
  lqSide.append(lqSwitch, lqNote);
  lqCard.head.append(lqSide);
  const paintLqTrack = () => {
    const working = lqTrack.state === "working";
    const needed = lqTrack.state === "needed";
    lqTrackBox.replaceChildren();
    lqTrackBox.hidden = !lqNow.on || !lqLink || !(working || needed);
    lqTrackBox.classList.toggle("working", working);
    if (!lqTrackBox.hidden) {
      const message = document.createElement("p");
      message.textContent = lqTrack.message;
      lqTrackBox.append(message);
      if (needed) {
        if (lqTrack.file) {
          const file = document.createElement("p");
          file.className = "settings-lq-track-file";
          file.textContent = lqTrack.file;
          lqTrackBox.append(file);
        }
        const actions = document.createElement("div");
        actions.className = "settings-lq-track-actions";
        for (const [label, command, tip] of [
          ["Choose music folder", "living_queue_track_pick", "Point Toasted at the folder Roon keeps your music in. It puts the track there for you."],
          ["Show the file", "living_queue_track_reveal", "Opens the folder with the file in it, for copying into your Roon music folder"],
          ["Check again", "living_queue_track_check", "Has Roon rescan its music folders and looks for the track again"],
        ]) {
          const button = document.createElement("button");
          button.className = "wrapped-button small";
          button.textContent = label;
          hoverTip(button, tip);
          button.addEventListener("click", async () => {
            try {
              const now = await invoke(command);
              if (now) {
                lqTrack = now;
                paintLqTrack();
              }
            } catch (err) {
              wrappedToast(String(err));
            }
          });
          actions.append(button);
        }
        lqTrackBox.append(actions);
      }
    }
    paintLq();
  };
  lqCard.append(lqStatusBox, lqTrackBox, lqRows);
  paintLqStatus(await invoke("living_queue_status").catch(() => null));
  const unlistenLqStatus = await listen("living-queue-status", (event) => {
    if (ticket !== wrappedTicket) return unlistenLqStatus();
    paintLqStatus(event.payload);
  });
  const unlistenLqTrack = await listen("living-queue-track", (event) => {
    if (ticket !== wrappedTicket) return unlistenLqTrack();
    lqTrack = event.payload;
    paintLqTrack();
  });
  lqSetLink(lqLink);
  const lqZonesNow = (payload) => {
    // (ARC on a phone is in the player's zones too, but has its own place on this page, under the divider)
    lqLive = (payload?.zones || []).filter((z) => !z.zoneId.startsWith("arc:")).sort((a, b) => a.name.localeCompare(b.name));
    paintLq();
  };
  invoke("roon_zones").then(lqZonesNow).catch(() => paintLq());
  const unlistenLq = await listen("roon-zones", (event) => {
    if (ticket !== wrappedTicket) return unlistenLq();
    lqZonesNow(event.payload);
  });

  // Onboarding on or off (off by itself once every page's walkthrough
  // has been seen; on again shows them all once more): at the end of
  // General (Toasted's own settings open from the list on the left)
  const onboardCard = card("Onboarding", "A walkthrough of each page the first time you open it: one part lit at a time, with a word about it. It switches itself off once you've seen every page.");
  const onboardRow = document.createElement("div");
  onboardRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${onboarding.on === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", () => {
      if (onboarding.on === value) return;
      if (value) onboardingReset();
      setOnboarding(value);
    });
    onboardRow.append(pill);
  }
  onboardCard.head.append(onboardRow);

  // General opens with the tiers that are working, at a glance (each
  // one's own words on hover; a click goes to their page)
  // Advanced: Last.fm on or off, and a key of the user's own in place of Toasted's access
  const advancedCard = card("Advanced", "Things most people can leave as they are.");
  const fmRow = document.createElement("div");
  fmRow.className = "wrapped-tabs small";
  for (const [value, label] of [
    [false, "Off"],
    [true, "On"],
  ]) {
    const pill = document.createElement("button");
    pill.className = `wrapped-tab${lastfmOn() === value ? " selected" : ""}`;
    pill.textContent = label;
    pill.addEventListener("click", async () => {
      if (lastfmOn() === value) return;
      await save({ lastfmOn: value });
      // (tier 1's badge and the notes that speak of Last.fm follow it)
      redrawSettingsInPlace();
    });
    fmRow.append(pill);
  }
  cardRow(
    advancedCard,
    "Use Last.fm",
    statusLine(
      "Genre tags, similar artists, Popular songs and your scrobble history come from Last.fm. Toasted asks through a small server of its own, which holds the key Last.fm requires. That server counts requests and roughly how many installs use it, and keeps no record of what was asked or who asked. Off: Last.fm isn't asked at all, and tags come from MusicBrainz only.",
    ),
    fmRow,
    "icon",
  );
  const ownKeyBox = document.createElement("div");
  ownKeyBox.className = "advanced-own-key";
  const ownKeyNote = wrappedNote("", "wrapped-note small");
  ownKeyNote.append(
    "With a Last.fm Pro account you can have Toasted ask Last.fm directly with your own API key (",
    link("https://www.last.fm/api/accounts", "your keys"),
    "). Without Pro, Last.fm turns the key away and Toasted uses its own access.",
  );
  ownKeyBox.append(ownKeyNote, lastfmRow, lastfmRefused);
  if (settingsFolds.ownKey === undefined) settingsFolds.ownKey = !!wrappedSettings.lastfmKey;
  ownKeyBox.hidden = !settingsFolds.ownKey;
  const ownKeyToggle = button(settingsFolds.ownKey ? "Hide" : "Use my own key", () => {
    settingsFolds.ownKey = !settingsFolds.ownKey;
    ownKeyBox.hidden = !settingsFolds.ownKey;
    ownKeyToggle.textContent = settingsFolds.ownKey ? "Hide" : "Use my own key";
  });
  cardRow(advancedCard, "Last.fm key", statusLine(wrappedSettings.lastfmKey ? "Your own key is set" : "Toasted's own access. Nothing to set up"), ownKeyToggle);
  advancedCard.append(ownKeyBox);

  const tiersCard = card("Wrapped Discovery", "The tiers that pick your Discover lists. Each adds to the one before it; set them up on the Wrapped Discovery page.");
  // (the same strip as Deep Dive's: a light, the tier and what it does;
  // green with everything it uses, yellow with a part missing, dark while
  // it isn't set up, which its words then say)
  const chips = document.createElement("div");
  chips.className = "tier-strip compact settings-tier-strip";
  const toDiscovery = () => {
    showWrappedSettingsPage("discovery");
    wrappedBody.scrollTop = 0;
  };
  if (discoveryOn) {
    for (const t of tierStates) {
      const missing = t.on ? tierMissing(t.level, "weekly") : null;
      const seg = document.createElement("button");
      seg.className = `tier-seg${t.on ? " on fixed" : " off unready"}`;
      const head = document.createElement("span");
      head.className = "tier-seg-title";
      const light = document.createElement("span");
      light.className = `tier-light${t.on ? (missing ? " part" : " full") : ""}`;
      if (missing) hoverTip(light, missing);
      const label = document.createElement("span");
      label.textContent = `Tier ${t.level}`;
      head.append(light, label);
      const words = document.createElement("span");
      words.className = "tier-seg-words";
      words.textContent = t.on ? TIER_WORDS.dive[t.level - 1] : t.state;
      seg.append(head, words);
      seg.title = `${t.title}: ${t.state}. Click for its setup`;
      seg.addEventListener("click", toDiscovery);
      chips.append(seg);
    }
  } else {
    const seg = document.createElement("button");
    seg.className = "tier-seg off unready";
    const head = document.createElement("span");
    head.className = "tier-seg-title";
    const light = document.createElement("span");
    light.className = "tier-light";
    const label = document.createElement("span");
    label.textContent = "Off";
    head.append(light, label);
    const words = document.createElement("span");
    words.className = "tier-seg-words";
    words.textContent = "Wrapped Discovery is switched off";
    seg.append(head, words);
    seg.addEventListener("click", toDiscovery);
    chips.append(seg);
  }
  tiersCard.head.append(chips);

  // General, in order: the tiers at a glance, how Wrapped looks, how it
  // works
  const group = (title) => {
    const h = document.createElement("div");
    h.className = "settings-group-title";
    h.textContent = title;
    return h;
  };
  // A Custom profile: a line on top says whose settings these are, with
  // the way to the shared ones behind them (and back)
  if (wrappedSettings?.sharedGeneral) {
    const who = currentProfile()?.name || "this profile";
    const banner = document.createElement("div");
    banner.className = "settings-scope";
    const words = document.createElement("div");
    words.className = "settings-scope-words";
    const title = document.createElement("div");
    title.className = "settings-scope-title";
    title.textContent = sharedMode() ? "Default settings" : `Settings for ${who}`;
    const note = document.createElement("div");
    note.className = "settings-scope-note";
    note.textContent = sharedMode()
      ? `Shared by every profile set to Default. ${who} has its own, so changes here don't show while it's in use.`
      : "Look and Behavior below are this profile's own.";
    words.append(title, note);
    const swap = button(sharedMode() ? `Back to ${who}'s` : "Edit Default", () => {
      settingsEditShared = !sharedMode();
      redrawSettingsInPlace();
    });
    banner.append(words, swap);
    left.append(banner);
  }
  left.append(
    tiersCard,
    group("Look"),
    sizeCard,
    colorsCard,
    group("Behavior"),
    sideCard,
    linksCard,
    genresCard,
    similarCard,
    onboardCard,
  );

  // The choices are lit like the ones in Toasted's own Settings: whichever
  // side is picked is in the accent, and only a picked "Off" stays plain.
  // An "Off" is known by its word (here, and on any pill a card adds
  // later)
  const markOffs = (root) => {
    for (const tab of root.querySelectorAll?.(".wrapped-tab") ?? []) tab.classList.toggle("off-side", tab.textContent.trim().toLowerCase() === "off");
  };
  markOffs(columns);
  new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) if (node.nodeType === 1) markOffs(node.matches?.(".wrapped-tab") ? node.parentNode : node);
  }).observe(columns, { childList: true, subtree: true });
};

// A genre (Roon's): what of yours is in it (its sub-genres' too, as Roon
// counts them), artists or albums, like the library's own pages; and
// Roon's picks for it (top and recommended artists and albums, new
// releases), which aren't limited to your library
const genreLibrary = new Map(); // "artists:" or "albums:" + genre name -> the list (kept for the session)
async function genreLibraryList(kind, name) {
  const key = `${kind}:${name}`;
  if (!genreLibrary.has(key)) {
    genreLibrary.set(key, await invoke(kind === "artists" ? "library_genre_artists" : "library_genre_albums", { name }));
  }
  return genreLibrary.get(key);
}

WRAPPED_PAGES.genre = async function (entry) {
  wrappedHeading(entry.name, "Genre");
  if (wrappedNeedsLibrary()) return;
  const ticket = ++wrappedTicket;
  entry.section ||= "artists";
  entry.sorts ||= { artists: {}, albums: {} };
  entry.filter ||= "";
  const sections = document.createElement("div");
  sections.className = "wrapped-tabs";
  const sectionTabs = [
    ["artists", "Artists in your library"],
    ["albums", "Albums in your library"],
    ["picks", "Roon's picks"],
  ].map(([key, label]) => {
    const tab = document.createElement("button");
    tab.className = "wrapped-tab";
    tab.dataset.section = key;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      if (entry.section === key) return;
      entry.section = key;
      draw();
    });
    sections.append(tab);
    return tab;
  });
  const head = document.createElement("div");
  head.className = "wrapped-tabs-row";
  head.append(sections);
  const body = document.createElement("div");
  wrappedBody.append(head, body);
  let drawn = 0;

  const draw = async () => {
    const mine = ++drawn;
    for (const tab of sectionTabs) tab.classList.toggle("selected", tab.dataset.section === entry.section);
    body.replaceChildren(wrappedNote("Loading..."));
    if (entry.section === "picks") return drawPicks(mine);
    const kind = entry.section;
    let list;
    try {
      list = await genreLibraryList(kind, entry.name);
    } catch (err) {
      if (ticket === wrappedTicket && mine === drawn) body.replaceChildren(wrappedNote(String(err)));
      return;
    }
    if (ticket !== wrappedTicket || mine !== drawn) return;
    body.replaceChildren();
    (kind === "artists" ? drawArtists : drawAlbums)(list);
  };

  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const shelfRow = (tabs, filter, page, show) => {
    const row = document.createElement("div");
    row.className = "wrapped-tabs-row";
    row.append(tabs, filter, wrappedShelfControls(page, show));
    return row;
  };
  const filterBox = (placeholder, show) => {
    const filter = wrappedFilter(placeholder, (text) => {
      entry.filter = text;
      show();
    });
    filter.value = entry.filter;
    return filter;
  };

  const drawArtists = (artists) => {
    const sortEntry = entry.sorts.artists;
    const sorts = {
      artist: byArtistSort,
      albums: (a, b) => (a.albumCount || 0) - (b.albumCount || 0) || byName(b.name, a.name),
      year: (a, b) => (a.beginYear || 0) - (b.beginYear || 0) || byName(a.name, b.name),
    };
    const missing = { year: shelfLast((a) => a.beginYear) };
    const first = { artist: "up", albums: "down", year: "down" };
    shelfSortStart("genreartists", sortEntry, sorts, first, "albums");
    const holder = document.createElement("div");
    const pick = (key) => {
      shelfSortPick("genreartists", sortEntry, key, first);
      show();
    };
    const tabs = wrappedShelfTabs(
      sortEntry,
      [
        ["albums", "By albums"],
        ["artist", "By artist"],
        ["year", "By year"],
      ],
      pick,
    );
    const show = () => {
      tabs.paint(shelfView("genreartists").view);
      const f = entry.filter.toLowerCase();
      const list = shelfSorted(f ? artists.filter((a) => a.name.toLowerCase().includes(f)) : artists.slice(), sortEntry, sorts, missing);
      wrappedHeading(entry.name, `Genre · ${list.length.toLocaleString()} ${f ? "matching " : ""}artist${list.length === 1 ? "" : "s"} in your library`);
      holder.replaceChildren(
        wrappedShelf(
          "genreartists",
          list.map((a) => {
            const albums = a.albumCount ? `${a.albumCount} album${a.albumCount === 1 ? "" : "s"}` : "";
            return {
              handle: a.handle,
              title: a.name,
              sub: albums,
              cells: { year: a.beginYear ? String(a.beginYear) : "", albums },
              imageKey: artistPictures(a),
              round: true,
            };
          }),
          openArtist,
          [
            { id: "artist", head: "Artist", width: "minmax(0, 2fr)", sort: "artist", title: true },
            { id: "year", head: "Started", width: "76px", center: true, sort: "year" },
            { id: "albums", head: "Albums", width: "92px", center: true, sort: "albums" },
          ],
          { entry: sortEntry, onSort: pick },
        ),
      );
      if (!list.length) holder.replaceChildren(wrappedNote(f ? "No artist by that name." : "Nothing of yours in this genre."));
    };
    body.append(shelfRow(tabs, filterBox("Filter artists", show), "genreartists", show), holder);
    show();
  };

  const drawAlbums = (albums) => {
    const sortEntry = entry.sorts.albums;
    const labelOf = (a) => (a.labels || [])[0] || "";
    const sorts = {
      title: (a, b) => byName(a.title, b.title) || byName(a.artist, b.artist),
      artist: (a, b) => byName(a.artist, b.artist) || (a.year || 0) - (b.year || 0) || byName(a.title, b.title),
      year: (a, b) => (a.year || 0) - (b.year || 0) || byName(a.artist, b.artist) || byName(a.title, b.title),
    };
    const missing = { year: shelfLast((a) => a.year) };
    const first = { title: "up", artist: "up", year: "down" };
    shelfSortStart("genrealbums", sortEntry, sorts, first, "artist");
    const holder = document.createElement("div");
    const pick = (key) => {
      shelfSortPick("genrealbums", sortEntry, key, first);
      show();
    };
    const tabs = wrappedShelfTabs(
      sortEntry,
      [
        ["artist", "By artist"],
        ["title", "By title"],
        ["year", "By year"],
      ],
      pick,
    );
    const show = () => {
      tabs.paint(shelfView("genrealbums").view);
      const f = entry.filter.toLowerCase();
      const matches = (a) => a.title.toLowerCase().includes(f) || a.artist.toLowerCase().includes(f);
      const list = shelfSorted(f ? albums.filter(matches) : albums.slice(), sortEntry, sorts, missing);
      wrappedHeading(entry.name, `Genre · ${list.length.toLocaleString()} ${f ? "matching " : ""}album${list.length === 1 ? "" : "s"} in your library`);
      holder.replaceChildren(
        wrappedShelf(
          "genrealbums",
          list.map((a) => ({
            handle: a.handle,
            title: a.title,
            sub: [a.artist, a.year].filter(Boolean).join(" · "),
            cells: { artist: a.artist, label: labelOf(a), year: a.year ? String(a.year) : "" },
            imageKey: a.imageKey,
          })),
          openAlbum,
          [
            { id: "title", head: "Album", width: "minmax(0, 2fr)", sort: "title", title: true },
            { id: "artist", head: "Artist", width: "minmax(0, 1.4fr)", sort: "artist" },
            { id: "label", head: "Label", width: "minmax(0, 1.1fr)" },
            { id: "year", head: "Year", width: "64px", center: true, sort: "year" },
          ],
          { entry: sortEntry, onSort: pick },
        ),
      );
      if (!list.length) holder.replaceChildren(wrappedNote(f ? "No album by that name." : "Nothing of yours in this genre."));
    };
    body.append(shelfRow(tabs, filterBox("Filter albums or artists", show), "genrealbums", show), holder);
    show();
  };

  const drawPicks = async (mine) => {
    wrappedHeading(entry.name, "Genre · Roon's picks, from all of Roon");
    let page;
    try {
      page = await invoke("library_genre_page", { name: entry.name });
    } catch (err) {
      if (ticket === wrappedTicket && mine === drawn) body.replaceChildren(wrappedNote(String(err)));
      return;
    }
    if (ticket !== wrappedTicket || mine !== drawn) return;
    body.replaceChildren();
    const any = [
      wrappedPicks(body, "Top artists", page.topArtists.map(artistItem), openArtist),
      wrappedPicks(body, "Artists Roon recommends", page.recommendedArtists.map(artistItem), openArtist),
      wrappedPicks(body, "Top albums", page.topAlbums.map(albumItem), openAlbum),
      wrappedPicks(body, "Albums Roon recommends", page.recommendedAlbums.map(albumItem), openAlbum),
      wrappedPicks(body, "New releases", page.newReleases.map(albumItem), openAlbum),
    ].some(Boolean);
    if (!any) body.append(wrappedNote("Roon has nothing to show for this genre."));
  };

  draw();
};

// "Open in Roon": Roon's own search run for the name (wrapper.rs types it
// into Roon's search box); the page closes so Roon's results show. (The
// Core's share links were tried first: GetShareLink answers NotFound.)
const OPEN_IN_ROON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';
function wrappedOpenInRoon(text, pick) {
  return wrappedIconButton(OPEN_IN_ROON_ICON, "Open in Roon", async () => {
    // The page stays, with a spinner, while Roon is searched and the exact
    // result clicked behind it (read off the results page); then it closes
    // onto Roon's page (or its results, when nothing matched exactly)
    wrappedBusy(`Opening ${pick} in Roon...`);
    let picked = false;
    let failed = null;
    try {
      picked = await invoke("wrapper_open_in_roon", { text, pick });
    } catch (err) {
      failed = String(err);
    }
    wrappedBusy(null);
    if (failed) return wrappedToast(failed);
    setWrappedOpen(false);
    if (!picked) wrapperToast(`Roon's results for ${text}; nothing matched "${pick}" exactly.`);
  });
}

// A spinner over the Wrapped page while something takes a moment
// A question over the page, like a warning: its title, a line of text
// and the choices (`actions`: { value, label, kind "danger" }); resolves
// to the chosen value (null for Cancel, Escape or a click outside)
function wrappedConfirm({ title, text, actions }) {
  return new Promise((resolve) => {
    wrapped.querySelector(".wrapped-dialog-back")?.remove();
    const back = document.createElement("div");
    back.className = "wrapped-dialog-back";
    const box = document.createElement("div");
    box.className = "wrapped-dialog";
    box.setAttribute("role", "alertdialog");
    const head = document.createElement("div");
    head.className = "wrapped-dialog-title";
    head.textContent = title;
    box.append(head);
    if (text) box.append(wrappedNote(text, "wrapped-note small"));
    const row = document.createElement("div");
    row.className = "wrapped-dialog-actions";
    const finish = (value) => {
      document.removeEventListener("keydown", onKey, true);
      back.remove();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        finish(null);
      }
    };
    let first = null;
    for (const a of actions) {
      const btn = document.createElement("button");
      btn.className = `wrapped-button${a.kind ? ` ${a.kind}` : ""}`;
      btn.textContent = a.label;
      btn.addEventListener("click", () => finish(a.value));
      row.append(btn);
      if (a.value == null) first = btn;
    }
    box.append(row);
    back.append(box);
    back.addEventListener("pointerdown", (event) => {
      if (event.target === back) finish(null);
    });
    document.addEventListener("keydown", onKey, true);
    wrapped.append(back);
    (first || row.lastChild)?.focus();
  });
}

function wrappedBusy(text) {
  let busy = wrapped.querySelector(".wrapped-busy:not(.dive-busy)");
  if (!text) {
    busy?.remove();
    return;
  }
  if (!busy) {
    busy = document.createElement("div");
    busy.className = "wrapped-busy";
    busy.innerHTML = '<div class="wrapped-spinner"></div><div class="wrapped-busy-text"></div>';
    wrapped.append(busy);
  }
  busy.querySelector(".wrapped-busy-text").textContent = text;
}

// The playlists Wrapped makes are named with this, so they're told apart
const WRAPPED_PREFIX = "Wrapped: ";
// The weekly ones (discover.rs) carry their own names, dated copies too
const WEEKLY_NAMES = ["🌟 Discover Weekly", "💎 Library Rediscover", "🧠 "];
const isWrappedPlaylist = (p) => p.name.startsWith(WRAPPED_PREFIX) || WEEKLY_NAMES.some((n) => p.name.startsWith(n));
// This week's Discover lists: the two with the bare names (an older week's
// copy has its date after the name). Always first wherever playlists are
// listed, in this order, with a line under them
const THIS_WEEK_NAMES = ["🌟 Discover Weekly", "💎 Library Rediscover"];
// (once more profiles than one get the lists, each list carries whose it
// is, "🌟 Discover Weekly: Vulkandr": the ones on top are the ones of the
// profile in use)
// (a list with the plain name is the account's first profile's: it had
// the lists before any other profile did, and until its next one is made
// that list keeps its plain name)
const thisWeekNames = () => {
  const who = currentProfile();
  if (!who) return THIS_WEEK_NAMES.map((name) => [name]);
  const first = profileState.profiles[0]?.id === who.id;
  return THIS_WEEK_NAMES.map((name) => (first ? [`${name}: ${who.name}`, name] : [`${name}: ${who.name}`]));
};
const isThisWeeksList = (p) => thisWeekNames().flat().includes(p.name.trim());
const thisWeeksLists = (list) =>
  thisWeekNames()
    .map((names) => names.map((name) => list.find((p) => p.name.trim() === name)).find(Boolean))
    .filter(Boolean);
// Newest first, as Roon lists them (by when each was last changed: the
// only date a playlist carries; ones without a date keep their place at
// the end)
const newestPlaylistsFirst = (list) => [...list].sort((a, b) => (b.modifiedAt ?? -Infinity) - (a.modifiedAt ?? -Infinity));
const PLAYLIST_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 12H3"/><path d="M16 6H3"/><path d="M16 18H3"/><path d="M18 9v6"/><path d="M21 12h-6"/></svg>';
const TRASH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';

// One weekly list on the Discover page: the two dated copies small on
// top, the current one large with Play and Build now
function discoverColumn(which, title, blurb, built, building, failed, status) {
  const column = document.createElement("section");
  column.className = "discover-column";
  const head = document.createElement("div");
  head.className = "discover-head";
  const name = document.createElement("h3");
  name.textContent = title;
  head.append(name, wrappedNote(blurb, "wrapped-note small"));
  column.append(head);

  // (always the same five parts, so the two columns line up part by part:
  // the heading, the dated copies, this week's card, the build button and
  // the Fine Tuning; wrapper.css lays them out as one grid)
  const [current, ...older] = built;
  const row = document.createElement("div");
  row.className = "discover-old";
  for (const copy of older) row.append(discoverCard(copy, false, which));
  column.append(row);
  if (current) column.append(discoverCard(current, true, which));
  else column.append(wrappedNote("Not built yet: the first one comes the next time Toasted starts, then every Monday. Or build it now.", "wrapped-note discover-empty"));

  const build = document.createElement("button");
  build.className = "wrapped-button discover-build";
  build.textContent = building === which ? "Building..." : current ? "Rebuild now" : "Build now";
  build.disabled = !!building;
  build.title = current ? "Build this week's list again (the one now becomes a dated copy)" : "Build the list now";
  build.addEventListener("click", () => discoverBuild(which, title));
  const actions = document.createElement("div");
  actions.className = "discover-actions";
  actions.append(build);
  // (why the last build didn't make a new list; the details are in
  // discover-log.txt in the app data folder)
  if (failed && building !== which) actions.append(wrappedNote(`The last build didn't finish: ${failed}`, "wrapped-note error"));
  column.append(actions);
  column.append(status ? discoverAskPanel(status, which) : document.createElement("div"));
  return column;
}

// ----- Fine Tuning: asking Discover Weekly for something -----
// What's typed so far, per list (kept while the page redraws)
const discoverAskText = { weekly: "", rediscover: "" };

const TUNE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><defs><clipPath id="tune-cut"><path clip-rule="evenodd" d="M-2 -2h28v28H-2z M17 10.7a6.3 6.3 0 1 0 0 12.6a6.3 6.3 0 1 0 0-12.6z"/></clipPath></defs><g clip-path="url(#tune-cut)"><g transform="scale(0.75)" stroke-width="2.67"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.967 17.484A4 4 0 0 1 18 18"/></g></g><g transform="translate(11 11.05) scale(0.5)" stroke-width="4"><path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/></g></svg>';
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

// Fine Tuning, under Build now: what you'd like the next Discover Weekly
// to bring, in your own words; then the requests standing, each for the
// next list or, with Permanent, every one
// The tiers: one strip of three, each part its tier, whether it's on and a
// few words on what it does. Discover Weekly's (in Fine Tuning): tier 1
// always runs, a click switches tier 2 or 3 for the list. Deep Dive's
// (small, in the picks' corner): tiers 1 and 2 always run (tier 2 is what
// makes a Deep Dive), a click switches tier 3. A tier not set up says so
// and takes you to Settings. Each has a light: green when on with all it
// uses, yellow when on but missing a part (its hover says which), unlit
// when off.
const TIER_WORDS = {
  weekly: ["Listeners and tags", "Judged by AI", "Picks by sound"],
  dive: ["Listeners and tags", "Made by AI", "Picks by sound"],
};
const TIER_FIXED = { weekly: [1], dive: [1, 2] };
const tierSetting = (which, n) => (which === "dive" ? "diveTier3" : `weeklyTier${n}`);
// Whether Last.fm is asked at all (Wrapped's Settings, General, Advanced; on unless switched off). No key
// is needed for it: Toasted has access of its own (lastfm.rs).
function lastfmOn() {
  try {
    return wrappedSettings?.lastfmOn !== false;
  } catch {
    // (asked before the settings are read, early in the page's start)
    return true;
  }
}
// What an on tier still lacks: tier 1 Last.fm switched on, tier 2 a Discogs token
function tierMissing(n, which) {
  const s = wrappedSettings || {};
  if (n === 1 && !lastfmOn()) {
    return which === "dive"
      ? "Missing: Last.fm, which is switched off (Settings, General, Advanced), for the listeners of your picks' artists. New artists come from tier 2 alone without it."
      : "Missing: Last.fm, which is switched off (Settings, General, Advanced). Discover Weekly finds new artists through Last.fm's listeners, so it can't be built without it.";
  }
  if (n === 2 && !s.discogsToken?.trim()) return "Missing: a Discogs token (in Settings), for Discogs' styles of each album. It works without one, but the picks are smarter with it.";
  return null;
}
function tierStrip(status, which) {
  const strip = document.createElement("div");
  strip.className = `tier-strip${which === "dive" ? " compact" : ""}`;
  const words = TIER_WORDS[which] || TIER_WORDS.weekly;
  const fixedOnes = TIER_FIXED[which] || TIER_FIXED.weekly;
  for (const n of [1, 2, 3]) {
    const fixed = fixedOnes.includes(n);
    const ready = n === 1 || (n === 2 ? !!status.tier2 : !!status.tier3);
    const on = ready && (fixed || wrappedSettings?.[tierSetting(which, n)] !== false);
    const missing = on ? tierMissing(n, which) : null;
    const seg = document.createElement("button");
    seg.className = `tier-seg${on ? " on" : " off"}${fixed ? " fixed" : ""}${ready ? "" : " unready"}`;
    const t = document.createElement("span");
    t.className = "tier-seg-title";
    const light = document.createElement("span");
    light.className = `tier-light${on ? (missing ? " part" : " full") : ""}`;
    if (missing) hoverTip(light, missing);
    const label = document.createElement("span");
    label.textContent = which === "dive" ? `Tier ${n}` : `Tier ${n} · ${fixed ? "Always on" : on ? "On" : "Off"}`;
    t.append(light, label);
    const d = document.createElement("span");
    d.className = "tier-seg-words";
    d.textContent = !ready ? "Set up in Settings" : words[n - 1];
    seg.append(t, d);
    if (!ready) {
      seg.title = n === 2 ? "Tier 2 needs a language model: Wrapped's Settings" : "Tier 3 needs its models downloaded: Wrapped's Settings";
      seg.addEventListener("click", () => openWrappedPage({ page: "settings" }));
    } else if (fixed) {
      seg.title = which === "dive" ? (n === 2 ? "Tier 2 makes the Deep Dive; it always runs" : "Tier 1 always runs") : "Tier 1 makes the list; it always runs";
    } else {
      const what = which === "dive" ? "Deep Dive" : "this list";
      seg.title = on ? `Click to switch it off for ${what}` : `Click to switch it on for ${what}`;
      seg.addEventListener("click", async () => {
        try {
          wrappedSettings = await invoke("wrapped_settings_update", { changes: { [tierSetting(which, n)]: !on } });
          strip.replaceWith(tierStrip(status, which));
        } catch (err) {
          wrappedToast(String(err));
        }
      });
    }
    strip.append(seg);
  }
  return strip;
}

function discoverAskPanel(status, which = "weekly") {
  const panel = document.createElement("section");
  panel.className = "discover-ask";
  const redraw = (next) => panel.replaceWith(discoverAskPanel(next, which));
  const rediscover = which === "rediscover";
  const requests = rediscover ? status.rediscoverRequests : status.requests;
  const button = (className, html, label, onClick) => {
    const b = document.createElement("button");
    b.className = className;
    b.innerHTML = html;
    if (label) b.setAttribute("aria-label", label);
    b.addEventListener("click", onClick);
    return b;
  };

  const head = document.createElement("div");
  head.className = "discover-ask-head";
  head.innerHTML = TUNE_ICON;
  const title = document.createElement("h4");
  title.textContent = "Fine Tuning";
  head.append(title);
  panel.append(
    head,
    wrappedNote(
      rediscover
        ? "Tell the next Library Rediscover what to dig up from your library, in your own words: a sound, an era, a mood. It takes a third of the list; say \"all\" or \"only\" and it takes the whole list."
        : "Tell the next Discover Weekly what you'd like, in your own words: more of a sound, less of something, an era.",
      "wrapped-note small",
    ),
  );

  const row = document.createElement("div");
  row.className = "discover-ask-row";
  const input = document.createElement("input");
  input.className = "wrapped-search";
  input.type = "text";
  input.maxLength = 300;
  input.placeholder = rediscover ? "e.g. doom metal I haven't heard in a long time" : "e.g. more atmospheric black metal with clean vocals";
  input.value = discoverAskText[which];
  input.addEventListener("input", () => (discoverAskText[which] = input.value));
  const add = document.createElement("button");
  add.className = "wrapped-button";
  add.textContent = "Add";
  const send = async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    add.disabled = true;
    try {
      const next = await invoke("wrapped_discover_request_add", { text, song: null, aspects: [], which });
      discoverAskText[which] = "";
      redraw(next);
    } catch (err) {
      wrappedToast(String(err));
      add.disabled = false;
    }
  };
  add.addEventListener("click", send);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      send();
    }
  });
  row.append(input, add);
  // (the tiers' switches for Discover Weekly only: Library Rediscover's
  // Fine Tuning is read by tier 2 whenever it's set up, and the rest of
  // its list is your own history)
  panel.append(row);
  if (!rediscover) panel.append(tierStrip(status, which));
  if (!status.tier2) {
    panel.append(wrappedNote("Fine Tuning is read by tier 2, a language model (Wrapped's Settings). Until it's set up, what you add here waits.", "wrapped-note small tier-needed"));
  }

  if (requests?.length) {
    const list = document.createElement("ul");
    list.className = "discover-requests";
    for (const r of requests) {
      const item = document.createElement("li");
      item.className = "discover-request";
      const text = document.createElement("div");
      text.className = "discover-request-text";
      text.textContent = r.said;
      const when = document.createElement("span");
      when.className = "discover-request-when";
      when.textContent = r.permanent ? "Every list" : "Next list";
      text.append(when);
      const keep = button(`discover-request-keep${r.permanent ? " on" : ""}`, "", null, async () => {
        try {
          redraw(await invoke("wrapped_discover_request_keep", { id: r.id, permanent: !r.permanent }));
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      keep.textContent = "Permanent";
      keep.setAttribute("aria-pressed", r.permanent ? "true" : "false");
      keep.title = r.permanent ? "Kept for every list: click to use it for the next list only" : "Keep this for every list, not just the next one";
      const remove = button("discover-ask-x", CLOSE_ICON, "Remove this", async () => {
        try {
          redraw(await invoke("wrapped_discover_request_remove", { id: r.id }));
        } catch (err) {
          wrappedToast(String(err));
        }
      });
      item.append(text, keep, remove);
      list.append(item);
    }
    panel.append(list);
  }
  return panel;
}

// Which cards show their track list (by list and build time), kept while
// the page redraws
const discoverOpen = new Set();
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

// A part of a card that folds away or out (grid rows 1fr / 0fr)
function discoverFold(className, ...children) {
  const fold = document.createElement("div");
  fold.className = `discover-fold ${className}`;
  const inner = document.createElement("div");
  inner.className = "discover-fold-inner";
  inner.append(...children);
  fold.append(inner);
  return fold;
}

// One list's card: this week's large (cover, artists, Play), the dated
// copies small. A click anywhere but Play swaps the cover and summary for
// the numbered track list, and back.
// A list's cover: Roon's own for the playlist, or (before Roon has made
// one) the first songs' album covers, four in a square like Roon's
function discoverCover(imageKey, covers, size, name) {
  if (imageKey || covers.length < 4) return wrappedArt(imageKey || covers[0], size, name);
  const box = document.createElement("div");
  box.className = "wrapped-art discover-mosaic";
  for (const key of covers.slice(0, 4)) {
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = `${convertFileSrc(key, "roonimg")}?width=${Math.round(size / 2)}&height=${Math.round(size / 2)}&src=broker&v=2`;
    box.append(img);
  }
  return box;
}

function discoverCard(copy, large, which) {
  const key = `${which}-${copy.builtAt}`;
  const card = document.createElement("div");
  card.className = `discover-card${large ? " large" : ""}${discoverOpen.has(key) ? " open" : ""}`;
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  card.setAttribute("aria-expanded", discoverOpen.has(key) ? "true" : "false");
  card.title = "Show the songs";
  const p = copy.playlist;
  const art = discoverCover(p?.imageKey, copy.covers || [], large ? 400 : 120, copy.name);
  const text = document.createElement("div");
  text.className = "discover-text";
  const head = document.createElement("div");
  head.className = "discover-card-head";
  const title = document.createElement("div");
  title.className = "discover-title";
  title.textContent = large ? `This week, ${copy.date}` : copy.date;
  const chevron = document.createElement("span");
  chevron.className = "discover-chevron";
  chevron.innerHTML = CHEVRON_ICON;
  head.append(title, chevron);
  const sub = document.createElement("div");
  sub.className = "discover-sub";
  const length = p?.lengthSeconds ? formatLongTime(p.lengthSeconds) : null;
  sub.textContent = [`${copy.songs} songs`, length, p ? null : "deleted in Roon"].filter(Boolean).join(" · ");
  text.append(head, sub);
  if (large && copy.artists.length) {
    const who = document.createElement("div");
    who.className = "discover-artists";
    const shown = copy.artists.slice(0, 8).join(", ");
    who.textContent = copy.artists.length > 8 ? `${shown} and ${copy.artists.length - 8} more` : shown;
    text.append(discoverFold("summary", who));
  }
  if (p) {
    const play = document.createElement("button");
    play.className = large ? "wrapped-play discover-play" : "wrapped-play discover-play small";
    play.innerHTML = `${WRAPPED_PLAY_ICON}<span>Play</span>`;
    play.title = `Play ${p.name}`;
    play.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!zone) return wrappedToast("Pick a zone first.");
      invoke("library_play_playlist", { zoneId: zone.zoneId, handle: p.handle, clear: true })
        .then(() => wrappedToast(`Playing ${p.name} on ${zone.name}`))
        .catch((err) => wrappedToast(String(err)));
    });
    text.append(play);
  }
  // The track list: number, title, artist, and why it's there
  const list = document.createElement("ol");
  list.className = "discover-tracklist";
  (copy.tracks || []).forEach((t, i) => {
    const row = document.createElement("li");
    row.className = "discover-track";
    const num = document.createElement("span");
    num.className = "discover-track-num";
    num.textContent = `${i + 1}.`;
    const body = document.createElement("div");
    body.className = "discover-track-body";
    const name = document.createElement("div");
    name.className = "discover-track-title";
    name.textContent = t.title || "(untitled)";
    const who = document.createElement("div");
    who.className = "discover-track-artist";
    who.textContent = t.artist;
    body.append(name, who);
    const why = t.why || t.reason;
    if (why) {
      const line = document.createElement("div");
      line.className = "discover-track-why";
      line.textContent = why;
      line.title = why;
      body.append(line);
    }
    row.append(num, body);
    list.append(row);
  });
  if (!list.children.length) {
    const none = document.createElement("li");
    none.className = "discover-track empty";
    none.textContent = "No songs saved for this list.";
    list.append(none);
  }
  const face = large ? discoverFold("cover", art) : art;
  card.append(face, text, discoverFold("tracks", list));
  const toggle = () => {
    const open = !card.classList.contains("open");
    // (one open at a time in a column)
    if (open) {
      for (const other of card.closest(".discover-column")?.querySelectorAll(".discover-card.open") || []) {
        if (other !== card) other.dispatchEvent(new CustomEvent("discover-close"));
      }
    }
    card.classList.toggle("open", open);
    card.setAttribute("aria-expanded", open ? "true" : "false");
    card.title = open ? "Hide the songs" : "Show the songs";
    if (open) discoverOpen.add(key);
    else discoverOpen.delete(key);
  };
  card.addEventListener("discover-close", () => {
    card.classList.remove("open");
    card.setAttribute("aria-expanded", "false");
    card.title = "Show the songs";
    discoverOpen.delete(key);
  });
  card.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    toggle();
  });
  card.addEventListener("keydown", (e) => {
    if (e.target !== card || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    toggle();
  });
  return card;
}

// "Start fresh" under the lists: forgets ratings and skips and lets the
// songs and artists of the lists so far come back. Two clicks, no dialog.
function discoverResetRow(building) {
  const row = document.createElement("div");
  row.className = "discover-reset";
  const button = document.createElement("button");
  button.className = "wrapped-button small";
  button.textContent = "Start fresh";
  button.disabled = building;
  button.title = "Forget your ratings and skips, and let everything the lists have suggested come around again";
  const note = wrappedNote("Forgets your ratings and skips; past suggestions can come back. Your listening history stays.", "wrapped-note small");
  let armed = null;
  button.addEventListener("click", async () => {
    if (!armed) {
      button.textContent = "Click again to start fresh";
      armed = setTimeout(() => {
        armed = null;
        button.textContent = "Start fresh";
      }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    button.disabled = true;
    try {
      await invoke("wrapped_discover_reset");
      wrappedToast("Started fresh. The next build picks from the whole pool again.");
      loadDiscoverRatings();
    } catch (err) {
      wrappedToast(String(err));
    }
    button.textContent = "Start fresh";
    button.disabled = false;
  });
  row.append(button, note);
  return row;
}

// Builds a list now, with the builder's progress over the page
async function discoverBuild(which, title) {
  wrappedBusy(`Building ${title}...`);
  const unlisten = await listen("wrapped-discover", (event) => {
    if (event.payload.which === which && event.payload.text) wrappedBusy(event.payload.text);
  });
  try {
    await invoke("wrapped_discover_build", { which, utcOffsetMinutes: -new Date().getTimezoneOffset() });
    wrappedToast(`${title} is ready.`);
  } catch (err) {
    wrappedToast(String(err));
  } finally {
    unlisten();
    wrappedBusy(null);
    loadDiscoverRatings();
    if (wrappedStack.at(-1)?.page === "discover" && !wrapped.hidden) renderWrapped();
  }
}

// (`pinned`: the Pinned section's rows, which are dragged into their order)
function playlistRows(list, mine, pinned = false) {
  const rows = document.createElement("div");
  rows.className = "wrapped-tracks";
  for (const p of list) {
    const row = document.createElement("div");
    row.className = "wrapped-track";
    row.append(
      wrappedIconButton(WRAPPED_PLAY_ICON, "Play now", () => {
        if (!zone) return wrappedToast("Pick a zone first.");
        invoke("library_play_playlist", { zoneId: zone.zoneId, handle: p.handle })
          .then(() => wrappedToast(`Playing ${p.name} on ${zone.name}`))
          .catch((err) => wrappedToast(String(err)));
      }, "wrapped-track-play"),
    );
    const art = wrappedArt(p.imageKey, 88, p.name);
    art.classList.add("small");
    const text = document.createElement("span");
    text.className = "wrapped-track-text";
    const title = document.createElement("span");
    title.className = "wrapped-track-title";
    title.textContent = (mine || isWrappedPlaylist(p)) && p.name.startsWith(WRAPPED_PREFIX) ? p.name.slice(WRAPPED_PREFIX.length) : p.name;
    const sub = document.createElement("span");
    sub.className = "wrapped-track-sub";
    sub.textContent = [
      p.tracks != null ? `${p.tracks} track${p.tracks === 1 ? "" : "s"}` : null,
      p.lengthSeconds ? formatLongTime(p.lengthSeconds) : null,
      p.kind === "roon" ? null : p.kind,
    ]
      .filter(Boolean)
      .join(" · ");
    text.append(title, sub);
    const mark = playlistMark(p.kind);
    if (mark) title.append(mark);
    title.classList.add("link");
    title.addEventListener("click", () => openWrappedPage({ page: "playlist", handle: p.handle, name: p.name }));
    row.append(art, text);
    row.append(wrappedIconButton(PIN_ICON, pinned ? "Unpin" : "Pin to the top of this page and the side menu", () => togglePlaylistPin(p), `wrapped-pin${pinned ? " on" : ""}`));
    if (pinned) {
      pinDraggable(row, playlistKey(p));
      row.title = "Drag to move it among the pinned playlists";
    }
    // (any playlist Roon lets be changed, Wrapped's own or not; two clicks)
    if (!p.readOnly) {
      const del = wrappedIconButton(TRASH_ICON, "Delete this playlist", async () => {
        if (del.dataset.armed !== "1") {
          // Click twice: the first arms it
          del.dataset.armed = "1";
          del.classList.add("armed");
          wrappedToast(`Click the bin again to delete "${title.textContent}"`);
          setTimeout(() => {
            delete del.dataset.armed;
            del.classList.remove("armed");
          }, 4000);
          return;
        }
        del.classList.add("busy");
        try {
          await invoke("library_delete_playlist", { handle: p.handle });
          row.remove();
          wrappedToast(`Deleted "${title.textContent}"`);
        } catch (err) {
          wrappedToast(String(err));
          del.classList.remove("busy");
        }
      }, "wrapped-delete");
      row.append(del);
    }
    rows.append(row);
  }
  return rows;
}

// Ban the album (while the Ban button is on in Settings): Roon's own album
// ban for the profile in use. Red while banned; a second click lifts it.
// An array, to spread into the page's buttons: empty with the setting off
function albumBanButton(card) {
  if (!banButton) return [];
  let banned = !!card.banned;
  const ban = wrappedIconButton(BAN_ICON, "", async () => {
    ban.classList.add("busy");
    try {
      const album = { title: card.title, artist: card.artist || "", album: card.title, imageKey: card.imageKey ?? null, albumId: card.albumId ?? null, inLibrary: !!card.inLibrary };
      banned = await invoke("library_album_ban", { handle: card.handle, banned: !banned, album });
      wrappedToast(banned ? "Album banned" : "Ban lifted");
    } catch (err) {
      wrappedToast(String(err));
    }
    ban.classList.remove("busy");
    paint();
  }, "wrapped-artist-ban");
  const paint = () => {
    ban.classList.toggle("on", banned);
    ban.title = banned ? "Banned: click to lift the ban" : "Ban this album";
  };
  paint();
  return [ban];
}

// The album page's top: art, title, artist (a link), facts, Play now, heart, radio
function albumHeader(card) {
  const head = document.createElement("div");
  head.className = "wrapped-album-head";
  head.append(wrappedArt(card.imageKey, 600, card.title));
  const info = document.createElement("div");
  info.className = "wrapped-album-info";
  const title = document.createElement("h2");
  title.className = "wrapped-album-title";
  title.textContent = card.title;
  const artist = document.createElement("button");
  artist.className = "wrapped-link";
  artist.textContent = card.artist;
  if (card.performerHandle) {
    artist.addEventListener("click", () => openWrappedPage({ page: "artist", handle: card.performerHandle }));
  } else {
    artist.disabled = true;
  }
  const facts = document.createElement("div");
  facts.className = "wrapped-facts";
  facts.textContent = card.year ? String(card.year) : "";
  const genres = document.createElement("div");
  genres.className = "wrapped-genres roon";
  const outside = document.createElement("div");
  outside.className = "wrapped-genres outside";
  const actions = document.createElement("div");
  actions.className = "wrapped-actions";
  // Play now, and the other ways to play it (Add Next, Queue, Start
  // Radio, Deep Dive) behind its arrow
  const radioSeed = { name: (card.artist || "").split(/ \/ |, /)[0], handle: card.performerHandle, album: card.title, albumHandle: card.handle };
  const split = document.createElement("div");
  split.className = "wrapped-split";
  const play = document.createElement("button");
  play.className = "wrapped-play";
  play.innerHTML = `${WRAPPED_PLAY_ICON}<span>Play now</span>`;
  play.addEventListener("click", () => {
    if (!zone) return wrappedToast("Pick a zone first.");
    send("library_play_album", { zoneId: zone.zoneId, handle: card.handle, how: "now" });
  });
  const more = document.createElement("button");
  more.className = "wrapped-play wrapped-split-more";
  more.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  more.title = "More ways to play it";
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    wrappedPlayMenu(split, {
      what: "album",
      handle: card.handle,
      seed: { kind: "album", handle: card.handle, title: card.title, artist: radioSeed.name, imageKey: card.imageKey, radio: radioSeed },
      radio: { albums: [card.handle] },
    });
  });
  split.append(play, more);
  // The album into a playlist: an existing one, or a new one named in the
  // menu's field (wrapper.js, "Add to playlist")
  const albumToPlaylist = wrappedIconButton(PLAYLIST_ICON, "Add this album to a playlist", () => {
    if (!wrappedAlbumTracks.length) return wrappedToast("The tracks haven't loaded yet.");
    openPlaylistMenu(albumToPlaylist, async () => wrappedAlbumTracks.map((t) => t.handle));
  }, "wrapped-save");
  actions.append(
    split,
    wrappedHeart({ inLibrary: card.inLibrary, favorite: card.favorite }, async (favorite) => {
      const next = card.inLibrary || favorite
        ? await invoke("library_album_heart_for", { handle: card.handle, favorite })
        : await invoke("library_album_add_for", { handle: card.handle });
      return { inLibrary: next.inLibrary, favorite: next.favorite };
    }),
    wrappedDive({ kind: "album", handle: card.handle, title: card.title, artist: radioSeed.name, imageKey: card.imageKey, radio: radioSeed }, () => wrappedRadioBuilder("album", radioSeed)),
    wrappedOpenInRoon(`${card.artist} ${card.title}`.trim(), card.title),
    ...albumBanButton(card),
    albumToPlaylist,
  );
  info.append(title, artist, facts, genres, outside, actions);
  head.append(info);
  return head;
}

// An artist's banner: the wide (16 by 7) picture Roon's own artist page
// has at its top, by the artist's picture key, filling the header behind
// the picture and name (`head` gets "has-banner" once it has loaded).
// Nothing shows for an artist Roon has no wide picture of
function artistBanner(card, head) {
  const box = document.createElement("div");
  box.className = "wrapped-artist-banner";
  const keys = [artistPictures(card)].flat().filter(Boolean);
  if (!keys.length) {
    box.hidden = true;
    return box;
  }
  const img = document.createElement("img");
  img.alt = "";
  let at = 0;
  const load = () => (img.src = `${convertFileSrc(keys[at], "roonimg")}?width=1024&height=1024&src=broker&shape=16by7&v=1`);
  img.addEventListener("error", () => {
    if (++at < keys.length) return load();
    box.hidden = true;
  });
  img.addEventListener("load", () => head.classList.add("has-banner"));
  load();
  box.append(img);
  return box;
}

function artistHeader(card) {
  const head = document.createElement("div");
  head.className = "wrapped-artist-head";
  head.append(wrappedArt(artistPictures(card), 600, card.name, true));
  const info = document.createElement("div");
  info.className = "wrapped-album-info";
  const name = document.createElement("h2");
  name.className = "wrapped-album-title";
  name.textContent = card.name;
  const facts = document.createElement("div");
  facts.className = "wrapped-facts";
  const genres = document.createElement("div");
  genres.className = "wrapped-genres roon";
  const outside = document.createElement("div");
  outside.className = "wrapped-genres outside";
  const actions = document.createElement("div");
  actions.className = "wrapped-actions";
  const radio = { name: card.name, handle: card.handle };
  actions.append(
    wrappedDive({ kind: "artist", handle: card.handle, title: card.name, imageKey: card.imageKey, radio }, () => wrappedRadioBuilder("artist", radio)),
    wrappedOpenInRoon(card.name, card.name),
  );
  // Ban the artist (while the Ban button is on in Settings): Roon's own
  // artist ban for the profile in use, and Wrapped's ban list with it, so
  // none of their songs is picked by Roon, Discover, Home or Deep Dive.
  // Red while banned; a second click lifts it
  if (banButton) {
    let banned = !!card.banned;
    const ban = wrappedIconButton(BAN_ICON, "", async () => {
      ban.classList.add("busy");
      try {
        banned = await invoke("library_artist_ban", { handle: card.handle, name: card.name, banned: !banned, imageKey: card.imageKey ?? null });
        wrappedToast(banned ? `${card.name} is banned` : `Ban lifted from ${card.name}`);
      } catch (err) {
        wrappedToast(String(err));
      }
      ban.classList.remove("busy");
      paintBan();
    }, "wrapped-artist-ban");
    const paintBan = () => {
      ban.classList.toggle("on", banned);
      ban.title = banned ? "Banned: click to lift the ban" : "Ban this artist: none of their songs gets recommended";
    };
    paintBan();
    // (banned on Wrapped's own list already, from Discover's thumbs down)
    invoke("wrapped_ban_list")
      .then((list) => {
        if (list.some((b) => b.name.toLowerCase() === card.name.toLowerCase())) {
          banned = true;
          paintBan();
        }
      })
      .catch(() => {});
    actions.append(ban);
  }
  // (the genres and tags in a holder of their own: over a banner they sit
  // apart from the name, at the bottom right; else it's as if it weren't there)
  const labels = document.createElement("div");
  labels.className = "wrapped-artist-labels";
  labels.append(genres, outside);
  info.append(name, facts, labels, actions);
  head.append(info);
  return head;
}

// Roon's genre list and where an artist is from, under the name
function wrappedGenreChips(holder, genres) {
  holder.replaceChildren();
  for (const genre of genres) {
    const chip = document.createElement("button");
    chip.className = "wrapped-genre";
    chip.textContent = genre;
    chip.addEventListener("click", () => openWrappedPage({ page: "genre", name: genre }));
    holder.append(chip);
  }
}

// The outside world's tags for an artist (Last.fm, MusicBrainz; tags.rs),
// under Roon's: genre, style and scene, each its own color
// (`facts`: Roon's facts on the artist, still loading; where they're from
// lets tags.rs tell a namesake from elsewhere apart)
async function wrappedOutsideTags(holder, name, ticket, album, facts) {
  let tags;
  try {
    const place = facts ? await facts.then((f) => f?.country || f?.from || null).catch(() => null) : null;
    tags = album ? await invoke("wrapped_album_tags", { artist: name, album }) : await invoke("wrapped_artist_tags", { name, place });
  } catch (err) {
    console.warn("tags", err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  holder.replaceChildren();
  // Roon's own genres ("Pop/Rock, Heavy Metal") only when the outside has
  // nothing better
  const roon = wrappedBody.querySelector(".wrapped-genres.roon");
  if (roon) roon.hidden = tags.tags.length > 0;
  if (!tags.tags.length) {
    const note = document.createElement("span");
    note.className = "wrapped-genre-note";
    note.textContent =
      tags.fromLastfm || tags.fromMusicbrainz
        ? "No outside tags for this artist."
        : lastfmOn()
          ? "Couldn't reach Last.fm or MusicBrainz."
          : "Switch Last.fm on in Wrapped's Settings (General, Advanced) for richer tags.";
    holder.append(note);
    return;
  }
  for (const tag of tags.tags) {
    const chip = document.createElement("button");
    chip.className = `wrapped-genre outside ${tag.kind}`;
    chip.textContent = tag.name;
    chip.title = `${tag.kind}, weight ${tag.weight}`;
    chip.addEventListener("click", () => openWrappedPage({ page: "search", query: tag.name }));
    holder.append(chip);
  }
}

let wrappedSettings = null;
// One step of Scan all: listens for `event`, starts the job, and resolves
// once `done(payload)` says it finished (a throw in it rejects), or after
// ten minutes
async function wrappedScanStep(event, start, done) {
  let unlisten = () => {};
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("That took too long; try again.")), 600_000);
      listen(event, (e) => {
        try {
          if (done(e.payload)) {
            clearTimeout(timer);
            resolve();
          }
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      }).then((u) => {
        unlisten = u;
        start().catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    });
  } finally {
    unlisten();
  }
}

// The tiers' setups on the Settings page: open or folded, by name (unset:
// decided by whether the tier is working yet)
const settingsFolds = {};

// Settings is in pages, one showing at a time, picked from the list on its
// left (the same as Toasted's own Settings); the one that was open comes
// back (kept in this window's own storage: only a convenience)
// (the pages that follow the profile come first, right under it)
// ("profile" has no entry of its own: the wrench by the profile opens it)
const WRAPPED_SETTINGS_PAGES = [
  ["profile", "Profile", null, true],
  ["music", "Your Music", "track", true],
  ["discovery", "Wrapped Discovery", "discover", true],
  ["general", "General", "settings", false],
  ["livequeue", "Living Queue", "playlists", false],
];
let wrappedSettingsPage = "general";
try {
  const saved = localStorage.getItem("wrapped-settings-page");
  if (WRAPPED_SETTINGS_PAGES.some(([name]) => name === saved)) wrappedSettingsPage = saved;
} catch {
  // (no storage)
}
// Shows one of Settings' pages (while Settings is open)
function showWrappedSettingsPage(name) {
  if (!WRAPPED_SETTINGS_PAGES.some(([n]) => n === name)) return;
  wrappedSettingsPage = name;
  try {
    localStorage.setItem("wrapped-settings-page", name);
  } catch {
    // (kept for this run only)
  }
  for (const page of document.querySelectorAll(".settings-page")) page.hidden = page.dataset.page !== name;
  for (const link of document.querySelectorAll(".settings-nav-link[data-page], .settings-profile-wrench")) link.classList.toggle("current", link.dataset.page === name);
}

// Tier 3's setup (sound.rs): whether the models are here, the download
// running or just ended (its "sound-download" events), and its bar on the
// Settings page, updated in place while it runs
let soundState = null;
let soundJob = null;
let soundView = null;
// The library's sound map as Settings last heard of it, and the row that
// shows it there (its paint), while Settings is open
let soundMapState = null;
let soundMapPaint = null;
listen("soundmap", (event) => {
  soundMapState = event.payload;
  try {
    soundMapPaint?.(soundMapState);
  } catch {}
});
const soundRunning = () => !!(soundJob && ["download", "check"].includes(soundJob.stage));

function fetchSoundState() {
  return invoke("sound_status")
    .then((st) => {
      soundState = st;
      // (a download that was running before the page loaded)
      if (st.job && ["download", "check"].includes(st.job.stage) && !soundRunning()) soundJob = st.job;
      return st;
    })
    .catch((err) => {
      console.warn("sound status", err);
      return null;
    });
}

function paintSoundProgress() {
  if (!soundJob || !soundView?.box.isConnected) return;
  const { done = 0, total = 0, stage } = soundJob;
  const counting = stage === "download" && total > 0;
  soundView.box.classList.toggle("waiting", !counting);
  soundView.fill.style.width = counting ? `${Math.min(100, (done / total) * 100)}%` : "";
  const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
  soundView.label.textContent =
    stage === "check" ? "Loading the models once, to be sure they run here..." : counting ? `Downloading the models: ${mb(done)} of ${mb(total)}` : "Downloading the models...";
  soundView.stop.hidden = stage !== "download";
}

// The scrobbles' reading, for the Settings page's line about it
let scrobblesPaint = null;
listen("wrapped-scrobbles", (event) => scrobblesPaint?.(event.payload));

listen("sound-download", (event) => {
  soundJob = event.payload;
  paintSoundProgress();
  // (a download the page isn't showing yet: drawn with its bar)
  if (soundRunning() && !soundView?.box.isConnected) redrawSettingsInPlace();
  if (!soundRunning()) {
    if (soundJob.stage === "done") soundJob = null;
    fetchSoundState().then(() => redrawSettingsInPlace());
  }
});
fetchSoundState();

// Ollama's setup on the Settings page (tier 2 on this PC, ollama.rs): the
// last status, the job running or just ended (an install or a model
// download, as its "ollama-setup" events tell it), the drive and size
// picked, and the last test's answer
// (the last status is kept between runs, so the page opens as it was
// instead of "Checking" while the first answer comes)
let ollamaState = (() => {
  try {
    return JSON.parse(localStorage.getItem("ollamaState") || "null");
  } catch {
    return null;
  }
})();
let ollamaJob = null;
let ollamaDrive = null;
let ollamaPick = null;
let ollamaMore = false;
let ollamaTest = null;
// (when the status came, and the ask on its way)
let ollamaStateAt = 0;
let ollamaFetching = null;
// The progress lines on the page, by job, updated in place while it runs
const ollamaProgressViews = {};

const ollamaRunning = () => !!(ollamaJob && !["done", "stopped", "error"].includes(ollamaJob.stage));

function ollamaGb(gb) {
  return `${gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

function paintOllamaProgress() {
  if (!ollamaJob) return;
  const view = ollamaProgressViews[ollamaJob.job];
  if (!view || !view.box.isConnected) return;
  view.box.hidden = !ollamaRunning();
  const { done = 0, total = 0, stage, label } = ollamaJob;
  const counting = total > 0;
  view.box.classList.toggle("waiting", !counting);
  view.fill.style.width = counting ? `${Math.min(100, (done / total) * 100)}%` : "";
  const gb = (bytes) => ollamaGb(bytes / 1024 ** 3);
  view.label.textContent = counting && label.startsWith("Downloading") ? `${label}: ${gb(done)} of ${gb(total)}` : `${label}...`;
  // (only a download can be stopped)
  view.stop.hidden = !(stage === "download" || (stage === "pull" && label.startsWith("Downloading")));
}

listen("ollama-setup", (event) => {
  ollamaJob = event.payload;
  paintOllamaProgress();
  // (a job the page isn't showing yet: drawn with its bar)
  if (ollamaRunning() && !ollamaProgressViews[ollamaJob.job]?.box.isConnected) redrawSettingsInPlace();
  if (["done", "stopped", "error"].includes(ollamaJob.stage)) {
    const pulled = ollamaJob.job === "pull" && ollamaJob.stage === "done";
    if (ollamaJob.stage === "done") ollamaJob = null;
    refreshOllama().then(() => {
      // A new model: straight on to the test
      if (pulled && ollamaState?.modelReady) runOllamaTest(ollamaState.model);
    });
  }
});

// Draws the Settings page again where it's scrolled to (when it's open);
// calls while it's drawing make one more draw after it
let settingsDrawing = null;
let settingsDrawAgain = false;
async function redrawSettingsInPlace() {
  if (wrapped.hidden || wrappedStack.at(-1)?.page !== "settings") return;
  if (settingsDrawing) {
    settingsDrawAgain = true;
    return settingsDrawing;
  }
  settingsDrawing = (async () => {
    do {
      settingsDrawAgain = false;
      const top = wrappedBody.scrollTop;
      await WRAPPED_PAGES.settings();
      wrappedBody.scrollTop = top;
    } while (settingsDrawAgain);
  })();
  try {
    await settingsDrawing;
  } finally {
    settingsDrawing = null;
  }
}

// Asks ollama.rs where the setup stands; true when that changed. `fresh`
// asks Windows again about the graphics card and drives, and waits for it
function fetchOllamaState(fresh = false) {
  if (ollamaFetching && !fresh) return ollamaFetching;
  const ask = invoke("ollama_status", { fresh })
    .then((st) => {
      const changed = JSON.stringify(st) !== JSON.stringify(ollamaState);
      ollamaState = st;
      ollamaStateAt = Date.now();
      paintPieceDive();
      try {
        localStorage.setItem("ollamaState", JSON.stringify({ ...st, job: null }));
      } catch {
        // (kept for this run only)
      }
      // (a job that was running before the page loaded)
      if (st.job && !ollamaRunning()) ollamaJob = st.job;
      return changed;
    })
    .catch((err) => {
      console.warn("ollama status", err);
      return false;
    })
    .finally(() => {
      if (ollamaFetching === ask) ollamaFetching = null;
    });
  ollamaFetching = ask;
  return ask;
}

async function refreshOllama() {
  await fetchOllamaState(true);
  await redrawSettingsInPlace();
}

// Windows' answer about the graphics card and drives came in
listen("ollama-info", async () => {
  if (await fetchOllamaState()) redrawSettingsInPlace();
});

async function runOllamaTest(model) {
  ollamaTest = { model, running: true, ok: false, text: "" };
  await redrawSettingsInPlace();
  try {
    ollamaTest = { model, ok: true, text: await invoke("wrapped_llm_test") };
  } catch (err) {
    ollamaTest = { model, ok: false, text: String(err) };
  }
  await redrawSettingsInPlace();
}

// A job that couldn't start (another one is running) says so; one that
// started reports through its events
function ollamaNotStarted(err) {
  if (String(err).startsWith("Something is already")) {
    ollamaJob = null;
    wrappedToast(String(err));
    redrawSettingsInPlace();
  }
}

async function wrappedFacts(kind, card, ticket) {
  let facts;
  try {
    facts = await invoke(kind === "artist" ? "library_artist_facts" : "library_album_facts", { handle: card.handle });
  } catch (err) {
    console.warn("facts", err);
    return;
  }
  if (ticket !== wrappedTicket) return;
  const genres = wrappedBody.querySelector(".wrapped-genres.roon");
  if (genres) wrappedGenreChips(genres, facts.genres);
  if (kind === "artist") {
    // (The birthplace names the country already, in its own way)
    const where = [facts.from || facts.country].filter(Boolean);
    const line = [where.length ? where.join(", ") : null, facts.activeSince ? `since ${facts.activeSince}` : null]
      .filter(Boolean)
      .join(" · ");
    const el = wrappedBody.querySelector(".wrapped-facts");
    if (el) el.textContent = line;
  }
  return facts;
}

// Track rows like Roon's: play, the Wrapped radio mark, number and title,
// heart, length
function trackRows(tracks, album = {}) {
  // (a new list of songs: the checklist starts over)
  trackPicks = [];
  trackPicksFrom = tracks;
  trackPicksBar?.remove();
  trackPicksBar = null;
  const multi = tracks.some((t) => (t.mediaNumber || 1) > 1);
  const rows = [];
  let media = null;
  for (const track of tracks) {
    if (multi && track.mediaNumber !== media) {
      media = track.mediaNumber;
      rows.push(wrappedSection(`Disc ${media}`));
    }
    const row = document.createElement("div");
    row.className = `wrapped-track${track.playing ? " playing" : ""}`;
    row.append(
      wrappedIconButton(WRAPPED_PLAY_ICON, "Play now", () => {
        if (zone) send("library_play_track", { zoneId: zone.zoneId, handle: track.handle });
      }, "wrapped-track-play"),
      wrappedDive(
        { kind: "song", handle: track.handle, title: track.title, artist: (album.artist || "").split(/ \/ |, /)[0], album: album.title || "", albumHandle: album.handle, imageKey: album.imageKey },
        () => wrappedRadio("song", { tracks: [track.handle] }),
      ),
    );
    const number = document.createElement("span");
    number.className = "wrapped-track-number";
    number.textContent = track.trackNumber ?? "";
    const title = document.createElement("span");
    title.className = "wrapped-track-title link";
    title.textContent = track.title;
    // (a click on the song or anywhere on its row, where the click was: Play Now, Add Next, Queue, Add to
    // Playlist, Start Radio, Deep Dive, and the tags its row had no room for. A right-click checks the
    // song, for doing one of those with several at once: the bar at the top right)
    let tagsBox = null;
    const openMenu = (anchor, at) =>
      wrappedPlayMenu(anchor, {
        what: "song",
        handle: track.handle,
        seed: { kind: "song", handle: track.handle, title: track.title, artist: (album.artist || "").split(/ \/ |, /)[0], album: album.title || "", albumHandle: album.handle, imageKey: album.imageKey },
        radio: { tracks: [track.handle] },
        tags: tagsBox?.moreTags,
        at,
      });
    title.addEventListener("click", (event) => {
      event.stopPropagation();
      openMenu(title);
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (row.classList.contains("unavailable")) return;
      closePlayMenu();
      toggleTrackPick(track, row);
    });
    row.classList.add("album-row");
    row.append(number, title, trackEq());
    if (wrappedSettings?.trackTags !== false && track.tags?.length) {
      tagsBox = trackTagsBox(track.tags, (anchor) => openMenu(anchor));
      row.append(tagsBox);
    } else {
      // (the title is as wide as its words, for the bars to sit beside it: this takes the rest)
      const rest = document.createElement("span");
      rest.className = "wrapped-track-rest";
      row.append(rest);
    }
    wholeRowOpens(row, title);
    const heart = wrappedHeart({ inLibrary: track.inLibrary, favorite: track.favorite }, async (favorite) => {
      const next = track.inLibrary
        ? await invoke("library_track_heart", { handle: track.handle, favorite })
        : await invoke("library_track_add", { handle: track.handle });
      return { inLibrary: next.inLibrary, favorite: next.favorite };
    });
    row.append(heart);
    // (a banned song has its ban mark, as in Roon, left of the heart so the
    // hearts stay in their column; a click lifts the ban)
    if (track.banned) {
      const mark = wrappedIconButton(BAN_ICON, "Banned: click to lift the ban", async () => {
        try {
          const song = { title: track.title, artist: (album.artist || "").split(/ \/ |, /)[0], album: album.title || "", imageKey: album.imageKey ?? null, inLibrary: !!track.inLibrary };
          const next = await invoke("library_track_ban", { handle: track.handle, banned: false, song });
          if (!next.banned) {
            track.banned = false;
            mark.remove();
            wrappedToast("Ban lifted");
            renderLibrary();
          }
        } catch (err) {
          wrappedToast(String(err));
        }
      }, "wrapped-track-ban");
      row.insertBefore(mark, heart);
    }
    const length = document.createElement("span");
    length.className = "wrapped-track-length";
    length.textContent = track.lengthSeconds ? formatTime(track.lengthSeconds) : "";
    row.append(length);
    if (track.unavailable) markUnavailable(row, title);
    rows.push(row);
  }
  return rows;
}

function searchResults(hits, query) {
  const out = [];
  if (hits.artists.length) {
    out.push(wrappedSection("Artists"));
    out.push(
      wrappedGrid(
        hits.artists.slice(0, 12).map((a) => ({ handle: a.handle, performerId: a.performerId, title: a.name, sub: a.albumCount ? `${a.albumCount} albums` : "", imageKey: artistPictures(a), round: true })),
        (item) => {
          if (item.performerId != null) rememberSearch({ kind: "artist", performerId: item.performerId, name: item.title, imageKey: item.imageKey });
          else if (query) rememberSearch({ kind: "query", text: query });
          openWrappedPage({ page: "artist", handle: item.handle });
        },
      ),
    );
  }
  if (hits.albums.length) {
    out.push(wrappedSection("Albums"));
    out.push(
      wrappedGrid(
        hits.albums.slice(0, 18).map((a) => ({ handle: a.handle, albumId: a.albumId, title: a.title, artist: a.artist, sub: [a.artist, a.year].filter(Boolean).join(" · "), imageKey: a.imageKey })),
        (item) => {
          if (item.albumId != null) rememberSearch({ kind: "album", albumId: item.albumId, name: item.title, artist: item.artist, imageKey: item.imageKey });
          else if (query) rememberSearch({ kind: "query", text: query });
          openWrappedPage({ page: "album", handle: item.handle });
        },
      ),
    );
  }
  if (hits.tracks.length) {
    out.push(wrappedSection("Tracks"));
    const list = document.createElement("div");
    list.className = "wrapped-tracks";
    for (const t of hits.tracks.slice(0, 20)) {
      const row = document.createElement("div");
      row.className = "wrapped-track";
      row.append(
        wrappedIconButton(WRAPPED_PLAY_ICON, "Play now", () => {
          if (zone) send("library_play_track", { zoneId: zone.zoneId, handle: t.handle });
        }, "wrapped-track-play"),
        wrappedDive(
          { kind: "song", handle: t.handle, title: t.title, artist: (t.artist || "").split(/ \/ |, /)[0], album: t.album || "", albumHandle: t.albumHandle, imageKey: t.imageKey },
          () => wrappedRadio("song", { tracks: [t.handle] }),
        ),
      );
      const art = wrappedArt(t.imageKey, 88, t.album);
      art.classList.add("small");
      const text = document.createElement("span");
      text.className = "wrapped-track-text";
      const title = document.createElement("span");
      title.className = "wrapped-track-title";
      title.textContent = t.title;
      const sub = document.createElement("span");
      sub.className = "wrapped-track-sub";
      sub.textContent = [t.artist, t.album].filter(Boolean).join(" · ");
      text.append(title, sub);
      if (t.albumHandle) {
        text.classList.add("link");
        text.addEventListener("click", () => openWrappedPage({ page: "album", handle: t.albumHandle }));
      }
      row.append(art, text);
      row.append(
        wrappedHeart({ inLibrary: t.inLibrary, favorite: t.favorite }, async (favorite) => {
          const next = t.inLibrary
            ? await invoke("library_track_heart", { handle: t.handle, favorite })
            : await invoke("library_track_add", { handle: t.handle });
          return { inLibrary: next.inLibrary, favorite: next.favorite };
        }),
      );
      const length = document.createElement("span");
      length.className = "wrapped-track-length";
      length.textContent = t.lengthSeconds ? formatTime(t.lengthSeconds) : "";
      row.append(length);
      list.append(row);
    }
    out.push(list);
  }
  if (!out.length) out.push(wrappedNote("Nothing found."));
  return out;
}

$("#wrapped-close").addEventListener("click", () => setWrappedOpen(false));
wrappedBack.addEventListener("click", wrappedBackPage);

// ----- The bar: the pages, and the search with what was searched lately -----

const wrappedNav = $("#wrapped-nav");
const wrappedBarInput = $("#wrapped-bar-input");
const wrappedRecent = $("#wrapped-recent");

// The pages along the bar (the menu has them too, with Settings and Close)
function fillWrappedNav() {
  const items = [{ page: "home", label: "Home", icon: "home" }];
  if (wrappedSettings?.discovery !== false) items.push({ page: "discover", label: "Discover", icon: "discover" });
  items.push(tier2Ready() ? { page: "deepdive", label: "Deep Dive", icon: "deepdive" } : { page: "radio", label: "Radio", icon: "radio" });
  items.push({ page: "playlists", label: "Playlists", icon: "playlists" }, { page: "history", label: "History", icon: "history" });
  if (tjInMenus()) items.push({ page: "toastjams", label: "Toast & Jams", icon: "toastjams" });
  items.push({ page: "settings", label: "Settings", icon: "settings" });
  const current = wrappedStack.at(-1)?.page;
  wrappedNav.replaceChildren();
  for (const item of items) {
    const link = document.createElement("button");
    link.className = `wrapped-nav-link${item.page === current ? " selected" : ""}`;
    link.insertAdjacentHTML("beforeend", WRAPPED_ICONS[item.icon]);
    const label = document.createElement("span");
    label.textContent = item.label;
    link.append(label);
    link.title = item.label;
    link.addEventListener("click", () => openWrappedPage(item));
    wrappedNav.append(link);
  }
  // Onboarding: a lit button right of Settings while it's on and this page
  // has a tour left; a click offers to turn it off (or run this page again)
  if (onboardingShows(current)) {
    const link = document.createElement("button");
    link.className = "wrapped-nav-link onboarding-nav";
    link.insertAdjacentHTML("beforeend", ONBOARDING_ICON);
    const label = document.createElement("span");
    label.textContent = "Onboarding";
    link.append(label);
    link.title = "Onboarding is on: this page has a walkthrough";
    link.addEventListener("click", (event) => {
      event.stopPropagation();
      onboardingMenu(link, current);
    });
    link.addEventListener("pointerdown", (event) => event.stopPropagation());
    wrappedNav.append(link);
  }
}

// ----- Onboarding: a walkthrough per page (ONBOARDING_TOURS), on until
// every page's has been seen (or it's switched off in Settings, or from
// the button in the bar). Each step lights one part of the page and dims
// the rest, with a word about it; Next step (bottom right) moves on,
// "Finish onboarding for this page" (top middle) ends the page's tour.
// Kept in localStorage: { on, done: { page: true } } -----
const ONBOARDING_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>';
// Each page's steps: `find` the part to light (null: skip the step), `text`
// what to say, and `click` (optional): the part a click on moves the tour
// on by itself (the lit part's button, say)
const settingsCard = (title) => [...document.querySelectorAll(".settings-card")].find((c) => c.textContent.startsWith(title));
const settingsRow = (name) => [...document.querySelectorAll(".settings-card-row")].find((r) => r.querySelector(".settings-card-row-name")?.textContent === name);
// (a row by its title: the title's own text, without its hover tip's)
const homeRowEl = (title) => [...document.querySelectorAll(".wrapped-home-row")].find((r) => r.querySelector(".wrapped-home-title")?.firstChild?.textContent === title);
// The side menu's parts (shown ones only: a hidden menu's old buttons
// don't count)
const shown = (el) => (el && el.getClientRects().length ? el : null);
const sideBtn = (label) => shown([...wrappedSide.querySelectorAll(".wrapped-side-btn")].find((b) => b.textContent.trim() === label));
// A caption and the buttons under it, up to the next caption
const sideGroup = (caption) => {
  const kids = [...wrappedSide.children];
  const at = kids.findIndex((k) => k.classList.contains("wrapped-side-caption") && k.textContent === caption);
  if (at < 0 || !shown(kids[at])) return null;
  const out = [kids[at]];
  for (const k of kids.slice(at + 1)) {
    if (k.classList.contains("wrapped-side-caption") || k.classList.contains("wrapped-side-lists") || k.classList.contains("wrapped-side-close")) break;
    out.push(k);
  }
  return out;
};
// (a list of parts, or none: null, so the step is skipped)
const partsOrNone = (list) => (list.length ? list : null);
const ONBOARDING_TOURS = {
  // The side menu: right after Settings' walkthrough (however it ended).
  // `roon`: over Roon's sidebar, where the color filter turns Roon's accent
  // into ours, so it's lit in Roon's; `place: "right"`: the word and Next
  // to its right, over the page (the filter would recolor them too)
  menu: [
    // (just the button's face and arrow lit, tight around it: the page is
    // over all of Roon during this walkthrough, so the ring shows)
    { find: () => shown(wrappedBtn?.querySelector(".wrapped-face")) || shown(wrappedSideBtn), roon: () => !!shown(wrappedBtn), pad: 3, place: "right", text: "This is the Wrapped button. Click its name to open or close Wrapped's pages; the arrow beside it opens and closes this side menu." },
    { find: () => sideBtn("Home"), roon: true, place: "right", text: "Wrapped Features are Wrapped's own pages.\n\nHome is your Wrapped playlists, your week, artists and new albums picked for you, and old favorites." },
    { find: () => sideBtn("This album") || sideBtn("This artist"), roon: true, place: "right", text: "This album (or This artist) opens what Roon is showing right now in Wrapped, with its similar artists and more. It's there while Roon is on an album or an artist." },
    { find: () => sideBtn("Discover"), roon: true, place: "right", text: "Discover is your weekly playlists, Discover Weekly and Library Rediscover, built every Monday from your listening habits. The playlists only get better as it learns from you." },
    { find: () => sideBtn("Deep Dive"), roon: true, place: "right", text: "Deep Dive makes a playlist to order from songs, albums or artists you pick and what you ask for. Smart Radio needs nothing but the picks." },
    { find: () => sideBtn("Radio"), roon: true, place: "right", text: "Radio starts Roon Radio from an artist, seeded with the artists that share its sound." },
    { find: () => sideBtn("History"), roon: true, place: "right", text: "History: everything you've played, and your top artists, albums and tracks for any stretch of time." },
    { find: () => sideBtn("Settings"), roon: true, place: "right", text: "Settings is where all of Wrapped's and Discovery's controls are." },
    { find: () => sideGroup("Your library"), roon: true, place: "right", text: "Your library is your Roon library through Wrapped: Genres (Wrapped's own, from the artists' tags), Artists, Albums, Tracks (with a shuffle of its own), Playlists, Listen Later and Tags." },
    { find: () => shown(wrappedSide.querySelector(".wrapped-side-lists .wrapped-side-caption")) && wrappedSide.querySelector(".wrapped-side-lists"), roon: true, place: "right", text: "Playlists: your Roon playlists, Wrapped's own first. Click one for its page, to play it, play from a song, or take songs out." },
    { find: () => shown(wrappedNav), text: "The same pages are along the top too, so you can navigate around if the side menu is not open." },
    // (last: the player bar; Next, or a click on the song, opens Now
    // Playing and its own walkthrough)
    { find: () => shown(document.querySelector(".panel > .player")), click: () => document.getElementById("info"), nextLabel: "Next step", text: "This is the player. Click the song or its album art to open it full size, or click Next step to open it and look around." },
  ],
  // Now Playing: the first time it opens (right after the side menu's, or
  // whenever that is). `apart`: each part lit on its own; `place: "top"`:
  // the word at the top middle, under the edit menu; `next`: what Next does
  // first
  player: [
    { find: () => (stage.hidden ? null : shown(pieces.wrapped)), text: "This is the Wrapped menu. From here you can open Wrapped, Discover, a Deep Dive from this song, or the song's artist or album in Wrapped." },
    { find: () => (stage.hidden || editing ? null : shown(stageEditBtn)), click: () => stageEditBtn, next: () => setEditing(true), pad: 4, text: "This pencil opens the edit menu, to make the player your own. Click it." },
    { find: () => (stage.hidden ? null : shown(stageEditor)), text: "This is the edit menu. Start from a preset or one of your own in Profile, pick which pieces show and the background, and save what you make as your own profile. Done closes it." },
    { find: () => (stage.hidden ? null : partsOrNone(PIECE_IDS.map((id) => shown(pieces[id])).filter((el) => el && !el.classList.contains("off")))), apart: true, place: "top", text: "Every piece of the player can be moved while the edit menu is open: drag it anywhere. Click one for its handles, to resize it, and for its own options in the edit menu, like fonts, icons, and the seek bar's style and waveform." },
    { find: () => (stage.hidden ? null : partsOrNone([shown(document.getElementById("stage-close")), shown(document.getElementById("stage-minimize"))].filter(Boolean))), click: () => [document.getElementById("stage-close"), document.getElementById("stage-minimize")], apart: true, pad: 4, text: "The X or Minimize player takes you back to Roon. Click either one when you're ready, and the rest is yours to explore." },
  ],
  // (in the page's order: the top rows, then the suggestion rows, then
  // the memories at the bottom; Refresh, top right, ends the page)
  home: [
    { find: () => homeRowEl("Your Wrapped Playlists"), text: "Home gathers what Wrapped made for you. Your Wrapped Playlists are this week's Discover Weekly and Library Rediscover, and your latest Deep Dives, a click away." },
    { find: () => homeRowEl("Your week"), text: "Your week: what you've listened to in the last seven days, how much, and the artists and albums that stood out." },
    { find: () => homeRowEl("Artists for you"), text: "Artists for you are picked from your all-time favorites by their tags, not by what's popular. Hover a card for an X to ban an artist you never want suggested again, anywhere in Wrapped." },
    { find: () => homeRowEl("New albums from artists you listen to"), text: "New albums from the artists you play most, newest first, so a release you missed doesn't slip by." },
    { find: () => homeRowEl("New albums from artists you may like"), text: "And new albums from artists suggested for you. Every row shows one line that fits; click its title for three lines, Keep looking for more." },
    { find: () => homeRowEl("Newer albums from your favorite artists you may have missed"), text: "Newer albums from your favorite artists you may have missed: albums from the last three years that you haven't played a song of, from the artists you play most first. Easy to have slipped past, even when they're no longer new." },
    { find: () => homeRowEl("Forgotten favorites"), text: "Forgotten favorites are albums you once played a lot but haven't touched in a year or more. Worth a revisit." },
    { find: () => homeRowEl("On this day, over the years"), text: "On this day, over the years shows what you were playing on today's date in earlier years, with the year on each cover." },
    // (only pointed at: on a first visit Home was just put together, so
    // pressing it would only redo the work)
    { find: () => document.querySelector(".wrapped-home-corner"), text: "Home keeps itself up to date: new albums are looked for daily, artists for you every two weeks. Refresh does both right away, if you ever want it sooner. Hover a row's title for a word on what it is." },
  ],
  // (the two lists side by side, part by part down the page: each part of
  // both lit at once; the player's song for the ratings, after Play)
  discover: [
    { find: () => partsOrNone([...document.querySelectorAll(".discover-head")].filter(shown)), apart: true, text: "Every Monday, Discover makes you two playlists, saved in Roon. Discover Weekly brings artists you've never played, one song each. Library Rediscover digs up favorites you haven't played in a year or more." },
    { find: () => partsOrNone([...document.querySelectorAll(".discover-old")].filter((row) => row.children.length && shown(row))), apart: true, text: "The last two weeks' lists stay here. Click one to see its songs." },
    {
      find: () => partsOrNone([...document.querySelectorAll(".discover-card.large, .discover-empty")].filter(shown)),
      apart: true,
      text: () => (document.querySelector(".discover-card.large") ? "This week's lists. Click a card to see its songs and why each one was picked. Play starts it on your zone." : "Your first lists come the next time Toasted starts, then every Monday. Or right away with Build now, just below."),
    },
    { find: () => shown(document.getElementById("info")), text: "While a song from these lists plays, thumbs show next to it in the player, and in Now Playing's Wrapped menu with why it was picked. A thumbs up brings more like that artist; a thumbs down keeps them, and bands like them, out. Without a rating, playing a song through counts a little for it, skipping a little against, and a heart counts as a mild thumbs up." },
    {
      find: () => partsOrNone([...document.querySelectorAll(".discover-actions")].filter(shown)),
      apart: true,
      text: () => (document.querySelector(".discover-card.large") ? "Rebuild now makes a fresh list right away, and the one there becomes a dated copy. (This is purely optional, new lists always make themselves every Monday.)" : "Build now makes the list right away instead of waiting. It takes a few minutes, in the background."),
    },
    { find: () => partsOrNone([...document.querySelectorAll(".discover-ask")].filter(shown)), apart: true, text: () => "Fine Tuning: tell the next list what you'd like, in your own words, like more of a sound, less of something, or an era. A request counts for the next list, or for every one with Permanent." + (document.querySelector(".discover-ask .tier-needed") ? " Tier 2 reads them, so it needs to be set up in Settings first." : "") },
    { find: () => shown(document.querySelector(".tier-strip")), text: "Discover Weekly's tiers. Which ones you can use depends on the tiers you've set up in Settings; the higher the tier, the smarter the picks. Tier 1 always runs. Click tier 2 or 3 to switch it on or off for this list, or to set it up in Settings if it isn't yet. A green light means a tier has everything it uses; yellow means a part is missing, and hovering the light says which." },
    { find: () => shown(document.querySelector(".discover-reset")), text: "Start fresh forgets your ratings and skips, so past suggestions can come back. Your listening history stays. It takes two clicks, so it can't happen by accident." },
  ],
  // (the Deep Dive tab, top to bottom: the picks and the words, how it's
  // made, then what's been made; Sound check only while it shows)
  deepdive: [
    { find: () => shown(document.querySelector(".dive-tabs")), text: "Deep Dive makes you a playlist to order. The Radio tab next to it starts Roon Radio from one of your picks instead." },
    { find: () => shown(document.querySelector(".dive-picks")), text: `Your picks: up to ${DIVE_MAX} songs, albums or artists for it to start from. Add one with the brain button next to any song, album or artist in Wrapped; + takes you back to find another. Picks are optional, words alone work too.` },
    { find: () => shown(document.querySelector(".dive-past")), pad: 4, text: "History brings back anything you've picked before, newest first." },
    { find: () => shown(document.querySelector(".dive-picks .tier-strip")), pad: 4, text: "The tiers Deep Dive uses, set up in Settings. The more you have set up and on, the smarter the playlist: tier 2 makes it, tier 1 brings in listeners and tags, and tier 3 listens to the songs so they sound like your picks. Click tier 3 to switch it off or on. A green light means a tier has everything it uses; yellow means a part is missing, and hovering the light says which." },
    { find: () => shown(document.querySelector(".dive-input")), text: 'Say what the playlist should be, in your own words: a mood, a sound, an era, or something like "the heaviest songs in my library". With picks, this is optional.' },
    { find: () => shown(document.querySelector(".dive-from")), pad: 6, text: "Where the songs come from: artists new to you, your own library, or both." },
    { find: () => shown(document.querySelector(".dive-ask-buttons")), pad: 6, text: "With only picks, Smart Radio makes a playlist of songs that sound as close to them as can be, nothing asked. Once you've written something, it becomes Make the playlist, made straight from your words. Deeper Dive asks a few questions first, up to four and only what it needs, then makes it." },
    { find: () => shown(document.querySelector(".sound-check")), text: "Sound check is tier 3's test. With a song and an album picked, it ranks the album's songs by how close they sound to the song. Nothing is made or played." },
    { find: () => (document.querySelector(".dive-made-card") ? shown(document.querySelector(".dive-made")) : null), text: "Everything you've made stays here, and in Roon as a playlist. Click one for its songs and why each was picked, Play to start it, or Talk it over to tell it what hit and what missed, and it digs deeper from there." },
  ],
  settings: [
    // (a fresh setup: the Start here banner reads both at once; set up
    // already, Your music is only explained, so nothing is read again)
    { find: () => shown(document.querySelector(".settings-start:not([hidden])")), click: () => document.querySelector(".settings-start .wrapped-play"), text: "New here? Start with this: it reads your listening history and your library from Roon in one go, a few minutes in the background. Everything else in Wrapped works from them. Click Read my history and library." },
    { find: () => settingsCard("Your music"), open: () => showWrappedSettingsPage("music"), text: "Your music shows what Wrapped has read: your listening history, your library, and the tags for your artists (genres, styles and scenes from Last.fm and MusicBrainz, filled in by themselves in the background). They keep up as you listen; read them again here after big changes." },
    // (Last.fm: only while no username is saved; the box opens, Save
    // flashes, and Save also starts the read of the scrobbles)
    { find: () => (wrappedSettings?.lastfmUser?.trim() ? null : settingsCard("Last.fm")), open: () => showWrappedSettingsPage("profile"), click: () => [...(settingsCard("Last.fm")?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Save"), ready: () => !!settingsCard("Last.fm")?.querySelector("input")?.value.trim(), text: "Roon's history only reaches back to when you started using Roon. If you scrobble to Last.fm, type your username and click Save: everything from before comes in (Save starts the read), so your all-time favorites and History's tops cover your whole listening life, not just the Roon years. No Last.fm? Next step." },
    { find: () => document.querySelector('.settings-page[data-page="discovery"]'), open: () => showWrappedSettingsPage("discovery"), text: "Wrapped Discovery builds your weekly playlists. Its tiers add up: tier 1 works from listeners and tags, tier 2 reads up on each pick with a language model, tier 3 listens to the songs. Each one is optional and set up here." },
    { find: () => settingsCard("Page size"), open: () => showWrappedSettingsPage("general"), text: "Page size makes Wrapped's pages bigger or smaller, or scales them with the window. The top bar, side menu and player keep Roon's size." },
  ],
};
let onboarding = { on: true, done: {} };
try {
  const saved = JSON.parse(localStorage.getItem("wrapped-onboarding") || "null");
  if (saved && typeof saved === "object") onboarding = { on: saved.on !== false, done: saved.done && typeof saved.done === "object" ? saved.done : {} };
} catch {}
function saveOnboarding() {
  try {
    localStorage.setItem("wrapped-onboarding", JSON.stringify(onboarding));
  } catch {}
}
const onboardingLeft = (page) => !!ONBOARDING_TOURS[page] && !onboarding.done[page];
const onboardingShows = (page) => onboarding.on && onboardingLeft(page);
let onboardingRun = null; // { page, step, overlay, spot, tip, finish, next, frame }

function setOnboarding(on) {
  onboarding.on = on;
  if (!on) onboardingEnd();
  saveOnboarding();
  if (!wrapped.hidden) renderWrapped();
}
// A page's tour seen: once every page's is, onboarding switches itself off
function onboardingSeen(page) {
  onboarding.done[page] = true;
  if (Object.keys(ONBOARDING_TOURS).every((p) => onboarding.done[p])) onboarding.on = false;
  saveOnboarding();
}
// (`ended`: by End onboarding for this page, rather than its last step)
function onboardingDone(page, ended = false) {
  onboardingSeen(page);
  onboardingEnd();
  fillWrappedNav();
  // (after Settings, however it ended: the side menu's walkthrough)
  if (page === "settings" && onboarding.on && !onboarding.done.menu) onboardingStart("menu");
  // (after the side menu's, gone through to its end: the player opens, for
  // its own; ended early, the player's waits for its first opening)
  if (page === "menu" && !ended && onboarding.on && !onboarding.done.player && stage.hidden) setStageOpen(true);
}
// Now Playing opening: a page's walkthrough can't go on under it (the side
// menu's counts as seen, as there's no page to come back to it on, and so
// does one on its last step); the player's own starts the first time.
// Closing: the player's walkthrough is over.
function onboardingStage(open) {
  try {
    if (open) {
      const run = onboardingRun;
      if (run && run.page !== "player") {
        const lastStep = !ONBOARDING_TOURS[run.page].slice(run.step + 1).some((s) => s.find());
        if (run.page === "menu" || lastStep) onboardingSeen(run.page);
        onboardingEnd();
        fillWrappedNav();
      }
      if (onboardingShows("player")) onboardingStart("player");
    } else if (onboardingRun?.page === "player") {
      onboardingDone("player", true);
    }
  } catch {
    // (at startup, before the walkthrough code has run)
  }
}
function onboardingReset() {
  onboarding = { on: true, done: {} };
  saveOnboarding();
}
function onboardingMenu(anchor, page) {
  closePlayMenu();
  const menu = document.createElement("div");
  menu.className = "wrapped-popmenu onboarding-menu";
  const item = (label, run) => {
    const btn = document.createElement("button");
    btn.className = "wrapped-popmenu-item";
    const text = document.createElement("span");
    text.textContent = label;
    btn.append(text);
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      closePlayMenu();
      run();
    });
    menu.append(btn);
  };
  item("Turn onboarding off", () => setOnboarding(false));
  item("Show this page's walkthrough again", () => onboardingStart(page, true));
  wrapped.append(menu);
  const a = anchor.getBoundingClientRect();
  const w = wrapped.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(a.left - w.left, w.width - 8 - m.width))}px`;
  menu.style.top = `${a.bottom - w.top + 4}px`;
}

// Starts the page's tour once the page has drawn (its parts come in over
// a moment, so it looks a few times)
const ONBOARDING_PREPARE = {
  menu: () => {
    if (wrappedSide.hidden) setWrappedSide(true);
  },
};
let onboardingLooks = 0; // (each start's own number: a newer one stops an older one's looking)
function onboardingStart(page, again = false) {
  // (Now Playing open: a page drawn under it waits; the player's own
  // walkthrough goes on)
  if (page !== "player" && (!stage.hidden || onboardingRun?.page === "player")) return;
  // (the same page drawn again mid-walkthrough, say after a build: back at
  // the step it was on, once the page is back)
  const resume = !again && onboardingRun?.page === page ? onboardingRun.step : 0;
  onboardingEnd();
  if (!onboarding.on || !ONBOARDING_TOURS[page] || (!again && onboarding.done[page])) return;
  ONBOARDING_PREPARE[page]?.();
  // (a page's parts come in over a moment, some after others, Home's top
  // rows after its lower ones: the tour starts once what's there has
  // stayed the same for a while, so no step is skipped for being late)
  // (the player's: while Now Playing stays open; a page's: while that page
  // stays up)
  const look = ++onboardingLooks;
  const entry = wrappedStack.at(-1);
  const alive = page === "player" ? () => look === onboardingLooks && !stage.hidden : () => look === onboardingLooks && wrappedStack.at(-1) === entry && !wrapped.hidden && stage.hidden;
  let tries = 0;
  let seen = "";
  let still = 0;
  const check = () => {
    if (!alive()) return;
    const steps = ONBOARDING_TOURS[page];
    const now = steps.map((s) => (s.find() ? "1" : "0")).join("");
    if (now.includes("1")) {
      still = now === seen ? still + 1 : 0;
      seen = now;
      if (still >= 4 || tries >= 25) return onboardingShow(page, resume);
    }
    if (++tries < 40) setTimeout(check, 200);
  };
  setTimeout(check, 250);
}

// A part's box as it shows: cut where a box around it that scrolls (or
// clips) ends, like the side menu's playlists running on under the player.
// `cut`: the sides cut there (the light goes no further on those)
function onboardingBox(el) {
  const b = el.getBoundingClientRect();
  const r = { left: b.left, top: b.top, right: b.right, bottom: b.bottom, cut: {} };
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    const style = getComputedStyle(up);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const c = up.getBoundingClientRect();
    if (r.top < c.top) [r.top, r.cut.top] = [c.top, true];
    if (r.bottom > c.bottom) [r.bottom, r.cut.bottom] = [c.bottom, true];
    if (r.left < c.left) [r.left, r.cut.left] = [c.left, true];
    if (r.right > c.right) [r.right, r.cut.right] = [c.right, true];
  }
  return r;
}
// (the box around several, cut where theirs are)
function onboardingUnion(boxes) {
  const r = {
    left: Math.min(...boxes.map((x) => x.left)),
    top: Math.min(...boxes.map((x) => x.top)),
    right: Math.max(...boxes.map((x) => x.right)),
    bottom: Math.max(...boxes.map((x) => x.bottom)),
    cut: {},
  };
  for (const side of ["left", "top", "right", "bottom"]) r.cut[side] = boxes.some((x) => x.cut[side] && x[side] === r[side]);
  return r;
}
// (a box as SVG: in a mask black lets what's under show and white hides it;
// with no fill, a ring's line)
function onboardingMaskRect({ left, top, right, bottom }, fill, round) {
  const w = right - left;
  const h = bottom - top;
  const c = Math.max(0, Math.min(round, w / 2, h / 2));
  return `<rect x="${Math.round(left)}" y="${Math.round(top)}" width="${Math.round(w)}" height="${Math.round(h)}" rx="${c}" fill="${fill}"/>`;
}

function onboardingShow(page, step) {
  const steps = ONBOARDING_TOURS[page];
  // (past a part that isn't there, to the next; none left: done)
  while (step < steps.length && !steps[step].find()) step += 1;
  if (step >= steps.length) return onboardingDone(page);
  if (!onboardingRun || onboardingRun.page !== page) {
    onboardingEnd();
    const overlay = document.createElement("div");
    overlay.className = "onboarding";
    const spot = document.createElement("div");
    spot.className = "onboarding-spot";
    // (parts lit apart: one drawing. The dimming has a hole for each, made
    // by a mask so holes that meet just add up; the rings are each part's
    // outline with the inside of every hole masked away, so where parts
    // meet there's one outline around them all, not lines across them)
    const dim = document.createElement("div");
    dim.className = "onboarding-dim";
    dim.hidden = true;
    const area = 'maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%"';
    dim.innerHTML = `<svg width="100%" height="100%"><defs><mask id="onboarding-mask" ${area}><rect width="100%" height="100%" fill="#fff"/><g class="onboarding-holes"></g></mask><mask id="onboarding-ring-mask" ${area}><rect width="100%" height="100%" fill="#fff"/><g class="onboarding-ring-holes"></g></mask><filter id="onboarding-glow" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="6"/></filter></defs><rect width="100%" height="100%" fill="#000" fill-opacity="0.62" mask="url(#onboarding-mask)"/><g class="onboarding-ring-lines" mask="url(#onboarding-ring-mask)"><g class="onboarding-ring-glow" filter="url(#onboarding-glow)"></g><g class="onboarding-ring-line"></g></g></svg>`;
    const tip = document.createElement("div");
    tip.className = "onboarding-tip";
    // (the end button sits in the title bar, above the menu)
    const finish = document.createElement("button");
    finish.className = "onboarding-btn onboarding-finish";
    finish.textContent = "End onboarding for this page";
    finish.addEventListener("click", () => onboardingDone(page, true));
    document.body.append(finish);
    const next = document.createElement("button");
    next.className = "onboarding-btn onboarding-next";
    next.addEventListener("click", () => {
      const run = onboardingRun;
      ONBOARDING_TOURS[page][run.step].next?.();
      if (onboardingRun === run) onboardingShow(page, run.step + 1);
    });
    overlay.append(dim, spot, tip, next);
    // (over the whole window: the side menu is outside the page)
    document.body.append(overlay);
    // (Wrapped's side menu over Roon's sidebar for the walkthrough, so it's
    // dimmed with the rest; closed again after, if it was closed before.
    // Not while Now Playing covers it all)
    const sideOpened = wrappedSide.hidden && stage.hidden;
    if (sideOpened) setWrappedSide(true);
    onboardingRun = { page, step, overlay, spot, dim, drawn: "", tip, finish, next, frame: null, listening: null, sideOpened };
    reportHole();
  }
  const run = onboardingRun;
  run.step = step;
  // A click on the step's part moves on by itself; that part flashes so
  // it's clear what to press (a step can wait on either of two)
  onboardingUnlisten(run);
  const clickOn = [steps[step].click?.()].flat().filter(Boolean);
  if (clickOn.length) {
    const fn = () => {
      if (onboardingRun !== run || run.step !== step) return;
      if (steps[step].ready && !steps[step].ready()) return;
      setTimeout(() => onboardingRun === run && run.step === step && onboardingShow(page, step + 1), 500);
    };
    for (const el of clickOn) {
      if (getComputedStyle(el).position === "static") el.classList.add("onboarding-press-rel");
      el.classList.add("onboarding-press");
      el.addEventListener("click", fn);
    }
    run.listening = { els: clickOn, fn };
  }
  const last = !steps.slice(step + 1).some((s) => s.find());
  run.next.textContent = steps[step].nextLabel || (last ? "Done" : "Next step");
  // (a step's words can depend on what's there)
  run.tip.textContent = typeof steps[step].text === "function" ? steps[step].text() : steps[step].text;
  steps[step].open?.(); // (a folded part opens for its step)
  const found = steps[step].find();
  (Array.isArray(found) ? found[0] : found).scrollIntoView({ block: "nearest", behavior: "smooth" });
  // (over Roon's sidebar the filter would recolor the light, so it's lit
  // in Roon's accent; not with the filter under the page)
  const roon = !FILTER_UNDER_PAGE && (typeof steps[step].roon === "function" ? steps[step].roon() : !!steps[step].roon);
  run.spot.classList.toggle("roon", roon);
  run.lit?.classList.remove("onboarding-lit", "onboarding-lit-rel", "roon");
  run.lit = null;
  // (`ring: false`: the spot dims but draws no ring of its own)
  run.spot.classList.toggle("no-ring", steps[step].ring === false);
  if (typeof steps[step].lit === "function" ? steps[step].lit() : steps[step].lit) {
    run.lit = Array.isArray(found) ? found[0] : found;
    run.lit.classList.add("onboarding-lit");
    // (its layer needs a place to sit: a part laid out in the flow gets one)
    if (getComputedStyle(run.lit).position === "static") run.lit.classList.add("onboarding-lit-rel");
    run.lit.classList.toggle("roon", roon);
  }
  // (the light follows its part while the page scrolls or resizes)
  const place = () => {
    if (onboardingRun !== run) return;
    const found = steps[run.step].find();
    const els = (Array.isArray(found) ? found : [found]).filter(Boolean);
    if (!els.length || !els[0].isConnected) return onboardingShow(page, run.step);
    const w = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const padding = steps[run.step].pad ?? 8;
    // Each part's box as it shows; the light goes a little past it, except
    // where it's cut, and stays in the window
    const boxes = els.map(onboardingBox);
    const padded = (b) => ({
      left: Math.max(0, b.left - (b.cut.left ? 0 : padding)),
      top: Math.max(0, b.top - (b.cut.top ? 0 : padding)),
      right: Math.min(w.width, b.right + (b.cut.right ? 0 : padding)),
      bottom: Math.min(w.height, b.bottom + (b.cut.bottom ? 0 : padding)),
    });
    const all = onboardingUnion(boxes);
    const top = Math.max(0, all.top);
    const bottom = Math.min(w.height, all.bottom);
    const r = { left: all.left, right: all.right, top, bottom, width: all.right - all.left, height: Math.max(0, bottom - top) };
    const apart = !!steps[run.step].apart && boxes.length > 1;
    const lights = apart ? boxes.map(padded) : [padded(all)];
    // (the edit menu, open over the player and not what's lit, stays dim
    // and clear of the word: it sits over the pieces)
    const editor = !stage.hidden && shown(stageEditor) && !els.some((e) => stageEditor.contains(e)) ? stageEditor.getBoundingClientRect() : null;
    const keep = editor ? [editor] : [];
    const px = (v) => `${Math.round(v)}px`;
    const box = (el, b) => {
      el.style.left = px(b.left);
      el.style.top = px(b.top);
      el.style.width = px(b.right - b.left);
      el.style.height = px(b.bottom - b.top);
    };
    // One part (or several in one box): the spot, its shadow the dimming.
    // Apart: the drawing, holes and outlines (redrawn only when they move)
    run.spot.hidden = apart;
    run.dim.hidden = !apart;
    if (apart) {
      const holes = lights.map((b) => onboardingMaskRect(b, "#000", 12)).join("");
      const kept = keep.map((b) => onboardingMaskRect(b, "#fff", 10)).join("");
      const lines = lights.map((b) => onboardingMaskRect(b, "none", 12)).join("");
      const drawn = holes + kept;
      if (drawn !== run.drawn) {
        run.drawn = drawn;
        run.dim.querySelector(".onboarding-holes").innerHTML = holes + kept;
        // (the outlines: not inside any hole, nor over the edit menu)
        run.dim.querySelector(".onboarding-ring-holes").innerHTML = holes + keep.map((b) => onboardingMaskRect(b, "#000", 10)).join("");
        run.dim.querySelector(".onboarding-ring-glow").innerHTML = lines;
        run.dim.querySelector(".onboarding-ring-line").innerHTML = lines;
      }
    } else {
      box(run.spot, lights[0]);
    }
    // (End: right of Minimize player while Now Playing is open, as that
    // takes the middle of the title bar)
    const mini = shown(document.getElementById("stage-minimize"));
    run.finish.style.left = mini ? px(mini.getBoundingClientRect().right + 12 + run.finish.offsetWidth / 2) : "";
    const tipW = run.tip.offsetWidth;
    const tipH = run.tip.offsetHeight;
    const nextW = run.next.offsetWidth;
    const nextH = run.next.offsetHeight;
    let tipX;
    let tipY;
    let nextX;
    let nextY;
    if (steps[run.step].place === "right") {
      // To its right (the side menu's parts): the word level with the
      // part's top, Next under the word's right end. (Past the side menu
      // and on the page: beside the menu, Roon's own window shows through
      // and would cover it.)
      const pageLeft = wrapped.hidden ? Math.max(r.right, wrappedSide.hidden ? 0 : wrappedSide.getBoundingClientRect().right) : wrapped.getBoundingClientRect().left;
      tipX = Math.min(Math.max(r.right + padding + 16, pageLeft + 16), w.width - 12 - tipW);
      tipY = Math.max(48, Math.min(r.top - padding, w.height - 24 - tipH - nextH));
      nextX = tipX + tipW - nextW;
      nextY = tipY + tipH + 10;
    } else if (steps[run.step].place === "top") {
      // At the top middle (parts all over the player), under the edit menu
      // when it's open; Next under the word's right end
      const area = stage.hidden ? { left: 0, top: 40, width: w.width } : stage.getBoundingClientRect();
      tipX = Math.max(12, area.left + (area.width - tipW) / 2);
      tipY = (editor ? editor.bottom : area.top) + 12;
      nextX = tipX + tipW - nextW;
      nextY = tipY + tipH + 10;
    } else {
      // The word under the part (above it when there's no room), and Next
      // step at the part's bottom right
      const below = r.bottom - w.top + padding + 12;
      const roomBelow = below + Math.max(tipH, nextH) < w.height - 12;
      tipX = Math.max(12, Math.min(r.left - w.left, w.width - 12 - tipW - nextW - 16));
      tipY = roomBelow ? below : Math.max(60, r.top - w.top - padding - 12 - tipH);
      nextX = Math.max(12, Math.min(r.right - w.left + padding - nextW, w.width - 12 - nextW));
      nextY = roomBelow ? below : Math.max(60, r.top - w.top - padding - 12 - nextH);
      // (a part narrower than the word: Next would sit on it, so it goes
      // under the word's right end)
      if (tipX + tipW + 12 > nextX) {
        const stack = tipH + 10 + nextH;
        tipY = below + stack < w.height - 12 ? below : Math.max(60, r.top - w.top - padding - 12 - stack);
        nextX = tipX + tipW - nextW;
        nextY = tipY + tipH + 10;
      }
    }
    // (over the open edit menu: down, under it; Next goes along when it
    // sits under the word, and stays by its part otherwise)
    for (const k of keep) {
      const hit = (x, y, wd, ht) => x < k.right && k.left < x + wd && y < k.bottom && k.top < y + ht;
      const stacked = nextY >= tipY + tipH;
      if (hit(tipX, tipY, tipW, tipH)) {
        const dy = k.bottom + 12 - tipY;
        tipY += dy;
        if (stacked) nextY += dy;
      }
      if (hit(nextX, nextY, nextW, nextH)) nextY = k.bottom + 12;
    }
    run.tip.style.left = px(tipX);
    run.tip.style.top = px(tipY);
    run.next.style.left = px(nextX);
    run.next.style.top = px(nextY);
    run.frame = requestAnimationFrame(place);
  };
  if (run.frame != null) cancelAnimationFrame(run.frame);
  place();
}

// (the step's parts stop waiting on a click)
function onboardingUnlisten(run) {
  for (const el of run.listening?.els || []) {
    el.removeEventListener("click", run.listening.fn);
    el.classList.remove("onboarding-press", "onboarding-press-rel");
  }
  run.listening = null;
}

function onboardingEnd() {
  if (!onboardingRun) return;
  if (onboardingRun.frame != null) cancelAnimationFrame(onboardingRun.frame);
  onboardingUnlisten(onboardingRun);
  onboardingRun.lit?.classList.remove("onboarding-lit", "onboarding-lit-rel", "roon");
  onboardingRun.overlay.remove();
  onboardingRun.finish.remove();
  const sideOpened = onboardingRun.sideOpened;
  onboardingRun = null;
  if (sideOpened && !wrappedSide.hidden) setWrappedSide(false);
  reportHole();
}

// Searching from the bar opens the Search page with what's typed (and
// keeps it current while you type); Enter searches at once
let wrappedBarTimer = null;
function wrappedBarSearch(now) {
  clearTimeout(wrappedBarTimer);
  const go = () => {
    const query = wrappedBarInput.value.trim();
    if (!query) return;
    const top = wrappedStack.at(-1);
    if (top?.page === "search" && !wrapped.hidden) {
      if (top.query === query) return;
      top.query = query;
      renderWrapped();
    } else {
      openWrappedPage({ page: "search", query });
    }
  };
  if (now) go();
  else wrappedBarTimer = setTimeout(go, 400);
}
wrappedBarInput.addEventListener("input", () => {
  if (wrappedBarInput.value.trim()) hideWrappedRecent();
  else showWrappedRecent();
  wrappedBarSearch(false);
});
wrappedBarInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    const query = wrappedBarInput.value.trim();
    if (query) rememberSearch({ kind: "query", text: query });
    wrappedBarSearch(true);
    hideWrappedRecent();
  } else if (event.key === "Escape") {
    hideWrappedRecent();
    wrappedBarInput.blur();
  }
});
wrappedBarInput.addEventListener("focus", () => {
  if (!wrappedBarInput.value.trim()) showWrappedRecent();
});
document.addEventListener("pointerdown", (event) => {
  if (wrappedRecent.hidden) return;
  if (wrappedRecent.contains(event.target) || wrappedBarInput.contains(event.target)) return;
  hideWrappedRecent();
});

// What was searched for and opened from a search lately (newest first,
// 12 at most), kept on this PC
const RECENT_SEARCHES_KEY = "wrapped-recent-searches";
const RECENT_SEARCHES_MAX = 12;
function recentSearches() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveRecentSearches(list) {
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(list.slice(0, RECENT_SEARCHES_MAX)));
  } catch {}
}
const recentKey = (r) => (r.kind === "query" ? `q:${r.text.toLowerCase()}` : r.kind === "artist" ? `a:${r.performerId}` : `l:${r.albumId}`);
function rememberSearch(entry) {
  const key = recentKey(entry);
  saveRecentSearches([entry, ...recentSearches().filter((r) => recentKey(r) !== key)]);
}
function forgetSearch(entry) {
  const key = recentKey(entry);
  saveRecentSearches(recentSearches().filter((r) => recentKey(r) !== key));
}

function hideWrappedRecent() {
  wrappedRecent.hidden = true;
}

function showWrappedRecent() {
  const list = recentSearches();
  wrappedRecent.replaceChildren();
  if (!list.length) return hideWrappedRecent();
  const head = document.createElement("div");
  head.className = "wrapped-recent-head";
  head.textContent = "Recent";
  wrappedRecent.append(head);
  for (const r of list) {
    const row = document.createElement("div");
    row.className = "wrapped-recent-row";
    row.tabIndex = 0;
    const text = document.createElement("div");
    text.className = "wrapped-recent-text";
    const name = document.createElement("span");
    name.className = "wrapped-recent-name";
    if (r.kind === "query") {
      const glass = document.createElement("span");
      glass.className = "wrapped-recent-glass";
      glass.innerHTML = WRAPPED_ICONS.search;
      row.append(glass);
      name.textContent = r.text;
      text.append(name);
    } else {
      row.append(wrappedArt(r.imageKey, 72, r.name, r.kind === "artist"));
      const kind = document.createElement("span");
      kind.className = "wrapped-recent-kind";
      kind.textContent = r.kind === "artist" ? "Artist" : r.artist ? `Album · ${r.artist}` : "Album";
      name.textContent = r.name;
      text.append(kind, name);
    }
    row.append(text);
    const open = () => {
      hideWrappedRecent();
      rememberSearch(r);
      if (r.kind === "query") {
        wrappedBarInput.value = r.text;
        wrappedBarSearch(true);
      } else if (r.kind === "artist") {
        openWrappedPage({ page: "artist", performerId: r.performerId });
      } else {
        openWrappedPage({ page: "album", albumId: r.albumId });
      }
    };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") open();
    });
    const x = document.createElement("button");
    x.className = "discover-ask-x";
    x.innerHTML = CLOSE_ICON;
    x.title = "Forget this";
    x.addEventListener("click", (event) => {
      event.stopPropagation();
      forgetSearch(r);
      showWrappedRecent();
      wrappedBarInput.focus();
    });
    row.append(x);
    wrappedRecent.append(row);
  }
  wrappedRecent.hidden = false;
}

// Now Playing's Wrapped piece: each button closes Now Playing and opens
// the Wrapped page (the playing track's artist comes from the library link)
// The third button: Deep Dive with tier 2, Roon Radio from the song without
// it (repainted when the settings or the local model change, and on hover)
function paintPieceDive() {
  const dive = tier2Ready();
  // (the bar's Deep Dive: only with tier 2; the bar has its own radio)
  barDiveBtn.hidden = !dive;
  if (dive && !barDiveBtn.firstChild) barDiveBtn.innerHTML = diveIcon();
  const btn = document.querySelector('.wrapped-piece-btn[data-action="dive"]');
  if (!btn) return;
  if (btn.dataset.mode === (dive ? "dive" : "radio")) return;
  btn.dataset.mode = dive ? "dive" : "radio";
  btn.innerHTML = dive ? diveIcon() : RADIO_ICON;
  btn.dataset.tip = dive ? "Deep Dive from this song" : "Start radio from this song";
}
paintPieceDive();
document.querySelector('.wrapped-piece-btn[data-action="dive"]')?.addEventListener("pointerenter", paintPieceDive);
for (const btn of document.querySelectorAll(".wrapped-piece-btn")) {
  btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (editing) return;
    const action = btn.dataset.action;
    const track = zone ? libraryTracks[zone.zoneId] : null;
    if (action === "open") {
      await closeStage();
      if (stage.hidden) openWrappedPage(wrappedStack.at(-1) ?? { page: "home" });
      return;
    }
    if (action === "discover") {
      await closeStage();
      if (stage.hidden) openWrappedPage({ page: "discover" });
      return;
    }
    if (!libraryReady || !track) {
      wrappedToastStage("Wrapped needs the Hearts & Library link for this.");
      return;
    }
    if (action === "artist") {
      let card;
      try {
        card = await invoke("library_playing_album", { zoneId: zone.zoneId });
      } catch (err) {
        return wrappedToastStage(String(err));
      }
      if (!card.performerHandle) return wrappedToastStage("Roon didn't say who the artist is.");
      await closeStage();
      if (stage.hidden) openWrappedPage({ page: "artist", handle: card.performerHandle });
    } else if (action === "album") {
      let card;
      try {
        card = await invoke("library_playing_album", { zoneId: zone.zoneId });
      } catch (err) {
        return wrappedToastStage(String(err));
      }
      await closeStage();
      if (stage.hidden) openWrappedPage({ page: "album", handle: card.handle });
    } else if (action === "dive") {
      diveFromPlaying(wrappedToastStage, closeStage);
    }
  });
}

// The playing song into Deep Dive's picks, as its button on an album page
// does (Now Playing's Wrapped menu and the bar's button); without tier 2,
// Roon Radio from it. `say` puts up a line, `leave` closes Now Playing.
async function diveFromPlaying(say, leave) {
  const track = zone ? libraryTracks[zone.zoneId] : null;
  if (!libraryReady || !track) return say("Wrapped needs the Hearts & Library link for this.");
  const id = track.trackId ?? track.libraryTrackId;
  if (id == null) return say("Roon gave no id for this song.");
  // Without tier 2: Roon Radio from the song, Now Playing stays
  if (!tier2Ready()) {
    paintPieceDive();
    try {
      const handle = await invoke("library_track_handle", { trackId: Number(id) });
      await invoke("library_play_radio", { zoneId: zone.zoneId, seeds: { tracks: [handle] } });
      say(`Radio from "${track.title}" on ${zone.name}`);
    } catch (err) {
      say(typeof err === "string" ? err : "Roon didn't start the radio.");
    }
    return;
  }
  let handle;
  let card = null;
  try {
    [handle, card] = await Promise.all([
      invoke("library_track_handle", { trackId: Number(id) }),
      invoke("library_playing_album", { zoneId: zone.zoneId }).catch(() => null),
    ]);
  } catch (err) {
    return say(String(err));
  }
  const artist = (card?.artist || track.album?.artist || "").split(/ \/ |, /)[0];
  await leave();
  if (stage.hidden) divePickAdd({ kind: "song", handle, title: track.title, artist, album: card?.title || "", albumHandle: card?.handle, imageKey: card?.imageKey });
}

// A line at the bottom of Now Playing for a moment
let stageToastTimer = null;
function wrappedToastStage(text) {
  let toast = stage.querySelector(".wrapped-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "wrapped-toast";
    stage.append(toast);
  }
  toast.textContent = text;
  toast.classList.add("show");
  clearTimeout(stageToastTimer);
  stageToastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
}

// Which page Roon is on (roonnav.rs reads Roon's log): the menu's "This
// album" / "This artist" and the home page follow it
function setRoonNav(nav) {
  // Every navigation Roon logged counts, also to the page it's already on
  const moved = roonNav.navCount !== nav.navCount && roonNav.navCount !== 0;
  roonNav = nav;
  // Roon went somewhere (the sidebar, a link): the page gets out of the
  // way like any Roon page would; it remembers where it was for next time
  // (not while a Deep Dive is at work: it stays in front)
  if (moved && !wrapped.hidden && !diveHolding()) setWrappedOpen(false);
  layoutWrapped();
  if (!wrappedSide.hidden) fillWrappedSide();
  if (!wrapped.hidden && wrappedStack.at(-1)?.page === "home") renderWrapped();
}
invoke("wrapper_nav").then(setRoonNav).catch(() => {});
listen("roon-nav", (event) => setRoonNav(event.payload));
// A click that reached Roon through the hole (its sidebar, beside the
// Wrapped page): the page gets out of the way, whatever Roon does with it
listen("roon-click", () => {
  if (!wrapped.hidden) setWrappedOpen(false);
});

// Roon's own full screen mode breaks the page's layout, so wrapper.rs
// undoes it the moment Roon enters it (another F11); the page says so,
// wherever it is showing
listen("roon-fullscreen", () => {
  const text = "Roon's full screen is off while the Wrapper holds it. Maximize the Wrapper instead.";
  if (!wrapped.hidden) wrappedToast(text);
  else if (!stage.hidden) wrappedToastStage(text);
  else wrapperToast(text);
});

let wrapperToastTimer;
// A Core Toasted connected to had its own profile, and it was picked (library.rs, use_core_profile): said,
// so that plays and hearts don't go to another profile than the one in mind
listen("library-core-profile", (event) => {
  const { core, profile } = event.payload || {};
  if (profile) wrapperToast(core ? `${core}: profile ${profile}` : `Profile: ${profile}`);
});

function wrapperToast(text) {
  let toast = document.querySelector("body > .wrapped-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "wrapped-toast";
    document.body.append(toast);
  }
  toast.textContent = text;
  toast.classList.add("show");
  clearTimeout(wrapperToastTimer);
  wrapperToastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
}

// ===== Window buttons ======================================================

// The colors Roon's sidebar copy is painted in (skin.rs): the panel's
// background and the app's accent, as the browser works them out (album
// colors included); sent when they change. The accent is read off a hidden
// probe, not a real button: the play button can be plain (no background),
// which read as black and turned the sidebar's highlight black.
let sentColors = "";
const accentProbe = document.createElement("span");
accentProbe.style.cssText = "position: absolute; width: 0; height: 0; visibility: hidden; background: var(--accent);";
document.querySelector(".panel").append(accentProbe);
function sendColors() {
  const rgb = (value) => (value.match(/[\d.]+/g) || []).slice(0, 3).map((n) => Math.round(Number(n)));
  const bg = rgb(getComputedStyle(document.querySelector(".panel")).backgroundColor);
  const accent = rgb(getComputedStyle(accentProbe).backgroundColor);
  if (bg.length < 3 || accent.length < 3) return;
  const key = `${bg}|${accent}`;
  if (key === sentColors) return;
  sentColors = key;
  invoke("wrapper_colors", { bg, accent }).catch(() => {});
}
setInterval(sendColors, 400);
sendColors();

// Square corners and no border while maximized (wrapper.rs squares the
// window's shape then too)
async function updateMaximized() {
  document.documentElement.classList.toggle("maximized", await appWindow.isMaximized());
}
appWindow.onResized(updateMaximized);
updateMaximized();

// Square corners too while Zonekeeper has the Wrapper in one of its zones
// (zonekeeper.rs): it squares other windows' corners through Windows, which
// doesn't reach ours, since the page draws them
function setZoneSquared(on) {
  document.documentElement.classList.toggle("zone-squared", on === true);
}
invoke("zone_squared").then(setZoneSquared).catch(() => {});
listen("zone-squared", (event) => setZoneSquared(event.payload));

$("#win-min").addEventListener("click", () => appWindow.minimize());
$("#win-max").addEventListener("click", () => appWindow.toggleMaximize());
$("#win-close").addEventListener("click", () => appWindow.close());
$("#detach").addEventListener("click", () => send("wrapper_put_back"));
// The title bar's sliders open Wrapped's own Settings page (Toasted's
// settings are a button on that page)
$("#open-settings").addEventListener("click", async () => {
  // (the player steps aside first, like the Wrapped piece's buttons)
  if (!stage.hidden) {
    await closeStage();
    if (!stage.hidden) return;
  }
  openWrappedPage({ page: "settings" });
});

// No right-click menu
document.addEventListener("contextmenu", (event) => event.preventDefault());

// ===== Start ===============================================================

// Search set to Roon (the Search hotkey or a Stream Deck button): Now
// Playing goes first, so Roon's search box isn't hidden behind it
listen("wrapper-search", async () => {
  if (!stage.hidden) await closeStage();
  if (!stage.hidden) return; // still editing (asked to save first)
  invoke("wrapper_roon_search").catch((err) => console.error("wrapper_roon_search", err));
});

// Load the current state once, then follow live updates from Rust
invoke("get_settings").then(applySettings);
listen("settings-changed", (event) => applySettings(event.payload));
invoke("roon_zones").then(render);
listen("roon-zones", (event) => render(event.payload));
listen("roon-seek", (event) => {
  if (zone && event.payload.zoneId === zone.zoneId) updatePosition(event.payload.seekPosition);
});
darkScheme.addEventListener("change", applyColors);
invoke("library_status").then(setLibraryStatus);
// (the build number, from Rust: only a real rebuild changes it; a dev
// build's only, a release has none)
invoke("wrapper_build")
  .then((n) => {
    $("#titlebar-build").textContent = n == null ? "" : `Build: ${n}`;
    $("#titlebar-build").hidden = n == null;
  })
  .catch(() => {});
listen("library-status", (event) => setLibraryStatus(event.payload));
listen("library-track", (event) => {
  libraryTracks[event.payload.zoneId] = event.payload.track;
  renderLibrary();
});
invoke("roon_queue").then(renderQueue);
listen("roon-queue", (event) => renderQueue(event.payload));
// (the PC's time zone, for the week Discover's lists are made in)
invoke("wrapped_discover_offset", { utcOffsetMinutes: -new Date().getTimezoneOffset() }).catch(() => {});
// (Wrapped's page size from the start, and what shows: Settings' Default
// Menu)
invoke("wrapped_settings_get")
  .then((s) => {
    if (!wrappedSettings) wrappedSettings = s;
    applyPageSize();
    applyDefaultMenu();
  })
  .catch(() => {});
// (opened again, from the tray or with Roon: the same)
listen("wrapper-opened", () => applyDefaultMenu());

// What shows when Wrapped opens, as Settings' Default Menu says: Wrapped's
// side menu and its Home page, or Roon's own sidebar and page
function applyDefaultMenu() {
  if (!wrappedSettings) return;
  if (wrappedSettings.sideMenu === "wrapped") {
    // (already showing it: left as it is)
    if (!wrapped.hidden && !wrappedSide.hidden && wrappedStack.length === 1 && wrappedStack[0].page === "home") return;
    wrappedStack = [{ page: "home" }];
    wrappedForward = [];
    if (wrappedSide.hidden) setWrappedSide(true);
    setWrappedOpen(true);
  } else {
    if (!wrapped.hidden) setWrappedOpen(false);
    if (!wrappedSide.hidden) setWrappedSide(false);
  }
}

// The Toast & Jams window's top bar: a small player on the left (cover, song,
// previous, play or pause, next, the zone), the window's own buttons on the
// right, and the rest of it moves the window
function tjMiniPlayer() {
  const head = document.querySelector(".wrapped-head");
  head.setAttribute("data-tauri-drag-region", "deep");
  const icon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const mini = document.createElement("div");
  mini.className = "tj-mini";
  const art = document.createElement("div");
  art.className = "tj-mini-art";
  const text = document.createElement("div");
  text.className = "tj-mini-text";
  const title = document.createElement("div");
  title.className = "tj-mini-title";
  const artist = document.createElement("div");
  artist.className = "tj-mini-artist";
  text.append(title, artist);
  const button = (label, html, action) => {
    const b = document.createElement("button");
    b.className = "tj-mini-btn";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = html;
    b.addEventListener("click", action);
    return b;
  };
  let now = null; // the zone the player is on
  let all = [];
  const control = (action) => {
    if (now) invokeRaw("roon_control", { zoneId: now.zoneId, action }).catch((err) => wrappedToast(`Roon didn't take that: ${err}`));
  };
  const previous = button("Previous", icon('<polygon points="19 20 9 12 19 4 19 20"/><line x1="5" x2="5" y1="19" y2="5"/>'), () => control("previous"));
  const PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
  const PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>';
  // (play or pause outright, as the big player does: a stopped zone starts with Play)
  const play = button("Play", PLAY, () => now && control(now.state === "playing" ? "pause" : now.canPlay ? "play" : "playpause"));
  play.classList.add("play");
  const next = button("Next", icon('<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>'), () => control("next"));
  const zoneButton = document.createElement("button");
  zoneButton.className = "tj-mini-zone";
  zoneButton.title = "Where it plays";
  const zoneText = document.createElement("span");
  zoneButton.innerHTML = icon('<rect width="16" height="20" x="4" y="2" rx="2"/><circle cx="12" cy="14" r="4"/><path d="M12 6h.01"/>');
  zoneButton.append(zoneText);
  zoneButton.addEventListener("click", (event) => {
    event.stopPropagation();
    if (wrapped.querySelector(".tj-zone-menu")) return closePlayMenu();
    closePlayMenu();
    if (!all.length) return;
    const menu = document.createElement("div");
    menu.className = "wrapped-popmenu tj-year-menu tj-zone-menu";
    for (const z of all) {
      const item = document.createElement("button");
      item.className = `tj-year-item${z.zoneId === now?.zoneId ? " selected" : ""}`;
      item.textContent = z.name;
      item.addEventListener("click", () => {
        closePlayMenu();
        if (z.zoneId !== now?.zoneId) invokeRaw("roon_select_zone", { zoneId: z.zoneId }).catch((err) => wrappedToast(String(err)));
      });
      menu.append(item);
    }
    wrapped.append(menu);
    const a = zoneButton.getBoundingClientRect();
    const w = wrapped.getBoundingClientRect();
    menu.style.left = `${a.left - w.left}px`;
    menu.style.top = `${a.bottom - w.top + 4}px`;
    menu.style.maxHeight = `${Math.max(120, w.height - (a.bottom - w.top) - 16)}px`;
  });
  mini.append(art, text, previous, play, next, zoneButton);
  const room = document.createElement("div");
  room.className = "tj-mini-room";
  room.setAttribute("data-tauri-drag-region", "deep");
  head.prepend(mini, room);
  // (the window's buttons, from the title bar this window doesn't show)
  const close = $("#win-close");
  close.title = "Close";
  head.append($("#win-min"), $("#win-max"), close);
  let shown = null;
  const paint = (payload) => {
    all = payload.zones || [];
    now = all.find((z) => z.zoneId === payload.selectedZoneId) ?? null;
    const np = now?.nowPlaying;
    title.textContent = np ? np.title : now ? "Nothing playing" : "No zone";
    artist.textContent = np?.artist || "";
    artist.hidden = !np?.artist;
    text.title = np ? [np.title, np.artist, np.album].filter(Boolean).join("\n") : "";
    const key = np?.imageKey ?? null;
    if (key !== shown) {
      shown = key;
      art.replaceChildren();
      if (key) {
        const img = document.createElement("img");
        img.alt = "";
        img.src = `${convertFileSrc(key, "roonimg")}?width=96&height=96`;
        art.append(img);
      }
    }
    const playing = now?.state === "playing";
    play.innerHTML = playing ? PAUSE : PLAY;
    play.title = playing ? "Pause" : "Play";
    for (const b of [previous, play, next]) b.disabled = !now;
    zoneText.textContent = now ? now.name : "No zone";
  };
  invokeRaw("roon_zones").then(paint).catch(() => {});
  listen("roon-zones", (event) => paint(event.payload));
}

// The standalone Toast & Jams window: only that page, over the whole window
if (SOLO) {
  document.body.classList.add("solo");
  document.title = "Toast & Jams";
  tjMiniPlayer();
  (async () => {
    wrappedSettings ??= await invoke("wrapped_settings_get").catch(() => null);
    // (handed over from Wrapped a moment ago: the same year and section)
    let from = null;
    try {
      from = JSON.parse(localStorage.getItem(TJ_HANDOVER) || "null");
    } catch {}
    localStorage.removeItem(TJ_HANDOVER);
    const fresh = from && Date.now() - from.at < 60000;
    wrappedStack = [fresh ? { page: "toastjams", year: from.year, view: from.view, part: from.part, sound: from.sound || undefined } : { page: "toastjams" }];
    setWrappedOpen(true);
  })();
}
