import { Aedes } from 'aedes';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { WebSocketServer, createWebSocketStream } from 'ws';
const ROOT = new URL('..', import.meta.url).pathname;
const aedes = await Aedes.createBroker();
const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png', '.webmanifest':'application/manifest+json' };
const srv = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); res.end(d); });
});
const wss = new WebSocketServer({ server: srv, path: '/mqtt' });
wss.on('connection', ws => aedes.handle(createWebSocketStream(ws)));
srv.listen(8099, () => console.log('up 8099'));
