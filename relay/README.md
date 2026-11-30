# Roon: Toasted's Last.fm relay

Since December 1, 2026 Last.fm answers the questions Toasted asks (scrobble history, tags, similar artists, top tracks, bios) only for an API key on a Last.fm Pro account. Toasted's code is public, so it can't carry a key of its own. Instead it asks this small relay, which holds the key.

## What it does

- Passes on the seven read calls Toasted makes, and refuses everything else.
- Adds the key itself. A key sent by the caller is dropped.
- Keeps answers about artists and albums for a day, so the same question costs Last.fm nothing twice. A user's own history is never kept.
- Limits how much one address may ask, and spaces out its calls to Last.fm.

## What it keeps

Counts only: how many requests, how many came from the cache, how many were held back or failed, and roughly how many installs asked today and this week.

It never keeps what was asked or who asked. To count installs, an address is turned into a scrambled code with a secret that is thrown away every day (and every week). The codes exist in memory only, and only the number of different codes is saved.

## Files

| File | What |
| --- | --- |
| `core.js` | The relay's logic. No Node in it, so it can also run as a Cloudflare Worker. |
| `server.js` | Node around it: the relay on port 8787, a status page on port 8788, counts saved to `DATA_DIR/counts.json`. |
| `test.mjs` | `node --test relay/test.mjs` |
| `Dockerfile`, `compose.example.yml` | The container, and the relay with its Cloudflare tunnel. |

## Running it

By hand, with the key in a file outside the repo (one line: `LASTFM_KEY=...`):

```
node --env-file=path/to/relay.env relay/server.js
```

The status page is for the home network only. It shows the last four characters of the key in use, which is how a key change can be checked without showing the key.

The key never goes into this repo. `*.env` files in this folder are ignored by git.
