import puppeteer from 'puppeteer-core';
import { readFile } from 'fs/promises';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';

const liveHtml = await readFile(new URL('./public/live.html', import.meta.url), 'utf8');
const rrwebJs = await readFile(new URL('./vendor/rrweb.js', import.meta.url), 'utf8');
const rrwebCss = await readFile(new URL('./vendor/rrweb.css', import.meta.url), 'utf8');
const allEvents = JSON.parse(await readFile(new URL('./events.json', import.meta.url), 'utf8'));

const server = createServer((req, res) => {
  if (req.url?.startsWith('/vendor/rrweb.js')) { res.setHeader('content-type', 'text/javascript'); res.end(rrwebJs); }
  else if (req.url?.startsWith('/vendor/rrweb.css')) { res.setHeader('content-type', 'text/css'); res.end(rrwebCss); }
  else { res.setHeader('content-type', 'text/html'); res.end(liveHtml); }
});
const wss = new WebSocketServer({ server });
const spanMs = allEvents[allEvents.length - 1].timestamp - allEvents[0].timestamp;
wss.on('connection', (ws) => {
  // late joiner: full multi-second history at once. must JUMP to present immediately,
  // not replay from t=0 at 1x speed.
  ws.send(JSON.stringify({ kind: 'history', events: allEvents }));
});
await new Promise<void>((r) => server.listen(8091, r));

const browser = await puppeteer.connect({ browserURL: 'http://localhost:9223' });
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

await page.goto('http://host.docker.internal:8091/', { waitUntil: 'load' });

const measure = `(function(){ var f=document.querySelector('#stage iframe');
  return (f && f.contentDocument && f.contentDocument.body) ? f.contentDocument.body.innerHTML.length : 0; })()`;

await new Promise((r) => setTimeout(r, 600));
const early = await page.evaluate(measure);          // must already be the full DOM (jumped to now)
await new Promise((r) => setTimeout(r, 2000));
const afterStream = await page.evaluate(measure);
const status = await page.$eval('#status', (el) => el.textContent);
await page.screenshot({ path: 'live-proof.png' });
console.log('session span:', spanMs, 'ms — a non-realtime viewer would still be near-empty at 600ms');

await page.$eval('#scrubBtn', (el: any) => el.click());
await new Promise((r) => setTimeout(r, 500));
const scrub = await page.evaluate(measure);
const seekVisible = await page.$eval('#seek', (el: any) => el.style.display !== 'none');

console.log('errors:', errors.length ? errors : 'none');
console.log('status:', status);
console.log('live htmlLen early (right after connect):', early);
console.log('live htmlLen after stream:', afterStream);
console.log('scrub htmlLen:', scrub, '| seek visible:', seekVisible);
const realtime = early > 10000;   // present state shown within 600ms, not crawling from t=0
const ok = !errors.length && realtime && afterStream > 0 && scrub > 0 && seekVisible;
console.log('realtime (present shown by 600ms):', realtime);
console.log(ok ? '✅ LIVE jumps to present + SCRUB WORK' : '❌ still broken');

await page.close();
await browser.disconnect();
server.close();
process.exit(0);
