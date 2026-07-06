// ============================================================================
// record.ts — OFFLINE recorder
// ----------------------------------------------------------------------------
// Attaches to a running Chrome over CDP, injects rrweb into the page, pulls the
// event stream out, and writes it to events.json on Ctrl+C. This is the offline
// half; server.ts is the same capture logic but streamed live over a WebSocket.
//
// Mental model: rrweb runs *inside the page* and emits a JSON event per DOM
// change. We just need to (a) get rrweb into a page we don't own and (b) get its
// events back out to Node. Those two "bridges" are the whole trick.
// ============================================================================

// puppeteer-core = drive Chrome over the DevTools Protocol. The "-core" variant
// does NOT download its own Chromium — we attach to an existing browser.
//   docs: https://pptr.dev/api/puppeteer.puppeteernode
import puppeteer from 'puppeteer-core';
// Node's built-in file system. readFileSync to load the rrweb bundle, writeFileSync to save events.
//   docs: https://nodejs.org/api/fs.html#fsreadfilesyncpath-options
import { readFileSync, writeFileSync } from 'fs';

// process.argv = command-line words: [0]=node, [1]=script, [2]=first user arg (the URL).
// `??` (nullish coalescing) = use the left unless it's null/undefined, then the right.
//   docs: https://nodejs.org/api/process.html#processargv
//         https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/Nullish_coalescing
const TARGET_URL = process.argv[2] ?? 'https://example.com';

// Read the rrweb library into a STRING (we inject that string into the page later).
// `new URL('./x', import.meta.url)` resolves relative to THIS file, so it works no
// matter which directory you run the script from.
//   docs: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import.meta
const rrwebSource = readFileSync(new URL('./vendor/rrweb.js', import.meta.url), 'utf8');

// The in-memory buffer. Every event rrweb emits gets pushed here; on exit we serialize it.
const events: any[] = [];

// ── connect to Chrome ───────────────────────────────────────────────────────
// We ATTACH to a Chrome that's already running with a debug port open — we don't
// launch one, because the browser is provided (a container / your visible Chrome).
// `browserURL` lets puppeteer hit /json/version itself and resolve the correct
// WebSocket endpoint (this is what dodges the Docker hostname footgun).
// CDP_URL is an env var so you can point at any endpoint the interview gives you:
//   CDP_URL=http://host:port npx tsx record.ts
//   docs: https://pptr.dev/api/puppeteer.puppeteer.connect
const CDP_URL = process.env.CDP_URL ?? 'http://localhost:9222';
const browser = await puppeteer.connect({ browserURL: CDP_URL });
// A "page" is one tab; this object is your handle to drive it.
//   docs: https://pptr.dev/api/puppeteer.browser.newpage
const page = await browser.newPage();

// Pipe in-page errors to your terminal. Without these, a thrown error inside the
// page (e.g. the injection failing) is invisible — this is how we caught the
// __name / stack-overflow bugs during development.
//   docs: https://pptr.dev/api/puppeteer.pageevent
page.on('pageerror', (e: any) => console.log('PAGEERROR:', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text()); });

// ── BRIDGE OUT (page → Node) ────────────────────────────────────────────────
// exposeFunction creates a REAL function `window.__rrwebEmit` inside the page.
// When the page calls it, the argument is serialized and delivered to this Node
// callback over CDP (Runtime.addBinding + Runtime.bindingCalled under the hood).
// This is THE mechanism that gets events out of a page we don't control.
// Must be set up BEFORE rrweb calls it, i.e. before goto/record.
//   docs: https://pptr.dev/api/puppeteer.page.exposefunction
//         https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-addBinding
await page.exposeFunction('__rrwebEmit', (event: any) => {
  events.push(event);
  console.log(`#${events.length}  type=${event.type}`);   // template literal for a live counter
});

// ── BRIDGE IN (Node → page) ─────────────────────────────────────────────────
// Load rrweb as a real <script> element, then start recording.
//  - WHY addScriptTag (not evaluateOnNewDocument): the rrweb v2 UMD bundle blows
//    the call stack when injected via evaluateOnNewDocument. Loading it as a normal
//    <script> executes it in proper global scope, so `window.rrweb` is defined.
//      docs: https://pptr.dev/api/puppeteer.page.addscripttag
//  - WHY a STRING (not a function) in evaluate: tsx/esbuild rewrites any function
//    you pass with a `__name(...)` helper that doesn't exist in the browser →
//    "ReferenceError: __name is not defined". A string ships verbatim.
//      docs: https://pptr.dev/api/puppeteer.page.evaluate
//  - checkoutEveryNms: rrweb takes a fresh FULL snapshot every 5s. Not strictly
//    needed here, but it's the keyframe that lets you prune old events later.
//      docs (record API): https://github.com/rrweb-io/rrweb/blob/master/guide.md#record
async function startRecording() {
  await page.addScriptTag({ content: rrwebSource });
  // Guard flag: goto fires `framenavigated` (→ startRecording) AND we call this
  // explicitly below. The flag ensures record() runs exactly once per document,
  // so we don't get duplicate event streams.
  await page.evaluate(
    `if (!window.__rrwebRecording) { window.__rrwebRecording = true;
       rrweb.record({ emit: function (e) { window.__rrwebEmit(e); }, checkoutEveryNms: 5000 }); }`,
  );
}

// Re-inject on navigation: if you click a link, the page unloads and rrweb is gone.
// framenavigated fires on the new document → we re-run startRecording so recording
// survives link clicks. We ignore sub-frames (ads/iframes) and the empty initial state.
// try/catch swallows "execution context destroyed" if we catch the frame mid-navigation.
//   docs: https://pptr.dev/api/puppeteer.pageevent (frameNavigated) · https://pptr.dev/api/puppeteer.page.mainframe
page.on('framenavigated', async (f) => {
  if (f === page.mainFrame() && f.url() !== 'about:blank') {
    try { await startRecording(); } catch { /* frame torn down mid-nav */ }
  }
});

// Navigate, start recording for the initial page, and focus the tab so YOUR clicks
// land on the recorded page (not whatever tab was in front).
//   docs: https://pptr.dev/api/puppeteer.page.goto · https://pptr.dev/api/puppeteer.page.bringtofront
await page.goto(TARGET_URL, { waitUntil: 'load' });
await startRecording();
await page.bringToFront();
console.log(`recording ${TARGET_URL} — Ctrl+C to stop & save`);

// SIGINT = the signal Ctrl+C sends. Serialize the buffer to events.json and exit cleanly.
//   docs: https://nodejs.org/api/process.html#signal-events
//         https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify
process.on('SIGINT', () => {
  writeFileSync('events.json', JSON.stringify(events));
  console.log(`\nsaved ${events.length} events -> events.json`);
  process.exit(0);
});
