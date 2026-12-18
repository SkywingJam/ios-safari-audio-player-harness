// Minimal browser stand-ins for running RouteDPlayer in Node. They model what the engine relies on:
// - FakeEncoder: an AAC-like encoder with `priming` frames of delay. Output frame k covers input frames
//   [k*1024 - priming, (k+1)*1024 - priming) of the run; its payload records the encoder id and the
//   first input sample value of that range, so a test can check which run and which source position
//   each buffered frame really carries.
// - FakeSourceBuffer: parses the engine's fMP4 segments, keeps one entry per 1024-frame AAC frame,
//   overlap-replaces on append and removes frames whose start lies in [start, end) (MSE semantics).
// - FakeAudio: currentTime / paused / play / pause, with 'seeking' fired asynchronously.

export const FRAME = 1024;
let encoderIds = 0;

export class FakeAudioData {
  constructor({ numberOfFrames, data, timestamp }) { this.numberOfFrames = numberOfFrames; this.data = data; this.timestamp = timestamp; }
}

export function makeEncoderClass(priming) {
  return class FakeEncoder {
    constructor({ output, error }) { this.id = ++encoderIds; this.output = output; this.error = error; this.buf = []; this.closed = false; this.encodeQueueSize = 0; this.inFrames = 0; this.outFrames = 0; }
    configure(cfg) { this.cfg = cfg; }
    encode(ad) {
      if (this.closed) throw new Error('encode after close');
      const n = ad.numberOfFrames;
      for (let i = 0; i < n; i++) this.buf.push(ad.data[i]);   // left channel only
      this.inFrames += n;
      this.drain(false);
    }
    drain(final) {
      // Output frame k needs input up to (k+1)*1024 - priming.
      for (;;) {
        const k = this.outFrames, needEnd = (k + 1) * FRAME - priming;
        if (!final && needEnd > this.inFrames) break;
        if (final && k * FRAME - priming >= this.inFrames) break;
        const first = k * FRAME - priming;
        const v = first >= 0 && first < this.buf.length ? this.buf[first] : 0;
        const payload = new Uint8Array(8); const dv = new DataView(payload.buffer);
        dv.setUint32(0, this.id); dv.setFloat32(4, v);
        this.outFrames++;
        const chunk = { byteLength: 8, copyTo: (dst) => dst.set(payload) };
        queueMicrotask(() => { if (!this.closed) this.output(chunk); });
      }
    }
    flush() { this.drain(true); return new Promise((r) => setTimeout(r, 0)); }
    close() { this.closed = true; }
  };
}

function readBoxes(u8, start = 0, end = u8.length) {
  const out = [];
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = start;
  while (p + 8 <= end) {
    const size = dv.getUint32(p), type = String.fromCharCode(...u8.subarray(p + 4, p + 8));
    out.push({ type, start: p, size, body: p + 8 });
    p += size;
  }
  return out;
}
export function parseSegment(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const top = readBoxes(u8);
  if (top[0].type === 'ftyp') return { init: true };
  const moof = top.find((b) => b.type === 'moof'), mdat = top.find((b) => b.type === 'mdat');
  const traf = readBoxes(u8, moof.body, moof.start + moof.size).find((b) => b.type === 'traf');
  const kids = readBoxes(u8, traf.body, traf.start + traf.size);
  const tfdt = kids.find((b) => b.type === 'tfdt'), trun = kids.find((b) => b.type === 'trun'), tfhd = kids.find((b) => b.type === 'tfhd');
  const tfFlags = dv.getUint32(tfhd.body) & 0xffffff;
  if (!(tfFlags & 0x08)) throw new Error('tfhd has no default sample duration');
  const sampleDuration = dv.getUint32(tfhd.body + 8 + ((tfFlags & 0x01) ? 8 : 0) + ((tfFlags & 0x02) ? 4 : 0));
  const base = Number(dv.getBigUint64(tfdt.body + 4));
  const count = dv.getUint32(trun.body + 4), dataOffset = dv.getUint32(trun.body + 8);
  if (moof.start + dataOffset !== mdat.body) throw new Error('trun data_offset does not point at mdat payload');
  const frames = []; let o = moof.start + dataOffset;
  for (let i = 0; i < count; i++) { const sz = dv.getUint32(trun.body + 12 + 4 * i); frames.push(u8.slice(o, o + sz)); o += sz; }
  if (o !== mdat.start + mdat.size) throw new Error('sample sizes do not fill mdat');
  return { init: false, base, frames, sampleDuration };
}

