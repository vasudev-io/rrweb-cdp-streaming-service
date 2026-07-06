// view.ts — dead-simple static server for the OFFLINE replay.
// no cleanUrls, no caching (so re-recording + refresh always shows the latest).
import { readFile } from 'fs/promises';
import { createServer } from 'http';

const routes: Record<string, [string, string]> = {
  '/': ['replay.html', 'text/html'],
  '/replay.html': ['replay.html', 'text/html'],
  '/events.json': ['events.json', 'application/json'],
  '/vendor/rrweb.js': ['vendor/rrweb.js', 'text/javascript'],
  '/vendor/rrweb.css': ['vendor/rrweb.css', 'text/css'],
};

const server = createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const entry = routes[path];
  if (!entry) { res.statusCode = 404; res.end('not found'); return; }
  try {
    const body = await readFile(new URL('./' + entry[0], import.meta.url));  // read fresh every request
    res.setHeader('content-type', entry[1]);
    res.setHeader('cache-control', 'no-store');                             // never cache
    res.end(body);
  } catch (e: any) {
    res.statusCode = 500;
    res.end('error: ' + e.message + (path === '/events.json' ? ' — record something first (npm run record)' : ''));
  }
});

server.listen(3000, () => console.log('replay viewer: http://localhost:3000'));
