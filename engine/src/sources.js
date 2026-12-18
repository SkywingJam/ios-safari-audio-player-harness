// Audio sources for the engine: where a track's PCM comes from.
//
//   MemorySource  the whole track decoded in memory (decodeAudioData of a media URL; silence)
//   PcmSource     the backend PCM segment API (docs/pcm-segment-api.md, v1): segments
//                 fetched by frame range on demand, kept only around what the engine still needs, so
//                 memory does not grow with the track's length
//
// Common interface (frames at the engine's 48 kHz output rate):
//   frames                 exact total frame count
//   ready(a, n)            all of [a, a+n) ∩ [0, frames) is available now
//   read(a, n)             [L, R] Float32Arrays of n frames from a (zeros outside [0, frames))
//   need(a, hidden)        the engine will read from frame a next: fetch what is missing around it
//   retain(from)           frames before `from` will not be read again (may be dropped)
//   close()
// PcmSource also has: open() (reads info, waits through 503 pcm_preparing), state(), and calls
// onData() whenever new audio arrived, onError(err) on a fatal error (422 / 404 / 401 / 403: stop and
// report, never skip), onChanged() after a 409 (source changed: all segments dropped, info re-read).
// A warm source (src.warm = true: the engine's warmPrevious, README W1–W10) reads its info once and its first segment
// only, counts its info read as a pool request, and ends at its first failure of any kind (onError, no retry, no
// onWait, no 409 re-read). Clearing src.warm makes it an ordinary source from there on.

export class MemorySource {
  constructor(pcm, frames = pcm[0].length) { this.pcm = pcm; this.frames = frames; this.kind = 'memory'; }
  ready() { return true; }
  read(a, n) {
    const out = [new Float32Array(n), new Float32Array(n)];
    const lo = Math.max(0, a), hi = Math.min(this.frames, a + n);
    if (hi > lo) for (let c = 0; c < 2; c++) out[c].set(this.pcm[c].subarray(lo, hi), lo - a);
    return out;
  }
  need() {}
  retain() {}
  close() { this.pcm = null; }
}

/**
 * What one encoder run reads: the current track, and the following tracks appended to it as the run
 * goes on (extend), back to back with no gap. The filter and the encoder therefore run straight across
 * a track boundary — no reset, no encoder flush, no padding to the AAC frame grid — so consecutive
 * tracks cut from one continuous recording play as one continuous signal. Frames are run-relative:
 * part k starts at its `off`. The parts' sources belong to their tracks (not closed here).
 */
export class SpanSource {
  constructor(src, frames, index) { this.kind = 'span'; this.parts = [{ src, off: 0, frames, index }]; this.frames = frames; }
  extend(src, frames, index) { const off = this.frames; this.parts.push({ src, off, frames, index }); this.frames += frames; return off; }
  get lastIndex() { return this.parts[this.parts.length - 1].index; }
  each(a, n, fn) { for (const p of this.parts) { const lo = Math.max(a, p.off), hi = Math.min(a + n, p.off + p.frames); if (hi > lo) fn(p, lo, hi); } }
  ready(a, n) { let ok = true; this.each(a, n, (p, lo, hi) => { if (ok && !p.src.ready(lo - p.off, hi - lo)) ok = false; }); return ok; }
  read(a, n) {
    const L = new Float32Array(n), R = new Float32Array(n);
    this.each(a, n, (p, lo, hi) => { const [l, r] = p.src.read(lo - p.off, hi - lo); L.set(l, lo - a); R.set(r, lo - a); });
    return [L, R];
  }
  /** The part holding frame a (the last one past the end) is asked for it; a following part already
      fetched its start when it was prefetched. */
  need(a, hidden) {
    const ps = this.parts;
    for (let i = 0; i < ps.length; i++) if (a < ps[i].off + ps[i].frames || i === ps.length - 1) { ps[i].src.need(Math.max(0, a - ps[i].off), hidden); return; }
  }
  retain() {}
  close() {}
}

/** Error with the backend's stable code (pcm_unsupported, file_unavailable, ...) and HTTP status. */
export class PcmError extends Error {
  constructor(status, code, message) { super(message || code); this.name = 'PcmError'; this.status = status; this.code = code; }
}

