// Local dev server for the engine test page: serves this package at /, media files at /media/<i> (HTTP
// Range supported) and the PCM segment API over the same files (tools/pcm-local.mjs, 48 kHz WAV only).
// Loopback only by default.
//   node tools/serve.mjs --media a.wav[,b.wav,...] [--port 8093] [--host 127.0.0.1]
//                        [--pcm-delay-ms N] [--pcm-preparing N] [--pcm-fail-at-frame F]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePcmHandler } from './pcm-local.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const mediaArg = arg('media'), port = +arg('port', 8093), host = arg('host', '127.0.0.1');
if (!mediaArg) { console.error('usage: node tools/serve.mjs --media FILE[,FILE...]'); process.exit(2); }
const media = mediaArg.split(',');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac' };
const pcm = makePcmHandler(media, { delayMs: +arg('pcm-delay-ms', 0), preparing: +arg('pcm-preparing', 0), failAtFrame: +arg('pcm-fail-at-frame', -1) });

http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (pcm(req, res)) return;
  const mm = /^\/media\/(\d+)$/.exec(p);
  if (mm && media[+mm[1]]) {
    const file = media[+mm[1]], size = fs.statSync(file).size;
    let start = 0, end = size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) { if (m[1] === '') start = Math.max(0, size - Number(m[2])); else { start = Number(m[1]); if (m[2]) end = Math.min(size - 1, Number(m[2])); } code = 206; }
    const h = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store' };
    if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(code, h);
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  const file = path.resolve(ROOT, '.' + (p === '/' ? '/demo/index.html' : p));
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(port, host, () => console.log(`http://${host}:${port}/demo/index.html`));