export class FakeSourceBuffer extends EventTarget {
  constructor(sr) { super(); this.sr = sr; this.updating = false; this.frames = new Map(); this.ops = []; }
  get buffered() {
    const keys = [...this.frames.keys()].sort((a, b) => a - b), ranges = [];
    for (const k of keys) { const last = ranges[ranges.length - 1]; if (last && last[1] === k) last[1] = k + FRAME; else ranges.push([k, k + FRAME]); }
    const sr = this.sr;
    return { length: ranges.length, start: (i) => ranges[i][0] / sr, end: (i) => ranges[i][1] / sr };
  }
  finish(apply) { this.pending = setTimeout(() => { this.pending = null; if (apply) apply(); this.updating = false; this.changed(); this.dispatchEvent(new Event('updateend')); }, 0); }
  /** The element re-evaluates its ready state when what is buffered changes. */
  changed() { const el = this.ms && this.ms.el; if (el) el._update(); else if (this.ms) this.ms._evalStreaming(); }
  appendBuffer(data) {
    if (this.updating) throw new Error('append while updating');
    this.updating = true;
    if (this.ms && this.ms.readyState === 'ended') this.ms.readyState = 'open';   // MSE: an append reopens an ended source
    const seg = parseSegment(data);
    /* MSE: media segments need an initialization segment parsed before them (append error otherwise). */
    if (!seg.init && !this.hasInit) { this.updating = false; throw new Error('media segment before an initialization segment'); }
    if (!seg.init && seg.sampleDuration !== FRAME) throw new Error('AAC sample duration ' + seg.sampleDuration);
    this.ops.push({ op: 'append', base: seg.base, n: seg.init ? 0 : seg.frames.length });
    /* The data takes effect when the append completes (abort() discards it), as in WebKit. */
    this.finish(() => {
      if (seg.init) { this.hasInit = true; return; }
      seg.frames.forEach((f, i) => { const dv = new DataView(f.buffer, f.byteOffset); this.frames.set(seg.base + i * FRAME, { enc: dv.getUint32(0), v: dv.getFloat32(4) }); });
      /* MSE: appending past the duration extends it. */
      if (this.ms && FakeMediaSource.clampSeeks) { const end = (seg.base + seg.frames.length * FRAME) / this.sr; if (!(this.ms.duration >= end)) this.ms.duration = end; }
    });
  }
  remove(start, end) {
    if (this.updating) throw new Error('remove while updating');
    /* MSE: a TypeError while the duration is NaN (nothing appended, duration never set) or when start
       lies beyond it. */
    if (this.ms && !(this.ms.duration >= start)) throw new TypeError('Type error');
    if (!(end > start)) throw new TypeError('Type error');
    this.updating = true;
    if (this.ms && this.ms.readyState === 'ended') this.ms.readyState = 'open';   // as does a removal
    this.ops.push({ op: 'remove', start, end });
    /* The removal takes effect when it completes (buffered still shows the audio while updating), as in
       WebKit; abort() cannot cancel it (MSE: InvalidStateError while the range removal runs). */
    this.removing = true;
    setTimeout(() => {
      for (const k of [...this.frames.keys()]) { const t = k / this.sr; if (t >= start && t < end) this.frames.delete(k); }
      this.removing = false; this.updating = false; this.changed(); this.dispatchEvent(new Event('updateend'));
    }, this.removeDelayMs || 0);   // removeDelayMs: a slow removal (a test sets it)
  }
  /* MSE: abort() ends an append in flight at once (its completion never comes) and fires abort and
     updateend; it cannot end a removal. */
  /* ManagedMediaSource: the browser may evict buffered data at any time (memory pressure); it reports it with
     'bufferedchange' on the SourceBuffer. Tests call this to model it. */
  evict(start, end) {
    for (const k of [...this.frames.keys()]) { const t = k / this.sr; if (t >= start && t < end) this.frames.delete(k); }
    this.dispatchEvent(new Event('bufferedchange'));
    this.changed();
  }
  abort() {
    if (this.removing) throw new DOMException('abort during remove', 'InvalidStateError');
    if (!this.updating) return;
    clearTimeout(this.pending); this.pending = null;
    this.updating = false;
    setTimeout(() => { this.dispatchEvent(new Event('abort')); this.dispatchEvent(new Event('updateend')); }, 0);
  }
}

