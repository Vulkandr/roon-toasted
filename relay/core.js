// Roon: Toasted's Last.fm relay: the part that decides.
//
// Since 2026-12-01 Last.fm answers Toasted's questions only for an API key
// on a Pro account. Toasted ships without a key of its own in its code (the
// repo is public); it asks this relay, which holds the key and passes on the
// seven read calls Toasted makes, and nothing else.
//
// This file has no Node in it (only fetch, URLSearchParams and Web Crypto),
// so the same code runs at home under server.js and, later, as a Cloudflare
// Worker for the backup.
//
// What it keeps: counts. How many requests, how many came from the cache,
// how many were held back or refused, and roughly how many installs asked
// today and this week. Never what was asked or by whom: an address is only
// ever held as a scrambled code in memory, made with a secret that is thrown
// away each day (and each week), and only the number of different codes is
// kept.

const LASTFM = "https://ws.audioscrobbler.com/2.0/";

// The calls Toasted makes, the parameters each may carry, and how long an
// answer may be handed out again (0: never, it's a user's own history).
const DAY = 24 * 60 * 60 * 1000;
export const METHODS = {
  "user.getrecenttracks": { params: ["user", "limit", "page", "from", "to"], keep: 0 },
  "artist.getsimilar": { params: ["artist", "limit", "autocorrect"], keep: DAY },
  "artist.gettoptracks": { params: ["artist", "limit", "autocorrect"], keep: DAY },
  "artist.gettoptags": { params: ["artist", "autocorrect"], keep: DAY },
  "album.gettoptags": { params: ["artist", "album", "autocorrect"], keep: DAY },
  "artist.getinfo": { params: ["artist", "autocorrect"], keep: DAY },
  "album.getinfo": { params: ["artist", "album", "autocorrect"], keep: DAY },
};

const DEFAULTS = {
  // one address: requests a minute (Toasted paces itself at about four a second while it tags a library)
  perMinute: 300,
  // one address: requests a day
  perDay: 30000,
  // to Last.fm, for everyone together: at least this long between two calls
  spacingMs: 220,
  // a request that would wait longer than this for its turn is turned away instead
  maxWaitMs: 8000,
  cacheEntries: 20000,
  cacheBodyMax: 300 * 1024,
  // how many days of counts are kept
  keepDays: 400,
};

