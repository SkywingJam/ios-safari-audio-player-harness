// Local test server. Serves the harness pages (/h/), the prototype pages read-only (/proto/, with a
// harness adapter script injected into the HTML response; the files on disk are not touched) and the
// synthetic test tone as /media/0 with HTTP Range support. Binds to 127.0.0.1 (Mac runs) or to the
// LAN address for the duration of an iPhone run.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PAGES = path.join(HERE, '..', 'pages');
export const PROTO = path.join(HERE, '..', 'pages', 'prototypes');
const ADAPTERS = { 'index.html': 'aplus', 'd.html': 'd' };
const MORE_TYPES = { '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.map': 'application/json', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css' };

export function startServer({ media, mediaName, mediaType = 'audio/wav', port = 0, host = '127.0.0.1', extRoot = null, onPost = null, onRequest = null, landing = null, extraMedia = {}, apiProxy = null }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    // who fetches what (e.g. AirPlay media remoting: the receiver may fetch the media itself)
    if (onRequest && p !== '/rph-log') { try { onRequest({ at: new Date().toISOString(), from: req.socket.remoteAddress, method: req.method, path: p, range: req.headers.range || null, ua: (req.headers['user-agent'] || '').slice(0, 160) }); } catch (e) {} }
    const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }); res.end(body); };
    // /api/v1 -> the throwaway PCM segment server (lib/backend.mjs), same origin for the page
    if (apiProxy && p.startsWith('/api/v1/')) {
      const target = new URL(req.url, apiProxy.base);
      // delayMs(path): an optional per-request delay (a slow link), e.g. for the PCM segment requests
      const wait = apiProxy.delayMs ? +apiProxy.delayMs(p) || 0 : 0;
      if (wait > 0) { req.pause(); setTimeout(() => forward(target), wait); return; }
      forward(target);
      return;
    }
    function forward(target) {
      const up = http.request(target, { method: req.method, headers: { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'cookie', 'origin', 'referer'].includes(k))), ...(apiProxy.cookie ? { Cookie: apiProxy.cookie } : {}) } }, (r) => {
        if (apiProxy.onResponse) try { apiProxy.onResponse({ path: p, query: target.search, status: r.statusCode, at: Date.now() }); } catch (e) {}
        res.writeHead(r.statusCode, { ...r.headers, 'Access-Control-Allow-Origin': '*' }); r.pipe(res);
      });
      up.on('error', (e) => { if (!res.headersSent) send(502, JSON.stringify({ error: 'backend unreachable', code: 'harness_proxy' }), 'application/json'); else res.destroy(); });
      req.pipe(up); req.resume();
    }
    // page-side logs pushed by the page itself (lock-screen runs, where WebDriver may not get through)
    if (req.method === 'POST' && p === '/rph-log' && onPost) {
      const recvNs = process.hrtime.bigint(); let b = '';
      req.on('data', (d) => { b += d; if (b.length > 4e6) req.destroy(); });
      req.on('end', () => { try { onPost(JSON.parse(b), recvNs); } catch (e) {} send(204, ''); });
      return;
    }
    // Media may be fetched cross-origin by an external page served from elsewhere (--page URL).
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, HEAD' }); return res.end(); }
    // /media/0 is the test tone; extraMedia maps more ids (e.g. a playlist's second track) to files
    const mediaFiles = { 0: media, ...extraMedia };
    if (p === '/media/list.json') return send(200, JSON.stringify(Object.entries(mediaFiles).map(([id, f]) => ({ id: +id, name: id === '0' ? mediaName : path.basename(f), size: fs.statSync(f).size }))), 'application/json');
    const mm = /^\/media\/(\d+)$/.exec(p);
    if (mm && mediaFiles[mm[1]]) {
      const media = mediaFiles[mm[1]];
      const size = fs.statSync(media).size;
      let start = 0, end = size - 1, code = 200;
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        if (m[1] === '') start = Math.max(0, size - Number(m[2])); else { start = Number(m[1]); if (m[2]) end = Math.min(size - 1, Number(m[2])); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
        code = 206;
      }
      const h = { 'Content-Type': mediaType, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges' };
      if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(code, h);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(media, { start, end }).pipe(res);
    }
    let file = null, adapter = null, ext = false;
    if (p.startsWith('/h/')) file = path.join(PAGES, p.slice(3));
    else if (extRoot && p.startsWith('/ext/')) { file = path.join(extRoot, p.slice(5)); ext = true; if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html'); }
    else if (p.startsWith('/proto/')) { file = path.join(PROTO, p.slice(7)); adapter = ADAPTERS[path.basename(file)]; }
    else if (p === '/' && landing) return send(200, landing, 'text/html; charset=utf-8');
    else if (p === '/' || p === '/favicon.ico') return send(404, 'not found');
    else return send(404, 'not found');
    const root = ext ? extRoot : p.startsWith('/h/') ? PAGES : PROTO;
    if (!path.resolve(file).startsWith(path.resolve(root) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(404, 'not found');
    let body = fs.readFileSync(file);
    const extn = path.extname(file);
    const lockMode = /[?&]rphlock=/.test(req.url);
    if (extn === '.html' && (adapter || ext || lockMode)) {
      // prototypes: command channel + adapter; external pages: command channel only (idempotent if
      // the page also loads it itself)
      // lock test: the agent's hooks must be in place before the page's own scripts run (Media Session
      // handlers, ManagedMediaSource), so it is injected synchronously right after the command channel
      const inject = '<script src="/h/rph-common.js"></script>' + (lockMode ? '<script src="/h/rph-lock.js"></script>' : '') + (adapter ? '<script src="/h/adapters/' + adapter + '.js"></script>' : '');
      const html = body.toString('utf8');
      // after <meta charset> if there is one (a script before it can make the parser restart),
      // else right after <head>
      const charset = /<meta[^>]+charset[^>]*>/i;
      body = Buffer.from(charset.test(html) ? html.replace(charset, (m) => m + inject) : /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + inject) : inject + html);
    }
    send(200, body, TYPES[extn] || MORE_TYPES[extn] || 'application/octet-stream');
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ server, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
