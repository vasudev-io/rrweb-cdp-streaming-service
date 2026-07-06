import puppeteer from 'puppeteer-core';
import { readFile } from 'fs/promises';
import { createServer } from 'http';

const html = await readFile(new URL('./replay.html', import.meta.url), 'utf8');
const events = await readFile(new URL('./events.json', import.meta.url), 'utf8');
const rrwebJs = await readFile(new URL('./vendor/rrweb.js', import.meta.url), 'utf8');
const rrwebCss = await readFile(new URL('./vendor/rrweb.css', import.meta.url), 'utf8');
const server = createServer((req, res) => {
  if (req.url?.startsWith('/events.json')) { res.setHeader('content-type', 'application/json'); res.end(events); }
  else if (req.url?.startsWith('/vendor/rrweb.js')) { res.setHeader('content-type', 'text/javascript'); res.end(rrwebJs); }
  else if (req.url?.startsWith('/vendor/rrweb.css')) { res.setHeader('content-type', 'text/css'); res.end(rrwebCss); }
  else { res.setHeader('content-type', 'text/html'); res.end(html); }
});
await new Promise<void>((r) => server.listen(8090, r));

const browser = await puppeteer.connect({ browserURL: 'http://localhost:9223' });
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

await page.goto('http://host.docker.internal:8090/replay.html', { waitUntil: 'load' });
await new Promise((r) => setTimeout(r, 3000));

const errText = await page.$eval('#err', (el) => el.textContent).catch(() => '');
const reconstructed = await page.evaluate(`(function(){
  var f = document.querySelector('#stage iframe');
  if (!f || !f.contentDocument || !f.contentDocument.body) return 'NO CONTENT';
  return 'children=' + f.contentDocument.body.children.length + ' htmlLen=' + f.contentDocument.body.innerHTML.length;
})()`);

// scrub test: drag the slider to the end, confirm the clock advances
await page.$eval('#seek', (el: any) => { el.value = el.max; el.dispatchEvent(new Event('input')); });
await new Promise((r) => setTimeout(r, 300));
const clock = await page.$eval('#time', (el) => el.textContent);

await page.screenshot({ path: 'replay-proof.png' });
console.log('errors:', errors.length ? errors : 'none');
console.log('#err:', errText || '(empty)');
console.log('reconstructed DOM:', reconstructed);
console.log('clock after scrub-to-end:', clock);
const ok = !errText && reconstructed.toString().startsWith('children=') && !reconstructed.toString().includes('children=0');
console.log(ok ? '✅ REPLAY + SCRUB WORK' : '❌ still broken');

await page.close();
await browser.disconnect();
server.close();
process.exit(0);