const ST_KEYS = new Map([['pcm-total', 'total'], ['pcm-info', 'info'], ['pcm-decode', 'decode'], ['pcm-publish', 'publish'], ['proxy-total', 'proxy']]);
const ST_DESCS = new Map([
  ['pcm-cache', { key: 'cache', values: new Set(['hit', 'miss', 'partial', 'bypass']) }],
  ['proxy-conn', { key: 'conn', values: new Set(['new', 'reuse']) }],
]);

/** Split a Server-Timing value into metrics, each a list of its `;`-separated parts, by the W3C grammar: `,` and `;`
    inside a quoted-string (with `\` escapes) do not split. */
function stMetrics(h) {
  const out = [];
  let parts = [], cur = '', q = false;
  for (let i = 0; i < h.length; i++) {
    const c = h[i];
    if (q) {
      cur += c;
      if (c === '\\' && i + 1 < h.length) cur += h[++i];
      else if (c === '"') q = false;
    } else if (c === '"') { q = true; cur += c; }
    else if (c === ';') { parts.push(cur); cur = ''; }
    else if (c === ',') { parts.push(cur); out.push(parts); parts = []; cur = ''; }
    else cur += c;
  }
  parts.push(cur); out.push(parts);
  return out;
}

/** A param value: a token, or a quoted-string unquoted (undefined when the quotes are broken). */
function stValue(v) {
  if (v[0] !== '"') return v.includes('"') ? undefined : v;
  if (v.length < 2 || v[v.length - 1] !== '"') return undefined;
  let r = '';
  for (let i = 1; i < v.length - 1; i++) {
    const c = v[i];
    if (c === '\\') { if (i + 1 >= v.length - 1) return undefined; r += v[++i]; }
    else if (c === '"') return undefined;
    else r += c;
  }
  return r;
}

/** Backend and proxy metrics from `Server-Timing` (docs/pcm-segment-api.md), for the trace:
    `{ total, info, decode, publish, proxy }` in ms rounded to 0.1, and `cache` and `conn` for the allowed
    `pcm-cache` and `proxy-conn` descriptions. Parsed by the W3C grammar (quoted-strings, first `dur` / `desc` of a metric and first of each metric name
    win); only plain decimal, finite, non-negative durations. Unknown entries and malformed values are left out;
    undefined when nothing usable is there. Never throws. */
export function serverTiming(res) {
  try {
    const h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('Server-Timing') : null;
    if (typeof h !== 'string' || !h || h.length > 1024) return undefined;
    let st;
    const seen = new Set();
    for (const parts of stMetrics(h)) {
      const name = parts[0].trim().toLowerCase();
      const key = ST_KEYS.get(name), desc = ST_DESCS.get(name);
      if ((!key && !desc) || seen.has(name)) continue;
      seen.add(name);
      const want = key ? 'dur' : 'desc';
      for (let i = 1; i < parts.length; i++) {
        const p = parts[i], eq = p.indexOf('=');
        if (eq < 0) continue;
        if (p.slice(0, eq).trim().toLowerCase() !== want) continue;
        const v = stValue(p.slice(eq + 1).trim());   // the first one wins, usable or not
        if (key) {
          if (v !== undefined && /^(\d+(\.\d*)?|\.\d+)$/.test(v)) {
            const d = Math.round(Number(v) * 10) / 10;
            if (Number.isFinite(d)) (st || (st = {}))[key] = d;
          }
        } else if (desc.values.has(v)) (st || (st = {}))[desc.key] = v;
        break;
      }
    }
    return st;
  } catch (e) { return undefined; }
}

/** Shared limit on segment requests in flight across all sources (the backend decodes two at a time).
    The current track (priority 0) may take every slot; others (the next track) at most max - 1, so
    one slot always stays free for the track that is playing. */
export class PcmPool {
  constructor(max = 2) { this.max = max; this.sources = new Set(); this.kicking = false; }
  /** Requests in flight, counted from the sources themselves (a counter could drift). A warm source's info read counts
      too (infoBusy is only ever set on warm sources). */
  get active() { let n = 0; for (const s of this.sources) n += s.flights.length + (s.infoBusy ? 1 : 0); return n; }
  free(priority) { return this.active < (priority === 0 ? this.max : Math.max(1, this.max - 1)); }
  kick() {
    if (this.kicking) return;
    this.kicking = true;
    Promise.resolve().then(() => {
      this.kicking = false;
      for (const s of [...this.sources].sort((a, b) => a.priority - b.priority)) s.pump();
    });
  }
}