export class FakeMediaSource extends EventTarget {
  constructor() { super(); this.readyState = 'closed'; this.duration = NaN; this.streaming = false; FakeMediaSource.last = this; }
  /* ManagedMediaSource streaming (WebKit): false at first; true once open ('startstreaming': please append);
     false again ('endstreaming': enough for now) once FakeMediaSource.streamHighSec are buffered ahead of the
     element's clock, true again below streamLowSec. FakeMediaSource.staticStreaming = true: never changes
     after open (the old behaviour). */
  _evalStreaming() {
    if (this.readyState === 'closed' || FakeMediaSource.staticStreaming) return;
    const el = this.el, sb = this.sb;
    let ahead = 0;
    if (el && sb) { const b = sb.buffered, t = el.currentTime; for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 1e-6 && t < b.end(i)) ahead = b.end(i) - t; }
    const high = FakeMediaSource.streamHighSec != null ? FakeMediaSource.streamHighSec : 30, low = FakeMediaSource.streamLowSec != null ? FakeMediaSource.streamLowSec : 10;
    if (this.streaming && ahead >= high) { this.streaming = false; setTimeout(() => this.dispatchEvent(new Event('endstreaming')), 0); }
    else if (!this.streaming && ahead < low) { this.streaming = true; setTimeout(() => this.dispatchEvent(new Event('startstreaming')), 0); }
  }
  addSourceBuffer() { this.sb = new FakeSourceBuffer(FakeMediaSource.sr); this.sb.ms = this; return this.sb; }
  endOfStream() { if (this.sb && this.sb.updating) throw new DOMException('endOfStream while updating', 'InvalidStateError'); this.readyState = 'ended'; }
  open() { this.readyState = 'open'; this.dispatchEvent(new Event('sourceopen')); this._evalStreaming(); }
}

