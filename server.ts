// ============================================================================
// server.ts — LIVE rrweb streaming service
// ----------------------------------------------------------------------------
// Same capture as record.ts, but instead of writing a file it broadcasts every
// event to connected viewers over a WebSocket, so you can watch a session in
// real time. Endpoints:
//   GET /start?url=...  → drive Chrome to that url, inject rrweb, record it
//   GET /               → serve the live viewer (public/live.html)
//   WebSocket           → on connect, send the whole buffer (history), then the live tail
//
// The key idea: ONE event array. The recorder appends to it; the viewer rebuilds
// the DOM from it. "Live" just changes how the array travels (a socket, not a file).
// ============================================================================

import puppeteer from 'puppeteer-core';                 // drive Chrome over CDP — https://pptr.dev/api/puppeteer.puppeteernode
import { readFile } from 'fs/promises';                 // async file read — https://nodejs.org/api/fs.html#filehandlereadfileoptions
import { createServer } from 'http';                    // built-in HTTP server — https://nodejs.org/api/http.html#httpcreateserveroptions-requestlistener
import { WebSocketServer } from 'ws';                   // WebSocket server — https://github.com/websockets/ws#server-example

// Load assets once at boot (kept in memory and served on every request).
// Note: because these are read once, you must RESTART the server after editing live.html.
const rrwebSource = await readFile(new URL('./vendor/rrweb.js', import.meta.url), 'utf8');
const rrwebCss = await readFile(new URL('./vendor/rrweb.css', import.meta.url), 'utf8');
const liveHtml = await readFile(new URL('./public/live.html', import.meta.url), 'utf8');

// CDP endpoint to record against — override with CDP_URL for the interview's browser.
//   docs: https://pptr.dev/api/puppeteer.puppeteer.connect
const CDP_URL = process.env.CDP_URL ?? 'http://localhost:9222';

// ── session state ───────────────────────────────────────────────────────────
// Single global session. `events` is the buffer; `clients` is the set of connected
// viewers. (Upgrade path for concurrency: Map<sessionId, { events, clients }>.)
//   Set docs: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Set
let events: any[] = [];
const clients = new Set<import('ws').WebSocket>();

// Send a message to every open viewer. Serialize ONCE (not per client) for efficiency.
//   readyState/OPEN docs: https://github.com/websockets/ws/blob/master/doc/ws.md#ready-states
function broadcast(msg: object) {
  const data = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
}

// ── start a stream: record a URL and fan its events out live ─────────────────
async function startStream(url: string) {
  const browser = await puppeteer.connect({ browserURL: CDP_URL });   // attach — https://pptr.dev/api/puppeteer.puppeteer.connect
  const page = await browser.newPage();                               // new tab — https://pptr.dev/api/puppeteer.browser.newpage
  events = [];                                                        // new session → fresh buffer
  broadcast({ kind: 'reset' });                                       // tell existing viewers to clear

  // BRIDGE OUT: window.__rrwebEmit(e) in the page → this callback. Each event does
  // TWO things: grows the buffer (so late joiners get history) AND fans out live.
  //   docs: https://pptr.dev/api/puppeteer.page.exposefunction
  await page.exposeFunction('__rrwebEmit', (event: any) => {
    events.push(event);
    broadcast({ kind: 'live', event });
  });

  // BRIDGE IN: identical to record.ts — load rrweb as a <script>, record once per doc.
  // (String not function → avoids the tsx __name trap; <script> not evaluateOnNewDocument
  //  → avoids the v2 UMD stack overflow. See record.ts for the full why.)
  //   record API: https://github.com/rrweb-io/rrweb/blob/master/guide.md#record
  async function startRecording() {
    await page.addScriptTag({ content: rrwebSource });                // https://pptr.dev/api/puppeteer.page.addscripttag
    await page.evaluate(                                              // https://pptr.dev/api/puppeteer.page.evaluate
      `if (!window.__rrwebRecording) { window.__rrwebRecording = true;
         rrweb.record({ emit: function (e) { window.__rrwebEmit(e); }, checkoutEveryNms: 5000 }); }`,
    );
  }
  // Re-inject on navigation so recording survives link clicks.
  //   docs: https://pptr.dev/api/puppeteer.pageevent (frameNavigated)
  page.on('framenavigated', async (f) => {
    if (f === page.mainFrame() && f.url() !== 'about:blank') {
      try { await startRecording(); } catch { /* mid-nav */ }
    }
  });
  await page.goto(url, { waitUntil: 'load' });                       // https://pptr.dev/api/puppeteer.page.goto
  await startRecording();
}

// ── HTTP server: viewer + /start + vendored assets ──────────────────────────
// One server for everything; the WebSocket attaches to it below so both share port 8080.
//   URL parsing: https://nodejs.org/api/url.html#new-urlinput-base
const server = createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://localhost');
  if (u.pathname === '/start') {
    // The "make a request to start a stream" requirement. Fire-and-forget so the
    // HTTP response returns immediately while Chrome spins up in the background.
    const url = u.searchParams.get('url') ?? 'https://example.com';
    startStream(url).catch((e) => console.error('startStream failed:', e));
    res.end(`streaming ${url} — open / to watch`);
  } else if (u.pathname === '/vendor/rrweb.js') {
    res.setHeader('content-type', 'text/javascript'); res.end(rrwebSource);
  } else if (u.pathname === '/vendor/rrweb.css') {
    res.setHeader('content-type', 'text/css'); res.end(rrwebCss);
  } else {
    res.setHeader('content-type', 'text/html'); res.end(liveHtml);   // everything else → the viewer
  }
});

// ── WebSocket: catch newcomers up, then stream live ─────────────────────────
// Attaching to the http `server` means viewer + socket share one port; the client
// connects to ws://<same host>. On connect we send the ENTIRE buffer as history —
// this is the late-joiner fix: a viewer joining mid-session needs the full snapshot
// (event type 2) to rebuild the DOM, so we replay from t=0, then tail live events.
//   docs: https://github.com/websockets/ws#external-https-server
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ kind: 'history', events }));
  ws.on('close', () => clients.delete(ws));
});

server.listen(8080, () =>
  console.log('viewer: http://localhost:8080\nstart : http://localhost:8080/start?url=https://news.ycombinator.com'),
);