const PCM_DEFAULTS = {
  rate: 48000,
  format: 's16le',        // LAN: uncompressed 16-bit; 'f32le' keeps over-full-scale samples
  segSec: 10,             // normal segment length
  firstSegSec: 2,         // segment that the engine is waiting for (after a seek, at start): short
  aheadSec: 20,           // keep this much fetched ahead of the read point (visible)
  hiddenAheadSec: 60,     // ... while the page is hidden (timers and network callbacks come rarely)
  maxInFlight: 2,         // concurrent segment requests (the backend serves 2 at a time)
  retryMaxMs: 8000,       // backoff cap for network failures and 5xx without Retry-After
  retryAfterCapMs: 30000, // longest wait honoured from a Retry-After header
  segTimeoutMs: 20000,    // a segment request that has not finished by then is aborted and retried (the
                          // backend decodes for at most 15 s; a request hung on the network would otherwise
                          // hold a pool slot for good)
  infoTimeoutMs: 30000,   // the same for info
  infoRetryMaxMs: 30000,  // one info read has an answer within this long from its start: a retry whose wait would end
                          // past it is not made, a request in flight is cut at it (pcm_info_timeout, final; a new load
                          // starts a new read)
  credentials: 'same-origin'
};

/**
 * base: the file's PCM URL prefix, e.g. '/api/v1/files/12/pcm' (info at base + '/info').
 */
export class PcmSource {
  constructor(base, opts = {}) {
    this.base = base.replace(/\/$/, '');
    this.o = Object.assign({}, PCM_DEFAULTS, opts);
    this.kind = 'pcm';
    this.frames = 0; this.version = null; this.info = null;
    this.segs = [];          // fetched: { start, n, data: Int16Array | Float32Array (interleaved) }, sorted by start
    this.flights = [];       // in flight: { start, n, ctl }
    this.at = 0;             // read point (frame the engine needs next)
    this.hidden = false;
    this.retryAt = 0;        // no new request before this time (Retry-After / backoff)
    this.failures = 0;
    this.preparing = false;  // waiting on 503 pcm_preparing (info or data)
    this.failed = null;      // fatal PcmError
    this.closed = false;
    this.gen = 0;            // bumped on invalidation (409): older responses are dropped
    this.stats = { requests: 0, bytes: 0, retries: 0, preparing: 0, conflicts: 0, peakBytes: 0 };
    this.onData = opts.onData || (() => {});
    this.onError = opts.onError || (() => {});
    this.onChanged = opts.onChanged || (() => {});
    this.onWait = opts.onWait || (() => {});
    this.priority = 0;
    this.warm = false;       // warm source (see the top of this file)
    this.infoBusy = false;   // a warm source's info read is in flight (counted by the pool)
    this.pool = opts.pool || new PcmPool(this.o.maxInFlight);
    this.pool.sources.add(this);
    this.log = opts.log || (() => {});
    this.fetch = opts.fetch || ((...a) => fetch(...a));
    this.timer = null;
  }