export class FakeAudio extends EventTarget {
  constructor() { super(); this.__t = 0; this.paused = true; this.seeking = false; this._rs = null; this._lastRs = 0; this.error = null; this.ended = false; this.muted = false;
    this.playbackRate = 1; this.defaultPlaybackRate = 1; this.preservesPitch = true;   // HTML defaults (the fake clock does not use the rate)
    FakeAudio.last = this; }
  /* The media clock. Tests move it directly (el._t = x, advance()); the ready state follows. */
  get _t() { return this.__t; }
  set _t(v) { this.__t = v; this._update(); }
  get currentTime() { return this.__t; }
  set currentTime(t) {
    /* WebKit (opt-in for tests): a seek beyond the MediaSource duration lands on the duration, and a seek
       that changes nothing fires no events. */
    if (FakeMediaSource.clampSeeks && this._ms && Number.isFinite(this._ms.duration) && t > this._ms.duration) { t = this._ms.duration; if (t === this.__t) return; }
    /* A new seek aborts the one in progress (HTML: only the latest seek completes). */
    clearTimeout(this._seekTimer);
    this.seeking = true; this._t = t; const d = (this.seekDelays && this.seekDelays.length) ? this.seekDelays.shift() : (this.seekDelayMs || 0); this.seekDelayMs = 0; setTimeout(() => this.dispatchEvent(new Event('seeking')), 0); const h = this._seekTimer = setTimeout(() => { if (this.clobberTo != null) { this._t = this.clobberTo; this.clobberTo = null; } this.seeking = false; this._update(); this.dispatchEvent(new Event('seeked')); if (!this.paused && this.readyState >= 3 && this._plays && this._plays.length) { this.dispatchEvent(new Event('playing')); this._settlePlays(); } }, d); if (d > 10000 && h.unref) h.unref(); }
  /* HTML ready state from what is buffered at the clock (a test may force a value: el.readyState = 4;
     FakeAudio.staticReady = true restores the old fixed 4):
       1 HAVE_METADATA      init segment parsed, nothing at the clock
       2 HAVE_CURRENT_DATA  data at the clock, less than 20 ms after it
       3 HAVE_FUTURE_DATA   some data after it
       4 HAVE_ENOUGH_DATA   at least 0.5 s after it */
  get readyState() {
    if (this._rs != null) return this._rs;
    if (FakeAudio.staticReady) return 4;
    const sb = this._ms && this._ms.sb;
    if (!sb || !sb.hasInit) return 0;
    const b = sb.buffered, t = this.__t;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 1e-6 && t < b.end(i)) { const ahead = b.end(i) - t; return ahead >= 0.5 ? 4 : ahead > 0.02 ? 3 : 2; }
    return 1;
  }
  set readyState(v) { this._rs = v; }
  /* Events that follow the ready state (HTML): playing and running out of data -> waiting; data enough to
     go on -> canplay (canplaythrough at 4), and playing again if it was waiting. Not while seeking (the
     seek has its own events). */
  _update() {
    if (this._ms) this._ms._evalStreaming();
    const rs = this.readyState, prev = this._lastRs;
    this._lastRs = rs;
    if (rs === prev || this.seeking) return;
    if (rs < 3 && prev >= 3 && !this.paused) setTimeout(() => this.dispatchEvent(new Event('waiting')), 0);
    if (rs >= 3 && prev < 3) setTimeout(() => {
      this.dispatchEvent(new Event('canplay'));
      if (rs === 4) this.dispatchEvent(new Event('canplaythrough'));
      if (!this.paused) { this.dispatchEvent(new Event('playing')); this._settlePlays(); }
    }, 0);
  }
  /* Pending play() promises (HTML: resolved when playback really starts, rejected with AbortError by a
     pause() before that). */
  _settlePlays(err) {
    const list = this._plays || []; this._plays = [];
    for (const p of list) err ? p.reject(err) : p.resolve();
    if (err && this._late) { const late = [...this._late]; this._late.clear(); for (const p of late) p.reject(err); }   // a pause rejects those too
  }
  /* The start of one play() call: only its own promise settles here (a 'playing' still queued from an earlier call does
     not resolve a later call's promise; HTML takes the pending promises when it queues the task). With a delay
     (playPromiseDelayMs) the promise settles that much after the event (WebKit main: the event is queued at play(), the
     promise resolves after the play admission); a pause before that rejects it. */
  _settleOwn(entry, delay) {
    const i = entry && this._plays ? this._plays.indexOf(entry) : -1;
    if (i < 0) return;   // settled already (rejected by a pause, resolved by another start)
    this._plays.splice(i, 1);
    if (!delay) { entry.resolve(); return; }
    (this._late = this._late || new Set()).add(entry);
    setTimeout(() => { if (this._late.delete(entry)) entry.resolve(); }, delay);
  }
  set srcObject(ms) { this._ms = ms; if (ms) { ms.el = this; setTimeout(() => ms.open(), FakeAudio.openDelayMs || 0); } }   // openDelayMs: a slow sourceopen
  get srcObject() { return this._ms; }
  /* The MediaSource fallback path (no ManagedMediaSource: el.src = URL.createObjectURL(ms)); a test maps its URLs in
     FakeAudio.urlMap. */
  set src(u) { this._src = u; const ms = FakeAudio.urlMap && FakeAudio.urlMap.get(u); if (ms) this.srcObject = ms; }
  get src() { return this._src || ''; }
  play() {
    if (this.rejectNextPlay) { const e = this.rejectNextPlay; this.rejectNextPlay = null; return Promise.reject(e); }
    const was = this.paused;
    this.paused = false;
    /* HTML: the promise settles when playback really starts ('playing'), or is rejected by a pause() first.
       FakeAudio.instantPlay = true restores the old immediately resolved promise. */
    let entry = null;
    const promise = FakeAudio.instantPlay ? Promise.resolve() : new Promise((resolve, reject) => { entry = { resolve, reject }; (this._plays = this._plays || []).push(entry); });
    if (was) this.dispatchEvent(new Event('play'));
    /* 'playing' once there is data to play (and not seeking); otherwise 'waiting' first. One-shot delays: playingDelayMs,
       the start (event and promise) comes that much later (a busy main thread); playPromiseDelayMs, the promise settles
       that much after the event (see _settleOwn). */
    const sd = this.playingDelayMs || 0; this.playingDelayMs = 0;
    const pd = this.playPromiseDelayMs || 0; this.playPromiseDelayMs = 0;
    /* playCommitted (one-shot): the promise is taken for resolution at the call (HTML "notify about playing" takes the
       pending promises when it queues its task; WebKit main once the admission is back): a pause() before the start
       no longer rejects it, it resolves at the start even if the element was paused meanwhile. */
    const committed = !!this.playCommitted && !!entry; this.playCommitted = false;
    if (committed) this._plays.splice(this._plays.indexOf(entry), 1);
    setTimeout(() => {
      if (committed) { if (!this.paused) this.dispatchEvent(new Event('playing')); entry.resolve(); return; }
      if (this.paused) return;
      if (this.readyState >= 3 && !this.seeking) { this.dispatchEvent(new Event('playing')); this._settleOwn(entry, pd); }
      else this.dispatchEvent(new Event('waiting'));
    }, sd);
    return promise;
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    const pd = this.pauseEventDelayMs || 0; this.pauseEventDelayMs = 0;   // one-shot: a late 'pause' event (iPhone + AirPods)
    /* HTML: pause() takes the pending play promises when it is called; its queued task rejects only those (a play() right
       after it, before the task runs, keeps its own promise). */
    const batch = [...(this._plays || []), ...(this._late || [])];
    this._plays = []; if (this._late) this._late.clear();
    setTimeout(() => {
      this.dispatchEvent(new Event('pause'));
      const err = new DOMException('The operation was aborted.', 'AbortError');
      for (const p of batch) p.reject(err);
    }, pd);
  }
  removeAttribute() {}
  setAttribute(k, v) { (this.attrs = this.attrs || {})[k] = v; }
  load() {}
  advance(sec) { this._t = this.__t + sec; }
}

export function installFakes({ sr = 48000, priming = 2112 } = {}) {
  FakeMediaSource.sr = sr;
  globalThis.window = globalThis;
  globalThis.ManagedMediaSource = FakeMediaSource;
  globalThis.Audio = FakeAudio;
  globalThis.AudioEncoder = makeEncoderClass(priming);
  globalThis.AudioData = FakeAudioData;
  if (typeof globalThis.navigator === "undefined") globalThis.navigator = {};
}

export const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
