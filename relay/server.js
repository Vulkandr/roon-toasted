// Roon: Toasted's Last.fm relay, as it runs at home: Node around core.js.
//
// Two doors:
//   PORT (8787)         the relay itself. Only the Cloudflare tunnel should reach it.
//   STATUS_PORT (8788)  the numbers (a page, and /status.json). For the home network only:
//                       never route the tunnel to it.
//
// Settings come from the environment (in Docker: an env file that is NOT in the repo):
//   LASTFM_KEY    the Last.fm API key (an account with Pro)
//   DATA_DIR      where counts.json is kept (default ./data)
//   PORT, STATUS_PORT
//
// Run by hand: node --env-file=path/to/relay.env server.js

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRelay } from "./core.js";

const PORT = Number(process.env.PORT || 8787);
const STATUS_PORT = Number(process.env.STATUS_PORT || 8788);
const DATA_DIR = process.env.DATA_DIR || "./data";
const key = (process.env.LASTFM_KEY || "").trim();
const countsFile = path.join(DATA_DIR, "counts.json");

let saved = null;
try {
  saved = JSON.parse(fs.readFileSync(countsFile, "utf8"));
} catch {
  // (no counts yet, or an unreadable file: start from nothing)
}
const relay = createRelay({ key, saved });

function keep() {
  const counts = relay.countsToKeep();
  if (!counts) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // (written beside it and moved over, so a cut-off write can't leave half a file)
    fs.writeFileSync(`${countsFile}.new`, JSON.stringify(counts));
    fs.renameSync(`${countsFile}.new`, countsFile);
  } catch (e) {
    console.error(`[relay] the counts couldn't be saved: ${e.message}`);
  }
}
setInterval(keep, 60_000).unref();
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    keep();
    process.exit(0);
  });
}

// The caller's address: Cloudflare's tunnel puts the real one in a header (the socket's is the tunnel's own).
const addressOf = (req) => (req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "?").toString();

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://relay");
      const out = await relay.handle({ method: req.method, path: url.pathname, query: url.searchParams, ip: addressOf(req) });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    } catch (e) {
      console.error(`[relay] ${e?.stack || e}`);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: 8, message: "The relay stumbled" }));
    }
  })
  .listen(PORT, () => console.log(`[relay] listening on ${PORT}; key ${key ? `ending in ${key.slice(-4)}` : "NOT SET (set LASTFM_KEY)"}`));

const n = (v) => Number(v || 0).toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function page(s) {
  const rows = s.days
    .slice(0, 30)
    .map((d) => `<tr><td>${d.day}</td><td>${n(d.requests)}</td><td>${n(d.users)}</td><td>${n(d.cached)}</td><td>${n(d.limited)}</td><td>${n(d.turnedAway)}</td><td>${n(d.failed)}</td><td>${n(d.keyRefused)}</td></tr>`)
    .join("");
  const weeks = s.weeks.slice(0, 12).map((w) => `<tr><td>${w.week}</td><td>${n(w.users)}</td></tr>`).join("");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30">
<title>Toasted relay</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;background:#16130f;color:#e8e2d6;margin:0;padding:24px 16px;max-width:860px;margin:auto}
h1{font-size:20px}h2{font-size:15px;margin-top:28px;color:#e0a458}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.card{background:#221d17;border:1px solid #3a3228;border-radius:8px;padding:10px 12px}
.card b{display:block;font-size:22px}.card span{color:#a89f90;font-size:13px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{padding:4px 8px;text-align:right;border-bottom:1px solid #2c261f}
td:first-child,th:first-child{text-align:left}th{color:#a89f90;font-weight:500}
.bad{color:#e07a58}.wrap{overflow-x:auto}small{color:#a89f90}
</style>
<h1>Roon: Toasted, Last.fm relay</h1>
<small>Key ending in <b>${s.keyEnding ? esc(s.keyEnding) : '<span class="bad">not set</span>'}</b> · running since ${esc(s.runningSince.replace("T", " ").slice(0, 16))} UTC · this page refreshes every 30 seconds</small>
<h2>Requests</h2>
<div class="cards">
<div class="card"><b>${n(s.requests.lastMinute)}</b><span>last minute</span></div>
<div class="card"><b>${n(s.requests.lastHour)}</b><span>last hour</span></div>
<div class="card"><b>${n(s.requests.today)}</b><span>today (UTC)</span></div>
<div class="card"><b>${n(s.requests.last7Days)}</b><span>last 7 days</span></div>
<div class="card"><b>${n(s.requests.last30Days)}</b><span>last 30 days</span></div>
</div>
<h2>Installs (rough: different addresses, counted without keeping them)</h2>
<div class="cards">
<div class="card"><b>${n(s.users.today)}</b><span>today</span></div>
<div class="card"><b>${n(s.users.thisWeek)}</b><span>this week</span></div>
<div class="card"><b>${n(s.cacheEntries)}</b><span>answers in the cache</span></div>
</div>
${s.lastFailure ? `<p class="bad">Last failure, ${esc(s.lastFailure.at.replace("T", " ").slice(0, 16))} UTC: ${esc(s.lastFailure.what)}</p>` : ""}
<h2>By day</h2>
<div class="wrap"><table><tr><th>Day</th><th>Requests</th><th>Installs</th><th>From cache</th><th>Held back</th><th>Not Toasted's calls</th><th>Failed</th><th>Key refused</th></tr>${rows}</table></div>
<h2>Installs by week</h2>
<div class="wrap"><table><tr><th>Week</th><th>Installs</th></tr>${weeks}</table></div>`;
}

http
  .createServer((req, res) => {
    const s = relay.status();
    if (req.url.startsWith("/status.json")) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(s, null, 2));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page(s));
  })
  .listen(STATUS_PORT, () => console.log(`[relay] status page on ${STATUS_PORT} (home network only)`));