  /** Read info (waiting through 503 with Retry-After). Resolves once frames and version are known. Ends within
      infoRetryMaxMs (a file the backend can never prepare, e.g. without moov, answers 503 for good): every request is
      made when it would have been without the limit, or not at all; a 409 is retried once. */
  async open(signal) {
    /* close() aborts an open in progress (a newer playlist superseded it): requests and waits stop. */
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.openCtl = ctl;
    if (signal && ctl) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', () => ctl.abort(), { once: true }); }
    const sig = ctl ? ctl.signal : signal;
    const deadline = performance.now() + this.o.infoRetryMaxMs;
    let last = null, conflicts = 0;
    /* The caller aborted (switch, destroy, close): that is what ends the read, never a timeout or an HTTP error. Checked
       before every decision (wait, give up, final error). */
    const callerAborted = () => this.closed || !!(sig && sig.aborted);
    const checkAbort = () => { if (callerAborted()) throw new DOMException(this.closed ? 'source closed' : 'aborted', 'AbortError'); };
    const giveUp = () => {
      checkAbort();
      const l = last || { status: 0, code: 'timeout' };
      this.log('pcm.info.giveup', { code: l.code, status: l.status, ms: this.o.infoRetryMaxMs });
      return new PcmError(l.status, 'pcm_info_timeout', 'info not available within ' + this.o.infoRetryMaxMs + ' ms: ' + l.code);
    };
    /* The next attempt after the usual wait, or none when that wait would end past the deadline (never shortened: the
       requests that are made are made when they always were). */
    const retryAfterWait = async (ms) => {
      checkAbort();
      if (performance.now() + ms >= deadline) throw giveUp();
      if (ms > 0) await this.sleep(ms, sig);
    };
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new DOMException('source closed', 'AbortError');
      let r;
      /* A request in flight does not run past the deadline either. */
      const left = deadline - performance.now(), cut = left < this.o.infoTimeoutMs;
      if (left <= 0) throw giveUp();
      const warm = this.warm;
      if (warm) this.infoBusy = true;
      try {
        /* The time limit covers the body too (headers sent, body hanging). */
        const t0 = performance.now();
        r = await this.timedFetch(this.base + '/info?rate=' + this.o.rate, cut ? Math.ceil(left) : this.o.infoTimeoutMs, sig,
          async (res) => {
            const hdrMs = Math.round(performance.now() - t0);
            const out = res.ok ? { res, info: await res.json() } : { res, err: await this.errorOf(res, sig) };
            out.hdrMs = hdrMs; out.ms = Math.round(performance.now() - t0);
            return out;
          });
      } catch (e) {
        if (this.closed) throw new DOMException('source closed', 'AbortError');
        if (e.name === 'AbortError' && !e.timedOut) throw e;   // aborted by the caller (switch, destroy, close)
        checkAbort();   // aborted, but the request failed late with a plain error: no waiting state for a dropped target
        if (warm) throw new PcmError(0, e.timedOut ? 'timeout' : 'network', 'warm info: ' + (e.timedOut ? 'timeout' : e.message));
        last = { status: 0, code: e.timedOut ? 'timeout' : 'network' };
        if (cut && e.timedOut) throw giveUp();                 // cut at the deadline
        this.log('pcm.wait', { code: 'network', op: 'info' });
        this.onWait('network');
        await retryAfterWait(this.backoff(attempt));
        continue;
      }
      finally { if (warm && this.infoBusy) { this.infoBusy = false; this.pool.kick(); } }
      checkAbort();
      const res = r.res;
      if (warm && !res.ok) throw r.err;   // a warm read is made once: any answer but 200 ends it
      if (res.ok) {
        const info = r.info;
        if (!info || !Number.isSafeInteger(info.total_frames) || info.rate !== this.o.rate || info.channels !== 2) throw new PcmError(200, 'pcm_bad_info', 'unexpected info: ' + JSON.stringify(info).slice(0, 200));
        this.info = info; this.frames = info.total_frames; this.version = info.version;
        this.preparing = false;
        this.log('pcm.info', { frames: this.frames, version: String(this.version).slice(0, 12), eq: info.sample_equivalence, ms: r.ms, hdrMs: r.hdrMs, st: serverTiming(res) });
        return info;
      }
      const err = r.err;
      if (res.status === 503) {
        if (err.code === 'pcm_preparing') { this.preparing = true; this.stats.preparing++; }
        this.log('pcm.wait', { code: err.code, op: 'info' });
        this.onWait(err.code);
        last = err;
        await retryAfterWait(this.retryAfter(res, attempt));
        continue;
      }
      /* 409 on info: once more at once (the file changed between requests); a second one is final. */
      if (res.status === 409 && conflicts++ === 0) {
        this.log('pcm.wait', { code: err.code, op: 'info', status: 409 });
        last = err;
        await retryAfterWait(0);
        continue;
      }
      /* Other server-side failures (502/504 from a proxy whose backend is unreachable, 500): transient,
         retry with backoff like a network failure. 4xx are final. */
      if (res.status >= 500 && res.status !== 501) {
        this.log('pcm.wait', { code: err.code, op: 'info', status: res.status });
        this.onWait('network');
        last = err;
        await retryAfterWait(this.backoff(attempt));
        continue;
      }
      throw err;
    }
  }

  state() {
    return { preparing: this.preparing, waiting: this.retryAt > performance.now(), failed: this.failed ? this.failed.code : null,
      segments: this.segs.length, bytes: this.bytes(), inFlight: this.flights.length };
  }

  bytes() { let b = 0; for (const s of this.segs) b += s.data.byteLength; return b; }

  /** Index of the segment containing frame f, or -1. */
  segAt(f) {
    const s = this.segs;
    let lo = 0, hi = s.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (s[m].start + s[m].n <= f) lo = m + 1; else if (s[m].start > f) hi = m - 1; else return m; }
    return -1;
  }

  ready(a, n) {
    let f = Math.max(0, a);
    const end = Math.min(this.frames, a + n);
    while (f < end) { const i = this.segAt(f); if (i < 0) return false; f = this.segs[i].start + this.segs[i].n; }
    return true;
  }

  read(a, n) {
    const L = new Float32Array(n), R = new Float32Array(n);
    let f = Math.max(0, a);
    const end = Math.min(this.frames, a + n);
    while (f < end) {
      const i = this.segAt(f);
      if (i < 0) {                               // caller checks ready() first; missing audio stays zero
        const nx = this.segs.find((x) => x.start > f);
        if (!nx) break;
        f = nx.start;
        continue;
      }
      const s = this.segs[i], to = Math.min(end, s.start + s.n), d = s.data;
      const k = d instanceof Int16Array ? 1 / 32768 : 1;
      for (let x = f; x < to; x++) { const j = (x - s.start) * 2, o = x - a; L[o] = d[j] * k; R[o] = d[j + 1] * k; }
      f = to;
    }
    return [L, R];
  }

  /** Drop segments that end before `from` (the engine re-reads from at most the playhead minus a margin). */
  retain(from) {
    while (this.segs.length && this.segs[0].start + this.segs[0].n <= from) this.segs.shift();
    for (const fl of this.flights.slice()) if (fl.start + fl.n <= from && fl.start + fl.n <= this.at) this.abort(fl);
  }

  need(a, hidden = false) {
    if (this.closed || this.failed) return;
    const moved = Math.abs(a - this.at) > this.o.rate;
    this.at = Math.max(0, a); this.hidden = hidden;
    /* A jump (seek, restart): requests far from the new read point are wasted, and with at most two in
       flight they would delay the one the engine waits for. */
    if (moved) for (const fl of this.flights.slice()) if (fl.start + fl.n <= this.at - this.o.rate || fl.start > this.at + this.horizon()) this.abort(fl);
    this.pump();
  }

  horizon() {
    if (this.warm) return Math.round(this.o.firstSegSec * this.o.rate);   // a warm source fetches its first segment only
    return Math.round((this.hidden ? this.o.hiddenAheadSec : this.o.aheadSec) * this.o.rate);
  }

  /** First frame ≥ f that is neither fetched nor in flight, and the end of that gap. */
  gapFrom(f) {
    for (;;) {
      if (f >= this.frames) return null;
      const i = this.segAt(f);
      if (i >= 0) { f = this.segs[i].start + this.segs[i].n; continue; }
      const fl = this.flights.find((x) => x.start <= f && f < x.start + x.n);
      if (fl) { f = fl.start + fl.n; continue; }
      let end = this.frames;
      for (const s of this.segs) if (s.start > f) { end = Math.min(end, s.start); break; }
      for (const x of this.flights) if (x.start > f) end = Math.min(end, x.start);
      return { start: f, end };
    }
  }

  pump() {
    if (this.closed || this.failed || !this.frames || this.reopening) return;
    const now = performance.now();
    if (now < this.retryAt) { this.schedule(this.retryAt - now); return; }
    const limit = this.at + this.horizon();
    while (this.flights.length < this.o.maxInFlight && this.pool.free(this.priority)) {
      const g = this.gapFrom(this.at);
      if (!g || g.start >= limit) return;
      /* The segment the engine is blocked on is short (fast first byte after a seek); the rest are
         longer, and end on the backend's fixed decode blocks when it has them (whole cached blocks). */
      const blocked = g.start <= this.at;
      let n = Math.round((blocked ? this.o.firstSegSec : this.o.segSec) * this.o.rate);
      let end = g.start + n;
      const af = this.info && this.info.anchor_frames;
      if (!blocked && af > 0) { const e2 = Math.ceil(end / af) * af; if (e2 - g.start <= 60 * this.o.rate) end = e2; }
      end = Math.min(end, g.end, this.frames, g.start + 60 * this.o.rate);
      this.request(g.start, end - g.start);
    }
  }

  request(start, n) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const fl = { start, n, ctl, gen: this.gen, slot: true, timedOut: false };
    this.flights.push(fl);
    this.stats.requests++;
    fl.timer = setTimeout(() => { fl.timedOut = true; this.log('pcm.timeout', { at: +(start / this.o.rate).toFixed(3) }); try { if (ctl) ctl.abort(); } catch (e) {} }, this.o.segTimeoutMs);
    const url = this.base + '?start=' + start + '&frames=' + n + '&rate=' + this.o.rate + '&channels=2&format=' + this.o.format + '&version=' + encodeURIComponent(this.version);
    const t0 = performance.now();
    let hdrMs;
    this.fetch(url, { credentials: this.o.credentials, signal: ctl ? ctl.signal : undefined })
      .then(async (res) => {
        hdrMs = Math.round(performance.now() - t0);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          return { res, buf, ms: Math.round(performance.now() - t0) };   // body read: sampled before any processing
        }
        return { res, err: await this.errorOf(res) };
      })
      .then(({ res, buf, err, ms }) => {
        if (!this.drop(fl)) return;
        if (err) return this.failedRequest(fl, res, err);
        const got = Number(res.headers.get('X-PCM-Frames'));
        const sf = Number(res.headers.get('X-PCM-Start-Frame'));
        const ver = res.headers.get('X-PCM-Version');
        const bps = this.o.format === 'f32le' ? 4 : 2;
        if (sf !== start || !(got > 0) || got > n || buf.byteLength !== got * 2 * bps || (ver && ver !== String(this.version))) {
          return this.failedRequest(fl, res, new PcmError(res.status, 'pcm_bad_response', 'unexpected segment: start ' + sf + ' frames ' + got + ' bytes ' + buf.byteLength));
        }
        const data = bps === 4 ? new Float32Array(buf) : new Int16Array(buf);
        this.insert({ start, n: got, data });
        this.failures = 0; this.preparing = false;
        this.stats.bytes += buf.byteLength;
        this.stats.peakBytes = Math.max(this.stats.peakBytes, this.bytes());
        const concealed = Number(res.headers.get('X-PCM-Concealed-Frames') || 0);
        this.log('pcm.seg', { at: +(start / this.o.rate).toFixed(3), sec: +(got / this.o.rate).toFixed(2), ms, hdrMs, st: serverTiming(res), concealed: concealed || undefined });
        this.onData();
        this.pump();
      }, (e) => {
        if (!this.drop(fl)) return;
        if (e && e.name === 'AbortError' && !fl.timedOut) return;
        if (this.warm) return this.failWarm(new PcmError(0, fl.timedOut ? 'timeout' : 'network', 'warm segment: ' + (fl.timedOut ? 'timeout' : e && e.message)), fl.start);
        /* Network failure: wait and retry (the engine keeps playing what is buffered, then waits). */
        this.stats.retries++;
        const ms = this.backoff(this.failures++);
        this.retryAt = performance.now() + ms;
        this.log('pcm.retry', { at: +(start / this.o.rate).toFixed(3), e: e && e.name, ms });
        this.pump();
      });
  }

  /** Remove a finished flight; false when the response is stale (aborted, invalidated, closed). */
  drop(fl) {
    const i = this.flights.indexOf(fl);
    if (i >= 0) this.flights.splice(i, 1);
    this.release(fl);
    return i >= 0 && fl.gen === this.gen && !this.closed;
  }

  abort(fl) {
    const i = this.flights.indexOf(fl);
    if (i >= 0) this.flights.splice(i, 1);
    this.release(fl);
    try { if (fl.ctl) fl.ctl.abort(); } catch (e) {}
  }

  /** Give the flight's pool slot back (once) and let waiting sources use it. */
  release(fl) {
    clearTimeout(fl.timer);
    if (!fl.slot) return;
    fl.slot = false;
    this.pool.kick();
  }

  /** fetch with a time limit (and the caller's abort signal) that also covers reading the response with
      `consume(res)`; a timeout rejects with timedOut = true. */
  timedFetch(url, ms, signal, consume = (res) => res) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; try { if (ctl) ctl.abort(); } catch (e) {} }, ms);
    const onAbort = () => { try { if (ctl) ctl.abort(); } catch (e) {} };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    return this.fetch(url, { credentials: this.o.credentials, signal: ctl ? ctl.signal : signal })
      .then((res) => (timedOut ? Promise.reject(new DOMException('aborted', 'AbortError')) : consume(res)))
      .catch((e) => { if (timedOut) { const err = new DOMException('request timed out', 'AbortError'); err.timedOut = true; throw err; } throw e; })
      .finally(() => { clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); });
  }

  insert(seg) {
    /* Ranges never overlap (requests are cut at existing segments), but keep it robust. */
    let i = 0;
    while (i < this.segs.length && this.segs[i].start < seg.start) i++;
    this.segs.splice(i, 0, seg);
  }

  failedRequest(fl, res, err) {
    const s = res.status;
    if (this.warm) return this.failWarm(err, fl.start);   // 409 / 416 / 422 / 503 / 5xx alike: no retry, no re-read
    if (s === 503 || (s >= 500 && s !== 501)) {
      if (err.code === 'pcm_preparing') { this.preparing = true; this.stats.preparing++; }
      this.onWait(err.code);
      this.stats.retries++;
      const ms = s === 503 ? this.retryAfter(res, this.failures++) : this.backoff(this.failures++);
      this.retryAt = performance.now() + ms;
      this.log('pcm.wait', { code: err.code, op: 'segment', ms });
      this.pump();
      return;
    }
    if (s === 409 || s === 416) { this.invalidate(err.code); return; }
    /* 422 pcm_unsupported, 404, 401/403, 400: stop and report; never skip over the stretch. */
    this.failed = err;
    for (const f of this.flights.slice()) this.abort(f);
    this.log('pcm.error', { status: s, code: err.code, at: +(fl.start / this.o.rate).toFixed(3) });
    this.onError(err, fl.start);
  }

  /** A warm source's first failure of any kind: stop it and report (the engine drops it; nothing else is affected). */
  failWarm(err, at) {
    this.failed = err;
    for (const f of this.flights.slice()) this.abort(f);
    this.onError(err, at);   // the engine drops it first: a listener of the record below sees no warm left to take
    this.log('pcm.warm.error', { status: err.status, code: err.code, at: +(at / this.o.rate).toFixed(3) });
  }

  /** 409 pcm_source_changed (or 416): the file changed under us. Drop every segment, re-read info,
      then let the engine re-render (onChanged). */
  async invalidate(code) {
    if (this.reopening) return;
    this.reopening = true;
    this.stats.conflicts++;
    this.gen++;
    for (const f of this.flights.slice()) this.abort(f);
    this.segs = [];
    const old = { frames: this.frames, version: this.version };
    this.log('pcm.changed', { code });
    try {
      await this.open();
    } catch (e) {
      this.reopening = false;
      if (e.name === 'AbortError') return;
      this.failed = e instanceof PcmError ? e : new PcmError(0, 'pcm_reopen_failed', e.message);
      this.onError(this.failed, this.at);
      return;
    }
    this.reopening = false;
    this.onChanged(old);
    this.pump();
  }

  /** The PcmError of a failed response (its JSON code). `signal`: the caller's; when it aborted while the body was being
      read, that is an AbortError (a cancelled request is not an HTTP error). A body cut by the request's own time limit
      still gives http_<status>. */
  async errorOf(res, signal) {
    let code = 'http_' + res.status, msg = '';
    try { const j = await res.json(); if (j && j.code) code = j.code; if (j && j.error) msg = j.error; } catch (e) {
      if (this.closed || (signal && signal.aborted)) throw new DOMException('aborted', 'AbortError');
    }
    return new PcmError(res.status, code, msg || code);
  }

  retryAfter(res, attempt) {
    const ra = Number(res.headers.get('Retry-After'));
    return ra > 0 ? Math.min(ra * 1000, this.o.retryAfterCapMs) : this.backoff(attempt);
  }

  backoff(attempt) { return Math.min(this.o.retryMaxMs, Math.min(500, this.o.retryMaxMs / 4) * Math.pow(2, Math.min(attempt, 5))); }

  schedule(ms) {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.pump(); }, Math.max(10, Math.ceil(ms)));
  }

  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
    });
  }

  close() {
    this.closed = true;
    try { if (this.openCtl) this.openCtl.abort(); } catch (e) {}
    this.pool.sources.delete(this);
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const f of this.flights.slice()) this.abort(f);
    this.segs = [];
  }
}
