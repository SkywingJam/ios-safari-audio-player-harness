// A throwaway PCM segment server for PCM-sourced runs: the reference implementation of the PCM segment API
// (engine/tools/pcm-local.mjs, docs/pcm-segment-api.md) on a loopback port, serving only the given synthetic
// files. The harness test server proxies /api/v1 to it (same origin for the page), so the engine plays
// through the PCM segment API exactly as it would against a real server, without any other bridge.
//
// The reference server reads 48 kHz WAV. Other sources (for example a long AAC test tone) are decoded once
// with ffmpeg ($FFMPEG, default `ffmpeg` on PATH) into 48 kHz float WAV in the run directory first. That
// decode is not the gapless-aware decoder a production server would use; runs that measure encoder priming
// or gapless joins of compressed sources should keep that in mind.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { makePcmHandler, readWavHeader } from '../../engine/tools/pcm-local.mjs';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';

function servable(file) {
  try {
    const h = readWavHeader(file);
    return h.rate === 48000 && [1, 2].includes(h.channels) && ((h.tag === 1 && (h.bits === 16 || h.bits === 24)) || (h.tag === 3 && h.bits === 32));
  } catch (e) { return false; }
}

/**
 * files: [{ path }] absolute paths. Each becomes a file id (its index in the list).
 * prepare: false makes the first info / PCM request of each file answer 503 pcm_preparing (Retry-After: 1),
 * like a file a server has not indexed yet (the start-from-saved-position check).
 * delayMs: extra latency per PCM request.
 * Returns { base, cookie, ids, prepared, data, stop() } once the server listens. `binary` is accepted and
 * ignored (older callers passed a backend binary).
 */
export async function startBackend({ work, files, log = () => {}, prepare = true, delayMs = 0 }) {
  const data = path.join(work, 'pcm-' + Date.now()); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const wavs = files.map((f, i) => {
    if (servable(f.path)) return f.path;
    const out = path.join(data, String(i).padStart(2, '0') + '.wav');
    const t0 = Date.now();
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', f.path, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', out], { stdio: ['ignore', 'ignore', 'pipe'] });
    log(`pcm server: decoded ${path.basename(f.path)} to 48 kHz WAV in ${Date.now() - t0} ms`);
    return out;
  });
  const handler = makePcmHandler(wavs, { preparing: prepare ? 0 : 1, delayMs });
  const server = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found', code: 'not_found' })); } });
  await new Promise((r, j) => { server.once('error', j); server.listen(0, '127.0.0.1', r); });
  // never outlive the harness
  const reap = () => { try { server.close(); server.closeAllConnections(); } catch (e) {} };
  const sigs = installReaper(reap);
  const base = `http://127.0.0.1:${server.address().port}`;
  const ids = wavs.map((_, i) => i);
  const prepared = wavs.map((w, id) => { const h = readWavHeader(w); log(`pcm server file ${id}: ${h.frames} frames`); return { id, totalFrames: h.frames, prepMs: 0 }; });
  return { base, cookie: '', ids, prepared, data, stop: () => { reap(); sigs.remove(); } };
}

/**
 * Reap a child (here: the PCM server) on exit and on signals, without taking over the signal: the handler only
 * stops the server and exits the process itself only when no other handler is listening (a script using the
 * server alone). The runner's own handler (runMac: pause the page, end the WebDriver session, restore the
 * output) must run to the end; an earlier version exited at once and cut the next run's cleanup short:
 * Safari stayed paired and the output on the loopback device. Returns { remove } (called when stopped).
 */
export function installReaper(reap) {
  const codes = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  const hs = {};
  for (const sig of Object.keys(codes)) {
    hs[sig] = () => { reap(); if (process.listenerCount(sig) <= 1) process.exit(128 + codes[sig]); };
    process.on(sig, hs[sig]);
  }
  process.once('exit', reap);
  return { remove: () => { for (const [sig, h] of Object.entries(hs)) process.removeListener(sig, h); process.removeListener('exit', reap); } };
}
