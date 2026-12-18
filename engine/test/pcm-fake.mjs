// A fake of the backend PCM segment API (docs/pcm-segment-api.md) as a fetch function,
// for Node tests. Sample value of frame i is i / 2^24 on both channels (f32le carries it exactly).
//   files: { id: totalFrames }
//   opts.preparing: number of 503 pcm_preparing answers per file before info/segments succeed
//   opts.delayMs: per-request latency (ms) or a function (url) => ms
//   opts.serverTiming: a Server-Timing header value for 200 answers (info and segments), or a function
//                 (url) => value | null
//   opts.bodyDelayMs: extra time (ms) before a 200 segment's arrayBuffer() resolves (headers first, body later)
//   opts.offsets: { id: frame } — file id's frame i carries (offset + i) / 2^24: files cut from one
//                 continuous ramp (consecutive tracks of one recording)
//   faults (mutable, see .faults): failNext (network errors), status (a code answered once by the next
//   segment request: { status: 409 | 416 | 422 | 503, code })
export function makeFakePcm(files, opts = {}) {
  const SCALE = 2 ** 24;
  const prep = new Map();
  const versions = new Map(Object.keys(files).map((id) => [id, 'v1']));
  const log = [];          // { kind: 'info'|'pcm', id, start, frames, t, status }
  let inFlight = 0, maxInFlight = 0;
  const faults = { failNext: 0, next: null, hang: 0 };   // hang: the next n segment requests never answer
  const headers = (h) => ({ get: (k) => { for (const [kk, v] of Object.entries(h)) if (kk.toLowerCase() === k.toLowerCase()) return String(v); return null; } });
  const json = (status, body, extra = {}) => ({ ok: status >= 200 && status < 300, status, headers: headers(Object.assign({ 'Content-Type': 'application/json' }, extra)), json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });
  async function fetch(url, init = {}) {
    const u = new URL(url, 'http://x');
    const m = /^\/api\/v1\/files\/(\w+)\/pcm(\/info)?$/.exec(u.pathname);
    if (!m) return json(404, { code: 'not_found' });
    const id = m[1], isInfo = !!m[2], q = u.searchParams;
    const isPcm = !isInfo;
    if (isPcm) { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); }
    try {
      const d = typeof opts.delayMs === 'function' ? opts.delayMs(url) : (opts.delayMs || 0);
      if (d) await sleep(d, init.signal); else await Promise.resolve();
      if (init.signal && init.signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (!(id in files)) return json(404, { code: 'file_unavailable' });
      const n0 = prep.get(id) || 0;
      if (n0 < (opts.preparing || 0)) { prep.set(id, n0 + 1); log.push({ kind: isInfo ? 'info' : 'pcm', id, status: 503 }); return json(503, { code: 'pcm_preparing', error: 'preparing' }, { 'Retry-After': '1' }); }
      const total = files[id], version = versions.get(id);
      const st = typeof opts.serverTiming === 'function' ? opts.serverTiming(url) : opts.serverTiming;
      const stH = st == null ? {} : { 'Server-Timing': st };
      if (isInfo) { log.push({ kind: 'info', id, status: 200 }); return json(200, { version, rate: 48000, channels: 2, total_frames: total, sample_equivalence: 'continuous-reference' }, stH); }
      const start = Number(q.get('start')), frames = Number(q.get('frames')), fmt = q.get('format') || 's16le';
      if (isPcm && faults.hang > 0) {
        faults.hang--; log.push({ kind: 'pcm', id, status: 'hang' });
        await new Promise((resolve, reject) => { if (init.signal) init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }); });
      }
      if (faults.failNext > 0) { faults.failNext--; log.push({ kind: 'pcm', id, start, frames, status: 0 }); throw new TypeError('network error (fake)'); }
      if (faults.next) { const f = faults.next; faults.next = null; log.push({ kind: 'pcm', id, start, frames, status: f.status }); return json(f.status, { code: f.code, error: f.code }, f.status === 503 ? { 'Retry-After': '1' } : {}); }
      if (q.get('version') && q.get('version') !== version) { log.push({ kind: 'pcm', id, start, frames, status: 409 }); return json(409, { code: 'pcm_source_changed' }); }
      if (frames > 2880000 || frames <= 0) return json(400, { code: 'invalid_pcm_parameters' });
      if (start >= total) return json(416, { code: 'pcm_range_unsatisfiable' }, { 'X-PCM-Total-Frames': total });
      const n = Math.min(frames, total - start);
      log.push({ kind: 'pcm', id, start, frames: n, status: 200, t: Date.now() });
      const bps = fmt === 'f32le' ? 4 : 2;
      const buf = new ArrayBuffer(n * 2 * bps);
      const o = (opts.offsets && opts.offsets[id]) || 0;
      if (bps === 4) { const f = new Float32Array(buf); for (let i = 0; i < n; i++) f[2 * i] = f[2 * i + 1] = (o + start + i) / SCALE; }
      else { const f = new Int16Array(buf); for (let i = 0; i < n; i++) f[2 * i] = f[2 * i + 1] = ((start + i) % 32768); }
      return { ok: true, status: 200, headers: headers({ 'X-PCM-Start-Frame': start, 'X-PCM-Frames': n, 'X-PCM-Total-Frames': total, 'X-PCM-Version': version, 'X-PCM-Format': fmt, ...stH }), arrayBuffer: async () => { if (opts.bodyDelayMs) await sleep(opts.bodyDelayMs, init.signal); return buf; }, json: async () => ({}) };
    } finally { if (isPcm) inFlight--; }
  }
  return { fetch, log, faults, versions, get maxInFlight() { return maxInFlight; }, get inFlight() { return inFlight; } };
}
