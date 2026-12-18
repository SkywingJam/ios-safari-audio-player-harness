/* Route D player engine: decoded PCM → stateful JS PEQ → WebCodecs AAC-LC → fMP4 →
   ManagedMediaSource → native <audio>. No realtime AudioContext anywhere, so there is no WebKit
   MediaElementSource stale-buffer replay and no AudioContext background freeze.

   Extracted from harness/pages/prototypes/d.html (AAC path). The prototype stays unchanged as the
   harness baseline `d-aac`. UI, Media Session handlers, test pages and the harness control surface
   all call the same public methods: load / setPlaylist, play, pause, seek, next, previous,
   setProfile, state.

   Timeline: every track of a playlist sits on the one MSE timeline right after the previous one
   (track base = where its frame 0 lies). The element keeps playing from one track into the next with
   no seek, pause or new element — the path that kept working on the iPhone lock screen. Positions
   reported to callers are always relative to the current track. */

import { Cascade, responsePeak, filterProblem, profilePreampDb } from './peq.js';
import { initAac, aacSegment, AAC_CODEC } from './fmp4.js';
import { FRAME, alignUp, planRun, chunkFrame, pickAppends } from './plan.js';
import { MemorySource, PcmSource, PcmPool, SpanSource } from './sources.js';

const DEFAULTS = {
  sampleRate: 48000,
  bitrate: 256000,
  priming: 2112,          // Apple AudioToolbox AAC-LC encoder delay, measured on iPhone and Mac
  endPadPackets: 3,      // keep the last track's tail audible when iOS drops packets at stream end
  endSettleMs: 0,        // experiment: defer pause and keep-alive after the element's ended event
  warmFrames: 4096,       // filter warm-up before a run's first frame
  preFrames: 4096,        // real audio fed to the encoder before a fresh run's target
  aheadSec: 150,          // encode and append at most this far past the playhead
  keepBehindSec: 10,      // buffered audio kept behind the playhead
  readyAheadSec: 2,       // state().ready once this much is buffered past the playhead
  resumeAheadSec: 0.2,    // a seek resumes playback once this much new audio is buffered
  drainMinSec: 0.02,      // accepted range of the measured post-pause drain (outside it the anchor stays)
  drainMaxSec: 1.5,       // sanity bound only, not a platform value
  drainLateEventMs: 300,  // the element's own 'pause' event came this much later than pause(): the drain is not trusted
  drainTrustMaxMs: 1000,  // a drain longer than this with no other signal: use the recent trusted drains instead (an
                          // iPhone-length 650 ms drain is still accepted, see the tests)
  gridAnchor: false,      // M15: where the audio really stops after a pause / PEQ switch is computed, not measured.
                          // Off by default: L is calibrated only on a virtual output (BlackHole); a real output route
                          // may differ by a few ms, which puts a share of the stops one block off (a skip when L is too
                          // large). true = on; 'auto' = on for macOS Safari with the element's own output (not C)
  gridLatencyMs: 112.5,   // M15: L — the stop is the first grid point at or after (pause position + L); per device /
                          // output route (Mac mini and MacBook into BlackHole: 112.3–113.7 ms)
  gridOffsetMs: 24,       // M15: the grid starts this long after the position where the element last started playing
  gridFrames: 4096,       // M15: grid step (85.33 ms at 48 kHz)
  fadeInMs: 8,            // fade-in at a new position (seek), so it does not start mid-waveform
  prefetchAfterSec: 2,    // decode the next track once the current one has played this long
  /* Warm the previous track (README W1–W10): while real audio plays on a visible page, open the previous PCM track (info
     and its first segment) in its own slot, outside the gapless queue; previous() / jumpTo() onto it then commit in the
     same call, as onto a prefetched next track. false = off (everything as before: no request, record or event). */
  warmPrevious: false,
  warmMinAheadSec: 10,    // ... only once this much audio is buffered ahead of the playhead
  /* Head first after a seek, a track change or a PEQ switch (README S1–S11): while such a restart waits to resume playback (the
     intent is playing, the page visible), the new run encodes only seekHeadSec past its target; the rest follows once the
     element is resumed (or the intent is paused, the page hidden, seekHeadMaxMs passed). iPhone diagnostics: with the
     audio already fetched the run kept encoding ahead, and data → first output → resume took 169 + 177 ms (medians)
     against 62–68 + 10 ms when segments came from the network and the run stalled after ~1.5 s. false = off (everything
     as before: same feeds, records and events). */
  seekHead: false,
  seekHeadSec: 1.5,
  seekHeadMaxMs: 1000,
  /* When the resume lifts the head (README S12): 'resume' = when tryResume calls el.play() (as before); 'playing' = only
     once the promise of that very el.play() call is fulfilled (HTML: with its 'playing'; WebKit main: after the play
     admission, which may come after the event), or as before by paused / hidden / seekHeadMaxMs. Bound to that call: a
     'playing' or fulfilment of an earlier call does not lift a later run. Any other value = 'resume'. Experimental: the
     start signal on Safari is not verified, the effect on iPhone not measured; the app does not turn it on. */
  seekHeadLift: 'resume',
  /* Diagnostics (README S12): one resume.work record per resume whose el.play() promise is fulfilled: the time to the
     first 'playing' event and to the fulfilment, the fill() calls and synchronous feed() time in between, the longest
     interval between fill() calls. Dropped when that play is refused or superseded. false = off (no record, no timing). */
  diagResumeWork: false,
  hiddenFeedSec: 8,      // audio produced per tick while the page is hidden (timers run every ~2 s there)
  visibleFeedSec: 1,      // per tick while visible
  mediaSession: true,     // register Media Session handlers and metadata
  /* Playback speed of the element (setPlaybackRate changes it at runtime), a number in PLAYBACK_RATE_RANGE (anything else,
     null and undefined included, throws RangeError). 1 = as before: nothing is written to the element. Other rates: the
     element's preservesPitch, defaultPlaybackRate and playbackRate, and the Media Session position state carries the rate.
     The engine's own timing converts where a wall-clock duration becomes a media position (the pause/PEQ anchor and the
     heard position during a drain, at the rate the drain started with; the seek.late allowance, by the rates in its
     window); the M15 grid is not used at another rate (anchor.grid mode 'off'). Rules: README.zh.md, "倍速". */
  playbackRate: 1,
  mediaSessionSkip: 'seek', // lock-screen skip buttons: 'seek' (±10 s) or 'track' (previous / next); iOS shows only one pair
  /* Lock-screen hint (text, or null = off): while paused with nothing keeping the page alive (external pause, session
     lost, external stop, silence interrupted or at its cap, keep-alive off) iOS may suspend the page, and lock-screen
     play then does nothing until unlock. The Media Session title shows this text, the track title moves to the second
     line (artist). Set at once on entering that state (the page may stop running within a second); only metadata. */
  lockHint: null,
  pauseKeepAlive: true,   // while paused by the user, keep iOS from suspending the page: true / 'silence' = the element
                          // plays digital silence (direction A); 'context' = the element really pauses and a running
                          // AudioContext with near-inaudible noise keeps the page alive (variant C, experimental;
                          // falls back to 'silence' when the context is not running); false = off
  keepContextLevel: 1e-5, // variant C: noise amplitude (about -100 dBFS)
  keepContextFailAfterSec: 0, // debug (variant C): close the context this long into a pause, to test the fallback to A
  /* Diagnostics of the variant-C output overloads (Mac mini: one IO cycle of the whole output zeroed every ~470 s
     while the context runs). Defaults keep the 7967e00 behaviour. */
  keepContextLatencyHint: null, // variant C: AudioContext latencyHint ('interactive' | 'balanced' | 'playback' | seconds); null = not passed
  keepContextMode: 'always', // variant C: 'always' = the context runs for the player's lifetime; 'pause' = suspended while
                          // the element plays, resumed once a user pause has settled (fallback to A when it does not run)
  keepContextConnect: true, // variant C: false = the noise source is not connected to the destination (context runs silent)
  keepContextResumeGraceMs: 2000, // variant C 'pause': how long a resume may take before falling back to A
  diagContextClockMs: 0,  // > 0: sample the context clock against performance.now this often; log steps > 2 ms (keepctx.clk)
  diagAppendLog: false,   // log every media append: timeline start/end, frames, append duration (sb.append)
  pauseKeepAliveSec: 600, // ... for at most this long, counted from the pause (then it really pauses; iOS may suspend the
                          // page: the lock-screen card goes, the Control Center play waits until unlock). Infinity =
                          // no limit. Shared by direction A and variant C; setPauseKeepAliveSec() changes it at runtime
  silenceChunkSec: 20,    // silent AAC produced per chunk while paused
  frozenCheckSec: 3,      // the engine plays but the element clock has not moved this long: an external stop
  reloadTimeoutMs: 10000, // a new playlist on the kept element: the removal of the old buffer must have completed (its
                          // updateend) within this long, else the element is not reused (see checkReloaded)
  reuseElement: true,     // a new playlist keeps the element and MMS (no extra tap on iOS); false = new element each time
  pcm: {},                // options for PCM-segment sources (sources.js PCM_DEFAULTS: format, segSec, ...)
  pcmKeepBehindSec: 10,   // PCM kept before the playhead (re-renders start there: seek back, PEQ switch)
  starvingAfterMs: 700,   // waiting this long for audio that has not arrived counts as buffering / preparing
  stallSec: 2.5,          // wanted to play, but the element clock has not moved this long: not "playing" (buffering)
  stuckSec: 4,            // ... this long: log the situation and push the stuck part (seek, requests, run) again
  tickMs: 120,
  /* Diagnostics: the tick (every tickMs, about every 2 s on a hidden page) came this much later than the previous one:
     log page.gap (the page was suspended or its timers stopped), at most pageGapMax records per player. 0 = off. */
  pageGapMs: 5000,
  pageGapMax: 100,
  audioSessionLogMax: 200,  // diagnostics: at most this many navigator.audioSession 'statechange' records
  /* navigator.audioSession 'statechange' while the intent is paused counts as the session taken (iPhone, 8 of 8 times an
     iPad took the AirPods; 0 of 4 user pauses, 0 of 5 silence starts or resumes): during a pause's drain it is a drain
     signal (no keep-alive after it); while the direction-A silence runs it stops it at once (session.lost). false = log
     only, as before. */
  audioSessionSignal: true,
  /* With audioSessionSignal: a system 'pause' action while the direction-A silence plays (normally "resume", the lock
     screen shows a pause button) waits this long before resuming: the statechange of the session being taken comes right
     after that pause on the iPhone (0-1 ms, 8 of 8), and then it must not resume. 0 = resume at once, as before. */
  audioSessionWaitMs: 30
};
const NEAR_FULL = Math.pow(10, -0.2 / 20);   // −0.2 dBFS
/* Accepted playback rates (both ends included). An interface range only: chosen as where browsers are said to keep the
   audio (outside about 0.25-4 some mute it), not measured here; which rates sound right on the iPhone is still to be
   measured. The steps a UI offers are its own choice. */
export const PLAYBACK_RATE_RANGE = Object.freeze([0.25, 4]);
/** A wall-clock duration (s) as the media distance the element clock covers in it at `rate`. At 1 the duration itself,
    untouched (the arithmetic from before the rate existed). */
function wallToMedia(sec, rate) { return rate === 1 ? sec : sec * rate; }
/* A drain's resume point stays this far before the end of the audio buffered from the pause position (reachFrom): the
   50 ms the engine already takes as "not buffered" at the end of a range (bufferedAt) and as the landing tolerance. The
   repeat it can add (≤ 50 ms) is inside the resume repeat bound proposed in decision 7b (60 ms); nothing is skipped. */
const DRAIN_REACH_MARGIN_SEC = 0.05;
/* rateLog: changes kept (the oldest still needed by a pending seek's seek.late window are kept beyond this, up to
   RATE_LOG_HARD_MAX entries). */
const RATE_LOG_KEEP = 9, RATE_LOG_HARD_MAX = 256;
function checkRate(rate) {
  if (typeof rate !== 'number' || !(rate >= PLAYBACK_RATE_RANGE[0] && rate <= PLAYBACK_RATE_RANGE[1])) {
    throw new RangeError('playbackRate must be a number in [' + PLAYBACK_RATE_RANGE.join(', ') + ']');
  }
  return rate;
}

/** Timers driven by a tiny dedicated worker: Safari throttles main-thread timers of hidden or
    background pages, which would delay the fill tick. Falls back to main-thread timers where
    workers are unavailable or fail. */
function makeTimers() {
  const cbs = new Map();   // id -> { kind: 'a' | 'i', ms, fn, h }
  let id = 0, worker = null, url = null;
  const host = (k, c) => { c.h = c.kind === 'a' ? setTimeout(() => { cbs.delete(k); c.fn(); }, c.ms) : setInterval(c.fn, c.ms); };
  const dropWorker = () => { if (worker) { try { worker.terminate(); } catch (e) {} worker = null; } if (url) { try { URL.revokeObjectURL(url); } catch (e) {} url = null; } };
  try {
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
      const src = 'const t=new Map();onmessage=(e)=>{const[k,id,ms]=e.data;if(k==="c"){clearTimeout(t.get(id));clearInterval(t.get(id));t.delete(id);}else if(k==="a"){t.set(id,setTimeout(()=>{t.delete(id);postMessage(id);},ms));}else{t.set(id,setInterval(()=>postMessage(id),ms));}};';
      url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = (e) => { const c = cbs.get(e.data); if (c) { if (c.kind === 'a') cbs.delete(e.data); c.fn(); } };
      worker.onerror = () => { dropWorker(); for (const [k, c] of cbs) host(k, c); };
    }
  } catch (e) { dropWorker(); }
  const start = (kind, ms, fn) => {
    const k = ++id, c = { kind, ms, fn, h: null };
    cbs.set(k, c);
    if (worker) worker.postMessage([kind, k, ms]); else host(k, c);
    return k;
  };
  const clear = (k) => {
    const c = cbs.get(k);
    if (!c) return;
    cbs.delete(k);
    if (c.h != null) { clearTimeout(c.h); clearInterval(c.h); }
    if (worker) worker.postMessage(['c', k]);
  };
  return {
    after: (ms, fn) => start('a', ms, fn),
    every: (ms, fn) => start('i', ms, fn),
    clear,
    close() { for (const k of [...cbs.keys()]) clear(k); dropWorker(); }
  };
}

/* Media Session skip pairs (mediaSessionSkip 'seek' / 'track'). */
const MS_SKIP_SEEK = ['seekbackward', 'seekforward'];
const MS_SKIP_TRACK = ['previoustrack', 'nexttrack'];
const MS_SKIP_KEYS = [...MS_SKIP_SEEK, ...MS_SKIP_TRACK];

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
/* restart reasons that get the seekHead cap (README S2). */
const HEAD_WHY = new Set(['seek', 'jump', 'peq', 'peq.drain', 'peq.timeout']);
const HEAD_MARGIN_SEC = 0.3;     // seekHead: the head is at least resumeAheadSec + this (encoder priming, packet grid, slack)
const HEAD_MAX_MS_CAP = 10000;   // seekHead: seekHeadMaxMs is at most this
const HEAD_MIN_MS = 100;         // seekHead: ... and at least this
const HEAD_SEC_CAP = 150;        // seekHead: the head (after the rate) is at most this many media seconds (finite frames)
/** macOS (not iPhone / iPad, which also report "Macintosh" in desktop mode but have touch points). */
const isMacDesktop = () => {
  const n = typeof navigator !== 'undefined' ? navigator : null, ua = (n && n.userAgent) || '';
  return /Macintosh/.test(ua) && !/iPhone|iPad|iPod/.test(ua) && !((n && n.maxTouchPoints) > 1);
};

