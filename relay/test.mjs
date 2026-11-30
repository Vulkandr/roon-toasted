// node --test relay/test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRelay } from "./core.js";

// A stand-in for Last.fm that notes what it was asked.
function lastfm(answer = () => ({ toptags: { tag: [] } })) {
  const asked = [];
  const fetch = async (url) => {
    const u = new URL(url);
    asked.push(u.searchParams);
    const body = answer(u.searchParams);
    return { status: body.error ? 403 : 200, text: async () => JSON.stringify(body) };
  };
  return { fetch, asked };
}
const q = (s) => new URLSearchParams(s);
const clock = (start = Date.UTC(2026, 10, 28, 12)) => {
  let t = start;
  return { now: () => t, sleep: async (ms) => void (t += ms), add: (ms) => (t += ms) };
};

test("passes on a Toasted call with the key, and only the parameters it may carry", async () => {
  const fm = lastfm();
  const c = clock();
  const relay = createRelay({ key: "k".repeat(32), fetch: fm.fetch, ...c });
  const out = await relay.handle({ path: "/lastfm", query: q("method=artist.getTopTags&artist=Grendel&autocorrect=1&api_key=theirs&user=x&format=xml"), ip: "1.1.1.1" });
  assert.equal(out.status, 200);
  const sent = fm.asked[0];
  assert.equal(sent.get("api_key"), "k".repeat(32));
  assert.equal(sent.get("format"), "json");
  assert.equal(sent.get("artist"), "Grendel");
  assert.equal(sent.get("user"), null);
});

test("turns away anything that isn't one of Toasted's calls", async () => {
  const fm = lastfm();
  const relay = createRelay({ key: "k", fetch: fm.fetch, ...clock() });
  for (const m of ["track.scrobble", "user.getinfo", "auth.getsession", ""]) {
    const out = await relay.handle({ path: "/lastfm", query: q(`method=${m}`), ip: "1.1.1.1" });
    assert.equal(out.status, 400);
    assert.equal(JSON.parse(out.body).error, 3);
  }
  assert.equal(fm.asked.length, 0);
  assert.equal(relay.status().today.turnedAway, 4);
});

test("answers the same question from the cache, but never a user's history", async () => {
  const fm = lastfm();
  const relay = createRelay({ key: "k", fetch: fm.fetch, ...clock() });
  await relay.handle({ path: "/lastfm", query: q("method=artist.getsimilar&artist=Grendel&limit=50"), ip: "1.1.1.1" });
  const again = await relay.handle({ path: "/lastfm", query: q("method=artist.getsimilar&artist=grendel&limit=50"), ip: "2.2.2.2" });
  assert.equal(again.headers["x-relay"], "cache");
  assert.equal(fm.asked.length, 1);
  await relay.handle({ path: "/lastfm", query: q("method=user.getrecenttracks&user=a&page=1"), ip: "1.1.1.1" });
  await relay.handle({ path: "/lastfm", query: q("method=user.getrecenttracks&user=a&page=1"), ip: "1.1.1.1" });
  assert.equal(fm.asked.length, 3);
  assert.equal(relay.status().today.cached, 1);
});

test("an error from Last.fm is passed on as it is and not kept in the cache", async () => {
  const fm = lastfm(() => ({ error: 10, message: "Invalid API key - You must be granted a valid key by last.fm" }));
  const relay = createRelay({ key: "k", fetch: fm.fetch, ...clock() });
  const out = await relay.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=A"), ip: "1.1.1.1" });
  assert.equal(JSON.parse(out.body).error, 10);
  await relay.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=A"), ip: "1.1.1.1" });
  assert.equal(fm.asked.length, 2);
  const s = relay.status();
  assert.equal(s.today.keyRefused, 2);
  assert.match(s.lastFailure.what, /error 10/);
});

test("holds back an address that asks too much, and says so in Last.fm's words", async () => {
  const fm = lastfm();
  const c = clock();
  const relay = createRelay({ key: "k", fetch: fm.fetch, options: { perMinute: 3, spacingMs: 0 }, ...c });
  const ask = (ip, i) => relay.handle({ path: "/lastfm", query: q(`method=artist.gettoptags&artist=A${i}`), ip });
  for (let i = 0; i < 3; i++) assert.equal((await ask("1.1.1.1", i)).status, 200);
  const held = await ask("1.1.1.1", 9);
  assert.equal(held.status, 429);
  assert.equal(JSON.parse(held.body).error, 29);
  assert.equal((await ask("2.2.2.2", 9)).status, 200);
  c.add(61_000);
  assert.equal((await ask("1.1.1.1", 10)).status, 200);
});

test("without a key it says the service is offline and asks Last.fm nothing", async () => {
  const fm = lastfm();
  const relay = createRelay({ key: "", fetch: fm.fetch, ...clock() });
  const out = await relay.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=A"), ip: "1.1.1.1" });
  assert.equal(out.status, 503);
  assert.equal(JSON.parse(out.body).error, 11);
  assert.equal(fm.asked.length, 0);
});

test("counts requests and different addresses, shows only the key's ending, and keeps no address", async () => {
  const fm = lastfm();
  const c = clock();
  const relay = createRelay({ key: "abcdefgh1234", fetch: fm.fetch, options: { spacingMs: 0 }, ...c });
  for (const ip of ["1.1.1.1", "1.1.1.1", "2.2.2.2", "3.3.3.3"]) await relay.handle({ path: "/lastfm", query: q(`method=artist.gettoptags&artist=${ip}`), ip });
  const s = relay.status();
  assert.equal(s.requests.today, 4);
  assert.equal(s.requests.lastMinute, 4);
  assert.equal(s.users.today, 3);
  assert.equal(s.users.thisWeek, 3);
  assert.equal(s.keyEnding, "1234");
  const kept = JSON.stringify(relay.countsToKeep());
  assert.ok(!kept.includes("1.1.1.1") && !kept.includes("abcdefgh"));
  assert.equal(relay.countsToKeep(), null);
  // the next day starts its own count, and the old day's stays
  c.add(24 * 60 * 60 * 1000);
  await relay.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=z"), ip: "1.1.1.1" });
  const next = relay.status();
  assert.equal(next.requests.today, 1);
  assert.equal(next.users.today, 1);
  assert.equal(next.requests.last7Days, 5);
});

test("picks up the counts kept from before a restart", async () => {
  const fm = lastfm();
  const c = clock();
  const first = createRelay({ key: "k", fetch: fm.fetch, ...c });
  await first.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=A"), ip: "1.1.1.1" });
  const saved = JSON.parse(JSON.stringify(first.countsToKeep()));
  const second = createRelay({ key: "k", saved, fetch: fm.fetch, ...c });
  await second.handle({ path: "/lastfm", query: q("method=artist.gettoptags&artist=B"), ip: "1.1.1.1" });
  assert.equal(second.status().requests.today, 2);
  assert.equal(second.status().users.today, 1);
});

test("when Last.fm is too far behind, a request is turned away instead of piling up", async () => {
  const fm = lastfm();
  const c = clock();
  // (a clock that doesn't move while waiting: every call queues behind the last)
  const relay = createRelay({ key: "k", fetch: fm.fetch, options: { spacingMs: 1000, maxWaitMs: 2500 }, now: c.now, sleep: async () => {} });
  const outs = [];
  for (let i = 0; i < 6; i++) outs.push(await relay.handle({ path: "/lastfm", query: q(`method=artist.gettoptags&artist=A${i}`), ip: "1.1.1.1" }));
  assert.deepEqual(outs.map((o) => o.status), [200, 200, 200, 503, 503, 503]);
});
