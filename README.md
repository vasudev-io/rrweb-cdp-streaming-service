# rrweb CDP streaming service

Capture a live browser session as an [rrweb](https://github.com/rrweb-io/rrweb) event stream and serve it to a viewer that supports **live playback** and **scrubbable replay**.

The service drives a headless Chrome over the **Chrome DevTools Protocol (CDP)**, injects rrweb into whatever page it's showing, pulls the event stream out over CDP, and fans it out to browser viewers over a WebSocket.

## Architecture

```
 ┌──────────────┐   CDP    ┌──────────────┐   WebSocket   ┌──────────────┐
 │    Chrome    │◀────────▶│  server.ts   │◀─────────────▶│  live.html   │
 │  (rrweb in   │  events  │  (Node)      │  history +    │  (viewer)    │
 │   the page)  │─────────▶│  buffer[]    │  live stream  │  Replayer    │
 └──────────────┘          └──────────────┘               └──────────────┘
   record() emits          exposeFunction =                live: liveMode Replayer
   DOM mutations,          the bridge OUT;                 scrub: Replayer + seek bar
   mouse, scroll           addScriptTag = the bridge IN    (same event buffer, two views)
```

**One event array, two halves.** The recorder *produces* the array (rrweb pushes an event per DOM change); the viewer *consumes* it (rebuilding the DOM). Live vs. offline only changes how the array travels — a WebSocket stream or a JSON file.

## The two bridges (the core of the integration)

- **OUT** — `page.exposeFunction('__rrwebEmit', cb)` creates a real `window.__rrwebEmit` inside the page. rrweb's `emit` callback calls it; the argument tunnels back to Node over CDP (`Runtime.addBinding` underneath).
- **IN** — `page.addScriptTag({ content })` loads the rrweb bundle as a real `<script>`, then `page.evaluate('rrweb.record({...})')` starts it. Re-injected on `framenavigated` so recording survives link clicks.

## Run it

**1. Chrome with a debug port** (visible, so you can click around):
```
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-debug
```
Or headless in Docker: `docker run -d -p 9222:9222 zenika/alpine-chrome --no-sandbox --remote-debugging-address=0.0.0.0 --remote-debugging-port=9222`

**2. Live streaming:**
```
npm run server
```
- start a stream: `http://localhost:8080/start?url=https://news.ycombinator.com`
- watch it live: `http://localhost:8080`  — 🔴 Live jumps to the present and follows real time, ⏸ Scrub drags the timeline

**3. Offline record + replay:**
```
npm run record -- https://news.ycombinator.com   # Ctrl+C saves events.json
npm run view                                      # serves replay at http://localhost:3000 (no cache)
```

All commands run from inside `rrweb-stream/`. Point at any CDP endpoint with `CDP_URL=http://host:port npm run server`.

## Files

| file | role |
|------|------|
| `server.ts` | live service: `/start` endpoint, event buffer, WebSocket fan-out |
| `public/live.html` | live viewer (live + scrub, one buffer) |
| `record.ts` | offline recorder → `events.json` |
| `replay.html` | offline scrubbable replay |
| `view.ts` | no-cache static server for `replay.html` (`npm run view`) |
| `vendor/rrweb.{js,css}` | rrweb v2, vendored (used by both record and replay — same version = compatible events) |
| `connect.ts` | minimal CDP-attach smoke test |
| `verify.ts`, `verify-live.ts` | headless end-to-end tests (assert DOM reconstructs) |

## Design decisions

- **`puppeteer-core` + connect, not launch** — attach to a Chrome we don't own; the interview provides the container.
- **rrweb via `<script>` tag, injected as strings** — the v2 UMD bundle blows the stack via `evaluateOnNewDocument`; and tsx rewrites any *function* passed to `evaluate` with a `__name` helper the browser lacks. A `<script>` tag + string `evaluate` sidesteps both.
- **rrweb v2 on both sides** — v1-recorded events don't reconstruct in a v2 player; matching versions is mandatory.
- **raw `rrweb.Replayer`, not `rrweb-player`** — the off-the-shelf player wouldn't mount; the raw Replayer + a ~20-line seek bar is fewer moving parts and shows the mechanics.
- **vendored, not CDN** — works offline / behind a locked-down network (the CDN was getting blocked).
- **history-before-live** — a viewer sends the whole buffer on connect, so a late joiner rebuilds from t=0 (needs the full snapshot); then the live tail streams. The viewer also bootstraps if it connects before any events exist.

## Known limits & upgrade paths

- **memory** — the buffer grows unbounded; `checkoutEveryNms: 5000` already emits periodic full snapshots, so pruning to the last checkpoint is the fix.
- **single session** — one global session; `Map<sessionId, session>` keyed off `/start` is the upgrade.
- **navigation** — recording re-injects on same-tab navigation; cross-tab / popup capture is not handled.
- **scrub is a frozen snapshot** — scrubbing pauses the live buffer; hit 🔴 Live to catch back up.