/** 1 s of digital silence as a 16-bit mono WAV blob URL (looped by the keep-alive element). */
function silentWavUrl(rate = 44100) {
  const n = rate, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export class RouteDPlayer extends EventTarget {
  constructor(options = {}) {
    super();
    this.o = Object.assign({}, DEFAULTS, options);
    const { endPadPackets, endSettleMs } = this.o;
    this.o.endPadPackets = Number.isInteger(endPadPackets) ? Math.max(0, Math.min(16, endPadPackets)) : 0;
    this.o.endSettleMs = Number.isFinite(endSettleMs) ? Math.max(0, Math.min(2000, endSettleMs)) : 0;
    this.sr = this.o.sampleRate;
    this.rate = this.o.playbackRate === 1 ? 1 : checkRate(this.o.playbackRate);   // the rate the element plays at
    /* The rates since when (performance.now ms): [{ at, rate }], the first from -Infinity; null while the rate has always
       been 1 (then every conversion is the 1:1 arithmetic of before). See noteRate / mediaSpan. */
    this.rateLog = this.rate === 1 ? null : [{ at: -Infinity, rate: this.rate }];
    this.gridRateChanged = false;       // M15: the rate changed since the grid origin was taken (gridStop)
    this.profile = null;
    this.deferredProfile = undefined;   // a PEQ change requested while hidden, applied when visible
    this.tracks = [];                   // playlist items: { url | pcm, title?, artist?, album?, artwork? }
                                        //   url: a media file, decoded whole in memory
                                        //   pcm: the backend PCM segment API base for the file, e.g.
                                        //        '/api/v1/files/12/pcm' (fetched by range on demand)
    this.index = -1;
    this.cur = null;                    // current track: { index, src, frames, baseF } (src: sources.js)
    this.upcoming = [];                 // tracks after the current one, in order: { index, state: 'loading'|'ready'|'appending', src, frames, baseF? }
                                        // (usually one; more when the encoder runs ahead through short tracks)
    this.opening = new Set();           // sources still opening (info), closed when a newer playlist supersedes them
    this.warm = null;                   // warmPrevious: { index, state, src, ctl, trackGen } (one at a time); state 'loading' (info),
                                        // 'segment' (info read, first segment waiting or in flight), 'ready' (first segment cached)
    this.warmFailed = null;             // { trackGen, index }: that warm failed, not tried again until the track changes
    this.nextWarms = 0; this.nextWarmAt = 0;   // next.warm info reads in flight, and when the last one started (warmTrack)
    this.pcmPool = new PcmPool(2);      // at most two PCM segment requests in flight across all tracks
    this.failure = null;                // a source failed for good (422 ...): { index, code } — stop, never skip
    this.el = null; this.ms = null; this.sb = null;
    this.run = null; this.queue = []; this.held = []; this.appendedEnd = 0; this.seq = 0; this.eos = false;
    this.aheadCap = this.o.aheadSec; this.quotaHits = 0; this.quotaLogged = false;
    this.clips = { over: 0, near: 0, overAt: 0, nearAt: 0, level: '' };
    this.peakCache = new WeakMap();
    this.pendingSwitch = null;
    this.want = false;          // the listener's intent: playing or paused
    this.internal = false;      // element paused by the engine itself (seek transaction)
    this.resumePending = false; // resume the element once the new position is ready
    this.playGen = 0;           // bumped by every play/pause command; stale play() rejections are ignored
    this.loadGen = 0;           // bumped by every load/destroy; stale loads stop at their next step
    this.prefetchFailed = -1;   // index whose prefetch failed: no retry loop, the stream ends before it
    this.trackGen = 0;          // bumped by every track change; stale prefetches are dropped
    this.jumpGen = 0;           // bumped by every next()/previous()/jumpTo(); a newer jump wins
    this.seekReq = 0;           // numbers the element seek requests (MediaSource fallback retries, setElementTime)
    this.seekRetryTimer = null;
    this.jumping = null;        // a track change not committed yet: { gen, index, ctl, promise } (state().pendingIndex)
    this.everPlayed = false;    // the current element has been started by a user play() at least once
    this.started = false;       // the current element has really played ('playing'): the browser let it start
    this.reloading = null;      // a new playlist is being set: { gen, armed } from the start of setPlaylist until the old
                                // list's audio can no longer play (see setPlaylist / checkReloaded)
    this.traceLog = [];
    this.timers = makeTimers();
    this.timer = this.timers.every(this.o.tickMs, () => this.tick());
    this.watchAudioSession();
    this.onVisibility = () => this.visibilityChanged();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
  }

  /* ---------------- public API ---------------- */

  /** Load a single source (a playlist of one). */
  load(url, opts = {}) { return this.setPlaylist([typeof url === 'string' ? { url } : url], opts); }

  /** Load a playlist and attach a fresh <audio> + ManagedMediaSource at `startIndex`. Silent. */
  async setPlaylist(items, { startIndex = 0, startAt = 0, signal } = {}) {
    const gen = ++this.loadGen;
    /* "A new playlist is being set" (reloading) holds from here, before anything below dispatches an event, until the old
       list's audio can no longer play: on the kept element until the removal of everything buffered (reattach) has
       completed (checkReloaded); with a new element as soon as the old one is gone. Meanwhile play() / pause() only
       change the intent, nothing resumes the element, and track changes and seeks do nothing until the new list's
       first track is in place (armed). */
    this.reloading = { gen, armed: false };
    this.stopEndSettle('reload');
    /* Keep the element (and its MMS) when there is one: iOS lets audio start only inside a tap, but an
       element the user has started once may start again later (after the load, which can take seconds
       while the backend prepares). A fresh element would need another tap for every new playlist. */
    const reuse = this.canReuse();
    const mine = () => this.reloading && this.reloading.gen === gen;
    this.cancelJump();
    this.closeOpening();
    if (reuse) this.release(); else { this.teardown(); if (mine()) this.reloading = null; }
    /* A listener of the events above (release()'s pause, a trace) may have set another playlist or destroyed the player:
       that one stands, this load writes nothing more. */
    if (gen !== this.loadGen || this.destroyed) throw new DOMException('superseded by a later load or destroy', 'AbortError');
    this.tracks = items.map((x) => (typeof x === 'string' ? { url: x } : Object.assign({}, x)));
    const live = () => {
      if (gen !== this.loadGen || this.destroyed) throw new DOMException('superseded by a later load or destroy', 'AbortError');
      if (signal && signal.aborted) throw new DOMException('load aborted', 'AbortError');
    };
    const t0 = performance.now();
    this.loading = { index: startIndex, preparing: false, gen };
    this.refreshStatus();
    let src;
    try {
      src = await this.openSource(startIndex, signal, live, gen);
      live();
    } catch (e) {
      if (src) src.close();
      if (this.loading && this.loading.gen === gen) this.loadFailed(gen, e, startIndex);
      throw e;
    }
    /* Committing the first track: an abort or an error up to the end (a new element's opening included) undoes it. */
    try {
      this.index = startIndex;
      this.cur = { index: startIndex, src, frames: src.frames, baseF: 0 };
      src.priority = 0;
      this.resetClips();
      this.log('decoded', { index: startIndex, sec: +(src.frames / this.sr).toFixed(1), ms: Math.round(performance.now() - t0), kind: src.kind });
      live();                                     // a listener of the events above may have reloaded, aborted or destroyed
      const at = Math.max(0, Math.min(startAt, this.duration - 0.3));
      if (reuse && this.canReuse()) {
        this.reattach(at);
        if (mine()) { const r = this.reloading; r.armed = true; r.armedAt = performance.now(); r.timer = this.timers.after(this.o.reloadTimeoutMs, () => this.reloadTimeout(r)); }
      }
      else { if (reuse) this.teardownElement(); if (mine()) this.reloading = null; await this.attach(at, gen); }
      live();
    } catch (e) {
      if (this.loading && this.loading.gen === gen) this.loadFailed(gen, e, startIndex);
      throw e;
    }
    if (this.loading && this.loading.gen === gen) this.loading = null;
    this.checkReloaded();
    this.emit('trackchange', { index: this.index, track: this.tracks[this.index], cause: 'playlist' });
    this.updateMediaSession(true);
    this.refreshStatus();
  }

  /** Load `gen` failed or was aborted (not superseded by a newer load). A track it already committed is dropped again
      (the element stays, without a track, as after an abort while opening); a play intent recorded meanwhile is dropped.
      The failure belongs to this load only: written before the pause event when nothing was committed (a play() in that
      listener is then ignored in error, a new load there clears it), and nothing more is done once a listener started a
      newer load or destroyed the player. */
  loadFailed(gen, e, index) {
    this.loading = null;
    if (this.reloading && this.reloading.gen === gen) this.reloading = null;
    const failure = e.name !== 'AbortError' ? { index, code: e.code || e.name || 'load_failed', at: 0 } : null;
    const was = this.want;
    if (this.cur) {
      if (this.canReuse()) this.release(); else { this.teardown(); if (was) this.emit('pause'); }
      if (gen !== this.loadGen || this.destroyed) return;
      if (failure) this.failure = failure;
    } else {
      if (failure) this.failure = failure;
      if (was) { ++this.playGen; this.want = false; this.resumePending = false; this.emit('pause'); this.updateMediaSession(); }
      if (gen !== this.loadGen || this.destroyed) return;
    }
    if (failure && this.failure === failure) this.emit('error', { op: 'load', index, code: failure.code, error: e });
    this.refreshStatus();
  }

  /** The kept element's old audio is gone: the removal of everything buffered that reattach queued (or the one of a
      later restart, which replaced it) completed with its updateend, and no other removal is queued or running. Only
      that counts: a removal that threw (pump goes on with the operations behind it) or never ends leaves the old audio
      under the element's clock, and then the element is not reused (reloadFailed). */
  checkReloaded() {
    const r = this.reloading;
    if (!r || !r.armed) return;
    const rm = r.rm, sb = this.sb;
    if (rm && rm.failed) { this.reloadFailed(r, 'remove-error'); return; }
    if (rm && !rm.done) return;                    // still queued or running (reloadTimeout covers one that never ends)
    if (this.queue.some((op) => op.type === 'remove') || (sb && sb.updating && this.inflight && this.inflight.type === 'remove')) return;
    this.reloading = null;
    this.timers.clear(r.timer);
    this.log('reload.done');
    this.tryResume();
  }

  /** At the kept element's updateend while a new playlist is being set: a removal that just completed is done (not when
      the SourceBuffer is still updating: then this is a late event of an aborted append). */
  removeEnded() {
    const op = this.inflight;
    if (op && op.type === 'remove' && this.sb && !this.sb.updating) op.done = true;
  }

  /** The removal has not completed within reloadTimeoutMs. When the timer itself came much later than asked (the page
      was suspended, the removal may have completed meanwhile and its updateend still be queued), wait once more. */
  reloadTimeout(r) {
    if (this.reloading !== r || this.destroyed) return;
    const late = performance.now() - r.armedAt - this.o.reloadTimeoutMs;
    if (late > 2000 && !r.waitedAgain) {
      r.waitedAgain = true; r.armedAt = performance.now();
      this.log('reload.wait', { lateMs: Math.round(late) });
      r.timer = this.timers.after(this.o.reloadTimeoutMs, () => this.reloadTimeout(r));
      return;
    }
    this.reloadFailed(r, 'remove-timeout');
  }

  /** The kept element could not drop the old playlist's audio: it is not reused. The path setPlaylist takes when the
      element cannot be reused (teardownElement, attach a new one at the position the new list is going to); the play
      intent stays and resumes on the new element once ready (a new element: outside a gesture that start may be refused,
      playblocked, the next play() calls el.play() itself). If the new element cannot be built either: an error (status
      error, play() ignored), retried by a new setPlaylist. */
  reloadFailed(r, why) {
    if (this.reloading !== r) return;
    this.reloading = null;
    this.timers.clear(r.timer);
    const at = this.cur ? Math.max(0, Math.min(this.duration - 0.3, this.heardTime())) : 0, gen = this.loadGen;
    this.log('reload.failed', { why, at: +at.toFixed(3) });
    /* What belonged to the kept element's SourceBuffer (release() clears the same before a new element). */
    this.endSeekRetry();
    this.closeRun(this.run); this.run = null;
    this.queue = []; this.held = []; this.inflight = null; this.eos = false; this.seekTarget = null; this.openStart = null;
    this.drain = null; this.timers.clear(this.drainTimer);
    for (const t of this.upcoming) if (t.state === 'appending') t.state = 'ready';
    this.teardownElement();
    if (!this.cur) return;
    let opened;
    try { opened = this.attach(at, gen); } catch (e) { opened = Promise.reject(e); }
    opened.then(() => { if (gen === this.loadGen && !this.destroyed) { this.tryResume(); this.refreshStatus(); } }, (e) => {
      if (gen !== this.loadGen || this.destroyed || e.name === 'AbortError') return;
      const was = this.want;
      this.teardown();                             // (attach's own failure path has done it already: then a no-op)
      this.failure = { index: -1, code: 'element_error', at: 0 };
      this.log('reload.element.error', { e: e.name });
      if (was) this.emit('pause');
      this.emit('error', { op: 'element', code: this.failure.code, error: e });
      this.refreshStatus();
    });
  }

  /** The source for playlist item i: PCM segments from the backend (item.pcm), or the whole file
      decoded in memory (item.url). Resolves once its exact length is known (PCM: info read, through
      503 pcm_preparing; the first segments follow on demand). */
  async openSource(i, signal, live = () => {}, loadGen = null, warm = null) {
    const item = this.tracks[i];
    if (item && item.pcm) {
      const mine = () => loadGen != null && this.loading && this.loading.gen === loadGen;
      /* warm: the warmPrevious holder. While src.warm is set (until a jump takes it) the source is the warm one: it calls
         nothing that touches the current track or dispatches an event (its failures only drop it). */
      const src = new PcmSource(item.pcm, Object.assign({}, this.o.pcm, {
        rate: this.sr, pool: this.pcmPool,
        onData: () => { if (src.warm) this.warmCached(warm); else if (!this.destroyed) this.fill(); },
        onWait: (code) => {
          if (this.destroyed || src.warm) return;
          if (mine()) {
            if (code === 'pcm_preparing' && !this.loading.preparing) { this.loading.preparing = true; this.refreshStatus(); }
            if (code === 'network' && !this.loading.retrying) { this.loading.retrying = true; this.refreshStatus(); }
          }
          this.emit('preparing', { index: i, code });
        },
        onError: (err, at) => { if (src.warm) this.warmDropped(warm, err); else this.sourceFailed(src, i, err, at); },
        onChanged: (old) => { if (!src.warm) this.sourceChanged(src, old); },
        log: (type, data) => this.log(type, Object.assign({ index: i }, data))
      }));
      src.priority = 1;
      if (warm) { src.warm = true; warm.src = src; }
      this.opening.add(src);
      try { await src.open(signal); live(); } catch (e) { src.close(); throw e; } finally { this.opening.delete(src); }
      return src;
    }
    const dec = await this.decodeTrack(item.url, signal, live);
    return new MemorySource(dec.pcm, dec.frames);
  }

  async decodeTrack(url, signal, live = () => {}) {
    const res = await fetch(url, { signal });
    live();
    if (!res.ok) throw new Error('fetch ' + url + ': HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    live();
    const ab = await new OfflineAudioContext(2, 1, this.sr).decodeAudioData(buf);
    const L = ab.getChannelData(0), R = ab.numberOfChannels > 1 ? ab.getChannelData(1) : L;
    return { pcm: [L, R], frames: L.length };
  }

  /** Must stay synchronous up to el.play(): iOS only honours play() inside the user gesture. */
  play() {
    if (this.pauseHold) this.endPauseHold('play');
    if (!this.el) return Promise.resolve();
    /* Stopped on a source that failed for good (status 'error'): its audio can never come, so play would only report
       playing without sound. Stay in error; recovering is a new load of the track (setPlaylist) by the page. While the
       failed source's buffered audio still plays (the intent is still playing), play is as before. */
    if (this.failure && !this.want) { this.log('play.ignored', { why: 'error', code: this.failure.code }); return Promise.resolve(); }
    this.stopEndSettle('play');
    const el = this.el, gen = ++this.playGen, was = this.want;
    this.log('play', { ct: this.ctr() });
    if (this.drain) this.drain.playDuring = true;   // a later system pause in this drain is not "the session was taken"
    Promise.resolve().then(() => this.refreshStatus());
    this.want = true;
    if (!was) this.emit('play');
    this.keepWanted = false; this.keepExpired = null;
    this.silenceInterrupted = false;
    this.silenceFailed = false;   // lock hint only
    this.updateMediaSession();
    if (this.everPlayed) this.startKeepContext();   // variant C: resume the context if it was suspended
    /* The playlist has played to its end: play replays the last track from its start. */
    if (this.atEnd) {
      this.log('replay');
      this.resumeAt = null;
      this.exitSilence('play');
      this.seek(0);
      return Promise.resolve();
    }
    /* Paused into silence (or after it), or the element was stopped from outside without noticing:
       resume through a seek transaction to the logical position. The element is already user-activated. */
    if (this.resumeAt != null) {
      const t = this.resumeAt;
      this.resumeAt = null;
      this.exitSilence('play');
      this.seek(t);
      return Promise.resolve();
    }
    /* A new playlist is being set (reloading, from the start of setPlaylist until the old audio is removed), or no
       current track on a kept element (the last load failed or was aborted). The element may still hold the old
       playlist's audio, so it must not start: keep the intent, the new list resumes it once in place (readyToResume).
       Also before the element's first start: then the start comes outside this gesture and may be refused
       (playblocked; the next tap then calls el.play() itself again, see playFailed), but nothing old is heard. */
    if (!this.cur || this.reloading) {
      if (!this.everPlayed) this.declareSession();
      this.resumePending = true;
      this.log('play.deferred', { why: this.cur ? 'reload' : 'no-track' });
      return Promise.resolve();
    }
    /* A seek, PEQ switch or re-anchor is still preparing: let it resume once the new audio is in
       place (starting now would let the clock run ahead of the renderer). The very first play of an
       element always calls el.play() here, inside the user gesture. */
    if (this.everPlayed && (this.resumePending || this.drain || !this.readyToResume())) {
      this.resumePending = true;
      this.tryResume();
      return Promise.resolve();
    }
    this.internal = false;
    if (!this.everPlayed) this.declareSession();
    this.everPlayed = true;
    /* The returned promise rejects only when this play was refused (e.g. NotAllowedError). Superseded by a
       newer command (AbortError from a pause before playback started, or a newer play/pause) it resolves:
       the newer command carries the intent, and a page should not get an unhandled rejection for it. */
    return el.play().catch((e) => { this.playFailed(e, gen, el); if (e.name === 'AbortError' || gen !== this.playGen) return; throw e; });
  }

  /** Declared in the starting gesture, not at page load (which could take audio from other apps): playback category
      keeps audio going with the screen locked or the ring/silent switch on. */
  declareSession() {
    try { if (typeof navigator !== 'undefined' && navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
    this.startKeepContext();     // variant C: created in the user gesture, after the session category
  }

  /** A play() rejection only counts if nothing newer happened since (another play/pause, a new
      element); AbortError means a later command interrupted it, which carries its own intent. */
  playFailed(e, gen, el) {
    this.log('play.error', { e: e.name });
    if (gen !== this.playGen || el !== this.el || e.name === 'AbortError') return;
    this.want = false; this.internal = false; this.resumePending = false;
    /* Refused before the element ever played (a start outside a gesture, e.g. deferred while a playlist was being set):
       the next play() must call el.play() inside its own gesture again, so the element counts as never started, and
       there is no silence keep-alive (it could not start either, and its resume would be a seek transaction, outside
       the gesture). */
    const never = e.name === 'NotAllowedError' && !this.started;
    if (never) this.everPlayed = false;
    this.emit('pause');
    this.emit('playblocked', { error: e });
    if (never) { this.keepWanted = false; this.updateMediaSession(); return; }
    /* Back to paused: keep the page alive again so play can be retried from the lock screen. */
    this.keepWanted = true; this.keepSince = performance.now();
    if (this.silenceKeepAlive()) this.enterSilence(this.targetNow());   // a start position still queued: that one
    this.updateMediaSession();
  }

  pause() {
    this.dropAttempt();   // S12: a pending resume attempt is superseded
    if (this.pauseHold) this.endPauseHold('pause');
    if (!this.el) return;
    this.log('pause', { ct: this.ctr() });
    Promise.resolve().then(() => this.refreshStatus());
    /* After the end of the playlist there is nothing to stop or re-anchor (it would re-render at the end and
       lose the ended state); only an intent that is still "playing" is dropped. */
    if (this.atEnd) {
      const was = this.want;
      ++this.playGen; this.want = false; this.resumePending = false;
      if (was) this.emit('pause');
      this.updateMediaSession();
      return;
    }
    if (this.silence || this.resumeAt != null || !this.cur || this.reloading) {
      /* Already paused (playing silence, or after the cap), or a new playlist being set / no track (the element was
         paused by release() and may hold only the old list's audio): only the intent. */
      const was = this.want;
      ++this.playGen; this.want = false; this.resumePending = false;
      if (was) this.emit('pause');
      this.updateMediaSession();
      return;
    }
    const was = this.want;
    ++this.playGen;
    this.want = false; this.resumePending = false; this.internal = false;
    this.ctxPlayAt = null;
    if (this.keepCtx) { this.keepCtx.askedAt = null; this.keepCtx.resumeFailed = false; }
    const el = this.el, wasPlaying = !el.paused;
    /* The rate the tail was rendered at: taken the moment the element pauses, before any event goes out (a 'pause'
       listener that changes the rate does not change what is already on its way to the output). */
    const tok = this.pauseElement(), tailRate = this.rate;
    if (was) this.emit('pause');
    if (was) { this.keepWanted = true; this.keepSince = performance.now(); }
    this.updateMediaSession();
    /* A drain is already being measured (the element was paused by a seek / PEQ transaction moments
       ago and its tail still plays): keep that measurement, only the intent changes. */
    if (this.drain && !wasPlaying) return;
    /* Nothing to measure (element already paused): go into silence now. Otherwise once the post-pause
       drain has been measured (settleDrain). */
    if (!wasPlaying && was && this.silenceKeepAlive()) { this.enterSilence(this.targetNow()); return; }
    /* Re-anchor at once: re-render from the paused position while paused, so the renderer prerolls now
       and play() starts there (a plain resume makes WebKit restart the renderer with the clock already
       running, which skips ~0.25–0.3 s). See settleDrain for where exactly. */
    this.anchor(this.targetNow(), 'anchor', wasPlaying, tok, tailRate);
  }

  /** Seek transaction within the current track. WebKit loses ~0.25–0.33 s of audio when its renderer is
      flushed while the clock runs, but prerolls cleanly when the element is paused. So a seek while
      playing pauses the element, re-renders from the target with a short fade-in, and resumes once the
      new audio is buffered. */
  seek(seconds) {
    if (!this.el || !this.cur || this.openingPlaylist()) return;
    this.stopEndSettle('seek', true);
    const el = this.el;
    const t = Math.max(0, Math.min(this.duration - 0.3, seconds));
    this.log('seek', { to: +t.toFixed(3), playing: this.want });
    if (!this.sb) {
      /* The element exists but its MediaSource has not opened yet (first load): this becomes the start
         position when it opens. */
      this.openStart = t; this.seekTarget = t > 0 ? t + this.base : null;
      this.updateMediaSession();
      return;
    }
    this.atEnd = false;
    if (this.resumeAt != null && !this.want) {
      /* Paused into silence: the element keeps playing silence, only the logical position moves. */
      this.resumeAt = t;
      this.updateMediaSession();
      return;
    }
    const lost = this.drainLost(this.drain);
    this.drain = null;
    if (!el.paused) { this.internal = true; this.pauseElement(); }
    this.restart(t, 'seek');
    this.seekSrc(t);
    this.resumePending = this.want;
    this.tryResume();
    if (lost.length) this.sessionLost(lost, t);   // the cancelled drain had seen the session taken: no keep-alive
    else if (!this.want && this.keepWanted) this.enterSilence(t);   // a seek right after pause cancelled the drain
    this.updateMediaSession();
  }

  /** Next / previous track of the playlist (Media Session nexttrack / previoustrack, UI buttons).
      previous() restarts the current track when more than 3 s have played.
      Presses while a track change is still pending (its source opening) count from that pending target, not from the
      track still playing: N quick next() presses (the first one included) land on (current track before the first
      press) + N, clamped to the playlist. Only the last target is opened; a superseded target's open is aborted. The
      pending target is at its start, so previous() then always goes one track back (the 3 s rule applies only with
      nothing pending); stepping back onto the track still playing cancels the pending change. See jumpTo for what the
      returned promises resolve to and when. */
  next() {
    if (this.openingPlaylist()) return Promise.resolve(false);
    this.stopEndSettle('next', true);
    const base = this.jumping ? this.jumping.index : this.index;
    if (base + 1 < this.tracks.length) return this.jumpTo(base + 1);
    return this.jumping ? this.waitJump(this.jumping) : Promise.resolve(false);
  }
  previous() {
    if (this.openingPlaylist()) return Promise.resolve(false);
    this.stopEndSettle('previous', true);
    if (this.jumping) {
      if (this.jumping.index <= 0) return this.waitJump(this.jumping);   // already going to the first track's start
      return this.jumpTo(this.jumping.index - 1);
    }
    /* The listener's position (paused into silence the element is far away in the silent region; a seek
       may not have landed yet), not the element's clock. */
    if (this.heardTime() > 3 || this.index <= 0) { this.seek(0); return Promise.resolve(true); }
    return this.jumpTo(this.index - 1);
  }

  /** A new playlist is being set and its first track is not in place yet (from the start of setPlaylist until reattach,
      or until the old element is gone): no track to step from, the start is the load's. Track changes and seeks do
      nothing then. */
  openingPlaylist() { return !!(this.reloading && !this.reloading.armed); }

  /** Update the metadata of playlist item `index` (of the list given to the latest setPlaylist, also while it is still
      opening): any of title, artist, album (strings; null / undefined clears) and artwork (MediaImage list, copied:
      { src, sizes, type }, entries without a src string dropped; not an array clears). Other keys are not taken (the
      source cannot change here). When the item is the current track, the Media Session metadata is written again at
      once, with the lock-screen hint layout when the hint is on; a pending track change's target and other items are
      written when they become current. True when the item was updated; false (nothing changed or written) for an index
      outside the list or not an integer, a `meta` that is not an object, or after destroy(). */
  setTrackMetadata(index, meta) {
    if (this.destroyed || !Number.isInteger(index) || index < 0 || index >= this.tracks.length || !meta || typeof meta !== 'object') return false;
    const t = Object.assign({}, this.tracks[index]), keys = [];
    for (const k of ['title', 'artist', 'album']) {
      if (!(k in meta)) continue;
      if (meta[k] == null) delete t[k]; else t[k] = String(meta[k]);
      keys.push(k);
    }
    if ('artwork' in meta) {
      const a = meta.artwork;
      t.artwork = Array.isArray(a) ? a.filter((x) => x && typeof x.src === 'string').map((x) => {
        const img = { src: x.src };
        if (x.sizes != null) img.sizes = String(x.sizes);
        if (x.type != null) img.type = String(x.type);
        return img;
      }) : [];
      keys.push('artwork');
    }
    this.tracks[index] = t;
    const isCurrent = () => !this.destroyed && !!this.cur && index === this.index && this.tracks[index] === t;
    this.log('track.meta', { index, keys, current: isCurrent() });   // field names only, never their values
    /* Checked again after the record: a trace listener may have changed the list, the track or destroyed the player. */
    if (isCurrent() && this.msHandlers && typeof navigator !== 'undefined' && navigator.mediaSession) this.setMetadata();
    return true;
  }

  /** The track the UI should show: a pending track change's target, else the current track. */
  get targetIndex() { return this.jumping ? this.jumping.index : this.index; }

  /** Playback speed. After destroy(): ignored, whatever the value. Otherwise a number in PLAYBACK_RATE_RANGE (RangeError
      otherwise, nothing changes). With an element it is written at once (playing, paused, in the keep-alive silence
      alike; nothing is paused or re-rendered for it): this.rate and state().rate change only when the element took it
      (no throw, and playbackRate reads back as the value); else a rate.error record, the old rate stays (the engine puts
      it back on the element as far as it can) and the same value can be tried again. Nothing to do when the element
      already plays at this rate. A taken change is recorded (rate) and the Media Session position state reported again
      (updatePosition). Without an element only the value is kept (rate record, live: false), for the element built next.
      What already happened keeps its own rate: a drain being measured converts at the rate it started with (the tail
      was rendered before the change), the seek.late allowance by the rates in its window (mediaSpan); positions read
      from the element need nothing. So a change does not move the heard position or a resume point
      (playback-rate notes of the original project). Changes made to the element from outside (el.playbackRate) are not
      followed: no ratechange listener. */
  setPlaybackRate(rate) {
    if (this.destroyed) return;
    checkRate(rate);
    const el = this.el;
    if (rate === this.rate && (!el || el.playbackRate === rate)) return;
    if (el) {
      const err = this.applyRate(el, rate, this.rate);
      if (err) {
        /* Put back failed too: the element plays at err.now, so that is the engine's rate from here (conversions, the
           position state), as checkLoadedRate does after a load. */
        if (err.now != null) this.noteRate(err.now);
        this.log('rate.error', Object.assign({ rate, at: 'set' }, err));
        if (err.now != null) this.updatePosition(true);
        return;
      }
    }
    this.noteRate(rate);
    this.log('rate', { rate, live: !!el, playing: this.want, ct: this.ctr(), drain: this.drain ? true : undefined });
    if (el) this.updatePosition(true);
  }

  /** The engine's rate becomes `rate` now (the element plays at it from here on). Kept with the time of the change in
      rateLog (the last 8 changes, more while a pending seek still needs them), for mediaSpan. M15's grid origin was taken at the old rate: no grid until the element
      starts playing again (gridStop). Never called while the rate stays 1. */
  noteRate(rate) {
    if (rate === this.rate) return;
    const log = this.rateLog || (this.rateLog = [{ at: -Infinity, rate: this.rate }]);
    log.push({ at: performance.now(), rate });
    /* The oldest entry goes only when nothing can still ask for its stretch: mediaSpan is asked from a 'seeked' time
       stamp, never before the seek was issued (sinceSeeked), and only while that seek is pending (seekTarget). Dropping
       entry 0 hands its stretch to entry 1, so it may go once entry 1 starts no later than that seek. */
    const need = this.seekTarget != null && this.seekAt != null ? this.seekAt : Infinity;
    while (log.length > RATE_LOG_KEEP && (log[1].at <= need || log.length > RATE_LOG_HARD_MAX)) {
      if (!(log[1].at <= need) && !this.rateLogCapped) { this.rateLogCapped = true; this.log('rate.log.capped', { max: RATE_LOG_HARD_MAX }); }
      log.shift(); log[0] = { at: -Infinity, rate: log[0].rate };
    }
    this.rate = rate; this.o.playbackRate = rate;
    this.gridRateChanged = true;
  }

  /** How far the element clock runs (media seconds) while playing through the wall interval [t0, t1] (performance.now
      ms), by the rate in effect at each moment. Rate 1 throughout (always, or in this interval): (t1 - t0) / 1000, the
      arithmetic of before, bit for bit. */
  mediaSpan(t0, t1) {
    const wall = (t1 - t0) / 1000, log = this.rateLog;
    if (!log || !(t1 > t0)) return wall;
    let sum = 0, other = false;
    for (let i = 0; i < log.length; i++) {
      const a = Math.max(t0, log[i].at), b = Math.min(t1, i + 1 < log.length ? log[i + 1].at : Infinity);
      if (b > a) { sum += (b - a) * log[i].rate; if (log[i].rate !== 1) other = true; }
    }
    return other ? sum / 1000 : wall;
  }

  /** Put `rate` on the element: preservesPitch first (so the new rate never plays a moment without it, should it have
      been turned off), then defaultPlaybackRate (the media load algorithm restores playbackRate to it) and playbackRate.
      Null when the element took it; else { e, got?, now? } after putting `prev` back as far as it can (now: the rate the
      element plays at when that failed too). Never logs or calls out:
      callers record the outcome once the engine state is consistent. */
  applyRate(el, rate, prev) {
    let err = null;
    try { el.preservesPitch = true; if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = true; } catch (e) {}
    try {
      el.defaultPlaybackRate = rate; el.playbackRate = rate;
      const got = el.playbackRate;
      if (got !== rate) err = { e: 'readback', got: typeof got === 'number' ? got : String(got) };
    } catch (e) { err = { e: (e && e.name) || 'Error' }; }
    if (err) {
      try { el.defaultPlaybackRate = prev; if (el.playbackRate !== prev) el.playbackRate = prev; } catch (e) {}
      /* Not back at prev either: the element plays at what it reads now (1 when that is no usable number, as in
         checkLoadedRate); err.now says so, and the caller takes it as the engine's rate. */
      let back; try { back = el.playbackRate; } catch (e) { back = NaN; }
      if (back !== prev) err.now = typeof back === 'number' && back > 0 && Number.isFinite(back) ? back : 1;
    }
    return err;
  }

  /** After a new element loaded its source (sourceopen: the load algorithm, which sets playbackRate from
      defaultPlaybackRate, has run), with a rate other than 1: does the element still play at it? An element that took
      playbackRate but not defaultPlaybackRate is back at its default here. Read back; off: written once more and read
      again. At the rate: rate.loaded { rate, got, def, mse, first?, rewritten? }. Still off: rate.error { at: 'loaded',
      e, got, def, first }, state().rate becomes what the element plays at (1 when it reads back no usable number) and
      the Media Session position state is reported with it, as for a change made through setPlaybackRate. */
  checkLoadedRate(el) {
    const rate = this.rate, mse = this.plainMse;
    const read = () => { try { return { got: el.playbackRate, def: el.defaultPlaybackRate }; } catch (e) { return { got: 'throws', def: 'throws' }; } };
    const show = (v) => (typeof v === 'number' ? v : String(v));
    let r = read();
    if (r.got === rate) { this.log('rate.loaded', { rate, got: r.got, def: show(r.def), mse }); return; }
    const first = show(r.got);
    let e = 'readback';
    try { el.defaultPlaybackRate = rate; el.playbackRate = rate; } catch (x) { e = (x && x.name) || 'Error'; }
    r = read();
    if (r.got === rate) { this.log('rate.loaded', { rate, got: r.got, def: show(r.def), mse, first, rewritten: true }); return; }
    const now = typeof r.got === 'number' && r.got > 0 && Number.isFinite(r.got) ? r.got : 1;
    this.noteRate(now);
    this.log('rate.error', { rate, at: 'loaded', e, got: show(r.got), def: show(r.def), first, mse });
    if (this.el === el && !this.destroyed) this.updatePosition(true);
  }

  /** A promise for a call that does not change the pending track change (superseded, clamped at an end, the same
      target): false once that change has an outcome (committed, cancelled, failed, new playlist, destroy). */
  waitJump(j) { return new Promise((resolve) => j.waiters.push(() => resolve(false))); }

  /** The pending change `j` has its outcome: 'ok' (true), 'false', or 'error' (rejects with `err`). Every call it took
      over resolves false now, after the outcome (a commit's trackchange has been dispatched). */
  settleJump(j, how, err) {
    if (j.settled) return;
    j.settled = true;
    if (this.jumping === j) this.jumping = null;
    if (how === 'error') j.reject(err); else j.resolve(how === 'ok');
    const ws = j.waiters; j.waiters = [];
    for (const w of ws) w();
  }

  /** Drop a pending track change without a trackpending event (a new playlist or destroy takes over). */
  cancelJump() {
    const j = this.jumping;
    if (!j) return;
    ++this.jumpGen;
    try { j.ctl && j.ctl.abort(); } catch (e) {}
    this.settleJump(j, 'false');
  }

  /** The playhead itself entered the pending target (the prefetch was quicker than the jump's own open): the change is
      done. Called before that trackchange is dispatched (no pending target in it); returns the jump to settle after. */
  arriveJump() {
    const j = this.jumping;
    if (!j || j.index !== this.index) return null;
    /* Its source already failed (e.g. 422 after the buffered head): not done, the jump's own open goes on and commits. */
    if (this.failure && this.failure.index === this.index) return null;
    this.jumping = null;
    ++this.jumpGen;                                // the jump's open, if it still completes, stops at its check
    try { j.ctl && j.ctl.abort(); } catch (e) {}
    this.log('jump.arrived', { to: j.index });
    return j;
  }

  /** Explicit track change on the same element: the target is decoded (or taken from the prefetched
      next track), everything buffered is replaced through the seek transaction. While its source opens, the target is
      pending: state().pendingIndex, and a 'trackpending' event in the same call ({ index, track, from }; index null
      when the change ended without committing and nothing newer replaced it).
      Promises: the call that started the change that finally happens resolves true when it commits (after its
      trackchange), or rejects when it fails, as a single call always did. Every other call made while it was pending
      (superseded, clamped at an end, the same target again) resolves false, but only once that change has an outcome:
      committed, cancelled, failed, a new playlist or destroy. A call that steps back onto the track still playing
      cancels the change and resolves true. */
  jumpTo(i) {
    if (!this.el || this.openingPlaylist() || i < 0 || i >= this.tracks.length) return this.jumping ? this.waitJump(this.jumping) : Promise.resolve(false);
    this.stopEndSettle('jump', true);
    const prev = this.jumping;
    if (prev && prev.index === i) return this.waitJump(prev);
    if (prev && i === this.index) {
      /* Stepped back onto the track still playing before the change committed: nothing to load or restart. */
      this.cancelJump();
      this.log('jump.cancel', { to: i });
      this.emit('trackpending', { index: null, track: null, from: this.index });
      return Promise.resolve(true);
    }
    /* Own generation for jump requests: the prefetch stays valid until a jump actually commits, so a
       failed jump never strands it. */
    const gen = ++this.jumpGen, loadGen = this.loadGen;
    const j = { gen, index: i, ctl: typeof AbortController !== 'undefined' ? new AbortController() : null,
      promise: null, resolve: null, reject: null, waiters: [], settled: false, superseded: false, changed: false };
    j.promise = new Promise((resolve, reject) => { j.resolve = resolve; j.reject = reject; });
    if (prev) {
      /* The newer target takes over the older call: it resolves false once this change has its outcome. */
      prev.superseded = true;
      try { prev.ctl && prev.ctl.abort(); } catch (e) {}
      j.waiters.push(...prev.waiters, () => prev.resolve(false));
      prev.waiters = [];
    }
    this.jumping = j;
    /* Complete before the event: a listener may call any command (jumpTo / previous get this change to wait on). */
    this.emit('trackpending', { index: i, track: this.tracks[i], from: this.index });
    if (this.jumping !== j || j.settled || gen !== this.jumpGen || loadGen !== this.loadGen || this.destroyed || !this.el) {
      /* The listener moved on (newer jump, cancel, new playlist, destroy): nothing to start; j was settled or taken over. */
      if (!j.settled && !j.superseded) this.settleJump(j, 'false');
      return j.promise;
    }
    this.runJump(i, j).then((ok) => {
      if (j.settled || j.superseded) return;
      this.settleJump(j, ok ? 'ok' : 'false');
      if (!ok && !j.changed) this.emit('trackpending', { index: null, track: null, from: this.index });
    }, (e) => {
      if (j.settled || j.superseded) return;      // only a newer call (or a new playlist / destroy, settled already) makes it false
      this.settleJump(j, 'error', e);              // decided before the event: a listener retrying does not change it
      if (!j.changed) this.emit('trackpending', { index: null, track: null, from: this.index });
    });
    return j.promise;
  }

  async runJump(i, j) {
    const gen = j.gen, loadGen = this.loadGen;
    /* seekHead on: the record says whether the target's head is already fetched (seg, S7); off: no field, as before. */
    const segOf = (t) => !!(t && t.index === i && t.src && t.src.ready(0, Math.min(t.src.frames, Math.round(this.headSec() * this.sr))));   // the cap's own head
    if (!this.o.warmPrevious) this.log('jump', this.o.seekHead ? { to: i, seg: segOf(this.nextTrack) } : { to: i });   // option off: the record, then nextTrack read, as before (W1)
    const next = this.nextTrack && this.nextTrack.index === i && this.nextTrack.src ? this.nextTrack : null;
    /* warmPrevious: a warm track whose first segment is cached is taken like a prefetched next track; any other warm
       (another target, or this one not complete: info or first segment still to come) is dropped at the press, and the
       target's info is asked anew at once (W4, W5). */
    const w = this.warm, warmed = !next && w && w.index === i && this.warmHit(w) ? w : null;
    if (w && !warmed) this.dropWarm('press');
    const pre = next || warmed;
    if (this.o.warmPrevious) {
      const hit = next ? 'prefetch' : warmed ? 'warm' : 'none';
      this.log('jump', this.o.seekHead ? { to: i, hit, seg: segOf(pre) } : { to: i, hit });
    }
    let src = pre ? pre.src : null;
    if (!src) src = await this.openSource(i, j.ctl ? j.ctl.signal : undefined);
    if (gen !== this.jumpGen || loadGen !== this.loadGen || !this.el) { if (!pre) src.close(); return false; }
    if (warmed) { this.warm = null; src.warm = false; }   // an ordinary source from here (its info's length, 409 as usual)
    else this.dropWarm('jump');
    if (this.jumping === j) this.jumping = null;   // committing: trackchange listeners see no pending target (settled after)
    ++this.trackGen;
    const dec = { src, frames: src.frames };
    this.dropTrackSources(src);
    src.priority = 0;
    this.failure = null;
    const el = this.el;
    if (!this.sb) {
      /* Before the first load's MediaSource opened: the run starts on this track at 0 when it opens. */
      this.nextTrack = null;
      this.cur = { index: i, src: dec.src, frames: dec.frames, baseF: 0 };
      this.index = i;
      this.openStart = 0; this.seekTarget = null;
      this.resetClips();
      if (this.prefetchFailed === i) this.prefetchFailed = -1;
      j.changed = true;
      this.emit('trackchange', { index: i, track: this.tracks[i], cause: 'jump' });
      this.updateMediaSession(true);
      return true;
    }
    if (this.resumeAt != null && !this.want && this.run && this.run.silence) {
      /* Paused into silence (or after its cap): switch the track, the element keeps playing silence; play() starts it
         at 0. Only while the encoder runs silence: after an external pause the run still reads the old track's source,
         which the switch closes, so that case takes the normal path below. */
      this.nextTrack = null;
      this.cur = { index: i, src: dec.src, frames: dec.frames, baseF: 0 };
      this.index = i;
      this.resumeAt = 0;
      this.atEnd = false;
      this.resetClips();
      if (this.prefetchFailed === i) this.prefetchFailed = -1;
      j.changed = true;
      this.emit('trackchange', { index: i, track: this.tracks[i], cause: 'jump' });
      this.updateMediaSession(true);
      return true;
    }
    const lost = this.drainLost(this.drain);
    this.drain = null;
    this.resumeAt = null;   // an external pause's anchor belongs to the old track; the jump seeks the new one to 0
    if (!el.paused) { this.internal = true; this.pauseElement(); }
    this.nextTrack = null;
    this.cur = { index: i, src: dec.src, frames: dec.frames, baseF: 0 };
    this.index = i;
    this.resetClips();
    this.restart(0, 'jump');
    this.seekSrc(0);
    this.resumePending = this.want;
    if (this.prefetchFailed === i) this.prefetchFailed = -1;
    /* The cancelled drain's outcome is applied before trackchange: a listener that plays or seeks there acts on the
       state after it, and nothing stale is applied over its command afterwards. */
    if (lost.length) this.sessionLost(lost, 0);
    else if (!this.want && this.keepWanted) this.enterSilence(0);
    j.changed = true;
    this.emit('trackchange', { index: i, track: this.tracks[i], cause: 'jump' });
    this.updateMediaSession(true);
    this.tryResume();
    return true;
  }

  /** Switch PEQ: `profile` is a parsed profile ({preampDb, filters}) or null for bypass. Applied through
      a paused transaction: pause, re-render from the playhead with the new profile, resume once
      buffered. While the page is hidden and playing, the change waits for the page to become visible:
      on the lock screen the user cannot switch anyway, and the one switch tried there was followed by
      the page being suspended (engine and prototype alike). */
  setProfile(profile) {
    /* Hidden (lock screen) and playing — or really paused under variant C, where a switch would
       re-render on the lock screen — wait until the page is visible (I6). */
    if (this.el && hidden() && (this.want || this.contextPaused())) {
      this.deferredProfile = profile || null;
      this.log('peq.deferred', { visibility: document.visibilityState });
      this.emit('peqdeferred', {});
      return;
    }
    this.deferredProfile = undefined;
    this.profile = profile || null;
    this.logIgnoredPeq(this.profile);
    this.resetClips();
    if (!this.el || !this.run) return;
    if (this.resumeAt != null && !this.want) { this.emit('peqswitch', { at: this.resumeAt }); this.emit('peqeffective', { at: this.resumeAt }); return; }   // applied at resume
    /* Played to the end (also without the keep-alive): nothing to re-render; the replay from the start
       renders with the new profile. Re-rendering at the end would drop the ended state. */
    if (this.atEnd && !this.want) { this.emit('peqswitch', { at: this.duration }); this.emit('peqeffective', { at: this.duration }); return; }
    this.switchByTransaction();
  }

  /** Parts of a profile left out because they are outside PEQ_LIMITS (a profile built in code; parseProfile already
      rejects such lines as errors): one record, so a filter that does nothing can be found. */
  logIgnoredPeq(profile) {
    if (!profile) return;
    try { this.logIgnoredPeqUnsafe(profile); } catch (e) { this.log('peq.ignored', { unreadable: true }); }   // a throwing getter
  }
  logIgnoredPeqUnsafe(profile) {
    const fs = Array.isArray(profile.filters) ? profile.filters : [];
    const ignored = [];
    fs.forEach((f, i) => { const why = f && f.on ? filterProblem(f, this.sr) : null; if (why) ignored.push({ i, why }); });
    const preamp = profilePreampDb(profile) !== profile.preampDb && profile.preampDb !== undefined;
    if (ignored.length || preamp || !Array.isArray(profile.filters)) this.log('peq.ignored', { filters: ignored, preamp: preamp || undefined, noFilters: !Array.isArray(profile.filters) || undefined });
  }

  switchByTransaction() {
    const el = this.el, p0 = this.targetNow(), wasPlaying = !el.paused;   // a seek not yet landed: its target
    if (this.drain && !wasPlaying) {
      /* A drain is being measured: settleDrain re-renders with the profile current at that moment. */
      this.pendingSwitch = this.want ? { at: this.drain.p0, transaction: true } : null;
      this.log('peq.switch', { mode: 'merged' });
      this.emit('peqswitch', { at: this.drain.p0 });
      if (!this.want) this.emit('peqeffective', { at: this.drain.p0 });
      return;
    }
    let tok = null;
    const tailRate = this.rate;   // as in pause(): the rate the element paused at
    if (wasPlaying) { this.internal = true; tok = this.pauseElement(); }
    this.anchor(p0, 'peq', wasPlaying, tok, tailRate);
    this.resumePending = this.want;
    this.pendingSwitch = this.want ? { at: p0, transaction: true } : null;
    this.log('peq.switch', { mode: 'transaction', at: +p0.toFixed(3) });
    this.emit('peqswitch', { at: p0 });
    if (!this.want) this.emit('peqeffective', { at: p0 });
    this.tryResume();
  }

  state() {
    const el = this.el, duration = this.duration;
    return {
      ready: !!(el && this.sb && !el.error && !el.seeking && el.readyState >= 3 && !this.seekQueued() &&
        this.bufferedAhead() >= Math.min(this.o.readyAheadSec, Math.max(0, duration - this.srcNow() - 0.05))),
      paused: el ? !this.want : true,
      /* The playlist played to its end (paused there; play() replays the last track). */
      ended: !!this.atEnd,
      /* A PEQ change made while the page is hidden and playing waits until it is visible (I6). */
      peqDeferred: this.deferredProfile !== undefined,
      /* The pause outlasted the keep-alive limit: the page may be suspended now; the lock screen cannot start
         it again until the phone is unlocked (cleared by play()). */
      keepAliveEnded: !!this.keepExpired,
      currentTime: el ? Math.max(0, Math.min(duration, this.heardTime())) : 0,
      duration,
      index: this.index,
      /* A track change requested (next / previous / jumpTo) but not committed yet: its target, else null. Set in the
         same call as the press; index follows when the change commits (trackchange). */
      pendingIndex: this.jumping ? this.jumping.index : null,
      count: this.tracks.length,
      /* Playback speed (setPlaybackRate). */
      rate: this.rate,
      /* The audio the listener needs next is not there yet (PCM segment on its way, backend preparing),
         and what is buffered is (nearly) used up. */
      waiting: this.starving(),
      preparing: this.status() === 'preparing',
      retrying: this.retrying(),
      error: this.failure ? this.failure.code : null,
      status: this.status()
    };
  }

  /** One word for what the listener experiences (statuschange when it changes):
      idle      nothing loaded
      loading   a playlist is being loaded (info read, first audio on its way)
      preparing the backend prepares the file (503 pcm_preparing) and the audio needed now is missing
      buffering playing, but the audio needed now has not arrived (slow network, retries)
      playing   / paused   as the listener sees it (paused also while silence keeps the page alive, and
                after the playlist played to its end: state().ended)
      error     a source failed for good (state().error: the code, e.g. pcm_unsupported); playback
                stopped after the audio that was buffered */
  status() {
    if (this.failure && !this.want) return 'error';
    if (this.loading) return this.loading.preparing ? 'preparing' : 'loading';
    if (!this.el) return this.failure ? 'error' : 'idle';
    if (!this.want) return 'paused';
    /* Never "playing" while no sound comes out: neither while starved of audio nor while the clock stands. */
    if (this.starving() || this.stalled()) return this.cur && this.cur.src && this.cur.src.preparing ? 'preparing' : 'buffering';
    return 'playing';
  }

  /** The listener wants to hear something, but the element clock has not moved for stallSec. */
  stalled() {
    const p = this.progress;
    return !!(p && this.want && this.el && !this.silence && !this.playedOut() && performance.now() - p.at >= this.o.stallSec * 1000);
  }

  /** Everything of the last playable track is appended, the end of the stream signalled, and the clock
      stands at the end of it: the playlist has played out (the element should have ended). */
  playedOut() {
    const el = this.el, run = this.run;
    return !!(el && this.eos && run && run.done && !run.silence && !this.silence && !this.held.length && !this.queue.length
      && !el.seeking && this.seekTarget == null && !this.resumePending && !this.drain && el.currentTime * this.sr >= this.appendedEnd - 0.25 * this.sr);
  }

  /** The playlist has played to its end (the element's ended event, or the watchdog when it does not come).
      Like a pause: the page is kept alive for a while (direction A, up to pauseKeepAliveSec) so the lock
      screen can still start it again; the position shows the end, play() replays the last track. */
  finished(why) {
    if (this.atEnd || !this.el) return;
    const was = this.want, ms = why === 'element' ? this.o.endSettleMs : 0;
    ++this.playGen;
    this.want = false; this.resumePending = false; this.internal = false;
    if (this.silence) this.exitSilence('ended');
    if (!ms) this.pauseElement();
    this.atEnd = true;
    if (ms) {
      /* Publish the end now. Arm the timer first so an event listener can cancel it synchronously. */
      this.keepWanted = false;
      this.endSettle = { was, since: performance.now(), timer: this.timers.after(ms, () => this.stopEndSettle(null, true)) };
      this.log('endsettle.start', { ms });
    }
    this.log('ended', { why, ct: this.ctr() });
    this.emit('ended');
    if (was) this.emit('pause');
    if (!ms) this.finishEndKeepAlive(was);
    this.refreshStatus();
    this.updateMediaSession();
  }

  finishEndKeepAlive(was, since) {
    this.keepWanted = was;
    if (was) {
      this.keepSince = since ?? performance.now();
      if (this.silenceKeepAlive()) this.enterSilence(0);
    }
  }

  stopEndSettle(command, apply = false) {
    const settle = this.endSettle;
    if (!settle) return;
    this.endSettle = null;
    this.timers.clear(settle.timer);
    const ms = Math.round(performance.now() - settle.since);
    /* Navigation needs the usual paused/keep-alive state before it runs. Replay and load/teardown
       already take over the element and can skip entering silence. */
    if (apply) {
      this.pauseElement();
      this.finishEndKeepAlive(settle.was, settle.since);
    }
    if (command) this.log('endsettle.cancel', { command, ms });
    else this.log('endsettle.finish', { ms });
  }

  /** From tick: follow the element clock; when playback is wanted but stands for stuckSec, record why and
      push the part that is stuck again (at most every stuckSec). Every case ends in a definite state:
      sound again, buffering (waiting for data, shown as paused on the lock screen), the end, or an error. */
  checkStalled() {
    const el = this.el, now = performance.now();
    if (!el || !this.want || this.silence) { this.progress = null; return; }
    const ct = el.currentTime;
    if (!this.progress || this.progress.ct !== ct) { this.progress = { ct, at: now, kicked: 0 }; return; }
    const p = this.progress;
    if (now - p.at < this.o.stuckSec * 1000 || now - p.kicked < this.o.stuckSec * 1000) return;
    p.kicked = now;
    if (this.playedOut()) {
      /* Not a stuck stream: the end. Signal it again if the source was reopened; if it is ended and the
         element still does not end, end here. */
      if (this.ms.readyState === 'open') { this.log('eos.again', { ct: +ct.toFixed(3) }); this.enqueue({ type: 'eos' }); }
      else this.finished('watchdog');
      return;
    }
    /* Normal waits (a segment on a slow network, the backend preparing a file, an element seeking while
       its data arrives) also stand the clock: those are only reported (rate-limited) — what is pushed
       again is what cannot get going by itself. */
    const src = this.cur && this.cur.src, run = this.run;
    const diag = { ct: +ct.toFixed(3), pos: +this.srcNow().toFixed(3), dur: +this.duration.toFixed(3), elPaused: el.paused, seeking: el.seeking, rs: el.readyState,
      target: this.seekTarget, pending: this.resumePending, drain: !!this.drain, ahead: +this.bufferedAhead().toFixed(2), appEnd: +(this.appendedEnd / this.sr).toFixed(3),
      run: run ? { f: +(run.f / this.sr).toFixed(3), frames: +(run.frames / this.sr).toFixed(3), blocked: run.blocked, waitNext: !!run.waitNext, done: run.done } : null,
      q: this.queue.length, eos: this.eos, src: src && src.state ? src.state() : null, pool: this.pcmPool.active };
    if (!p.loggedAt || now - p.loggedAt > 15000) { p.loggedAt = now; this.log('stuck', diag); }
    const t = this.seekTarget;
    /* A seek that did not happen (clock elsewhere, not seeking: e.g. clamped), or one that does not
       complete although the target's audio is buffered: issue it again. Seeking while the data is still
       on its way is normal waiting. */
    if (t != null && ((!el.seeking && Math.abs(el.currentTime - t) > 0.05) || (el.seeking && this.bufferedAtTimeline(t) && now - p.at > 2 * this.o.stuckSec * 1000))) {
      this.log('stuck.reseek', { target: t, seeking: el.seeking });
      this.seekElement(t);
    }
    if (src && src.pump) src.pump();               // respects the source's own Retry-After / backoff
    if (!run && this.cur) { this.restart(Math.max(0, this.heardTime()), 'stuck'); this.seekSrc(this.heardTime()); this.resumePending = true; }
    this.fill();
    this.tryResume();
    this.refreshStatus();
  }

  /** The encoder has waited for audio that has not arrived for a while (not the short wait for the first
      segment after every seek) and what is buffered is (nearly) used up. */
  starving() {
    const r = this.run;
    return !!(r && r.blocked && this.el && !this.silence && performance.now() - r.blockedAt >= this.o.starvingAfterMs && this.bufferedAhead() < 1);
  }

  /** Network requests for the current track are failing and being retried. */
  retrying() {
    if (this.loading) return !!this.loading.retrying;
    const s = this.cur && this.cur.src;
    return !!(s && s.failures > 0);
  }

  /** Emit statuschange when the status (or retrying) changed; keep the lock screen in line with it. */
  refreshStatus() {
    const st = this.status(), rt = this.retrying();
    if (st === this.lastStatus && rt === this.lastRetrying) return;
    const prev = this.lastStatus;
    this.lastStatus = st; this.lastRetrying = rt;
    this.log('status', { status: st, prev, retrying: rt || undefined });
    this.emit('statuschange', { status: st, prev, retrying: rt, error: this.failure ? this.failure.code : null });
    this.updateMediaSession();
  }

  /** The first upcoming track (the one the playhead enters next). Assigning replaces the whole queue. */
  get nextTrack() { return this.upcoming[0] || null; }
  set nextTrack(v) { this.upcoming = v ? [v] : []; }

  get duration() { return this.cur ? this.trackFrames(this.cur) / this.sr : 0; }
  /** A track's length: its source's exact frame count (backend info.total_frames, or the decoded length). */
  trackFrames(t) {
    const f = t.src && t.src.frames > 0 ? t.src.frames : t.frames;
    if (f !== t.frames && !t.mismatchLogged) { t.mismatchLogged = true; this.log('duration.mismatch', { index: t.index, frames: t.frames, srcFrames: t.src && t.src.frames }); }
    return f;
  }
  get frames() { return this.cur ? this.trackFrames(this.cur) : 0; }
  get source() { return this.cur ? this.cur.src : null; }
  get element() { return this.el; }
  get base() { return this.cur ? this.cur.baseF / this.sr : 0; }
  /** Position of the element clock within the current track. */
  srcNow() { return this.el ? this.el.currentTime - this.base : 0; }
  /** Where the element is going: a seek's target until it lands, else the element's position (track seconds). */
  targetNow() { return this.el && this.seekTarget != null ? this.seekTarget - this.base : this.srcNow(); }

  /** The position subtitles and the playhead should show. While a post-pause drain is being measured
      the element's clock is frozen at the command position but the already-rendered audio keeps
      playing, so the heard position keeps advancing (bounded by the accepted drain range). */
  heardTime() {
    if (this.atEnd && !this.want) return this.duration;
    if (this.resumeAt != null && !this.want) return this.resumeAt;
    const d = this.drain;
    /* A seek not yet landed: its target, however close the clock is (a new playlist's start, a
       clamped or queued seek). */
    if (!d) {
      const pos = this.el ? this.targetNow() : 0;
      return this.o.endPadPackets && this.index === this.tracks.length - 1 ? Math.min(this.duration, pos) : pos;
    }
    /* The tail plays at the rate the drain started with (d.rate: it was rendered before the pause); the drainMaxSec bound
       is on the wall-clock measurement.
       It never passes the end of the audio buffered from p0 (d.reach, as settleDrain), so the position does not jump back
       when the drain settles. */
    const heard = d.p0 + wallToMedia(Math.min(((d.t1 || performance.now()) - d.t0) / 1000, this.o.drainMaxSec), d.rate);
    return Math.min(this.duration, d.reach != null && heard > d.reach ? d.reach : heard);
  }

  /** Two-level clipping status for the current profile: 'r' = clearly over (profile gain above 0 dB
      or samples above full scale), 'y' = possible (headroom < 1 dB or samples above −0.2 dBFS). */
  clipStatus() {
    const pk = this.profile ? this.profilePeak(this.profile) : null;
    const c = this.clips;
    let level = 'ok';
    if (c.over > 0 || (pk && (pk.db > 0.005 || Number.isNaN(pk.db)))) level = 'r';   // NaN: not computable
    else if (c.near > 0 || (pk && pk.db > -1)) level = 'y';
    return { level, peakDb: pk ? +pk.db.toFixed(2) : null, peakHz: pk ? Math.round(pk.f) : null, over: c.over, overAt: c.overAt, near: c.near, nearAt: c.nearAt };
  }

  destroy() {
    this.stopEndSettle('destroy');
    this.destroyed = true;
    this.reloading = null;
    ++this.loadGen;
    this.timers.clear(this.timer);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    this.cancelJump();
    this.closeOpening();
    this.teardown();
    this.stopKeepContext();
    this.clearMediaSession();
    try { if (this.audioSessionWatched) this.audioSessionWatched.removeEventListener('statechange', this.onAudioSession); } catch (e) {}
    this.audioSessionWatched = null;
    this.timers.close();
  }

  /* ---------------- transactions: anchor, drain, seek checks ---------------- */

  /** Re-render from p0 (current track) and seek there while paused. When the element was playing,
      WebKit keeps playing the audio it has already rendered past currentTime and completes this seek
      only once the pause has taken effect; settleDrain then moves the anchor forward by that measured
      delay. The measurement runs on audio that is already buffered; the re-render follows once the
      drain is known, so nothing is removed while the tail still plays. `rate`: the rate the element paused at (the
      tail's rate, taken by the caller when it paused the element). `reach`: how far the tail can possibly go, taken
      before anything is re-rendered (reachFrom); only at a rate other than 1 (at 1 nothing is read or bounded: the
      drain is used as before the rate existed; whether WebKit's buffered ranges are contiguous at append boundaries,
      which the bound relies on, has no device reading). */
  anchor(p0, why, measureDrain, tok = null, rate = this.rate) {
    if (measureDrain && this.bufferedAt(p0)) {
      this.startDrain({ p0, why, tok, rate, reach: rate !== 1 ? this.reachFrom(p0) : null });
      this.seekSrc(p0);
      return;
    }
    const reach = measureDrain && rate !== 1 ? this.reachFrom(p0) : null;
    this.restart(p0, why);
    if (measureDrain) this.startDrain({ p0, why, tok, rendered: true, rate, reach }); else this.drain = null;
    this.seekSrc(p0);
  }

  /** The furthest track position the tail of a pause at t can have reached: the end of the audio buffered contiguously
      from t (the renderer cannot have played what was not buffered when the element paused), less DRAIN_REACH_MARGIN_SEC,
      never before t. Null when t is not in a buffered range (nothing to bound by; the drain is used as before). */
  reachFrom(t) {
    const b = this.sb ? this.sb.buffered : null, tl = t + this.base;
    if (!b) return null;
    for (let i = 0; i < b.length; i++) if (tl >= b.start(i) - 0.01 && tl <= b.end(i)) return Math.max(t, b.end(i) - this.base - DRAIN_REACH_MARGIN_SEC);
    return null;
  }

  /** Start measuring the post-pause drain. If the measuring seek never completes (e.g. the audio at p0
      was evicted after the check), give up after the sanity bound and re-render at p0. */
  startDrain(d) {
    d.t0 = performance.now();
    /* The rate the element played at when it was paused (anchor's caller took it then): the tail already handed to the
       output was rendered at it, so the drain (wall time) converts to a media distance at this rate, whatever the rate
       is set to meanwhile, a 'pause' listener included. */
    if (d.rate == null) d.rate = this.rate;
    d.signals = [];
    d.ctx = this.drainContext();
    d.ctxState0 = this.keepCtx ? this.keepCtx.ctx.state : null;
    this.drain = d;
    this.timers.clear(this.drainTimer);
    this.drainTimer = this.timers.after(Math.round((this.o.drainMaxSec + 0.25) * 1000), () => {
      if (this.drain !== d || !this.el) return;
      this.log('drain.timeout', { why: d.why });
      this.drainLate(d, performance.now());
      if (d.signals.length) this.log('drain.untrusted', { why: d.signals.slice(), measuredMs: null, usedMs: 0, timeout: true });
      this.drain = null;
      const lost = this.drainLost(d);
      if (lost.length) { this.sessionLost(lost, d.p0); return; }
      if (this.keepWanted && !this.want && this.silenceKeepAlive()) { this.enterSilence(d.p0); return; }
      this.restart(d.p0, d.why + '.timeout');
      this.seekSrc(d.p0);
      this.tryResume();
    });
  }

  /** Something during the drain shows the audio session being taken or interrupted (iPhone + AirPods: another device
      took the route; the measuring seek then completes only after the interruption, 938–1214 ms): the measured time is
      not audio still playing, so it is not added to the resume point (rather repeat than skip). */
  drainSignal(why, notThisDrain) {
    /* The recent trusted drains may belong to the route that was just taken: forget them (rather repeat than skip). */
    this.trustedDrains = null;
    const d = this.drain;
    if (d && !notThisDrain && !d.signals.includes(why)) d.signals.push(why);
  }

  /** The drain's own 'pause' event came more than drainLateEventMs after pause(), or has not come by `now` and that is
      already longer (the event comes before the measuring seek's 'seeked' in the same task queue, so it is late). */
  drainLate(d, now) {
    const lim = this.o.drainLateEventMs;
    if (!(lim > 0) || d.signals.includes('late-pause-event')) return;
    const late = d.evAt != null ? d.evAt - d.t0 > lim
      : d.tok != null && (this.ownPauseQ || []).includes(d.tok) && now - d.t0 > lim;
    if (late) { d.evPending = d.evAt == null || undefined; d.signals.push('late-pause-event'); this.trustedDrains = null; }
  }

  /** What else is going on while a drain is measured (diagnostics of its accuracy). */
  drainContext() {
    let sbUpd = false; try { sbUpd = !!(this.sb && this.sb.updating); } catch (e) {}
    return { upd: sbUpd, q: this.queue.length, ahead: +this.bufferedAhead().toFixed(1), rs: this.el ? this.el.readyState : null, hid: hidden() || undefined };
  }

  settleDrain() {
    const d = this.drain;
    if (!d || !this.el) return;
    this.drain = null;
    this.timers.clear(this.drainTimer);
    const measured = ((d.t1 || performance.now()) - d.t0) / 1000;
    const evMs = d.evAt != null ? Math.round(d.evAt - d.t0) : null;
    this.drainLate(d, d.t1 || performance.now());
    const rec = { ms: Math.round(measured * 1000), why: d.why, firstCt: d.ct1 != null ? +d.ct1.toFixed(3) : null, at0: d.ctx, at1: d.ctx1, late: d.late, evMs, evPending: d.evPending, as: this.asState() };
    if (d.rate !== 1) rec.rate = d.rate;   // only at another rate: the record at 1 is as before
    this.log('drain', rec);
    /* Which drain to use. A session signal: none (resume at p0). No signal, longer than drainTrustMaxMs but within the
       drainMaxSec sanity bound: the median of the recent trusted drains (none yet: 0). Otherwise the measurement and its
       bounds, as before. All of these are wall time (the bounds judge the measurement itself); the result becomes a media
       distance only where it is added to p0, at the drain's rate (wallToMedia: at 1 the arithmetic of before). */
    let dt = measured, trusted = true;
    if (d.signals.length) { dt = 0; trusted = false; }
    else if (this.o.drainTrustMaxMs > 0 && measured * 1000 > this.o.drainTrustMaxMs && measured <= this.o.drainMaxSec) {   // past drainMaxSec: kept at p0 as before
      const r = (this.trustedDrains || []).slice().sort((a, b) => a - b);
      dt = r.length ? r[(r.length - 1) >> 1] : 0; trusted = false;   // an even count: the lower of the two middle ones
    }
    if (!trusted) this.log('drain.untrusted', { why: d.signals.length ? d.signals.slice() : ['long'], measuredMs: Math.round(measured * 1000), usedMs: Math.round(dt * 1000) });
    const ok = trusted ? dt >= this.o.drainMinSec && dt <= this.o.drainMaxSec : dt > 0;
    if (trusted && ok) { (this.trustedDrains = this.trustedDrains || []).push(dt); if (this.trustedDrains.length > 9) this.trustedDrains.shift(); }
    /* The audio session was taken during this pause's drain: another device took the route (a second system pause, with
       no play between), the system paused the element, or variant C's context was interrupted. Not a user pause: no
       keep-alive (it would take the route back), resume at p0 through a seek transaction. A late own pause event alone
       is not enough (seen only together with a second system pause; alone it can be a busy main thread). */
    const lost = this.drainLost(d);
    const intoSilence = !lost.length && this.keepWanted && !this.want && this.silenceKeepAlive();
    if (!lost.length && !ok && d.rendered && !intoSilence) return;    // already re-rendered at p0: stay there
    const r = d.rate;
    let p1 = ok ? d.p0 + wallToMedia(dt, r) : d.p0;
    if (ok && trusted) { const g = this.gridStop(d.p0, dt, r); if (g != null) p1 = g; }
    else if (ok) {
      /* The recent drains instead of a long one: never later than what the measurement itself would have given
         (with the grid anchor that can be earlier than p0 + the recent drains). */
      const g = this.gridStop(d.p0, measured, r);
      p1 = Math.min(p1, g != null ? g : d.p0 + wallToMedia(measured, r));
    }
    /* The tail cannot have gone past the audio buffered contiguously from p0 when the element paused (d.reach, set only
       at a rate other than 1): an estimate beyond it (a drain inflated by the renderer running dry, more so at a rate
       above 1) is clamped there, rather repeat than skip. So at such a rate a crossing into the next track below needs
       that part of the next track buffered. At 1: as before the rate existed. */
    if (d.reach != null && p1 > d.reach) {
      this.log('drain.clamp', { want: +p1.toFixed(3), at: +d.reach.toFixed(3) });
      p1 = d.reach;
    }
    /* The tail may have run past the end of this track into the next one (contiguous timeline): then
       the next track is where the listener is. */
    if (p1 >= this.duration) {
      /* Through every appended track the tail crossed (several, after very short ones). */
      const tl = p1 * this.sr + this.cur.baseF;
      while (this.upcoming.length && this.upcoming[0].state === 'appending' && tl >= this.upcoming[0].baseF) this.promoteNext();
      p1 = (tl - this.cur.baseF) / this.sr;
    }
    p1 = Math.max(0, Math.min(this.duration - 0.3, p1));
    if (lost.length) { this.sessionLost(lost, p1); return; }   // p0 (signals), in the track it is in
    if (intoSilence) { this.enterSilence(p1); return; }
    this.restart(p1, d.why + '.drain');
    this.seekSrc(p1);
  }

  /** The signals of drain d that say the audio session was taken (see settleDrain), [] if none or the intent is playing.
      The one rule for every way a drain ends: settled, timed out, or dropped by a seek or a track switch. */
  drainLost(d) {
    return !d || this.want ? [] : d.signals.filter((s) => s === 'element-paused' || s === 'context-interrupted' || s === 'audio-session' || (s === 'system-pause' && !d.playDuring));
  }

  /** The audio session was taken during a pause's drain (see settleDrain): treated like an external pause. No
      keep-alive, the resume point is kept for a seek transaction, and system 'pause' actions until the next play() are
      only logged. */
  sessionLost(via, at) {
    /* Decided while paused; a trackchange listener (the tail crossed into the next track, settleDrain) may have played
       since: then that command stands. */
    if (this.want) { this.log('session.lost.skipped', { via }); return; }
    this.endSeekRetry();
    const t = Math.max(0, Math.min(this.duration - 0.3, at));
    this.log('session.lost', { via, at: +t.toFixed(3), as: this.asState() });
    this.keepWanted = false;
    this.resumeAt = t;
    this.silenceInterrupted = 'session';
    this.updateMediaSession();
  }

  /** navigator.audioSession.state (WebKit: 'active' / 'inactive' / 'interrupted'), for the log only; undefined where
      there is none. */
  asState() {
    try { const a = typeof navigator !== 'undefined' ? navigator.audioSession : null, st = a && a.state; return typeof st === 'string' ? st : undefined; } catch (e) { return undefined; }
  }

  /** navigator.audioSession 'statechange': logged (at most audioSessionLogMax records), and with audioSessionSignal taken
      as the session taken while the intent is paused (audioSessionChanged). */
  watchAudioSession() {
    try {
      const a = typeof navigator !== 'undefined' ? navigator.audioSession : null;
      if (!a || typeof a.addEventListener !== 'function') return;
      this.onAudioSession = () => {
        const n = this.asLogs = (this.asLogs || 0) + 1, max = this.o.audioSessionLogMax;
        if (n === max + 1) this.log('asession.capped', { max });
        if (n <= max) {
          let kind; try { kind = a.type; } catch (e) {}   // 'kind': 'type' is the record's own
          /* Why the state is not read on the iPhone (not a string there): its type and a short text of it. */
          let raw, stateType, stateText;
          try { raw = a.state; stateType = typeof raw; if (stateType !== 'string') stateText = String(raw).slice(0, 20); } catch (e) { stateType = 'throws'; stateText = String(e && e.name).slice(0, 20); }
          this.log('asession.state', { state: this.asState(), stateType, stateText, kind, hidden: hidden() || undefined, want: this.want, silence: !!this.silence || undefined });
        }
        this.audioSessionChanged();
      };
      a.addEventListener('statechange', this.onAudioSession);
      this.audioSessionWatched = a;
    } catch (e) {}
  }

  /** A 'statechange' of navigator.audioSession (audioSessionSignal). Only while the intent is paused (playing: log only):
      - a pause's drain is being measured: a drain signal ('audio-session'): it settles as the session taken (drainLost);
      - the direction-A silence keep-alive runs (or is starting): stopped now, the session taken (session.lost);
      - otherwise (already taken, keep-alive off or over, variant C's context keeping the page): nothing.
      Variant C is left out after its drain: its context is suspended and resumed around pauses ('pause' mode), which may
      change the session state itself (no data). */
  audioSessionChanged() {
    if (!this.o.audioSessionSignal || this.want || !this.el) return;
    if (this.drain) { this.drainSignal('audio-session'); return; }
    if (this.silence && this.resumeAt != null && !this.silenceInterrupted) {
      const at = this.resumeAt;
      this.exitSilence('session');
      this.pauseElement();
      this.sessionLost(['audio-session'], at);
      this.endPauseHold('session');   // the system pause just before it was the session being taken: not a resume
    }
  }

  /** A system 'pause' action while the intent is paused: resume when paused into silence (the lock screen shows a pause
      button then), otherwise only logged (after an external pause, a session loss, ...). */
  systemPauseWhilePaused() {
    if (this.resumeAt != null && !this.silenceInterrupted) this.play().catch(() => {});
    else this.log('ms.pause.ignored', this.silenceInterrupted ? { after: typeof this.silenceInterrupted === 'string' ? this.silenceInterrupted : 'interrupted' } : undefined);
  }

  /** audioSessionSignal: a system 'pause' while the direction-A silence plays waits audioSessionWaitMs before it resumes
      (systemPauseWhilePaused, decided again then): a statechange in that time is the session taken (audioSessionChanged),
      and the pause is not a resume. Only then: keep-alive over, not in silence, already taken, option off or 0, no
      navigator.audioSession to watch -> at once.
      While it waits: play() / pause() (page or lock screen) end the wait and act at once; another system pause ends it
      too (two presses: nothing); seeks and track switches leave it (the resume then starts at the new position);
      release, teardown and destroy drop it. True when it waits. */
  holdSystemPause() {
    const ms = this.o.audioSessionWaitMs;
    if (!this.o.audioSessionSignal || !(ms > 0) || !this.audioSessionWatched || !this.silence || this.want) return false;   // no audioSession: no statechange can come
    const hold = this.pauseHold = { timer: null, port: null, capDue: null };
    this.log('ms.pause.held', { ms });
    if (this.pauseHold !== hold || this.destroyed) return true;   // a trace listener acted (destroy, play, ...): done
    const end = () => {
      if (this.pauseHold !== hold) return;
      this.endHoldWait(hold);
      this.pauseHold = null;
      this.systemPauseWhilePaused();
      this.capDueAfterHold(hold);   // still paused in the silence (e.g. it was interrupted meanwhile): the cap now
    };
    /* On a hidden page (the lock screen, where this happens) timers fire only about every 2 s, also the worker's: wait
       by the clock between posted messages, which are not throttled; the engine timer stays as a backstop. Tasks already
       queued (the statechange) run between the messages. */
    const t0 = performance.now();
    try {
      if (typeof MessageChannel !== 'undefined') {
        const ch = new MessageChannel();
        hold.port = ch;
        ch.port1.onmessage = () => { if (this.pauseHold !== hold) return; if (performance.now() - t0 >= ms) end(); else ch.port2.postMessage(0); };
        ch.port2.postMessage(0);
      }
    } catch (e) { this.endHoldWait(hold); }   // closes a port that was opened; the engine timer below still ends the wait
    hold.timer = this.timers.after(ms, end);
    return true;
  }

  endHoldWait(hold) {
    if (this.timers) this.timers.clear(hold.timer);
    if (hold.port) { try { hold.port.port1.onmessage = null; hold.port.port1.close(); hold.port.port2.close(); } catch (e) {} hold.port = null; }
  }

  /** End a waiting system pause without acting on it (why: what ended it). A keep-alive cap that came during the wait
      applies now when the silence goes on (a page pause, a second system pause); not when it ends (play, session
      taken, encoder error, reload, teardown). */
  endPauseHold(why) {
    const hold = this.pauseHold;
    if (!hold) return;
    this.pauseHold = null;
    this.endHoldWait(hold);
    this.log('ms.pause.ignored', { after: why, held: true });
    if (why === 'pause') this.capDueAfterHold(hold);
  }

  /** M15 grid anchor. The renderer hands audio to the output in 4096-frame blocks counted from where the element
      started playing; after a pause the audio already handed over (L ms) plays out to the end of its block. So the
      real stop is the first grid point at or after (pause position + L), grid = playOrigin + offset + n·4096 frames.
      The measured drain (time to the first 'seeked') is off by about one block in 17–24 % of pauses on the Mac
      (65–79 ms skips) and sometimes far short (a 109 ms repeat); the grid is exact on the Mac mini and the
      MacBook (±2 ms over 330 events). Only where enabled (gridEnabled) and only when the result agrees with the
      measurement: more than one block earlier than it (a slower output route, e.g. Bluetooth: the grid would
      repeat a lot) or more than 1.5 blocks later (a faster route: the grid would skip; 1.5 lets the 110 ms drain
      under-measurement through) falls back to the measurement. Returns the stop (track seconds) or null.
      Not at another rate (`rate`: the drain's), nor after a rate change since the origin was taken: the block size,
      offset and L are measured at 1 only, and how the time-stretched output is cut into blocks is not known; the
      measured drain (converted at the rate) is used instead, with an anchor.grid record of mode 'off'. */
  gridStop(p0, dt, rate = 1) {
    if (!this.gridEnabled() || !this.el) return null;
    if (rate !== 1 || this.gridRateChanged) {
      this.log('anchor.grid', { mode: 'off', why: 'rate', rate, changed: this.gridRateChanged || undefined });
      return null;
    }
    if (this.playOrigin == null) return null;
    const P = this.o.gridFrames / this.sr, base = this.base;
    const o = this.playOrigin + this.o.gridOffsetMs / 1000, c = p0 + base + this.o.gridLatencyMs / 1000;
    const stop = o + Math.ceil((c - o) / P - 1e-9) * P - base;
    const diff = (stop - (p0 + dt)) * 1000, Pms = P * 1000;
    const use = diff >= -Pms && diff <= 1.5 * Pms;
    this.log('anchor.grid', { mode: use ? 'grid' : 'fallback', L: this.o.gridLatencyMs, stop: +stop.toFixed(4), drainStop: +(p0 + dt).toFixed(4), diffMs: Math.round(diff), origin: +this.playOrigin.toFixed(4) });
    return use ? stop : null;
  }
  gridEnabled() {
    const g = this.o.gridAnchor;
    if (g === true) return true;
    if (g !== 'auto') return false;
    return isMacDesktop() && this.o.pauseKeepAlive !== 'context';
  }

  /** Every pause the engine issues goes through here, so the element's 'pause' event can tell the
      engine's own pauses (possibly dispatched after a newer play()) from external ones. */
  pauseElement() {
    this.dropAttempt();   // S12: every engine pause of the element (transactions, drains, a new playlist) ends a pending resume
    const el = this.el;
    if (!el || el.paused) return null;
    const tok = this.pauseTok = (this.pauseTok || 0) + 1;
    (this.ownPauseQ = this.ownPauseQ || []).push(tok);
    el.pause();
    return tok;
  }
  /** Own pauses whose 'pause' event has not come yet. */
  get ownPauses() { return this.ownPauseQ ? this.ownPauseQ.length : 0; }

  /** Every seek the engine issues goes through here (timeline seconds), so 'seeked' can check that it
      stuck. seekSrc takes a position in the current track. */
  /** Seek the element (timeline seconds). WebKit clamps a seek beyond the MediaSource duration to that
      duration, without seek events when nothing changes; the duration only grows as audio is appended. So
      a target beyond it (e.g. deep into a later track of the playlist, far past what is buffered) first
      raises the duration, then seeks — both through the operation queue, after a pending removal. */
  seekElement(t) {
    /* After a restart the element must really seek (WebKit flushes and re-feeds its renderer on a seek): a
       target equal to where the element already is may not do that (suspected for M14 and the swallowed PEQ
       switch K), so it moves on by 1 ms, inside the 8 ms fade-in of the new run. */
    if (this.restarted && this.el && Math.abs(this.el.currentTime - t) < 0.0005) {
      this.log('seek.nudge', { at: +t.toFixed(3) });
      t += 0.001;
    }
    this.restarted = false;
    this.seekTarget = t;
    this.seekAt = performance.now();
    const ms = this.ms;
    if (ms && ms.readyState !== 'closed' && Number.isFinite(ms.duration) && t > ms.duration - 0.001) {
      this.log('seek.extend', { to: +t.toFixed(3), msDuration: +ms.duration.toFixed(3) });
      this.enqueue({ type: 'duration', value: Math.max(this.timelineEnd(), t + 1) });
      this.enqueue({ type: 'seekAbs', value: t });
      return;
    }
    this.setElementTime(t);
  }

  /** Give the element its new position.
      ManagedMediaSource (Safari): the plain assignment, as always — no readings there of seeks that do not start.
      MediaSource fallback (headless Chromium, measured 2026-11-21): a seek the browser does not start (seeking stays
      false right after the assignment) never gets a 'seeked', which is what clears the pending target. Chromium does
      that twice: it ignores a seek 1 ms from where a paused element stands (the nudge above), and drops a seek issued
      while another one is in progress (currentTime back to where the first one started; a seek issued right after
      that drop can be dropped too). Already at the target: it counts as landed (except while a drain is measured by
      the seek's completion). Elsewhere: issue it again at once, then every 50 ms for up to 1 s while it still does not
      start; after that the stall watchdog takes over as before. Each request has its own number: a newer seek, a new
      playlist, leaving silence, a lost session or destroy ends the retries of the older one. Before metadata
      (readyState 0) an assignment only stores the start position: nothing is judged then. */
  setElementTime(t) {
    const el = this.el;
    if (!this.plainMse) { el.currentTime = t; return; }
    this.endSeekRetry();
    this.assignSeek(el, t, this.seekReq, 0);
  }

  /** The current seek request's retries end (a newer request, a new playlist, leaving silence, a lost session...). */
  endSeekRetry() {
    ++this.seekReq;
    if (this.seekRetryTimer != null) { this.timers.clear(this.seekRetryTimer); this.seekRetryTimer = null; }
    const w = this.seekMetaWait;
    if (w) { this.seekMetaWait = null; w.el.removeEventListener('loadedmetadata', w.fn); }
  }

  assignSeek(el, t, req, attempt) {
    const live = () => req === this.seekReq && this.el === el && !this.destroyed && this.seekTarget === t;
    el.currentTime = t;
    /* Before metadata the assignment only stores the default playback start (currentTime reads it back), so nothing is
       judged now. Headless Chromium did not seek there when the metadata came (2026-11-23: a new playlist's saved start,
       readyState 1, currentTime 0, not seeking, no seek events, until the stall watchdog re-issued it ~4 s later): judge
       it once, when the metadata is there. A browser that does seek then is seeking at that point: left alone. */
    if (el.readyState < 1) {
      if (!live()) return;
      const fn = () => { this.seekMetaWait = null; if (el.readyState >= 1) this.judgeSeek(el, t, req, attempt, live); };
      el.addEventListener('loadedmetadata', fn, { once: true });
      this.seekMetaWait = { el, fn };   // removed when the request ends (endSeekRetry): one listener at most
      return;
    }
    this.judgeSeek(el, t, req, attempt, live);
  }

  /** After an assignment (MediaSource fallback, metadata there): landed, or issued again (see setElementTime). */
  judgeSeek(el, t, req, attempt, live) {
    if (el.seeking || !live()) return;
    const ct = el.currentTime;
    if (Math.abs(ct - t) <= 0.05) {
      if (this.drain && !this.drain.t1) return;
      this.seekTarget = null;
      this.log('seek.unstarted', { target: +t.toFixed(3), ct: +ct.toFixed(3), landed: true, attempt });
      return;
    }
    this.log('seek.unstarted', { target: +t.toFixed(3), ct: +ct.toFixed(3), landed: false, attempt });
    if (!live()) return;                           // a trace listener seeked elsewhere, reloaded or destroyed
    if (attempt === 0) { this.assignSeek(el, t, req, 1); return; }
    if (attempt >= 21) return;
    this.seekRetryTimer = this.timers.after(50, () => {
      this.seekRetryTimer = null;
      if (!live() || el.seeking) return;
      this.assignSeek(el, t, req, attempt + 1);
    });
  }

  /** Where the current track (and a next track already being appended) ends on the timeline (seconds). */
  timelineEnd() {
    let end = this.cur ? (this.cur.baseF + this.trackFrames(this.cur)) / this.sr : 0;
    for (const nt of this.upcoming) if (nt.state === 'appending' && nt.baseF != null) end = Math.max(end, (nt.baseF + nt.frames) / this.sr);
    return end;
  }

  /** Keep the MediaSource duration at least to the end of the current (and appending next) track, so
      seeks anywhere in it are not clamped. */
  ensureDuration() {
    const ms = this.ms, end = this.timelineEnd();
    if (ms && ms.readyState !== 'closed' && end > 0 && !(ms.duration >= end)) this.enqueue({ type: 'duration', value: end });
  }
  seekSrc(t) { this.seekElement(t + this.base); }

  /** WebKit race: a seek issued right after pause() can complete with currentTime reset to where the
      pause took effect. Re-issue the seek when it did not stick. `ev`: the 'seeked' event. */
  checkSeek(ev) {
    const el = this.el, t = this.seekTarget;
    if (t == null || !el) return true;
    const d = el.currentTime - t;
    /* The element is playing while its seek lands only on a fresh element's first play: play() is issued in the
       gesture before the queued start seek (saved position) has landed. Its clock then runs from the completion on, and
       when this handler runs late (main-thread work; iPhone 11-21: 65 ms past the target) the clock is past the target by
       about that delay: the seek landed. Re-seeking would jump back while playing. Allowed: the time since the 'seeked'
       event was created, plus the usual 50 ms. A paused element (every seek transaction, the race above) is unchanged. */
    if (d > 0.05 && !el.paused) {
      /* The handler's delay is wall time; the clock ran by the rate(s) in it (ran.media: at 1 the delay itself). The 50 ms
         is the usual landing tolerance and stays. */
      const ran = this.sinceSeeked(ev);
      if (d <= ran.media + 0.05) {
        this.seekTarget = null;   // before the record: a trace listener's own seek() is not cleared after it
        const rec = { target: +t.toFixed(3), ct: +el.currentTime.toFixed(3), lateMs: Math.round(ran.wall * 1000) };
        if (ran.media !== ran.wall) rec.ranMs = Math.round(ran.media * 1000);   // only when a rate other than 1 was in it
        this.log('seek.late', rec);
        return true;
      }
    }
    if (Math.abs(d) > 0.05) {
      this.log('seek.lost', { target: +t.toFixed(3), ct: +el.currentTime.toFixed(3) });
      this.seekElement(t);                          // (raises the MediaSource duration first if needed)
      return false;
    }
    this.seekTarget = null;
    return true;
  }

  /** Since the 'seeked' event was created (its time stamp): { wall } seconds and { media } seconds the element clock ran
      in that time at the rate(s) then (mediaSpan; equal to wall at 1). Both 0 when the time stamp is not known or not
      after the seek was issued. */
  sinceSeeked(ev) {
    const now = performance.now(), ts = ev && ev.timeStamp;
    if (!(ts > 0 && ts <= now && this.seekAt != null && ts >= this.seekAt)) return { wall: 0, media: 0 };
    return { wall: (now - ts) / 1000, media: this.mediaSpan(ts, now) };
  }

  readyToResume() {
    const el = this.el;
    if (this.ctxGateBlocks()) return false;   // variant C 'pause': the context is being suspended before the element plays
    if (!el || el.error || el.seeking || el.readyState < 3) return false;
    /* No track, a new playlist being set (the old list's audio may still be buffered) or still loading (its first track
       not committed: an abort undoes it): nothing resumes. */
    if (!this.cur || this.reloading || this.loading) return false;
    /* A seek still waiting in the operation queue (behind a removal or a duration change): the element
       is still at the old position, whose audio the removal is about to drop. Resuming now plays on from
       there and the seek never lands (iPhone report 16f83a42). */
    if (this.seekTarget != null && (this.seekQueued() || Math.abs(el.currentTime - this.seekTarget) > 0.05)) return false;
    return this.bufferedAhead() >= Math.min(this.o.resumeAheadSec, Math.max(0, this.duration - this.srcNow() - 0.05));
  }

  tryResume() {
    const el = this.el;
    if (!this.resumePending || !this.want || !el || this.drain || !this.readyToResume()) return;
    const run = this.run;   // seekHead: the run this resume is for (a 'resume' listener may replace it)
    this.resumePending = false;
    this.log('resume', { ct: this.ctr() });
    const gen = this.playGen;
    this.everPlayed = true;
    const lift = this.o.seekHeadLift === 'playing', diag = this.o.diagResumeWork;
    if (!lift && !diag) {
      el.play().catch((e) => this.playFailed(e, gen, el));
    } else {
      /* S12: this resume is one attempt, bound to its own el.play() promise. A later attempt, a restart, pause(), the
         silence or a teardown replaces it (this.resumeAttempt); its fulfilment or refusal then does nothing. */
      const now = performance.now();
      const a = this.resumeAttempt = { el, run: null,
        rw: diag ? { at: now, last: now, snap: null, fills: 0, feeds: 0, frames: 0, feedMs: 0, fillMs: 0, maxGap: 0, depth: 0 } : null };
      const pp = el.play();
      pp.catch((e) => this.playFailed(e, gen, el));
      pp.then(() => this.attemptStarted(a), () => this.attemptEnded(a));
      if (lift && run && run.head && run === this.run && el === this.el && !this.destroyed) { a.run = run; run.head.attempt = a; }
    }
    /* seekHead: only this resume's run is lifted; the rest of it follows from the next fill (tick, append done, data),
       not in this call. With seekHeadLift 'playing' (S12) the lift waits for this attempt's start instead. */
    if (!lift && run && run.head && run === this.run && el === this.el && !this.destroyed) this.liftHead(run, 'resume');
  }

  /** S12: the el.play() promise of resume attempt a is fulfilled. Only the current attempt counts: log its resume.work
      (diagResumeWork), then lift the head of its run (seekHeadLift 'playing') and continue at once. */
  attemptStarted(a) {
    const now = performance.now();
    if (a !== this.resumeAttempt) return;
    this.resumeAttempt = null;
    if (a.el !== this.el || this.destroyed) return;
    /* Paused before the fulfilment ran (its 'pause' event may still be queued): not a start; the run's head falls back to
       the other lifts (review 3). */
    if (a.el.paused) { if (a.run && a.run.head && a.run.head.attempt === a) a.run.head.attempt = null; return; }
    const rw = a.rw;
    if (rw) {
      /* The window ends at the entry of the last 'playing' event before the fulfilment: the attempt's own (HTML fires it
         right before resolving; WebKit main queues it at play(), ahead of the admission that resolves). Without one, at
         the fulfilment. */
      const w = rw.snap || this.resumeSnap(rw, now);
      this.log('resume.work', { ms: Math.round(w.at - rw.at), startMs: Math.round(now - rw.at), fills: w.fills, feeds: w.feeds,
        sec: +(w.frames / this.sr).toFixed(2), feedMs: Math.round(w.feedMs), fillMs: Math.round(w.fillMs), maxGapMs: Math.round(w.maxGap) });
      if (a.el !== this.el || this.destroyed) return;   // a trace listener tore it down
    }
    const run = a.run;
    if (run && run.head && run.head.attempt === a && this.runLive(run)) {
      this.liftHead(run, 'started');
      if (this.runLive(run)) this.fill();
    }
  }

  /** S12: the pending resume attempt is superseded (the element is paused by the engine, a new run, pause(), the silence,
      a teardown): its fulfilment or refusal does nothing any more, and its run's head falls back to the other lifts. */
  dropAttempt() {
    const a = this.resumeAttempt;
    if (!a) return;
    this.resumeAttempt = null;
    if (a.run && a.run.head && a.run.head.attempt === a) a.run.head.attempt = null;
  }

  /** S12: the el.play() promise of resume attempt a is rejected (refused, or aborted by a pause): its measurement is
      dropped; its run's head falls back to the other lifts (paused, playing, timeout). */
  attemptEnded(a) {
    if (a === this.resumeAttempt) this.resumeAttempt = null;
    if (a.run && a.run.head && a.run.head.attempt === a) a.run.head.attempt = null;
  }

  /** diagResumeWork: a 'playing' event while an attempt is pending, at its entry (this listener is the element's first).
      The counts so far are kept; the last such snapshot before the fulfilment is the record's window (an earlier one may be
      the queued 'playing' of an earlier el.play() call). */
  notePlayingEvent(el) {
    const a = this.resumeAttempt;
    if (a && a.rw && a.el === el) a.rw.snap = this.resumeSnap(a.rw, performance.now());
  }

  resumeSnap(rw, at) {
    return { at, fills: rw.fills, feeds: rw.feeds, frames: rw.frames, feedMs: rw.feedMs, fillMs: rw.fillMs, maxGap: Math.max(rw.maxGap, at - rw.last) };
  }

  /* ---------------- element and source buffer ---------------- */

  attach(startAt, gen = this.loadGen) {
    const MMS = window.ManagedMediaSource || window.MediaSource;
    if (!MMS) throw new Error('no ManagedMediaSource / MediaSource');
    this.plainMse = !window.ManagedMediaSource;   // the fallback (headless Chromium): see setElementTime
    if (typeof AudioEncoder === 'undefined') throw new Error('no WebCodecs AudioEncoder');
    const el = new Audio(), ms = new MMS();
    this.started = false;
    el.disableRemotePlayback = true; el.setAttribute('x-webkit-airplay', 'deny');
    el.preload = 'auto';
    /* Before the source: the load algorithm sets playbackRate from the default. Refused: the element plays at 1, recorded
       below once the element is complete (a trace listener may destroy the player or start another load). */
    let rateErr = null;
    if (this.rate !== 1) {
      rateErr = this.applyRate(el, this.rate, 1);
      if (rateErr) { rateErr = Object.assign({ rate: this.rate, at: 'attach' }, rateErr); this.noteRate(rateErr.now != null ? rateErr.now : 1); }
    }
    this.el = el; this.ms = ms;
    if (this.o.diagResumeWork) el.addEventListener('playing', () => this.notePlayingEvent(el));   // S12: before every other listener
    /* 'play'/'pause' events describe the listener's intent: emitted by play()/pause(), not by the
       element pausing and resuming inside a transaction. A pause the engine did not ask for (system
       interruption, native controls) is adopted as the listener's pause. */
    /* A terminal element error: a pending seek can no longer land. Cleared the way any other end of a seek request is
       (endSeekRetry: retries and the metadata listener; the target), before the error is forwarded, so a seek() from a
       page listener of 'error' is not cleared after it. */
    el.addEventListener('error', () => { if (el === this.el && el.error) { this.endSeekRetry(); this.seekTarget = null; this.dropWarm('error'); } });
    for (const type of ['waiting', 'seeking', 'seeked', 'error']) {
      el.addEventListener(type, () => { if (el === this.el) this.emit(type); });
    }
    /* Element and MMS events go into trace() (the element is not in the document, so listeners on the
       document do not see them). */
    for (const type of ['play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'error']) {
      el.addEventListener(type, () => { if (el === this.el) this.log('el.' + type, { ct: +el.currentTime.toFixed(3), rs: el.readyState, err: type === 'error' && el.error ? el.error.code : undefined, adb: this.decodedBytes() }); });
    }
    for (const type of ['startstreaming', 'endstreaming']) ms.addEventListener(type, () => { if (ms === this.ms) this.log('mms.' + type); });
    el.addEventListener('timeupdate', () => { if (el !== this.el) return; this.checkTrackBoundary(); this.emit('timeupdate'); this.updatePosition(); });
    el.addEventListener('playing', () => {
      if (el !== this.el) return;
      this.started = true;
      /* M15: the output grid runs from where the element (re)started playing real audio (not the silent region). */
      if (!this.silence && !(this.run && this.run.silence)) { this.playOrigin = el.currentTime; this.gridRateChanged = false; }
      this.sampleOutputAfterPlay();
      this.internal = false;
      /* The keep-alive stops once the main element is really playing again, not before: stopping it
         first let the output close and reopen (slower resumes, once the clock ran ahead; engine-E). */
      if (this.want) this.keepWanted = false;
      /* iOS Now Playing follows the playing element; after the silent element stops it kept showing
         "paused" until the next update (lock test). Re-assert metadata, state and position. */
      this.updateMediaSession(true);
      if (this.pendingSwitch && this.pendingSwitch.transaction) { this.emit('peqeffective', { at: this.pendingSwitch.at }); this.pendingSwitch = null; }
      this.emit('playing');
    });
    el.addEventListener('pause', (ev) => {
      if (el !== this.el) return;
      /* The element fires its 'pause' events in the order of the pause() calls (one task queue), so the oldest own pause
         still waiting is this one: an event of an earlier pause (dispatched after a newer play() and pause()) is not
         taken for the current drain's. */
      const own = this.ownPauseQ && this.ownPauseQ.length ? this.ownPauseQ.shift() : null;
      const d = this.drain;
      if (own == null) this.drainSignal('element-paused');   // not ours: the system paused the element
      else if (d && own === d.tok && d.evAt == null) {
        /* The drain's own pause: when it took effect as far as the page can tell (the event's time stamp). */
        const now = performance.now(), ts = ev && ev.timeStamp;
        d.evAt = ts > d.t0 && ts <= now ? ts : now;
      }
      if (own != null) return;
      this.dropAttempt();   // S12: the system paused the element; a pending resume attempt did not start (review 3)
      if (this.silence) {
        this.log('silence.interrupted');
        this.keepWanted = false;
        this.silenceInterrupted = true;
        this.exitSilence('interrupted');
        this.syncLockHint();
        return;
      }
      if (!this.want || el.ended) return;
      /* The system paused the element (another device took the route, a call, Siri). Keep the position of this event
         as the resume point and resume through a seek transaction, as after a user pause: the element clock can jump
         when it is simply played again (11-20, iPad took the AirPods: +0.938 s within 6 ms of the resuming play), and a
         plain resume is the path pause() avoids anyway. No keep-alive (it would take the route back), and a system
         'pause' action until the next play() is not taken for "resume" (same as after silence.interrupted). */
      /* The playhead may already be in the next track (its boundary is handled at the next tick): take that first, so
         the position is in the right track. Not during a drain: its p0 is in the old track's terms (settleDrain). */
      if (!this.drain) this.checkTrackBoundary();
      const at = Math.max(0, Math.min(this.duration - 0.3, this.targetNow()));
      this.log('pause.external', { ct: this.ctr(), at: +at.toFixed(3), as: this.asState() });
      this.keepWanted = false;
      this.exitSilence('external');
      ++this.playGen;
      this.want = false; this.resumePending = false;
      this.resumeAt = at;
      this.silenceInterrupted = 'external';   // truthy: as after silence.interrupted; the value names it in the log
      this.emit('pause');
      this.updateMediaSession();
    });
    el.addEventListener('ended', () => { if (el === this.el) this.finished('element'); });
    el.addEventListener('seeked', (ev) => {
      if (el !== this.el) return;
      /* The drain is the time to the first completion; a re-issued seek (seek.lost) is not drain. */
      if (this.drain && !this.drain.t1) {
        /* The event's own time stamp (when WebKit completed the seek), not when this handler got to run:
           main-thread work (filtering, encoding) can delay the handler by tens of milliseconds. */
        const now = performance.now(), ts = ev && ev.timeStamp;
        const t1 = ts > this.drain.t0 && ts <= now ? ts : now;
        this.drain.t1 = t1; this.drain.late = Math.round(now - t1); this.drain.ct1 = el.currentTime; this.drain.ctx1 = this.drainContext();
      }
      if (this.checkSeek(ev)) this.settleDrain();
      this.updatePosition(true);
    });
    for (const type of ['seeked', 'canplay', 'canplaythrough', 'progress']) el.addEventListener(type, () => { if (el === this.el) { this.tryResume(); this.checkSilencePlay(); } });
    el.addEventListener('waiting', () => {
      if (el !== this.el || el.seeking || this.resumePending || this.drain || !this.run || this.silence || this.run.silence) return;
      if (this.bufferedAt(this.srcNow())) return;
      /* Beyond what has been appended, data is either on its way (right after a seek, or the next track
         still decoding / encoding) or there is nothing more: wait. Inside the appended range, missing
         audio is a real gap (e.g. MMS evicted it): re-render from here through the seek transaction. */
      if (el.currentTime * this.sr >= this.appendedEnd - 0.1 * this.sr) return;
      /* An append of the audio at the clock still queued or in flight: it is on its way (e.g. play() right
         after a load or a seek, before the first segments completed), not a gap. A real gap is audio that was
         there and is gone (MMS eviction) with nothing coming for it — appends of later audio do not count. */
      const ctF = el.currentTime * this.sr;
      const covers = (op) => op && op.type === 'append' && !op.init && op.start <= ctF + FRAME && ctF < op.end;
      if (this.queue.some(covers) || (this.sb && this.sb.updating && covers(this.inflight))) return;
      /* A seek that has not landed yet (queued, e.g. the start position of a load behind the init
         segment, or a deep seek behind a removal): it brings the audio, nothing to repair. If its queued
         operation was lost, repair towards its target, never back to the old position. */
      const pending = this.seekTarget;
      if (pending != null && this.queue.some((op) => op.type === 'seekTo' || op.type === 'seekAbs')) return;
      this.log('gap', { ct: this.ctr(), pending: pending != null ? +(pending - this.base).toFixed(3) : undefined });
      this.seek(this.targetNow());
    });
    ms.addEventListener('startstreaming', () => this.fill());
    const opened = new Promise((resolve, reject) => ms.addEventListener('sourceopen', () => {
      if (ms !== this.ms || gen !== this.loadGen) return reject(new DOMException('superseded by a later load or destroy', 'AbortError'));
      try {
        this.sb = ms.addSourceBuffer(AAC_CODEC);
        this.sb.addEventListener('updateend', () => { if (this.reloading) this.removeEnded(); this.logAppendDone(); this.pump(); this.checkReloaded(); this.fill(); this.tryResume(); this.checkSilencePlay(); });
        this.sb.addEventListener('error', () => { this.log('sb.error.event'); this.emit('error', { op: 'sourcebuffer' }); });
        this.enqueue({ type: 'append', init: true, data: initAac({ sampleRate: this.sr, channels: 2, bitrate: this.o.bitrate }) });
        this.enqueue({ type: 'duration', value: this.duration });
        this.held = [];
        if (this.openStart != null) { startAt = this.openStart; this.openStart = null; if (!(startAt > 0)) this.seekTarget = null; }   // a seek or track change before it opened
        const f0 = Math.floor(startAt * this.sr);
        this.run = this.newRun({ track: this.cur, f0, fadeIn: true });   // fade in even at 0: with the output kept awake (variant C) nothing masks an abrupt first sample
        this.appendedEnd = this.run.W + this.run.baseF;
        if (startAt > 0) { this.seekTarget = startAt + this.base; this.enqueue({ type: 'seekTo', value: startAt }); }   // pending until the queued seek lands
        this.fill();
        if (this.rate !== 1) this.checkLoadedRate(el);   // at 1: nothing read or recorded (as before the rate existed)
        resolve();
      } catch (e) { this.log('attach.error', { e: e.name, msg: e.message }); const was = this.want; this.teardown(); if (was) this.emit('pause'); reject(e); }
    }, { once: true }));
    if (window.ManagedMediaSource) { try { el.srcObject = ms; } catch (e) { el.src = URL.createObjectURL(ms); } } else el.src = URL.createObjectURL(ms);
    this.setupMediaSession();
    if (rateErr) {
      this.log('rate.error', rateErr);
      if (this.el !== el || gen !== this.loadGen || this.destroyed) {   // the listener tore it down or loaded again
        opened.catch(() => {});
        return Promise.reject(new DOMException('superseded by a later load or destroy', 'AbortError'));
      }
    }
    return opened;
  }

  /** The current element and MMS can take a new playlist. */
  canReuse() {
    return !!(this.o.reuseElement && this.el && this.ms && this.sb && !this.destroyed && !this.el.error && this.ms.readyState !== 'closed');
  }

  /** Stop and forget the current playlist, keeping the element, its MMS and SourceBuffer (and the fact
      that the user has started it). The buffered audio is removed by the next restart. */
  release() {
    const was = this.want;
    this.endSeekRetry();
    if (this.pauseHold) this.endPauseHold('reload');
    this.keepWanted = false;
    this.exitSilence('reload');
    this.resumeAt = null; this.silenceInterrupted = false;
    this.drain = null;
    if (this.timers) this.timers.clear(this.drainTimer);
    ++this.playGen;
    this.want = false; this.internal = false; this.resumePending = false;
    this.pauseElement();
    this.closeRun(this.run);
    this.run = null;
    this.queue = [];
    this.abortAppend();
    this.held = []; this.eos = false; this.atEnd = false; this.pendingSwitch = null; this.seekTarget = null; this.openStart = null;
    this.dropTrackSources(null);
    this.dropWarm('reload');
    this.failure = null;
    this.cur = null; this.nextTrack = null; this.index = -1; ++this.trackGen; ++this.jumpGen; this.prefetchFailed = -1;
    this.log('release', { was });
    if (was) this.emit('pause');
    this.updateMediaSession();
  }

  /** Start the new playlist's first track on the kept element: replace everything buffered, set the
      new duration, then seek (after the duration change, so the target is not clamped to the old one). */
  reattach(at) {
    this.restart(at, 'load');
    this.seekTarget = at + this.base;               // pending: the queued seek below lands it
    this.enqueue({ type: 'duration', value: this.duration, exact: true });
    this.enqueue({ type: 'seekTo', value: at });
  }

  teardownElement() {
    this.dropAttempt();
    if (this.el) { try { this.el.pause(); this.el.removeAttribute('src'); this.el.srcObject = null; this.el.load(); } catch (e) {} }
    this.el = this.ms = this.sb = null;
    this.everPlayed = false; this.started = false; this.ownPauseQ = [];
  }

  teardown() {
    this.dropAttempt();
    if (this.pauseHold) this.endPauseHold('teardown');
    this.endSeekRetry();
    this.keepWanted = false;
    this.exitSilence('teardown');
    this.resumeAt = null; this.silenceInterrupted = false;
    this.drain = null;
    if (this.timers) this.timers.clear(this.drainTimer);
    if (this.el) { try { this.el.pause(); this.el.removeAttribute('src'); this.el.srcObject = null; this.el.load(); } catch (e) {} }
    this.closeRun(this.run);
    this.dropTrackSources(null);
    this.dropWarm('teardown');
    this.failure = null;
    this.el = this.ms = this.sb = this.run = null;
    this.queue = []; this.held = []; this.appendedEnd = 0; this.eos = false; this.atEnd = false; this.seq = 0; this.openStart = null;
    this.aheadCap = this.o.aheadSec; this.quotaLogged = false; this.pendingSwitch = null;
    this.want = false; this.internal = false; this.resumePending = false; this.seekTarget = null;
    this.everPlayed = false; this.started = false; ++this.playGen; this.ownPauseQ = [];
    this.cur = null; this.nextTrack = null; this.index = -1; ++this.trackGen; this.deferredProfile = undefined; this.prefetchFailed = -1;
  }

  /** Abort an append in flight, never the init segment (the media segments after it would be
      undecodable; MSE needs an initialization segment before media segments): its updateend continues
      the queue. A removal cannot be aborted (MSE: InvalidStateError), it just completes. */
  abortAppend() {
    const sb = this.sb;
    if (sb && sb.updating && !(this.inflight && this.inflight.init)) {
      /* (diagAppendLog) recorded here: the abort's updateend comes later, when another operation may be in flight. */
      const op = this.inflight;
      if (op && op.type === 'append' && op.t0 != null && !op.logged) { op.logged = true; this.log('sb.append.aborted', { s: +(op.start / this.sr).toFixed(4), e: +(op.end / this.sr).toFixed(4) }); }
      try { sb.abort(); } catch (e) {}
    }
  }

  /** A seek the engine issued is still waiting in the operation queue (not yet given to the element). */
  seekQueued() { return this.queue.some((op) => op.type === 'seekTo' || op.type === 'seekAbs'); }

  /** Every SourceBuffer operation goes through one queue, one at a time. */
  enqueue(op) { this.queue.push(op); this.pump(); }

  pump() {
    const sb = this.sb;
    if (!sb || sb.updating || !this.queue.length) return;
    const op = this.queue.shift();
    this.inflight = op;
    try {
      if (op.type === 'append') { if (this.o.diagAppendLog) op.t0 = performance.now(); sb.appendBuffer(op.data); this.quotaLogged = false; if (op.first) this.log('sb.append.first'); }
      else if (op.type === 'remove') {
        /* MSE: remove() throws a TypeError while the duration is NaN (nothing appended yet) or when the
           start lies beyond it; there is nothing to remove then. */
        const d = this.ms.duration;
        if (op.end > op.start && d >= op.start) {
          /* MSE: a removal reopens an ended MediaSource. After the end of the stream was signalled (the
             trim behind the playhead while the last seconds play), the element would then wait at the
             buffered end for more instead of ending: signal it again right after. */
          if (this.eos && this.ms.readyState === 'ended') this.queue.unshift({ type: 'eos' });
          sb.remove(op.start, op.end);
        } else { op.done = true; this.pump(); }   // nothing buffered to remove
      }
      else if (op.type === 'duration') {
        /* A removal reopens an ended MMS; if it is still not open the appends extend the duration anyway. */
        try { if (this.ms.readyState === 'open' && !(this.ms.duration >= op.value)) this.ms.duration = op.value; else if (this.ms.readyState === 'open' && op.exact) this.ms.duration = op.value; } catch (e) { this.log('ms.duration.error', { e: e.name }); }
        this.pump();
      }
      else if (op.type === 'seekTo') { this.seekSrc(op.value); this.pump(); }
      else if (op.type === 'seekAbs') { if (this.seekTarget === op.value) this.setElementTime(op.value); this.pump(); }
      else if (op.type === 'eos') {
        if (this.ms.readyState === 'open') {
          this.ms.endOfStream();
          if (op.pad) this.logEndPad(sb, op.pad);
        }
        this.pump();
      }
    } catch (e) {
      if (e.name === 'QuotaExceededError' && op.type === 'append') {
        /* MMS quota is small on iPhone (~5.5–6 MB). Free what is behind the playhead, cap the
           look-ahead to what fits, retry later; log once per episode. */
        this.quotaHits++;
        const lead = this.run ? (this.run.f + this.run.baseF) / this.sr - this.el.currentTime : 0;
        this.aheadCap = Math.max(4, Math.floor(lead) - 1);
        if (!this.quotaLogged) { this.quotaLogged = true; this.log('sb.quota', { lead: +lead.toFixed(1), aheadCap: this.aheadCap }); }
        this.queue.unshift(op);
        this.queue.unshift({ type: 'remove', start: 0, end: Math.max(0, this.el.currentTime - 5) });
        setTimeout(() => this.pump(), 800);
        return;
      }
      if (op.type === 'remove') op.failed = true;   // (a new playlist then does not reuse the element: checkReloaded)
      this.log('sb.error', { op: op.type, e: e.name, msg: e.message });
      this.emit('error', { op: op.type, error: e });
      if (!sb.updating) this.pump();   // the operations behind it (a duration change, a seek) still run
    }
  }

  /** Is timeline position t (seconds) buffered? */
  bufferedAtTimeline(t) {
    const b = this.sb && this.sb.buffered;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t < b.end(i) - 0.05) return true;
    return false;
  }

  /** Is position t of the current track buffered? */
  bufferedAt(t) {
    const b = this.sb ? this.sb.buffered : null, tl = t + this.base;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (tl >= b.start(i) && tl < b.end(i) - 0.05) return true;
    return false;
  }
  bufferedAhead() {
    if (!this.sb || !this.el) return 0;
    const b = this.sb.buffered, t = this.el.currentTime;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.01 && t <= b.end(i)) return b.end(i) - t;
    return 0;
  }
  behindSeconds() {
    const b = this.sb && this.sb.buffered, t = this.el ? this.el.currentTime : 0;
    if (!b || !b.length) return 0;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t <= b.end(i)) return t - b.start(i);
    return b.start(0) < t ? t - b.start(0) : 0;
  }

  /* ---------------- sources: closing, failures, changes ---------------- */

  /** Close the sources still opening (their playlist was replaced or the player destroyed). */
  closeOpening() {
    for (const s of this.opening) { try { s.close(); } catch (e) {} }
    this.opening.clear();
  }

  /** Close the current and next track's sources, except `keep`. */
  dropTrackSources(keep) {
    for (const t of [this.cur, ...this.upcoming]) if (t && t.src && t.src !== keep) { try { t.src.close(); } catch (e) {} }
  }

  /** A source failed for good (PCM 422 pcm_unsupported, 404, 401/403...). Never skip over it: the next
      track's failure ends the stream after the current track (as a failed prefetch); the current
      track's (or the next one already being appended) plays what is buffered and then pauses. */
  sourceFailed(src, i, err, at) {
    if (this.destroyed) return;
    this.log('src.error', { index: i, code: err.code, status: err.status, at: at != null ? +(at / this.sr).toFixed(3) : null });
    const k = this.upcoming.findIndex((t) => t.src === src);
    if (k >= 0 && this.upcoming[k].state !== 'appending') {
      /* Not yet appended: the stream ends before it (as a failed prefetch), later prepared tracks go too. */
      for (const t of this.upcoming.splice(k)) if (t.src) { try { t.src.close(); } catch (e) {} }
      this.prefetchFailed = i;
      this.emit('error', { op: 'source', index: i, code: err.code, error: err });
      this.fill();
      return;
    }
    if ((this.cur && this.cur.src === src) || k >= 0) {
      this.failure = { index: i, code: err.code, at: at != null ? at / this.sr : null };
      this.dropWarm('error');
      this.emit('error', { op: 'source', index: i, code: err.code, error: err });
      this.refreshStatus();
    }
  }

  /** 409 pcm_source_changed: the source re-read its info and dropped all its segments. Everything
      already rendered from it is replaced: re-render from the heard position (seek transaction). */
  sourceChanged(src, old) {
    if (this.destroyed) return;
    const nt = this.upcoming.find((t) => t.src === src);
    this.log('src.changed', { frames: src.frames, oldFrames: old.frames });
    this.emit('sourcechanged', { index: this.cur && this.cur.src === src ? this.cur.index : nt ? nt.index : -1, frames: src.frames, oldFrames: old.frames });
    if (this.cur && this.cur.src === src) {
      this.cur.frames = src.frames;
      if (this.el && this.run) this.seek(Math.min(this.heardTime(), this.duration - 0.3));
    } else if (nt) {
      const appending = nt.state === 'appending';
      nt.frames = src.frames;
      if (appending && this.el && this.run) this.seek(Math.min(this.heardTime(), this.duration - 0.3));
    }
  }

  /** A failed source has played out everything buffered: stop there (the listener sees the error). */
  checkFailure() {
    const f = this.failure;
    if (!f || !this.want || !this.el) return;
    if (this.el.seeking || this.resumePending) {
      /* A transaction (seek, PEQ, resume) waiting for audio that can never come: end it here. */
      if (!(this.run && (this.run.blocked || this.run.failed))) return;
      this.resumePending = false;
    } else if (this.bufferedAhead() > 0.15 && !this.el.paused) return;
    this.log('src.stop', { index: f.index, code: f.code });
    ++this.playGen;
    this.want = false; this.internal = false; this.keepWanted = false;
    this.pauseElement();
    this.emit('pause');
    this.refreshStatus();
    this.updateMediaSession();
  }

  /** Memory held for audio, as evidence that it does not grow with the track length. */
  memoryStats() {
    const srcBytes = (t) => (t && t.src && t.src.kind === 'pcm' ? t.src.bytes() : t && t.src && t.src.pcm ? t.src.frames * 8 : 0);
    let mse = 0;
    try { const b = this.sb && this.sb.buffered; if (b) for (let i = 0; i < b.length; i++) mse += b.end(i) - b.start(i); } catch (e) {}
    let held = 0; for (const h of this.held) held += h.data.byteLength;
    return {
      sourceBytes: [this.cur, ...this.upcoming].reduce((a, t) => a + srcBytes(t), 0),
      sourcePeakBytes: Math.max(0, ...[this.cur, ...this.upcoming].map((t) => (t && t.src && t.src.stats ? t.src.stats.peakBytes : 0))),
      kind: this.cur && this.cur.src ? this.cur.src.kind : null,
      mseBufferedSec: +mse.toFixed(1),
      heldBytes: held,
      pcmRequests: this.cur && this.cur.src && this.cur.src.stats ? this.cur.src.stats.requests : 0
    };
  }

  /** Re-render the current track from `t` with a fade-in at t: drop queued work and everything
      buffered (also an already appended next track, which is appended again after this run). */
  restart(t, why) {
    const f0 = Math.max(0, Math.min(this.frames - 1, Math.floor(t * this.sr)));
    this.dropAttempt();   // S12: a new transaction; its own resume is a new attempt
    this.queue.length = 0;
    this.abortAppend();
    this.eos = false; this.atEnd = false;
    this.closeRun(this.run);
    this.run = this.newRun({ track: this.cur, f0, fadeIn: true });
    /* seekHead (S2): a seek, a track change or a PEQ switch (re-rendered at once 'peq', after its drain 'peq.drain', or
       when the drain timed out 'peq.timeout') that will resume playback encodes its head first. */
    const head = this.o.seekHead && HEAD_WHY.has(why) && this.want && !hidden() ? this.headSec() : 0;
    if (head > 0) this.run.head = { end: f0 + Math.round(head * this.sr), at: performance.now(), held: false };
    for (const t of this.upcoming) if (t.state === 'appending') t.state = 'ready';
    this.held = []; this.appendedEnd = this.run.W + this.run.baseF;
    const rm = { type: 'remove', start: 0, end: 1e7 };
    if (this.reloading) this.reloading.rm = rm;   // a new playlist waits for this removal (checkReloaded)
    this.enqueue(rm);
    this.restarted = true;   // the seek that follows must be a real one (seekElement)
    this.playOrigin = null;  // M15: a new grid starts when the element plays again
    this.ensureDuration();   // a duration change dropped from the queue above (e.g. the load's) is not lost
    this.log('restart', head > 0 ? { at: +(f0 / this.sr).toFixed(3), why, head } : { at: +(f0 / this.sr).toFixed(3), why });
    const h = this.run.head;
    this.fill();
    /* seekHead (S4): no lift of any kind inside this call (its own first fill): a lift listener cannot re-enter the
       command (seek, jump, PEQ switch) that is still running here. The next fill may lift it. */
    if (h) h.armed = true;
  }

  /** seekHead (S2): the head in media seconds. seekHeadSec when it is a finite number > 0 (else the default), at least the
      resume threshold plus HEAD_MARGIN_SEC (a shorter head could never reach the threshold: the resume would wait for the
      timeout), times the playback rate when it is above 1 (the same wall-clock span of audio at a higher rate). */
  headSec() {
    const v = +this.o.seekHeadSec;
    const sec = Math.max(Number.isFinite(v) && v > 0 ? v : DEFAULTS.seekHeadSec, (+this.o.resumeAheadSec || 0) + HEAD_MARGIN_SEC);
    return +Math.min(HEAD_SEC_CAP, sec * Math.max(1, this.rate)).toFixed(3);
  }

  /** seekHeadMaxMs when it is a finite number > 0 (within HEAD_MIN_MS … HEAD_MAX_MS_CAP), else the default. */
  headMaxMs() {
    const v = +this.o.seekHeadMaxMs;
    return Number.isFinite(v) && v > 0 ? Math.min(Math.max(v, HEAD_MIN_MS), HEAD_MAX_MS_CAP) : DEFAULTS.seekHeadMaxMs;
  }

  /** Nothing follows the run's last track (the end of the list, or the next track's prefetch failed). */
  runEndsHere(run) { const ni = run.src.lastIndex + 1; return ni >= this.tracks.length || this.prefetchFailed === ni; }

  /** The run is still the one being produced, on a live player and element (S11: a listener of a record dispatched in the
      middle of producing it may have replaced it, torn the element down or destroyed the player). */
  runLive(run) { return run === this.run && !run.dead && !this.destroyed && !!this.el && !!this.sb; }

  /** seekHead (S3): is the run's head cap still in force? Lifts it (once, for good: S4) when playback no longer waits on
      it: the intent is paused, the page is hidden, the element plays, or seekHeadMaxMs passed. The resume itself lifts it
      in tryResume, reaching the end of the playlist in fill ('end'). The lift record is dispatched synchronously: the
      caller checks runLive afterwards. */
  headHeld(run) {
    const h = run.head;
    if (!h) return false;
    if (!h.armed) return true;   // still inside the restart that set it (S4)
    const el = this.el;
    /* S12 (seekHeadLift 'playing'): after the resume the element is unpaused at once; the attempt's start lifts it. */
    const why = !this.want ? 'paused' : hidden() ? 'hidden' : el && !el.paused && !h.attempt ? 'playing' : performance.now() - h.at >= this.headMaxMs() ? 'timeout' : null;
    if (!why) return true;
    this.liftHead(run, why);
    return false;
  }

  liftHead(run, why) {
    const h = run && run.head;
    if (!h) return;
    run.head = null;
    this.log('head.lift', { why, ms: Math.round(performance.now() - h.at), held: h.held, at: +(run.f / this.sr).toFixed(3) });
  }

  /* ---------------- playlist: prefetch, contiguous append, boundary ---------------- */

  /** Decode the next track early, while the page is (normally) visible and nothing else is heavy:
      decoding later, near the end of the current track, would be a CPU spike on the lock screen. */
  prefetchNext() {
    if (!this.cur || this.upcoming.length) return;
    this.prefetchTrack(this.cur.index + 1);
  }

  /** Prepare track `index` and queue it after the tracks already upcoming (they must lead up to it). */
  prefetchTrack(index) {
    if (index >= this.tracks.length || this.prefetchFailed === index || this.upcoming.some((t) => t.index === index)) return;
    const loadGen = this.loadGen;
    if (this.warmBusy()) this.dropWarm('prefetch');   // the next track's info is not held back by a warm request (W6)
    const nt = { index, state: 'loading' };
    this.upcoming.push(nt);
    this.log('prefetch', { index });
    this.openSource(index).then((src) => {
      if (loadGen !== this.loadGen || !this.upcoming.includes(nt)) { src.close(); return; }
      nt.src = src; nt.frames = src.frames; nt.state = 'ready';
      this.log('prefetched', { index, sec: +(src.frames / this.sr).toFixed(1), kind: src.kind });
      src.need(0, hidden());      // its first seconds, so the hand-over does not wait on the network
      this.fill();
    }, (e) => {
      /* The stream then ends before this track (no retry loop); next() can still try again. */
      const k = this.upcoming.indexOf(nt);
      if (k < 0) return;
      for (const t of this.upcoming.splice(k)) if (t.src) { try { t.src.close(); } catch (x) {} }
      this.prefetchFailed = index;
      this.log('prefetch.error', { index, e: e.name, msg: e.message });
      this.emit('error', { op: 'prefetch', index, error: e });
      this.fill();
    });
  }

  /* ---------------- warmPrevious: the previous track, opened in its own slot (README W1–W10) ---------------- */

  /** Why a warm may not start now (null: it may). Every condition must hold (W3): visible page; real audio playing (no
      keep-alive silence, no transaction, no drain); no pending track change, no playlist being set, no failure; played
      prefetchAfterSec into the track; warmMinAheadSec buffered ahead; the next track's prefetch not opening; no request
      of any track in flight (so the warm takes the one slot a track other than the current may use, W6). */
  warmBlocked() {
    const el = this.el, i = this.index - 1;
    if (hidden()) return 'hidden';
    if (!el || !this.cur || el.error || el.paused || !this.want || this.internal || this.resumePending || el.seeking || this.seekTarget != null ||
      this.resumeAt != null || this.silence || !this.run || this.run.silence || this.drain || this.atEnd) return 'not-playing';
    if (this.jumping || this.reloading || this.loading || this.failure || this.destroyed) return 'busy';
    if (i < 0 || !this.tracks[i] || !this.tracks[i].pcm) return 'no-previous';
    if (this.warmFailed && this.warmFailed.trackGen === this.trackGen && this.warmFailed.index === i) return 'failed';
    if (this.srcNow() < this.o.prefetchAfterSec) return 'early';
    if (this.bufferedAhead() < this.o.warmMinAheadSec) return 'ahead';
    if (this.upcoming.some((t) => t.state === 'loading')) return 'prefetch';
    if (!this.pcmPool.free(1) || this.opening.size || this.nextWarmBusy()) return 'requests';
    return null;
  }

  /** At every tick (option on): drop a warm that no longer belongs to the previous track, start one when allowed. */
  maybeWarm() {
    const w = this.warm;
    if (w && (w.index !== this.index - 1 || w.trackGen !== this.trackGen)) this.dropWarm('stale');
    if (this.warm || this.warmBlocked()) return;
    this.startWarm(this.index - 1);
  }

  startWarm(i) {
    const w = { index: i, state: 'loading', src: null, trackGen: this.trackGen,
      ctl: typeof AbortController !== 'undefined' ? new AbortController() : null };
    this.warm = w;
    this.log('warm.start', { index: i });
    /* A listener of that record may have dropped it (destroy, a new playlist, a jump): then nothing is asked. */
    if (this.warm !== w || this.destroyed || (w.ctl && w.ctl.signal.aborted)) return;
    this.openSource(i, w.ctl ? w.ctl.signal : undefined, () => {}, null, w).then((src) => {
      if (this.warm !== w) { src.close(); return; }
      w.state = 'segment';
      this.log('warm.info', { index: i, sec: +(src.frames / this.sr).toFixed(1) });
      if (this.warm === w) src.need(0, false);     // its first segment (a warm source fetches nothing more)
    }, (e) => this.warmDropped(w, e));
  }

  /** The warm source's first segment arrived: from now on a press takes it (W4). */
  warmCached(w) {
    if (!w || this.warm !== w || w.state !== 'segment' || !w.src || !w.src.ready(0, 1)) return;
    w.state = 'ready';
    this.log('warm.ready', { index: w.index, sec: +(w.src.frames / this.sr).toFixed(1) });
  }

  /** May a press take this warm: its first segment cached, the source neither failed nor closed. */
  warmHit(w) { return w.state === 'ready' && !!w.src && !w.src.failed && !w.src.closed; }

  /** The warm source failed (info or first segment, any status or a network failure): only it goes (W7). Not retried
      for this track; an abort (dropWarm) is not a failure. */
  warmDropped(w, err) {
    if (!w || this.warm !== w) return;
    this.warm = null;
    this.warmFailed = { trackGen: w.trackGen, index: w.index };
    if (w.src) { try { w.src.close(); } catch (e) {} }
    this.log('warm.error', { index: w.index, code: (err && (err.code || err.name)) || 'error', status: err && err.status });
  }

  /** The warm is not complete: its info or its first segment is in flight or still to be asked (waiting for a slot). */
  warmBusy() { const w = this.warm; return !!w && w.state !== 'ready'; }

  /** A next.warm info read (warmTrack) is in flight (one that has not answered within infoTimeoutMs no longer counts). */
  nextWarmBusy() {
    const lim = (this.o.pcm && this.o.pcm.infoTimeoutMs) || 30000;
    return this.nextWarms > 0 && performance.now() - this.nextWarmAt < lim;
  }

  /** Drop the warm track, aborting what it has in flight (W8: track change, new playlist, destroy, keep-alive silence,
      the current track's failure; a press elsewhere or onto a warm still opening; the next track's prefetch). */
  dropWarm(why) {
    const w = this.warm;
    if (!w) return;
    this.warm = null;
    try { w.ctl && w.ctl.abort(); } catch (e) {}
    if (w.src) { try { w.src.close(); } catch (e) {} }
    this.log('warm.drop', { index: w.index, why, state: w.state });
  }

  /** The run reached the end of what it reads: may it go on past it? Yes when nothing follows (then it
      feeds silence to flush the encoder and the stream ends, as before). When a next track follows, the
      same run continues straight into it (extendRun: the next track's frame 0 directly after the last
      frame of this one, same filter state, same encoder): once it is prepared — until then the run
      waits, it never pads or skips. */
  continueInto(run) {
    const last = run.src.lastIndex, ni = last + 1;
    if (run.silence || ni >= this.tracks.length || this.prefetchFailed === ni) return 'end';
    const nt = this.upcoming.find((t) => t.index === ni);
    if (nt && nt.state === 'ready') { this.extendRun(run, nt); return 'extended'; }
    /* Prepared by where the encoder is, not by where the playhead is: after a short track the encoder
       may need the track after next before the playhead has even entered the next one. */
    const tail = this.upcoming.length ? this.upcoming[this.upcoming.length - 1].index : this.cur ? this.cur.index : -1;
    /* One track at a time, and only as far as the encoding window reaches (aheadSec of audio already
       prepared ahead is enough) — not a fixed number of tracks, which very short ones would exhaust. */
    const preparedFrames = this.upcoming.reduce((a, t) => a + (t.frames || 0), 0);
    if (!nt && tail === last && !this.upcoming.some((t) => t.state === 'loading') && preparedFrames < this.o.aheadSec * this.sr) this.prefetchTrack(ni);
    if (!run.waitNext) { run.waitNext = true; this.log('next.wait', { index: ni }); }
    return 'wait';
  }

  extendRun(run, nt) {
    const off = run.src.extend(nt.src, nt.frames, nt.index);
    run.frames = run.src.frames;
    run.waitNext = false;
    nt.baseF = run.baseF + off;
    nt.state = 'appending';
    this.log('next.append', { index: nt.index, at: +(nt.baseF / this.sr).toFixed(3) });
    this.ensureDuration();
    this.warmTrack(nt.index + 1);
  }

  /** The track after the next one is prepared only once the next one plays. Ask the backend for its
      info now (answer ignored): a first access starts the backend's index build (~4 s), so it is
      ready by then even after a short track. */
  warmTrack(i) {
    const item = this.tracks[i];
    if (!item || !item.pcm || item.warmed) return;
    item.warmed = true;
    const f = (this.o.pcm && this.o.pcm.fetch) || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return;
    if (this.warmBusy()) this.dropWarm('next-warm');   // the next track's look-ahead info goes first (W6)
    this.log('next.warm', { index: i });
    this.nextWarms++; this.nextWarmAt = performance.now();
    Promise.resolve().then(() => f(item.pcm.replace(/\/$/, '') + '/info?rate=' + this.sr, { credentials: (this.o.pcm && this.o.pcm.credentials) || 'same-origin' })).catch(() => {})
      .then(() => { this.nextWarms--; });
  }

  /** The playhead entered the next track: it becomes the current track. */
  checkTrackBoundary() {
    if (this.silence || (this.resumeAt != null && !this.want) || (this.run && this.run.silence)) return;
    if (!this.el) return;
    /* Every track the playhead has entered since the last check (several, after very short ones). */
    const at = this.el.currentTime * this.sr;
    while (this.upcoming.length && this.upcoming[0].state === 'appending' && at >= this.upcoming[0].baseF) this.promoteNext();
  }

  promoteNext() {
    const nt = this.upcoming[0];
    if (this.cur && this.cur.src && this.cur.src !== nt.src) this.cur.src.close();
    nt.src.priority = 0;
    this.cur = { index: nt.index, src: nt.src, frames: nt.frames, baseF: nt.baseF };
    this.index = nt.index;
    this.upcoming.shift();
    ++this.trackGen;
    this.dropWarm('track');
    this.log('trackchange', { index: this.index });
    this.ensureDuration();
    const arrived = this.arriveJump();   // played into the pending target: that change is done, no second switch
    this.emit('trackchange', { index: this.index, track: this.tracks[this.index], cause: 'auto' });
    this.updateMediaSession(true);
    if (arrived) this.settleJump(arrived, 'ok');
  }

  /* ---------------- encoder runs ---------------- */

  newRun({ track, f0, fadeIn = false }) {
    const pr = this.o.priming;
    const plan = planRun({ f0, prime: pr, pre: this.o.preFrames });
    const run = { s: plan.s0, f: plan.s0, W: plan.W, drop: plan.drop, pr, out: 0, pending: [], muxed: 0,
      flushed: false, done: false, dead: false, first: true,
      src: new SpanSource(track.src, track.frames, track.index), frames: track.frames, baseF: track.baseF, index: track.index, warmed: false, blocked: false,
      fadeAt: fadeIn ? f0 : null, fadeN: Math.max(1, Math.round(this.o.fadeInMs / 1000 * this.sr)) };
    run.main = new Cascade(this.profile, this.sr);
    this.warmRun(run);
    run.enc = new AudioEncoder({ output: (chunk) => this.onChunk(run, chunk), error: (e) => this.encoderFailed(run, e) });
    run.enc.configure({ codec: 'mp4a.40.2', sampleRate: this.sr, numberOfChannels: 2, bitrate: this.o.bitrate });
    /* Every new run (it becomes this.run) has a new encoder, built above: an encoder failure belonged to the run it
       replaces. Not a recovery (nothing makes a run for that), only no stale record once a path did. Source failures
       stay. */
    if (this.failure && this.failure.code === 'encoder_error') {
      this.log('encoder.replaced', { index: this.failure.index });
      this.failure = null;
      Promise.resolve().then(() => this.refreshStatus());
    }
    return run;
  }

  closeRun(run) { if (run) { run.dead = true; try { run.enc.close(); } catch (e) {} } }

  /** The current run's encoder failed (WebCodecs: error callback, the encoder is closed; or encode() threw): an error
      like a source's (sourceFailed): what is buffered plays, then playback stops in 'error' (checkFailure); paused into
      silence, the silence ends at once. The record belongs to this run: a later run (any path that makes one, newRun)
      clears it. Nothing makes a run to recover. */
  encoderFailed(run, e) {
    this.log('aac.error', { e: e && e.name, msg: e && e.message });
    if (this.destroyed || run !== this.run || run.dead || run.failed) return;
    run.failed = true;
    const index = this.index;   // the current track (a run that crossed a boundary still has its first track's index)
    /* A source failure already recorded stays the record: it is what has to be fixed, and only a track switch or a reload
       clears it (a new encoder would not bring the missing PCM). The error event still reports the encoder. */
    if (!this.failure || this.failure.code === 'encoder_error') this.failure = { index, code: 'encoder_error', at: +(run.f / this.sr).toFixed(3) };
    this.dropWarm('error');
    if (this.pendingSwitch && this.pendingSwitch.transaction) this.pendingSwitch = null;   // that PEQ switch never lands
    /* Paused into silence: the keep-alive ends here (nothing more to play), the element pauses; the resume point stays. */
    if (this.silence && !this.want) {
      this.keepWanted = false;
      this.exitSilence('encoder');
      this.pauseElement();
      if (this.pauseHold) this.endPauseHold('encoder');   // a system pause waiting to resume from the silence: nothing to resume
    }
    this.emit('error', { op: 'encoder', index, code: 'encoder_error', error: e });
    this.refreshStatus();
    this.updateMediaSession();
  }

  /** Settle the filter on the frames before the run's first one, once the source has them. */
  warmRun(run) {
    if (run.warmed) return true;
    const w = this.o.warmFrames, from = run.s - w;
    if (!run.src.ready(from, w)) return false;
    run.main.process(run.src.read(from, w), 0, w, [new Float32Array(w), new Float32Array(w)]);
    run.warmed = true;
    return true;
  }

  /** The source can deliver n frames from run.f now (PCM segments may still be on their way: then
      ask for them and wait; the element plays on what is buffered, never past a gap). */
  runReady(run, n) {
    const src = run.src, isHidden = hidden();
    if (!run.warmed) {
      src.need(Math.max(0, run.s - this.o.warmFrames), isHidden);
      if (!this.warmRun(run)) return this.setBlocked(run, true);
    }
    src.need(Math.max(0, run.f), isHidden);
    return this.setBlocked(run, !src.ready(run.f, n));
  }

  setBlocked(run, blocked) {
    if (blocked !== run.blocked) {
      run.blocked = blocked;
      if (blocked) run.blockedAt = performance.now();
      if (blocked) this.log('src.wait', { index: run.index, at: +(run.f / this.sr).toFixed(3), ahead: +this.bufferedAhead().toFixed(2) });
      else this.log('src.go', { index: run.index, at: +(run.f / this.sr).toFixed(3) });
      this.emit('waiting', { blocked });
      Promise.resolve().then(() => this.refreshStatus());
    }
    return !blocked;
  }

  /** Filter n frames from run.f and hand them to the encoder. */
  feed(run, n) {
    const rw = this.resumeAttempt && this.resumeAttempt.rw;
    if (!rw) return this.feedRun(run, n);
    const t0 = performance.now();
    try { return this.feedRun(run, n); } finally { rw.feeds++; rw.frames += n; rw.feedMs += performance.now() - t0; }
  }

  feedRun(run, n) {
    const a = run.f, b = a + n;
    const src = run.src.read(a, n), out = [new Float32Array(n), new Float32Array(n)];
    run.main.process(src, 0, n, out);
    if (run.fadeAt !== null) {
      /* Silence before the new position, raised-cosine fade-in after it. */
      const fa = run.fadeAt, fn = run.fadeN;
      for (let c = 0; c < 2; c++) for (let i = 0; i < n; i++) {
        const k = a + i - fa;
        if (k < 0) out[c][i] = 0; else if (k < fn) out[c][i] *= 0.5 - 0.5 * Math.cos(Math.PI * k / fn); else break;
      }
      if (b >= fa + fn) run.fadeAt = null;
    }
    if (this.meter(out, n, a)) {
      /* Non-finite samples (replaced by 0 in meter, counted as over full scale): the filter state is non-finite now and
         would stay so; start it afresh. Only many stacked boosts get here (the limits keep each filter finite). */
      run.main.reset();
      if (!run.nonFiniteLogged) { run.nonFiniteLogged = true; this.log('peq.nonfinite', { at: +(a / this.sr).toFixed(3) }); }
    }
    const data = new Float32Array(n * 2); data.set(out[0], 0); data.set(out[1], n);
    if (run.enc.state === 'closed') { this.encoderFailed(run, new DOMException('encoder closed', 'InvalidStateError')); return; }
    try { run.enc.encode(new AudioData({ format: 'f32-planar', sampleRate: this.sr, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((a - run.s) / this.sr * 1e6), data })); } catch (e) { this.encoderFailed(run, e); return; }
    run.f = b; run.first = false;
  }

  endPadLimit(run) {
    return this.o.endPadPackets && !run.silence && run.src.lastIndex === this.tracks.length - 1 ? this.o.endPadPackets : 0;
  }

  onChunk(run, chunk) {
    if (run !== this.run || run.dead) return;
    const idx = run.out++;
    if (idx === run.drop) this.log('enc.first', { at: +(run.W / this.sr).toFixed(3), index: run.index });
    if (idx < run.drop) return;                      // encoder priming
    const pos = chunkFrame(run.s, run.pr, idx);
    if (pos >= run.frames) {
      const limit = this.endPadLimit(run);
      if (!limit || pos >= alignUp(run.frames) + limit * FRAME) return;   // drop the remaining flush padding
    }
    const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
    run.pending.push({ pos, data: bytes });
    /* Right after a restart or switch the new audio must be appended before the playhead reaches it:
       hand it over at once instead of waiting for the next tick. */
    if (run.pending.length >= (run.muxed ? 47 : 8)) { this.flushPending(run); if (this.el && this.sb) this.appendHeld(); }
  }

  /** Held segments and appendedEnd are on the timeline (frames). */
  flushPending(run) {
    if (!run.pending.length) return;
    const frames = run.pending.splice(0);
    const start = frames[0].pos + run.baseF;
    this.held.push({ first: run.muxed === 0, start, end: frames[frames.length - 1].pos + FRAME + run.baseF,
      data: aacSegment({ seq: ++this.seq, baseFrame: start, frames: frames.map((x) => x.data) }) });
    run.muxed += frames.length;
  }

  /** The element clock, or the pending seek target while the clock is still elsewhere (a clamped or queued
      seek): what to produce and append is measured from where playback is about to be. */
  playheadRef() {
    const ect = this.el.currentTime, st = this.seekTarget;
    return st != null && Math.abs(ect - st) > 1 ? st : ect;
  }

  appendHeld() {
    const target = Math.min(this.o.aheadSec, this.aheadCap) * this.sr;
    const r = pickAppends(this.held, this.appendedEnd, this.playheadRef() * this.sr, target, this.queue.length);
    this.held = r.rest; this.appendedEnd = r.appendedEnd;
    for (const seg of r.take) this.enqueue({ type: 'append', data: seg.data, first: seg.first, start: seg.start, end: seg.end });
  }

  logEndPad(sb, { start, requested, peqActive }) {
    const end = start + requested * FRAME, b = sb.buffered;
    let frames = 0;
    for (let i = 0; i < b.length; i++) {
      frames += Math.max(0, Math.min(end, Math.round(b.end(i) * this.sr)) - Math.max(start, Math.round(b.start(i) * this.sr)));
    }
    this.log('endpad.appended', { packets: Math.floor(frames / FRAME), requested, peqActive });
  }

  fill() {
    const rw = this.resumeAttempt && this.resumeAttempt.rw;
    if (!rw) return this.fillRun();
    /* diagResumeWork: count and time the fill calls between a resume's el.play() and its start (nested calls once). */
    const t0 = performance.now();
    if (rw.depth++ === 0) { rw.fills++; rw.maxGap = Math.max(rw.maxGap, t0 - rw.last); }
    try { return this.fillRun(); } finally { if (--rw.depth === 0) { rw.last = performance.now(); rw.fillMs += rw.last - t0; } }
  }

  fillRun() {
    const run = this.run;
    if (!run || !this.sb || !this.el || this.endSettle || this.queue.length > 2) return;
    if (run.failed) { this.appendHeld(); return; }   // the encoder failed: append what it produced, nothing more
    /* While a seek is pending but the element clock is still elsewhere (clamped, queued behind an
       operation), what to produce is measured from the target, not from the stale clock — otherwise a run
       far from the old clock would never be fed. */
    const tl = this.playheadRef(), isHidden = hidden();
    this.appendHeld();
    /* PCM before the playhead (minus a margin for re-renders) is not read again. */
    if (this.cur && this.cur.src && !run.silence && !this.silence && this.resumeAt == null) {
      let from = Math.floor((tl - this.o.pcmKeepBehindSec) * this.sr) - this.cur.baseF - this.o.warmFrames - this.o.preFrames - 2 * FRAME;
      /* Never what the encoder is about to read (the element clock may still be elsewhere, e.g. before a
         queued seek after a new playlist on the same element). */
      const part = run.src.parts && run.src.parts.find((x) => x.src === this.cur.src);
      if (part) from = Math.min(from, run.f - part.off - this.o.warmFrames - 2 * FRAME);
      this.cur.src.retain(from);
    }
    if (this.behindSeconds() > this.o.keepBehindSec + 5) { this.enqueue({ type: 'remove', start: 0, end: tl - this.o.keepBehindSec }); return; }
    /* MMS "endstreaming" asks us to pause producing, not appending from memory. While hidden, keep
       producing anyway: on the lock screen the page's JS can be suspended for long stretches, and only
       what is already appended keeps playing then. */
    if (!isHidden && this.ms.streaming === false && (run.f + run.baseF) / this.sr - tl > 10) return;
    const ahead = () => (run.f + run.baseF) / this.sr - tl;
    const aheadMax = run.silence ? 10 : Math.min(this.o.aheadSec, this.aheadCap);
    if (run.f < run.frames + run.pr + 2 * FRAME) {
      /* Visible: about 1 s of audio per tick. Hidden: timers fire only every ~2 s, so produce more per
         tick (each feed is filter + encode of a 1 s chunk; the encoder works asynchronously). */
      const budget = isHidden ? this.o.hiddenFeedSec : this.o.visibleFeedSec;
      let fed = 0;
      while (!run.failed && fed < budget && run.f < run.frames + run.pr + 2 * FRAME && ahead() < aheadMax && run.enc.encodeQueueSize < (isHidden ? 8 : 3)) {
        /* seekHead (S3): nothing past the head while the resume waits on it. A head.lift listener may have replaced the
           run or destroyed the player: then this fill stops here (S11; the new run's own restart has filled it). */
        if (run.head) {
          /* The last track's content is all fed (what follows is the encoder's flush padding): the end (S4). */
          if (run.head.armed && run.f >= run.frames && this.runEndsHere(run)) { this.liftHead(run, 'end'); if (!this.runLive(run)) return; }
        }
        if (run.head) {
          const held = this.headHeld(run);
          if (!this.runLive(run)) return;
          if (held && run.f >= run.head.end) { run.head.held = true; break; }
        }
        let n = run.first ? this.sr / 2 : this.sr;
        if (run.f + n > run.frames) {
          /* Past what the run reads so far: continue into the next track(s) — possibly several short
             ones — or, while the next is still being prepared, feed only up to the end of what is
             known (never padding, never skipping), then wait. At the end of the list: flush. */
          let r;
          while (run.f + n > run.frames && (r = this.continueInto(run)) === 'extended') { /* extended */ }
          if (run.f + n > run.frames && r === 'wait') {
            if (run.frames - run.f <= 0) break;
            n = run.frames - run.f;
          }
        }
        if (run.head) n = Math.min(n, run.head.end - run.f);
        if (!this.runReady(run, n)) break;
        this.feed(run, n);
        fed += n / this.sr;
      }
      if (run.pending.length && (run.pending[0].pos + run.baseF) / this.sr - tl < 1.5) this.flushPending(run);
    } else {
      /* seekHead (S4): the rest of the playlist fitted in the head; its end padding and flush follow without a cap. */
      if (run.head && run.head.armed) { this.liftHead(run, 'end'); if (!this.runLive(run)) return; }
      if (!run.flushed) {
        const pad = this.endPadLimit(run);
        /* The usual final feed may already supply these packets. Extend it only as far as needed,
           before the single flush, so the encoder keeps the same priming and packet grid. */
        const extra = pad ? alignUp(run.frames) + pad * FRAME + run.pr - run.f : 0;
        if (extra > 0) {
          if (ahead() < aheadMax && run.enc.encodeQueueSize < (isHidden ? 8 : 3)) this.feed(run, Math.min(extra, this.sr));
        } else {
          run.flushed = true;
          run.enc.flush().then(() => { if (run === this.run && !run.dead) { this.flushPending(run); run.done = true; this.fill(); } }).catch(() => {});
        }
      }
    }
    this.appendHeld();
    if (run.done && !this.held.length) {
      if (run.silence) { if (this.silence && this.run === run) { this.nextSilenceRun(); this.fill(); } return; }
      const nt = this.nextTrack, li = run.src.lastIndex;
      const lastPlayable = li === this.tracks.length - 1 || this.prefetchFailed === li + 1;
      if (lastPlayable && !this.eos) {
        this.eos = true;
        const requested = this.endPadLimit(run);
        const pad = requested ? { start: run.baseF + alignUp(run.frames), requested, peqActive: run.main.coeffs.length > 0 } : null;
        this.enqueue(pad ? { type: 'eos', pad } : { type: 'eos' });
      }
      if (!nt && this.cur && this.cur.index + 1 < this.tracks.length) this.prefetchNext();
    }
  }

  /** WebKit's count of audio bytes the element has decoded (undefined elsewhere). Recorded only, to see whether
      the renderer is fed while the clock runs (M14). */
  decodedBytes() { const el = this.el; const v = el && el.webkitAudioDecodedByteCount; return typeof v === 'number' ? v : undefined; }

  tick() {
    this.checkPageGap();
    this.checkReloaded();   // normally at the removal's updateend; a safety net (a removal that threw is seen here too)
    if (this.el && this.want && this.decodedBytes() !== undefined) {
      const now = performance.now();
      if (!this.adbAt || now - this.adbAt >= 10000) { this.adbAt = now; this.log('el.decoded', { ct: this.ctr(), adb: this.decodedBytes() }); }
    }
    if (this.silence) { this.updatePosition(true); if (this.silence) this.checkSilencePlay(); }   // hold the lock-screen position
    this.checkFrozen();
    this.checkStalled();
    this.checkKeepContext();
    this.fill();
    this.checkFailure();
    this.refreshStatus();
    this.tryResume();
    this.checkTrackBoundary();
    if (this.want && this.cur && !this.nextTrack && this.srcNow() >= this.o.prefetchAfterSec) this.prefetchNext();
    if (this.o.warmPrevious) this.maybeWarm();
  }

  /** Diagnostics only: tells "the page was not running" from "nothing happened" in a quiet stretch of the log (iOS
      suspends a page that plays nothing; Media Session actions pressed meanwhile arrive when it runs again). Logs the
      gap between two ticks in page time (ms) and wall time (wallMs: differs when the device itself slept), whether the
      page was hidden before and now, and what the player was doing. */
  checkPageGap() {
    const now = performance.now(), wall = Date.now(), prev = this.tickAt;
    this.tickAt = { now, wall, hid: hidden() };
    const lim = this.o.pageGapMs;
    if (!prev || !(lim > 0) || (now - prev.now <= lim && wall - prev.wall <= lim)) return;   // either clock
    const n = this.pageGaps = (this.pageGaps || 0) + 1;
    if (n > this.o.pageGapMax) { if (n === this.o.pageGapMax + 1) this.log('page.gap.capped', { max: this.o.pageGapMax }); return; }
    const el = this.el;
    this.log('page.gap', { ms: Math.round(now - prev.now), wallMs: wall - prev.wall, hidBefore: prev.hid, hidden: this.tickAt.hid,
      want: this.want, silence: !!this.silence || undefined, elPaused: el ? el.paused : null, resumeAt: this.resumeAt != null ? +this.resumeAt.toFixed(3) : undefined });
  }

  visibilityChanged() {
    this.checkPageGap();   // a gap ending with the page becoming visible: logged before the visibility record
    this.log('visibility', { state: typeof document !== 'undefined' ? document.visibilityState : null, pendingPeq: this.deferredProfile !== undefined || undefined });
    if (!hidden() && this.progress) { this.progress.kicked = 0; this.progress.at = Math.min(this.progress.at, performance.now() - this.o.stuckSec * 1000); this.checkStalled(); }
    if (!hidden() && this.deferredProfile !== undefined) {
      const p = this.deferredProfile;
      this.deferredProfile = undefined;
      this.log('peq.deferred.apply');
      this.setProfile(p);
    }
    if (hidden() && this.warmBusy()) this.dropWarm('hidden');   // nothing warmed on a hidden page (W3)
    if (hidden() && this.want && this.cur && !this.nextTrack) this.prefetchNext();
    this.fill();
  }

  /* ---------------- pause keep-alive ---------------- */

  /** True when a user pause should go into silence on the element (direction A): the default, or variant C
      whose AudioContext is not running (then A is the fallback). */
  silenceKeepAlive() {
    const m = this.o.pauseKeepAlive;
    if (!m) return false;
    if (m !== 'context') return true;
    if (this.keepCtxOk()) return false;
    this.noteFallback('decision');
    return true;
  }

  /** Variant C falls back to direction A: one keepctx.fallback record per pause (keyed by its start), whichever path
      decided it (at the pause, after the drain, or the watchdog in checkKeepContext). */
  noteFallback(via) {
    const key = this.keepSince != null ? this.keepSince : -1;
    if (this.fallbackFor === key) return;
    this.fallbackFor = key;
    this.fallbackCount = (this.fallbackCount || 0) + 1;   // diagnostics: reported by the trial page
    const k = this.keepCtx;
    this.log('keepctx.fallback', { via, state: k ? k.ctx.state : null, stalled: k ? k.stalled : null, resumeFailed: k ? k.resumeFailed : null, wall: Date.now() });
  }

  /* Variant C: one AudioContext, created in the first user play() gesture and kept running for the
     player's lifetime, plays looped noise at keepContextLevel (non-zero, so WebKit does not treat the
     output as silent). While the user has paused, the element really pauses (lock screen shows the true
     state) and only the context produces audio. Whether iOS keeps a page alive for a Web Audio context
     alone, and whether it lets the context run with the screen locked, is what the lock test answers:
     WebKit may interrupt Web Audio when the page goes to the background. Every state change and clock
     stall is logged (keepctx.*); when the context is not running at pause time, or stalls during the
     pause, the engine falls back to direction A. */
  startKeepContext() {
    if (this.o.pauseKeepAlive !== 'context') return;
    const kc = this.keepCtx;
    if (kc && this.o.keepContextMode === 'pause') {
      /* A play: the context must stop first; the element starts once it has (readyToResume, at most 1 s). */
      kc.askedAt = null; kc.resumeFailed = false;
      this.ctxPlayAt = performance.now(); this.ctxGateLogged = false;
      this.timers.after(1000, () => this.tryResume());
      this.syncCtx('play');
      return;
    }
    if (kc) {
      if (kc.ctx.state !== 'running' && kc.ctx.state !== 'closed') {
        this.log('keepctx.resume', { state: kc.ctx.state });
        try { kc.ctx.resume().catch((e) => this.log('keepctx.error', { e: e.name, at: 'resume' })); } catch (e) {}
      }
      return;
    }
    const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AC) { this.log('keepctx.error', { e: 'unsupported' }); return; }
    try {
      const hint = this.o.keepContextLatencyHint;
      const ctx = hint != null ? new AC({ latencyHint: hint }) : new AC();
      const n = ctx.sampleRate, buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
      const a = this.o.keepContextLevel;
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * a;
      const src = ctx.createBufferSource();
      src.buffer = buf; src.loop = true; if (this.o.keepContextConnect !== false) src.connect(ctx.destination); src.start();
      const k = this.keepCtx = { ctx, src, ct: 0, since: performance.now(), stalled: false, stateGen: 0, stateAt: performance.now(), op: null, stuck: null, askedAt: null, resumeFailed: false };
      ctx.onstatechange = () => {
        if (this.keepCtx !== k) return;
        k.stateGen++; k.stateAt = performance.now(); k.stuck = null;
        this.log('keepctx.state', { state: ctx.state, wall: Date.now() });
        if (ctx.state === 'interrupted') this.drainSignal('context-interrupted', !!this.drain && this.drain.ctxState0 === 'interrupted');
        if (this.o.keepContextMode === 'pause') { this.syncCtx('statechange'); this.tryResume(); }
      };
      const pauseMode = this.o.keepContextMode === 'pause';
      if (ctx.state !== 'running') {
        /* Started in the user gesture (unlocks it). 'pause' mode: through the state machine, which suspends it again. */
        if (pauseMode) this.ctxCall('resume', 'unlock');
        else { try { ctx.resume().catch((e) => this.log('keepctx.error', { e: e.name, at: 'resume' })); } catch (e) {} }
      }
      this.log('keepctx.start', { state: ctx.state, rate: ctx.sampleRate, baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency,
        hint: hint != null ? hint : null, mode: this.o.keepContextMode, connect: this.o.keepContextConnect !== false });
      /* 'pause' mode: created (and unlocked) in this first play gesture, then suspended while the element plays. The
         first play calls el.play() synchronously in the gesture, so it does not wait for this. */
      if (pauseMode) this.syncCtx('start');
      if (this.o.diagContextClockMs > 0) this.startCtxClock(k);
    } catch (e) { this.log('keepctx.error', { e: e.name || String(e) }); }
  }

  /** Variant C: the user paused and the element really is paused (no silence on it). */
  contextPaused() {
    return this.o.pauseKeepAlive === 'context' && !this.want && !this.silence && this.resumeAt == null && !!this.el;
  }

  /** The context runs and its clock has moved within frozenCheckSec. */
  keepCtxOk() {
    const k = this.keepCtx;
    if (!k) return false;
    if (this.o.keepContextMode === 'pause') {
      /* Suspended while playing, resumed once a pause has settled: fine until the resume of this pause failed or has
         not made it run within the grace time (counted from when it was asked for). */
      if (k.ctx.state === 'closed' || k.resumeFailed) return false;
      if (k.ctx.state === 'running') return !k.stalled;
      return k.askedAt == null || performance.now() - k.askedAt < this.o.keepContextResumeGraceMs;
    }
    return k.ctx.state === 'running' && !k.stalled;
  }

  /** From tick: watch the context clock; during a variant-C pause, fall back to silence when it stops. */
  checkKeepContext() {
    const k = this.keepCtx;
    if (!k) return;
    const now = performance.now(), ct = k.ctx.currentTime;
    if (!k.sampledAt || now - k.sampledAt > 30000) { k.sampledAt = now; this.sampleOutput('periodic'); }
    if (ct !== k.ct || k.ctx.state !== 'running') {
      if (ct !== k.ct && k.stalled) { k.stalled = false; this.log('keepctx.clock', { moving: true }); }
      k.ct = ct; k.since = now;
    } else if (!k.stalled && now - k.since >= this.o.frozenCheckSec * 1000) {
      k.stalled = true;
      this.log('keepctx.clock', { moving: false, ms: Math.round(now - k.since) });
    }
    this.logOutputLatency();   // diagnostics only
    if (this.o.keepContextMode === 'pause') this.syncCtx('tick');
    const cPause = this.keepWanted && !this.want && !this.silence && !this.drain && this.el && this.cur;
    if (!cPause) { k.pausedSince = null; return; }
    if (!this.keepCtxOk()) {
      this.noteFallback('watch');
      this.enterSilence(this.heardTime());
      return;
    }
    if (k.pausedSince == null) k.pausedSince = now;
    else if (this.o.keepContextFailAfterSec > 0 && !k.failedOnPurpose && now - k.pausedSince >= this.o.keepContextFailAfterSec * 1000) {
      k.failedOnPurpose = true;
      this.log('keepctx.debugfail', { afterSec: this.o.keepContextFailAfterSec });
      try { k.ctx.close(); } catch (e) {}
    }
    else if (now - (this.keepSince != null ? this.keepSince : k.pausedSince) >= this.keepAliveMs()) {
      /* Same cap as direction A, from the same pause start: stop keeping the page alive; play() resumes the context. */
      this.log('keepctx.cap');
      this.keepWanted = false; k.pausedSince = null;
      if (this.o.keepContextMode === 'pause') this.syncCtx('cap');
      else { try { k.ctx.suspend().catch(() => {}); } catch (e) {} }
      this.keepAliveEnded();
    }
  }

  /** Diagnostics: the context's outputLatency changes when the output route changes (iPhone: 0.163 s on AirPods):
      log every change (keepctx.outlat), with the wall clock. */
  logOutputLatency() {
    const k = this.keepCtx;
    if (!k) return;
    let v = null;
    try { v = k.ctx.outputLatency != null ? +k.ctx.outputLatency.toFixed(4) : null; } catch (e) {}
    if (k.outLat === undefined) { k.outLat = v; return; }
    if (v !== k.outLat) { this.log('keepctx.outlat', { from: k.outLat, to: v, state: k.ctx.state, hidden: hidden() || undefined, wall: Date.now() }); k.outLat = v; }
  }

  /** Variant C: the context and the element share the output; record the context's output timestamp and
      latency against the element clock right after playback (re)starts and every 30 s, to see how the
      output-latency estimate settles after a real pause (the element clock ran ~0.9 s ahead of the
      audible position for a second or two over AirPlay). */
  sampleOutput(label) {
    const k = this.keepCtx, el = this.el;
    if (!k || !el) return;
    const c = k.ctx, o = { label, elCt: +this.srcNow().toFixed(3), state: c.state };
    try { if (c.getOutputTimestamp) { const ts = c.getOutputTimestamp(); o.ctxTime = ts.contextTime != null ? +ts.contextTime.toFixed(4) : null; o.perfTime = ts.performanceTime != null ? Math.round(ts.performanceTime) : null; } } catch (e) {}
    try { o.outputLatency = c.outputLatency != null ? +c.outputLatency.toFixed(4) : null; o.baseLatency = c.baseLatency != null ? +c.baseLatency.toFixed(4) : null; } catch (e) {}
    o.now = Math.round(performance.now());
    this.log('keepctx.out', o);
  }

  sampleOutputAfterPlay() {
    if (!this.keepCtx) return;
    for (const ms of [0, 250, 500, 1000, 1500, 2000, 3000]) this.timers.after(ms, () => this.sampleOutput('play+' + ms));
  }

  stopKeepContext() {
    const k = this.keepCtx;
    if (!k) return;
    this.keepCtx = null;
    if (k.clockTimer) this.timers.clear(k.clockTimer);
    try { k.src.stop(); } catch (e) {}
    try { k.ctx.close(); } catch (e) {}
  }

  /* Variant C 'pause': one state machine for the context. It should run only in a settled user pause (no drain, no
     silence fallback, keep-alive not ended, its resume not failed); at every other time it should be suspended. One
     resume/suspend call at a time; when a call settles, the state changes, or on every tick, the actual state is
     brought to the wanted one again. So a resume that completes late (after a play, after a fallback to A, after the
     cap) is followed by a suspend, and a pause during a pending suspend gets its resume once that settles. */
  ctxShouldRun() {
    const k = this.keepCtx;
    return !!k && this.keepWanted && !this.want && !this.silence && !this.drain && !!this.el && !!this.cur && !k.resumeFailed;
  }

  syncCtx(why) {
    const k = this.keepCtx;
    if (!k || this.o.keepContextMode !== 'pause' || k.op || k.ctx.state === 'closed') return;
    const run = this.ctxShouldRun(), st = k.ctx.state;
    if (run && st !== 'running' && k.stuck !== 'resume') this.ctxCall('resume', why);
    else if (!run && st === 'running' && k.stuck !== 'suspend') this.ctxCall('suspend', why);
  }

  /** One resume or suspend. A call that has not settled after its time (resume: the grace time; suspend: 1 s) is
      given up: a resume then counts as failed (fallback to A); the same call is not repeated until the state changes. */
  ctxCall(kind, why) {
    const k = this.keepCtx, t0 = performance.now(), op = k.op = { kind, why, t0 };
    if (kind === 'resume' && why !== 'unlock' && k.askedAt == null) k.askedAt = t0;
    this.log('keepctx.' + kind, { why, state: k.ctx.state });
    const settle = (how) => {
      if (k.op !== op) return;
      k.op = null;
      if (how === 'timeout') k.stuck = kind;
      if (kind === 'resume' && how !== 'ok' && why !== 'unlock') k.resumeFailed = true;
      this.log(kind === 'resume' ? 'keepctx.resumed' : 'keepctx.suspended', { why, how, ms: Math.round(performance.now() - t0), state: k.ctx.state, wall: Date.now() });
      if (this.keepCtx !== k) return;
      this.syncCtx('settle');
      this.tryResume();
      if (kind === 'resume' && how !== 'ok') this.checkKeepContext();   // fall back to A now, not at the next tick
    };
    try { k.ctx[kind]().then(() => settle('ok'), (e) => settle('error:' + (e && e.name))); } catch (e) { settle('throw:' + (e && e.name)); }
    this.timers.after(kind === 'resume' ? this.o.keepContextResumeGraceMs : 1000, () => settle('timeout'));
  }

  /** A play waits until the context has stopped (no call pending, not running), for at most 1 s from the play. */
  ctxGateBlocks() {
    const k = this.keepCtx;
    if (!k || this.o.keepContextMode !== 'pause' || !this.want || this.ctxPlayAt == null) return false;
    const waited = performance.now() - this.ctxPlayAt;
    const busy = !!k.op || k.ctx.state === 'running';
    if (busy && waited < 1000) return true;
    if (!this.ctxGateLogged) { this.ctxGateLogged = true; this.log('keepctx.gate', { ms: Math.round(waited), how: busy ? 'timeout' : 'stopped', state: k.ctx.state }); }
    return false;
  }

  /** Diagnostics: the context clock against performance.now every diagContextClockMs, only while the context runs.
      Two consecutive samples are compared when both were taken while running, with no state change between them
      (a non-running sample or a statechange starts a new stretch) and with the same timestamp source (getOutputTimestamp
      or currentTime). A change d of (performanceTime − contextTime) over 2 ms is one keepctx.clk record with both
      samples, the interval, the median of recent intervals and the time since the last state change, and a kind:
        jitter  |d| < 8 ms (timestamp rounding: ±2.7 ms = one 128-frame quantum; pairs of ± small steps),
        recent  |d| >= 8 ms within 2 s of a state change (the context starting or stopping),
        gap     |d| >= 8 ms over an interval longer than 2 × the usual interval of this stretch (median of its recent
                intervals, kept within 1-2.5 × nominal): timers stopped or the page was frozen,
        loss    +8 to +40 ms otherwise: output the context did not render while the page ran normally (on the Mac mini
                each one was 18-19 ms, one zeroed output cycle),
        shift   otherwise (negative, or over 40 ms): the timestamps were re-based — on the iPhone ±50-130 ms steps came
                with AirPods route changes and the page returning to the foreground; not a loss.
      Under the lock screen timers run about every 2 s: the median follows that.
      Counts by kind (and skipped pairs: state, src) are in k.clk and in keepctx.clksum every 60 s. */
  startCtxClock(k) {
    const nominal = this.o.diagContextClockMs;
    const st = k.clk = { n: 0, kinds: { loss: 0, shift: 0, gap: 0, recent: 0, jitter: 0 }, skips: { state: 0, src: 0 }, medMs: null };
    const iv = [];
    let prev = null, lastSum = performance.now();
    /* The usual interval of this stretch: median of its last intervals (at least 3, else the nominal), kept between the
       nominal and 2.5 × nominal (the lock screen runs timers about every 2 s); reset with every new stretch. */
    const usual = () => { if (iv.length < 3) return nominal; const a = iv.slice().sort((x, y) => x - y); return Math.min(2.5 * nominal, Math.max(nominal, a[a.length >> 1])); };
    const sample = k.clockSample = () => {   // (also called directly by tests)
      if (this.keepCtx !== k) return;
      const c = k.ctx, now = performance.now(), wall = Date.now();
      if (now - lastSum >= 60000) {
        lastSum = now;
        this.log('keepctx.clksum', { n: st.n, kinds: Object.assign({}, st.kinds), skips: Object.assign({}, st.skips), medMs: st.medMs, state: c.state, rate: c.sampleRate, baseLatency: c.baseLatency, outputLatency: c.outputLatency, wall });
      }
      if (c.state !== 'running') { prev = null; iv.length = 0; return; }
      let ts = null;
      try { ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null; } catch (e) {}
      const src = ts && ts.performanceTime != null && ts.contextTime != null && ts.performanceTime > 0 ? 'ts' : 'ct';
      const ctxTime = src === 'ts' ? ts.contextTime : c.currentTime;
      const off = src === 'ts' ? ts.performanceTime - ts.contextTime * 1000 : now - c.currentTime * 1000;
      const cur = { off: +off.toFixed(2), wall, now, gen: k.stateGen, src, ctxTime: +ctxTime.toFixed(4), state: 'running' };
      st.n++;
      if (prev) {
        const gapMs = now - prev.now;
        if (prev.gen !== cur.gen) { st.skips.state++; iv.length = 0; }
        else if (prev.src !== cur.src) { st.skips.src++; iv.length = 0; }
        else {
          const med = usual(), d = off - prev.off, since = now - k.stateAt;
          if (Math.abs(d) > 2) {
            const kind = Math.abs(d) < 8 ? 'jitter' : since < 2000 ? 'recent' : gapMs > 2 * med ? 'gap' : d >= 8 && d <= 40 ? 'loss' : 'shift';
            st.kinds[kind]++;
            const out = (x) => ({ off: x.off, wall: x.wall, state: x.state, src: x.src, ctxTime: x.ctxTime });
            this.log('keepctx.clk', { kind, d: +d.toFixed(2), gapMs: Math.round(gapMs), medMs: Math.round(med), sinceStateMs: Math.round(since), nominalMs: nominal, a: out(prev), b: out(cur) });
          }
          iv.push(gapMs); if (iv.length > 15) iv.shift();   // intervals of this stretch only (the clamp bounds outliers)
        }
        st.medMs = Math.round(usual());
      }
      prev = cur;
    };
    k.clockTimer = this.timers.every(nominal, sample);
  }

  /** Diagnostics (diagAppendLog): one entry per completed media append. */
  logAppendDone() {
    const op = this.inflight;
    if (!this.o.diagAppendLog || !op || op.type !== 'append' || op.init || op.t0 == null || op.logged) return;
    op.logged = true;
    this.log('sb.append', { s: +(op.start / this.sr).toFixed(4), e: +(op.end / this.sr).toFixed(4), n: Math.round((op.end - op.start) / 1024),
      ms: Math.round(performance.now() - op.t0), ct: this.el ? +this.el.currentTime.toFixed(3) : null });
  }

  /* ---------------- direction A: silence on the same element ---------------- */

  /* iOS suspends a background page that has not produced audio for ~10–20 s; afterwards lock-screen
     play / seek / skip reach the page only after unlock and the Now Playing controls disappear. A second
     media element looping silence kept the page alive but fought the main element for the media session
     (lock test, ebb849c: starting it interrupted the main element without a pause event, the lock-screen
     button showed the opposite state, the session was dropped after a long pause, AirPlay picked it up).
     So the one element keeps playing: after a user pause (and the drain measurement) the engine appends a
     region of digital silence after everything buffered, seeks there and plays. The listener's position
     stays at the logical pause position (resumeAt); play() resumes with a seek transaction to it. The
     system sees this as playing (lock-screen button "pause"), so the pause action resumes as well. After
     pauseKeepAliveSec the element really pauses. */
  enterSilence(at) {
    if (!this.el || !this.cur || this.want) return;
    this.dropAttempt();
    /* Only direction A moves the element away (into the silent region), so only then is the logical position
       kept apart in resumeAt. Variant C and no keep-alive leave the element paused where the transaction put
       it: play() resumes it directly. (Setting resumeAt there made play() redo the seek: a second restart and
       a seek to the position the element already had — no sound for 100 s on the iPhone, M14.) */
    if (!this.silenceKeepAlive() || !this.sb) return;
    this.resumeAt = Math.max(0, Math.min(this.duration - 0.3, at));
    this.silenceInterrupted = false;
    this.silenceFailed = false;   // lock hint only
    this.exitSilence('restart');
    const el = this.el;
    if (!el.paused) { this.pauseElement(); }
    /* Queued appends and seeks belong to what was playing (e.g. a load's start seek): the logical position
       is resumeAt now, and the silent region gets its own seek below. */
    this.queue = this.queue.filter((op) => op.type !== 'append' && op.type !== 'seekTo' && op.type !== 'seekAbs');
    this.abortAppend();
    this.closeRun(this.run);
    for (const t of this.upcoming) if (t.state === 'appending') t.state = 'ready';
    this.eos = false;
    /* After the end of the stream was signalled (paused in the last seconds, or played to the end), the
       source is ended and its duration fixed: a removal reopens it, so the silent region's duration change
       and seek are not clamped to the old end. */
    if (this.ms.readyState === 'ended') this.enqueue({ type: 'remove', start: 0, end: Math.max(0.001, el.currentTime - this.o.keepBehindSec) });
    const n = Math.round(this.o.silenceChunkSec * this.sr), zero = new Float32Array(n);
    const baseF = alignUp(Math.max(this.appendedEnd, Math.ceil(el.currentTime * this.sr)) + Math.round(0.5 * this.sr));
    const sil = this.silence = { gen: (this.silenceGen = (this.silenceGen || 0) + 1), track: { index: -1, src: new MemorySource([zero, zero], n), frames: n, baseF }, startF: baseF, playing: false };
    this.eos = false;
    this.run = this.newRun({ track: sil.track, f0: 0 });
    this.run.silence = true;
    this.held = []; this.appendedEnd = this.run.W + baseF;
    this.log('silence.start', { at: +this.resumeAt.toFixed(3), region: +(baseF / this.sr).toFixed(3) });
    this.seekElement(baseF / this.sr + 0.05);
    this.fill();
    this.armSilenceCap();
    this.checkSilencePlay();
    this.updateMediaSession(true);
    /* Last, once the silence is in place: a listener of the warm.drop record that calls play() acts on that state. */
    if (this.silence === sil) this.dropWarm('silence');
  }

  /** The keep-alive limit in ms (Infinity: none). */
  keepAliveMs() { const s = this.o.pauseKeepAliveSec; return s === Infinity || s == null ? Infinity : Math.max(0, s) * 1000; }

  /** Direction A: end the silence when the limit is reached, counted from the start of the pause (also after
      a fallback from variant C, so a pause is never kept alive longer than the limit). */
  armSilenceCap() {
    const sil = this.silence;
    this.timers.clear(this.silenceTimer); this.silenceTimer = null;
    if (!sil) return;
    const cap = this.keepAliveMs();
    if (cap === Infinity) return;
    const since = this.keepSince != null ? this.keepSince : performance.now();
    this.silenceTimer = this.timers.after(Math.max(0, Math.round(cap - (performance.now() - since))), () => {
      if (this.silence !== sil) return;
      /* A system pause is waiting (holdSystemPause): everything stays as it was until the wait ends (only 30 ms late).
         Then: resumed or the session taken -> no cap; still paused in this silence -> the cap now (capDueAfterHold). */
      if (this.pauseHold) { this.pauseHold.capDue = sil; this.log('silence.cap.deferred'); return; }
      this.silenceCapReached();
    });
  }

  silenceCapReached() {
    this.log('silence.cap');
    this.keepWanted = false;
    this.exitSilence('cap');
    this.pauseElement();
    this.keepAliveEnded();
  }

  /** A cap deferred by a wait (armSilenceCap): applied once the wait ended with the same silence still running. */
  capDueAfterHold(hold) {
    if (hold.capDue && this.silence === hold.capDue && !this.want) this.silenceCapReached();
  }

  keepAliveEnded() {
    const afterSec = this.o.pauseKeepAliveSec;
    this.keepExpired = { afterSec };
    this.emit('keepaliveend', { afterSec });
    this.refreshStatus();
    this.syncLockHint();
  }

  /** Change the keep-alive limit (seconds, Infinity = none). A pause being kept alive now is measured from
      its start against the new value: already past it, the keep-alive ends at once. */
  setPauseKeepAliveSec(sec) {
    const v = sec === Infinity || sec == null ? Infinity : Number(sec);
    if (!(v > 0)) throw new RangeError('pauseKeepAliveSec must be > 0 or Infinity');
    this.o.pauseKeepAliveSec = v;
    this.log('keepalive.limit', { sec: v === Infinity ? 'none' : v, active: !!(this.silence || (this.keepCtx && this.keepWanted && !this.want)) });
    if (this.silence) this.armSilenceCap();
    if (this.keepCtx) this.checkKeepContext();
  }

  /** Start the element on the silent region once enough of it is buffered. */
  checkSilencePlay() {
    const sil = this.silence, el = this.el;
    if (!sil || sil.playing || !el || this.want || el.seeking || el.readyState < 3 || this.bufferedAhead() < 0.2) return;
    sil.playing = true;
    const gen = sil.gen;
    el.play().then(() => { if (this.silence === sil) this.log('silence.playing'); }, (e) => {
      if (this.silence !== sil || sil.gen !== gen) return;
      this.log('silence.error', { e: e.name });
      this.silence = null;                  // stays paused; resumeAt still holds the position
      this.silenceFailed = true;            // nothing keeps the page alive: only the lock hint reads this
      this.syncLockHint();
    });
  }

  /** Leave silence (the caller decides what the element does next). */
  exitSilence(why) {
    if (!this.silence) return;
    this.endSeekRetry();   // a retry of the silent region's seek
    this.silence = null;
    this.timers.clear(this.silenceTimer);
    this.log('silence.stop', { why });
  }

  /** Silence chunks follow each other on the timeline while paused. */
  nextSilenceRun() {
    const sil = this.silence, prev = this.run;
    sil.track = { index: -1, src: sil.track.src, frames: sil.track.frames, baseF: prev.baseF + alignUp(prev.frames) };
    this.closeRun(prev);
    this.run = this.newRun({ track: sil.track, f0: 0 });
    this.run.silence = true;
  }

  /** The engine thinks it plays, but the element clock has not moved for frozenCheckSec while audio is
      buffered and nothing is pending: the element was stopped from outside without a pause event (iOS
      media-session interruption seen in the lock test). Sync to paused at the real position; the next
      play() resumes through a seek transaction (el.play() on such an element is a no-op). */
  checkFrozen() {
    const el = this.el;
    if (!el || !this.want || el.paused || el.seeking || this.resumePending || this.drain || this.silence || el.ended) { this.frozen = null; return; }
    const now = performance.now(), ct = el.currentTime;
    if (!this.frozen || this.frozen.ct !== ct) { this.frozen = { ct, since: now, armed: this.bufferedAhead() >= 0.5 }; return; }
    /* Not enough audio to play is waiting, not an external stop: a fresh interval starts at the first
       check that finds enough buffered audio. */
    if (this.bufferedAhead() < 0.5) { this.frozen.armed = false; return; }
    if (!this.frozen.armed) { this.frozen.armed = true; this.frozen.since = now; return; }
    if (now - this.frozen.since < this.o.frozenCheckSec * 1000) return;
    const pos = this.srcNow();
    this.log('external.stop', { ct: +ct.toFixed(3), ms: Math.round(now - this.frozen.since) });
    this.drainSignal('external-stop');   // no drain while playing: only forgets the recent drains
    this.frozen = null;
    ++this.playGen;
    this.want = false; this.internal = false;
    this.pauseElement();
    this.resumeAt = Math.max(0, Math.min(this.duration - 0.3, pos));
    this.silenceInterrupted = 'external-stop';   // as after an external pause: a system 'pause' action is not "resume"
    this.emit('pause');
    this.updateMediaSession();
  }

  /* ---------------- Media Session ---------------- */

  /** The lock-screen skip pair in use: 'seek' (±10 s) or 'track' (previous / next). */
  get mediaSessionSkip() { return this.o.mediaSessionSkip === 'track' ? 'track' : 'seek'; }

  /** Switch the lock-screen skip pair while running. With handlers registered, the pair no longer wanted is set to
      null and the other one registered, in place; nothing else changes (no play, pause, seek, metadata, playbackState
      or keep-alive). Without an element only the option changes; the next element registers by it. */
  setMediaSessionSkip(mode) {
    if (mode !== 'seek' && mode !== 'track') throw new TypeError("mediaSessionSkip must be 'seek' or 'track'");
    if (this.destroyed || mode === this.mediaSessionSkip) return;
    this.o.mediaSessionSkip = mode;
    const live = !!(this.msHandlers && typeof navigator !== 'undefined' && navigator.mediaSession);
    this.log('ms.skip', { mode, live });
    if (live) this.registerMediaSession(MS_SKIP_KEYS);
  }

  setupMediaSession() {
    if (!this.o.mediaSession || typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const handlers = {
      play: () => { this.play().catch(() => {}); },
      /* The system shows a "pause" button during silence. An interruption can send its own
         follow-up pause, so keep the saved position for an explicit play in that case. */
      pause: () => {
        /* During a drain of a pause (also after a play() during it): another device taking the route. Not during a PEQ
           drain while playing: that one is the user's pause. */
        if (this.drain && (!this.want || this.drain.why === 'anchor')) this.drainSignal('system-pause');
        if (this.pauseHold) { this.endPauseHold('pause'); return; }   // a second system pause while one waits: both void
        if (this.want) this.pause();
        else if (this.resumeAt != null && !this.silenceInterrupted && this.holdSystemPause()) return;
        else this.systemPauseWhilePaused();
      },
      seekto: (d) => { if (d && typeof d.seekTime === 'number') this.seek(d.seekTime); },
      seekbackward: (d) => this.seek(this.heardTime() - ((d && d.seekOffset) || 10)),
      seekforward: (d) => this.seek(this.heardTime() + ((d && d.seekOffset) || 10)),
      nexttrack: () => { this.next().catch(() => {}); },
      previoustrack: () => { this.previous().catch(() => {}); }
    };
    /* Every action is logged with what the player was doing (diagnostics: tells a system "pause" on a route change from
       a lock-screen tap only together with the other records, but at least shows which action came). */
    const mode = () => this.silence ? 'silence' : this.want ? 'playing' : this.contextPaused() && this.keepWanted ? 'cpause' : 'paused';
    for (const [k, fn] of Object.entries(handlers)) {
      handlers[k] = (d) => {
        try {
          this.checkPageGap();   // a gap before the action: it was pressed while the page was not running
          this.log('ms.action', { action: k, mode: mode(), hidden: hidden() || undefined, as: this.asState(), seekTime: d && typeof d.seekTime === 'number' ? +d.seekTime.toFixed(3) : undefined });
        } catch (e) {}
        return fn(d);
      };
    }
    this.msActions = handlers;
    this.msHandlers = {};
    this.registerMediaSession(Object.keys(handlers));
  }

  /** Register the given actions by the current skip mode. iOS shows either ±10 s or previous / next on the lock
      screen, not both: the pair not in use is set to null. msHandlers holds what is registered (null for that pair). */
  registerMediaSession(keys) {
    const ms = navigator.mediaSession;
    const off = this.mediaSessionSkip === 'track' ? MS_SKIP_SEEK : MS_SKIP_TRACK;
    for (const k of keys) {
      const fn = off.includes(k) ? null : this.msActions[k];
      try { ms.setActionHandler(k, fn); } catch (e) {}
      this.msHandlers[k] = fn;
    }
  }

  clearMediaSession() {
    if (!this.msHandlers || typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const ms = navigator.mediaSession;
    for (const k of Object.keys(this.msHandlers)) { try { ms.setActionHandler(k, null); } catch (e) {} }
    try { ms.metadata = null; } catch (e) {}
    if (this.lockHintOn) { this.lockHintOn = false; this.log('ms.hint', { on: false, why: 'clear' }); }
    try { ms.playbackState = 'none'; } catch (e) {}
    try { if (ms.setPositionState) ms.setPositionState(); } catch (e) {}
    this.msHandlers = null;
  }

  updateMediaSession(metadata = false) {
    if (!this.msHandlers || typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const ms = navigator.mediaSession;
    /* 'playing' only while audio actually flows: preparing, buffering and errors show as paused. */
    const st = this.status();
    try { ms.playbackState = this.want && st === 'playing' ? 'playing' : 'paused'; } catch (e) {}
    if (this.syncLockHint()) metadata = false;   // just set, with the hint on or off
    if (metadata) this.setMetadata();
    this.updatePosition(true);
  }

  /** Write the Media Session metadata, with the lock-screen hint or without. True when the write went through. */
  setMetadata(hint = this.lockHintOn) {
    if (typeof MediaMetadata === 'undefined') return false;
    try {
      const t = this.tracks[this.index] || {};
      navigator.mediaSession.metadata = new MediaMetadata(hint
        ? { title: String(this.o.lockHint), artist: t.title || '', album: t.album || '', artwork: t.artwork || [] }
        : { title: t.title || '', artist: t.artist || '', album: t.album || '', artwork: t.artwork || [] });
      return true;
    } catch (e) { return false; }
  }

  /** Why the lock-screen hint applies now (see lockHint), or null: the intent is paused (after the first play) and
      nothing keeps the page alive. Read from the state the keep-alive paths leave behind, not decided here. */
  lockHintWhy() {
    if (!this.el || !this.cur || this.want || !this.everPlayed || this.silence) return null;
    const si = this.silenceInterrupted;
    if (si) return typeof si === 'string' ? si : 'interrupted';   // external / session / external-stop / interrupted
    if (this.silenceFailed) return 'silence-error';
    if (this.keepExpired) return 'cap';
    if (!this.o.pauseKeepAlive) return 'off';
    return null;
  }

  /** Lock-screen hint on or off as the state now says; writes the metadata when that changes. True when that write
      went through (then the hint state and its record follow it; a failed write changes neither, the next update tries
      again). Without the lockHint option nothing happens (the metadata calls are as before). */
  syncLockHint() {
    if (!this.o.lockHint || !this.msHandlers || typeof navigator === 'undefined' || !navigator.mediaSession) return false;
    const why = this.lockHintWhy(), on = why != null;
    if (on === !!this.lockHintOn) return false;
    if (!this.setMetadata(on)) return false;
    this.lockHintOn = on;
    this.log('ms.hint', { on, why: on ? why : this.want ? 'play' : this.silence ? 'silence' : 'state' });
    return true;
  }

  updatePosition(force = false) {
    if (!this.msHandlers || typeof navigator === 'undefined' || !navigator.mediaSession || !navigator.mediaSession.setPositionState || !this.cur) return;
    const now = performance.now();
    if (!force && now - (this.posAt || 0) < 1000) return;
    this.posAt = now;
    const position = Math.max(0, Math.min(this.duration, this.heardTime()));
    /* Paused into silence: the element plays, so keep the reported progress (nearly) still. */
    const rate = (this.resumeAt != null && !this.want) || (this.atEnd && !this.want) || (this.want && this.starving()) ? 1e-6 : this.rate;
    try { navigator.mediaSession.setPositionState({ duration: this.duration, position, playbackRate: rate }); }
    catch (e) { try { navigator.mediaSession.setPositionState({ duration: this.duration, position, playbackRate: this.rate }); } catch (e2) {} }
  }

  /* ---------------- clipping ---------------- */

  resetClips() {
    const prev = this.clips.level;
    this.clips = { over: 0, near: 0, overAt: 0, nearAt: 0, level: prev };
    this.checkClipLevel();
  }
  /** Count samples over and near full scale. Non-finite samples (NaN, ±Infinity) are set to 0 here, the one place every
      sample passes before the encoder, and counted as over; returns how many there were. */
  meter(out, n, pos) {
    let over = 0, near = 0, bad = 0;
    for (let c = 0; c < 2; c++) {
      const y = out[c];
      for (let i = 0; i < n; i++) {
        const v = y[i] < 0 ? -y[i] : y[i];
        if (v > 1) { over++; if (v === Infinity) { bad++; y[i] = 0; } }
        else if (v > NEAR_FULL) near++;
        else if (v !== v) { over++; bad++; y[i] = 0; }
      }
    }
    if (over) { this.clips.over += over; this.clips.overAt = pos / this.sr; }
    if (near) { this.clips.near += near; this.clips.nearAt = pos / this.sr; }
    if (over || near) this.checkClipLevel();
    return bad;
  }
  checkClipLevel() {
    const st = this.clipStatus();
    if (st.level !== this.clips.level) { this.clips.level = st.level; this.emit('clip', st); }
  }
  profilePeak(profile) {
    if (!this.peakCache.has(profile)) this.peakCache.set(profile, responsePeak(profile, this.sr));
    return this.peakCache.get(profile);
  }

  /* ---------------- events and trace ---------------- */

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  ctr() { return this.el ? +this.srcNow().toFixed(3) : null; }
  log(type, data) {
    const e = Object.assign({ t: Math.round(performance.now()), type }, data || {});
    this.traceLog.push(e); if (this.traceLog.length > 2000) this.traceLog.shift();
    this.emit('trace', e);
  }
}