const json = (status, body, extra = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", ...extra }, body: JSON.stringify(body) });
// (the relay's own refusals speak Last.fm's language, so Toasted needs no second set of errors: 3 invalid
// method, 6 invalid parameters, 11 service offline, 29 rate limit exceeded)
const refuse = (status, code, message, extra) => json(status, { error: code, message }, extra);

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// (ISO week, as 2026-W48)
function weekOf(ms) {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const start = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t - start) / DAY + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

async function scramble(secret, text) {
  const data = new TextEncoder().encode(`${secret}|${text}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  // (half the hash is plenty to tell a few thousand addresses apart)
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}
const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");

/// `key`: the Last.fm API key. `saved`: the counts kept from before (what
/// `counts()` gave last time). `fetch` and `now` can be stood in for tests.
export function createRelay({ key, saved, options = {}, fetch: ask = fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const opt = { ...DEFAULTS, ...options };
  const started = now();
  const counts = { days: {}, weeks: {}, ...(saved || {}) };
  let dirty = false;

  // ----- counting -----
  const blankDay = () => ({ requests: 0, cached: 0, limited: 0, turnedAway: 0, failed: 0, keyRefused: 0, users: 0 });
  const today = () => (counts.days[dayOf(now())] ||= blankDay());
  const minutes = new Map(); // minute number -> requests
  function count(what) {
    today()[what] += 1;
    dirty = true;
    if (what === "requests") {
      const m = Math.floor(now() / 60000);
      minutes.set(m, (minutes.get(m) || 0) + 1);
      for (const k of minutes.keys()) if (k < m - 61) minutes.delete(k);
    }
  }
  const lastMinutes = (n) => {
    const m = Math.floor(now() / 60000);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += minutes.get(m - i) || 0;
    return sum;
  };

  // ----- how many installs: scrambled addresses, in memory only -----
  const seen = { day: "", daySecret: "", dayCodes: new Set(), week: "", weekSecret: "", weekCodes: new Set() };
  async function sawAddress(ip) {
    const d = dayOf(now());
    const w = weekOf(now());
    if (seen.day !== d) Object.assign(seen, { day: d, daySecret: secret(), dayCodes: new Set() });
    if (seen.week !== w) Object.assign(seen, { week: w, weekSecret: secret(), weekCodes: new Set() });
    seen.dayCodes.add(await scramble(seen.daySecret, ip));
    seen.weekCodes.add(await scramble(seen.weekSecret, ip));
    // (after a restart the codes start over: the number kept is the highest seen, so it never drops)
    const day = today();
    if (seen.dayCodes.size > day.users) (day.users = seen.dayCodes.size), (dirty = true);
    const week = (counts.weeks[w] ||= { users: 0 });
    if (seen.weekCodes.size > week.users) (week.users = seen.weekCodes.size), (dirty = true);
  }

  // ----- one address's allowance -----
  const allowance = new Map(); // address -> { minute, inMinute, day, inDay }
  function allowed(ip) {
    const m = Math.floor(now() / 60000);
    const d = dayOf(now());
    let a = allowance.get(ip);
    if (!a) allowance.set(ip, (a = { minute: m, inMinute: 0, day: d, inDay: 0 }));
    if (a.minute !== m) (a.minute = m), (a.inMinute = 0);
    if (a.day !== d) (a.day = d), (a.inDay = 0);
    if (a.inMinute >= opt.perMinute) return { ok: false, retry: 60 - Math.floor((now() % 60000) / 1000) };
    if (a.inDay >= opt.perDay) return { ok: false, retry: 3600 };
    a.inMinute += 1;
    a.inDay += 1;
    // (kept small: addresses not heard from for a while are let go)
    if (allowance.size > 50000) for (const [k, v] of allowance) if (v.minute < m - 5) allowance.delete(k);
    return { ok: true };
  }

  // ----- answers handed out again -----
  const cache = new Map(); // key -> { until, status, body }
  function cached(k) {
    const hit = cache.get(k);
    if (!hit) return null;
    if (hit.until < now()) return cache.delete(k), null;
    // (most recently used last, so the oldest go first when it's full)
    cache.delete(k);
    cache.set(k, hit);
    return hit;
  }
  function remember(k, keep, status, body) {
    if (!keep || body.length > opt.cacheBodyMax) return;
    cache.set(k, { until: now() + keep, status, body });
    while (cache.size > opt.cacheEntries) cache.delete(cache.keys().next().value);
  }

  // ----- Last.fm's turn: one call after the other, a little apart -----
  let nextTurn = 0;
  async function turn() {
    const wait = Math.max(0, nextTurn - now());
    if (wait > opt.maxWaitMs) return false;
    nextTurn = Math.max(now(), nextTurn) + opt.spacingMs;
    if (wait) await sleep(wait);
    return true;
  }

  let lastFailure = null;

  /// One request to the relay. `query`: URLSearchParams. `ip`: the caller's address.
  async function handle({ method = "GET", path, query, ip = "?" }) {
    if (path === "/" || path === "/health") return json(200, { ok: true, service: "toasted-lastfm-relay" });
    if (path !== "/lastfm") return refuse(404, 3, "Nothing here");
    if (method !== "GET") return refuse(405, 3, "GET only");
    count("requests");
    await sawAddress(ip);

    const name = (query.get("method") || "").toLowerCase();
    const rule = METHODS[name];
    if (!rule) return count("turnedAway"), refuse(400, 3, "This relay only passes on the calls Roon: Toasted makes");
    if (!key) return count("failed"), refuse(503, 11, "The relay has no Last.fm key set");
    const pass = allowed(ip);
    if (!pass.ok) return count("limited"), refuse(429, 29, "Too many requests from this address, try again later", { "retry-after": String(pass.retry) });

    // (only the parameters the call may carry, in a fixed order: that's the answer's name in the cache too)
    const params = new URLSearchParams({ method: name });
    for (const p of rule.params) {
      const v = query.get(p);
      if (v != null && v !== "") params.set(p, v.slice(0, 300));
    }
    const cacheKey = params.toString().toLowerCase();
    const hit = cached(cacheKey);
    if (hit) return count("cached"), { status: hit.status, headers: { "content-type": "application/json; charset=utf-8", "x-relay": "cache" }, body: hit.body };

    if (!(await turn())) return count("limited"), refuse(503, 29, "The relay is busy, try again in a moment", { "retry-after": "10" });
    params.set("api_key", key);
    params.set("format", "json");
    let res, body;
    try {
      res = await ask(`${LASTFM}?${params}`, { headers: { "user-agent": "RoonToasted-relay/1" } });
      body = await res.text();
    } catch (e) {
      count("failed");
      lastFailure = { at: now(), what: `Last.fm couldn't be reached: ${e?.message || e}` };
      return refuse(502, 11, "Last.fm couldn't be reached");
    }
    let said = null;
    try {
      said = JSON.parse(body);
    } catch {
      count("failed");
      lastFailure = { at: now(), what: `Last.fm's answer wasn't JSON (status ${res.status})` };
      return refuse(502, 8, "Last.fm's answer couldn't be read");
    }
    if (said && said.error != null) {
      // (6: it doesn't know the artist, album or user. That's an answer, not a failure.)
      if (said.error !== 6) {
        count("failed");
        lastFailure = { at: now(), what: `Last.fm error ${said.error}: ${said.message || ""}` };
      }
      // (the key itself: invalid, suspended, or whatever it will say for "needs Pro")
      if (said.error === 10 || said.error === 26 || said.error === 33 || /subscri|\bpro\b/i.test(said.message || "")) count("keyRefused");
    } else {
      remember(cacheKey, rule.keep, res.status, body);
    }
    return { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "x-relay": "lastfm" }, body };
  }

  /// The numbers for the status page.
  function status() {
    const t = now();
    const d = dayOf(t);
    const days = Object.keys(counts.days).sort().reverse();
    const sum = (n, what) => days.slice(0, n).reduce((s, k) => s + (counts.days[k][what] || 0), 0);
    return {
      service: "toasted-lastfm-relay",
      // (the last four characters only: enough to see a key change, useless to anyone else)
      keyEnding: key ? key.slice(-4) : null,
      runningSince: new Date(started).toISOString(),
      requests: { lastMinute: lastMinutes(1), lastHour: lastMinutes(60), today: counts.days[d]?.requests || 0, last7Days: sum(7, "requests"), last30Days: sum(30, "requests") },
      users: { today: counts.days[d]?.users || 0, thisWeek: counts.weeks[weekOf(t)]?.users || 0 },
      today: counts.days[d] || blankDay(),
      days: days.slice(0, 60).map((k) => ({ day: k, ...counts.days[k] })),
      weeks: Object.keys(counts.weeks).sort().reverse().slice(0, 26).map((k) => ({ week: k, ...counts.weeks[k] })),
      cacheEntries: cache.size,
      lastFailure: lastFailure && { at: new Date(lastFailure.at).toISOString(), what: lastFailure.what },
    };
  }

  /// The counts to keep (a plain object), or null when nothing changed since the last call.
  function countsToKeep() {
    if (!dirty) return null;
    dirty = false;
    const days = Object.keys(counts.days).sort();
    for (const k of days.slice(0, Math.max(0, days.length - opt.keepDays))) delete counts.days[k];
    const weeks = Object.keys(counts.weeks).sort();
    for (const k of weeks.slice(0, Math.max(0, weeks.length - 110))) delete counts.weeks[k];
    return counts;
  }

  return { handle, status, countsToKeep };
}
