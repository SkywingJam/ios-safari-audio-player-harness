// Seeks the browser never starts (no 'seeking', no 'seeked'): measured in headless Chromium (MediaSource fallback, real
// WebCodecs, real backend) on 2026-11-21 —
//   (b) a seek 1 ms away from where a paused, not seeking element stands (the seek.nudge after a restart) does nothing:
//       currentTime stays, seeking stays false, no events;
//   (a) a seek issued while another one is still in progress is dropped at once: seeking false, currentTime back to
//       where the element was before the first seek, no events; a seek issued right after that was dropped too.
// The engine waited for a 'seeked' that never came: (b) state().currentTime stayed at the seek target while the element
// played on; (a) the element stayed paused at the old position until the stall watchdog re-issued the seek (~4 s).
// The handling applies on the MediaSource fallback only; with ManagedMediaSource (Safari) the element gets the plain
// assignment as before (no readings of such seeks there).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeAudio, FakeMediaSource } from './fakes.mjs';

const SR = 48000, PR = 2112;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { makeFakePcm } = await import('./pcm-fake.mjs');

const live = new Set(), clocks = new Set();
let restoreFallback = null;
test.afterEach(() => {
  for (const stop of clocks) stop();
  clocks.clear();
  for (const p of live) p.destroy();
  live.clear();
  if (restoreFallback) { restoreFallback(); restoreFallback = null; }
  delete globalThis.navigator.audioSession;
});

/* No ManagedMediaSource: the engine takes window.MediaSource and el.src = URL.createObjectURL(ms) (headless Chromium). */
function useFallback() {
  if (restoreFallback) return;   // already on it (a second player in the same test): keep the globals saved first
  const mms = globalThis.ManagedMediaSource, ms = globalThis.MediaSource, create = URL.createObjectURL;
  let n = 0;
  FakeAudio.urlMap = new Map();
  delete globalThis.ManagedMediaSource;
  globalThis.MediaSource = FakeMediaSource;
  URL.createObjectURL = (obj) => { const u = 'blob:fake/' + (++n); FakeAudio.urlMap.set(u, obj); return u; };
  restoreFallback = () => { globalThis.ManagedMediaSource = mms; if (ms === undefined) delete globalThis.MediaSource; else globalThis.MediaSource = ms; URL.createObjectURL = create; FakeAudio.urlMap = null; };
}

/* Chromium's behaviours on this element instance (the prototype's setter does the real seek). Every assignment is
   recorded with the engine state at that moment. */
function chromiumSeeks(el, p, { ignoreTiny = false, dropWhileSeeking = false, dropIf = null } = {}) {
  const proto = Object.getPrototypeOf(el), desc = Object.getOwnPropertyDescriptor(proto, 'currentTime');
  const log = [], assigns = [];
  let before = null, busyUntil = 0;
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get() { return desc.get.call(this); },
    set(t) {
      assigns.push({ t, queued: p.seekQueued(), at: Date.now(), destroyed: !!p.destroyed });
      if (ignoreTiny && !this.seeking && Math.abs(t - this.__t) < 0.002 && t !== this.__t) { log.push('ignored ' + t); return; }
      /* Measured: the seek issued right after such a drop was dropped as well; modelled as a short busy window. */
      if (dropWhileSeeking && (this.seeking || Date.now() < busyUntil)) {
        clearTimeout(this._seekTimer);
        if (this.seeking) { this.seeking = false; this._t = before; busyUntil = Date.now() + 30; }
        log.push('dropped ' + t + ' back to ' + before);
        return;
      }
      if (dropIf && dropIf(t, this)) { log.push('dropped ' + t); return; }
      if (!this.seeking) before = this.__t;
      desc.set.call(this, t);
    }
  });
  return { log, assigns };
}

async function makeList(n, { segDelay = () => 2, infoDelay = 30, fallback = true, opts = {}, ready = true } = {}) {
  if (fallback) useFallback();
  const files = {}; for (let i = 1; i <= n; i++) files[i] = SR * 60;
  const fake = makeFakePcm(files, { delayMs: (u) => (/\/info/.test(u) ? infoDelay : segDelay(+/files\/(\d+)/.exec(u)[1])) });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: { fetch: fake.fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } }, opts));
  live.add(p);
  const loading = p.setPlaylist(Object.keys(files).map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  if (!ready) return { p, loading };
  await loading;
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  return { p, el };
}
async function wait(p, cond, ms = 3000, label = '') {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached ' + label + ' ' + JSON.stringify({ ct: p.el && p.el.currentTime, paused: p.el && p.el.paused, seeking: p.el && p.el.seeking, tgt: p.seekTarget, idx: p.index, rp: p.resumePending, trace: p.traceLog.slice(-12).map((e) => e.type) })); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* The element clock runs while it plays (10 ms per 10 ms); the engine's tick every 120 ms, as on a visible page. */
function runClock(p, el) {
  let on = true, last = 0;
  clocks.add(() => { on = false; });
  (async () => { while (on) { if (!el.paused && !el.seeking && el.readyState >= 3) el._t = el._t + 0.01; const now = Date.now(); if (now - last >= 120) { last = now; p.tick(); } p.fill(); await sleep(10); } })();
  return () => { on = false; };
}
const unstarted = (p) => p.traceLog.filter((e) => e.type === 'seek.unstarted');

/* (b): the jump to track 1 lands at 0 while its data is slow; the next jump commits then (nudge to 0.001). */
async function nudgeScenario(fallback) {
  const { p, el } = await makeList(4, { segDelay: (id) => (id === 2 ? 400 : 2), fallback });
  const stop = runClock(p, el);
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  const rec = chromiumSeeks(el, p, { ignoreTiny: true });
  await p.next();
  await wait(p, () => !el.seeking && p.seekTarget == null && el.paused);
  assert.equal(el.currentTime, 0);
  await p.next();
  assert.ok(rec.log.length >= 1, 'the nudged seek was ignored (test setup): ' + rec.log);
  await wait(p, () => !el.paused && el.currentTime > 0.5, 4000);
  return { p, el, rec, stop };
}
/* (a): a jump's seek still in progress when the next jump commits; the seek and the one right after it are dropped. */
async function dropScenario(fallback) {
  const { p, el } = await makeList(4, { fallback });
  const stop = runClock(p, el);
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  p.seek(37); await wait(p, () => !el.paused && !p.resumePending && el.currentTime > 37.05, 3000, 'seek37');
  const rec = chromiumSeeks(el, p, { dropWhileSeeking: true });
  el.seekDelayMs = 150;
  assert.equal(await p.next(), true);
  assert.ok(el.seeking);
  assert.equal(await p.next(), true);
  /* Fallback: the seek and the engine's immediate retry are dropped. MMS: the engine does not retry, one drop. */
  assert.ok(rec.log.length >= (fallback ? 2 : 1), 'dropped (test setup): ' + rec.log);
  return { p, el, rec, stop };
}

test('seek never started (b), MediaSource fallback: the nudged seek is ignored while paused at the target; position still follows the element', async () => {
  const { p, el, stop } = await nudgeScenario(true);
  try {
    const s = p.state();
    assert.equal(s.index, 2);
    assert.ok(Math.abs(s.currentTime - el.currentTime) < 0.05, 'state ' + s.currentTime + ' vs element ' + el.currentTime);
    assert.ok(p.seekTarget == null, 'no seek left pending: ' + p.seekTarget);
  } finally { stop(); }
});

test('seek never started (a), MediaSource fallback: a dropped seek (and the one right after it) is issued again until it starts, not after the stall watchdog', async () => {
  const { p, el, stop } = await dropScenario(true);
  try {
    const t0 = Date.now();
    await wait(p, () => !el.paused && el.currentTime > 0.2 && el.currentTime < 5, 3000, 'resume');
    assert.ok(Date.now() - t0 < 1500, 'resumed after ' + (Date.now() - t0) + ' ms');
    const s = p.state();
    assert.equal(s.index, 2);
    assert.ok(Math.abs(s.currentTime - el.currentTime) < 0.05, 'state ' + s.currentTime + ' vs element ' + el.currentTime);
    assert.ok(!p.traceLog.some((e) => e.type === 'stuck'), 'not left to the stall watchdog');
  } finally { stop(); }
});

/* ---- ManagedMediaSource (Safari): exactly as 2422353 — one plain assignment, nothing read back, nothing retried ---- */

test('seek never started, ManagedMediaSource: an ignored nudge is left as before (target kept, no retry, no seek.unstarted)', async () => {
  const { p, el, rec, stop } = await nudgeScenario(false);
  try {
    assert.equal(unstarted(p).length, 0);
    assert.equal(p.seekTarget, 0.001, 'the target stays pending, as in 2422353');
    assert.equal(p.state().currentTime, 0.001);
    assert.deepEqual(rec.assigns.map((a) => a.t).slice(-1), [0.001]);
    assert.equal(rec.assigns.filter((a) => a.t === 0.001).length, 1, 'assigned once');
  } finally { stop(); }
});

test('seek never started, ManagedMediaSource: a dropped seek is not re-issued by the engine (left to the stall watchdog, as before)', async () => {
  const { p, el, rec, stop } = await dropScenario(false);
  try {
    await sleep(600);
    assert.equal(unstarted(p).length, 0);
    assert.equal(rec.assigns.filter((a) => a.t === 0.001).length, 1, 'assigned once: ' + JSON.stringify(rec.assigns.map((a) => a.t)));
    assert.equal(el.paused, true); assert.ok(el.currentTime > 30, 'still at the old position: ' + el.currentTime);
    assert.equal(p.seekTarget, 0.001);
  } finally { stop(); }
});

/* ---- the retry belongs to one seek request (review of e621599) ---- */

test('seek retry: a new playlist on the kept element cancels the old retry, even when it starts at the same second', async () => {
  const { p, el } = await makeList(4, { infoDelay: 10 });
  const stop = runClock(p, el);
  try {
    p.play(); await wait(p, () => !el.paused && !p.resumePending);
    const rec = chromiumSeeks(el, p, { dropWhileSeeking: true });
    el.seekDelayMs = 150; p.seek(5);                            // in progress ...
    p.seek(2);                                                  // ... dropped, the immediate retry too: a 50 ms retry waits
    assert.ok(rec.log.length >= 2, 'dropped twice (test setup): ' + rec.log);
    const n0 = rec.assigns.length;
    p.sb.removeDelayMs = 200;                                   // the new playlist's removal is slow: its start seek waits
    await p.setPlaylist([{ pcm: '/api/v1/files/3/pcm' }, { pcm: '/api/v1/files/4/pcm' }], { startAt: 2 });
    p.sb.removeDelayMs = 0;
    p.play();
    await sleep(300);
    const later = rec.assigns.slice(n0);
    assert.ok(!later.some((a) => a.queued), 'no assignment while the new playlist\'s start seek still waits in the queue: ' + JSON.stringify(later));
    assert.ok(Math.abs(el.currentTime - 2) < 0.4 && Math.abs(p.state().currentTime - el.currentTime) < 0.05);
  } finally { stop(); }
});

test('seek retry: a seek() from a synchronous trace listener of seek.unstarted wins; destroy() there stops it', async () => {
  {
    const { p, el } = await makeList(4);
    p.play(); await wait(p, () => !el.paused && !p.resumePending);
    const rec = chromiumSeeks(el, p, { dropWhileSeeking: true });
    let once = true;
    p.addEventListener('trace', (e) => { if (once && e.detail.type === 'seek.unstarted') { once = false; p.seek(8); } });
    el.seekDelayMs = 150; p.seek(20);
    p.seek(3);                                                  // dropped: the listener seeks to 8
    await sleep(400); p.fill(); await settle(5);
    const ts = rec.assigns.map((a) => a.t);
    assert.equal(ts.lastIndexOf(3) < ts.lastIndexOf(8), true, 'nothing re-issues 3 after 8: ' + JSON.stringify(ts));
    assert.ok(Math.abs(el.currentTime - 8) < 0.05, 'element at 8: ' + el.currentTime);
  }
  {
    const { p, el } = await makeList(4);
    p.play(); await wait(p, () => !el.paused && !p.resumePending);
    const rec = chromiumSeeks(el, p, { dropWhileSeeking: true });
    let once = true;
    p.addEventListener('trace', (e) => { if (once && e.detail.type === 'seek.unstarted') { once = false; p.destroy(); } });
    el.seekDelayMs = 150; p.seek(20);
    p.seek(3);
    await sleep(200);
    assert.ok(!rec.assigns.some((a) => a.destroyed), 'no assignment after destroy: ' + JSON.stringify(rec.assigns));
  }
});

test('seek retry: no "not started" judgement before metadata (readyState 0 keeps the position as the default start)', async () => {
  /* At HAVE_NOTHING an assignment only stores the default playback start: currentTime reads it back, seeking stays false,
     the real seek comes with the metadata. Here that seek lands off (1 s): the engine must still be waiting for 4 s. */
  /* The seek comes from a 'sourceopen' listener that runs after the engine's own: the source buffer exists, the init
     segment is still being appended (readyState 0). */
  FakeAudio.openDelayMs = 50;
  const prevMs = FakeMediaSource.last;
  const { p, loading } = await makeList(4, { ready: false });
  await wait(p, () => FakeMediaSource.last !== prevMs && FakeAudio.last && FakeAudio.last._src, 2000, 'element and source created');
  FakeAudio.openDelayMs = 0;
  const el = FakeAudio.last;
  const proto = Object.getPrototypeOf(el), desc = Object.getOwnPropertyDescriptor(proto, 'currentTime');
  let stored = null, rsAtSeek = null;
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get() { return desc.get.call(this); },
    set(t) { if (this.readyState === 0) { stored = t; this.__t = t; return; } desc.set.call(this, t); }
  });
  const opened = new Promise((resolve) => FakeMediaSource.last.addEventListener('sourceopen', () => { rsAtSeek = el.readyState; p.seek(4); resolve(); }, { once: true }));
  await opened;
  assert.ok(p.sb && rsAtSeek === 0, 'seek between sourceopen and the init segment (test setup): rs ' + rsAtSeek);
  assert.equal(stored, 4, 'assigned at readyState 0 (test setup)');
  assert.equal(p.seekTarget, 4, 'still pending');
  await loading;
  await wait(p, () => el.readyState >= 1, 2000, 'metadata');
  el.clobberTo = 1;                                             // the real seek comes with the metadata and lands off
  delete el.currentTime;
  el.currentTime = 4;
  await wait(p, () => !el.seeking && p.seekTarget == null, 2000, 'landed');
  assert.ok(Math.abs(el.currentTime - 4) < 0.05, 'back at 4 (seek.lost re-issued it): ' + el.currentTime);
  assert.ok(p.traceLog.some((e) => e.type === 'seek.lost'));
});

test('seek retry: the silence seek dropped twice, then the session is lost: the old retry does not move the element', async () => {
  const as = new EventTarget(); as.state = 'active';
  Object.defineProperty(globalThis.navigator, 'audioSession', { value: as, configurable: true });
  const { p, el } = await makeList(4, { opts: { pauseKeepAliveSec: 600 } });
  const stop = runClock(p, el);
  try {
    p.play(); await wait(p, () => !el.paused && !p.resumePending);
    await sleep(200);
    /* Drops the silence seek (into the region past what is buffered) and the immediate retry. */
    let drops = 2;
    const rec = chromiumSeeks(el, p, { dropIf: (t) => p.silence && t > 30 && drops-- > 0 });
    p.pause();
    await wait(p, () => !!p.silence && rec.log.length >= 2, 3000, 'silence seek dropped twice');
    as.dispatchEvent(new Event('statechange'));                 // session taken: silence stops, element paused
    assert.ok(p.traceLog.some((e) => e.type === 'session.lost'), 'session lost (test setup)');
    const at = el.currentTime, n0 = rec.assigns.length;
    await sleep(300);
    assert.deepEqual(rec.assigns.slice(n0).map((a) => a.t), [], 'nothing assigned after the session was lost');
    assert.equal(el.currentTime, at);
    assert.equal(el.paused, true);
  } finally { stop(); }
});

/* Headless Chromium, 2026-11-23 (frontend check, first playlist from a saved position): the start seek is assigned before
   the metadata (readyState 0), and Chromium does not seek there when the metadata comes: readyState 1, currentTime 0, not
   seeking, no events; the engine kept the target pending (state().currentTime reported it) until the stall watchdog
   re-issued the seek ~4 s later. Modelled here: before the metadata an assignment is only read back; it is dropped when
   the metadata comes ('loadedmetadata', fired by the test). Virtual time (mock timers): no dependence on machine load. */
function virtualClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  t.mock.method(performance, 'now', () => Date.now());
  const step = async (ms = 1) => { for (let i = 0; i < ms; i++) { t.mock.timers.tick(1); await new Promise((r) => setImmediate(r)); } };
  const until = async (p, cond, maxMs, label) => {
    for (let i = 0; i < maxMs; i++) { if (cond()) return i; p.fill(); await step(1); }
    assert.ok(cond(), 'not reached within ' + maxMs + ' ms (virtual): ' + label + ' ' + JSON.stringify({ ct: p.el && p.el.currentTime, seeking: p.el && p.el.seeking, tgt: p.seekTarget, trace: p.traceLog.slice(-8).map((e) => e.type) }));
  };
  return { step, until };
}

async function startBeforeMetadata(t, fallback, { seeksBeforeMeta = [] } = {}) {
  if (fallback) useFallback();
  const { step, until } = virtualClock(t);
  const fake = makeFakePcm({ 1: SR * 60 }, { delayMs: (u) => (/\/info/.test(u) ? 30 : 2) });
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: { fetch: fake.fetch, format: 'f32le' } });
  live.add(p);
  FakeAudio.openDelayMs = 50;
  const prevEl = FakeAudio.last;
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }], { startAt: 4 });
  await until(p, () => FakeAudio.last !== prevEl && FakeAudio.last && (FakeAudio.last._src || FakeAudio.last._ms), 200, 'element created');
  FakeAudio.openDelayMs = 0;
  const el = FakeAudio.last, proto = Object.getPrototypeOf(el);
  const ct = Object.getOwnPropertyDescriptor(proto, 'currentTime'), rs = Object.getOwnPropertyDescriptor(proto, 'readyState');
  let meta = false, stored = null;
  const assigns = [], metaListeners = new Set();
  Object.defineProperty(el, 'readyState', { configurable: true, get() { return meta ? rs.get.call(this) : 0; }, set(v) { rs.set.call(this, v); } });
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get() { return !meta && stored != null ? stored : ct.get.call(this); },
    set(v) { assigns.push({ t: v, rs: this.readyState }); if (!meta) { stored = v; return; } ct.set.call(this, v); }
  });
  /* Count the engine's 'loadedmetadata' listeners (registered and not yet removed or fired). */
  const add = el.addEventListener.bind(el), remove = el.removeEventListener.bind(el);
  el.addEventListener = (type, fn, o) => { if (type === 'loadedmetadata') metaListeners.add(fn); return add(type, fn, o); };
  el.removeEventListener = (type, fn, o) => { if (type === 'loadedmetadata') metaListeners.delete(fn); return remove(type, fn, o); };
  const fire = () => { meta = true; const fns = [...metaListeners]; metaListeners.clear(); el.dispatchEvent(new Event('loadedmetadata')); return fns.length; };
  const loaded = loading.then(() => 'ok', (e) => e);
  await until(p, () => assigns.some((a) => a.t === 4 && a.rs === 0) && p.sb && !p.sb.updating, 300, 'start seek assigned before metadata');
  for (const s of seeksBeforeMeta) { p.seek(s); await step(1); }
  assert.equal(await loaded, 'ok');
  return { p, el, assigns, metaListeners, fire, step, until };
}

test('seek retry: a start seek assigned before metadata and dropped by the browser is issued again when the metadata comes (MediaSource fallback)', async (t) => {
  const { p, el, assigns, fire, until } = await startBeforeMetadata(t, true);
  assert.equal(p.seekTarget, 4, 'pending');
  assert.equal(fire(), 1, 'one listener waiting for the metadata');
  const ms = await until(p, () => !el.seeking && p.seekTarget == null, 200, 'landed');
  assert.ok(ms < 100, 'well before the 4 s stall watchdog: ' + ms + ' ms');
  assert.ok(Math.abs(el.currentTime - 4) < 0.05, 'at the start position: ' + el.currentTime);
  assert.ok(Math.abs(p.state().currentTime - 4) < 0.05);
  const u = unstarted(p);
  assert.deepEqual(u[0], Object.assign({}, u[0], { target: 4, ct: 0, landed: false, attempt: 0 }), JSON.stringify(u));
  assert.ok(assigns.some((a) => a.t === 4 && a.rs >= 1), 'assigned again with the metadata there');
  assert.ok(!p.traceLog.some((e) => e.type === 'stuck.reseek'));
});

test('seek retry: seeks before metadata leave one metadata listener (the newest request); it lands on the newest target', async (t) => {
  const { p, el, metaListeners, fire, until } = await startBeforeMetadata(t, true, { seeksBeforeMeta: [10, 20, 7] });
  assert.equal(metaListeners.size, 1, 'the cancelled requests removed theirs');
  assert.equal(p.seekTarget, 7);
  assert.equal(fire(), 1);
  await until(p, () => !el.seeking && p.seekTarget == null, 200, 'landed');
  assert.ok(Math.abs(el.currentTime - 7) < 0.05, 'at the newest target: ' + el.currentTime);
});

test('seek retry: the same start before metadata on ManagedMediaSource is left as before (target kept, no retry)', async (t) => {
  const { p, el, assigns, metaListeners, fire, step } = await startBeforeMetadata(t, false);
  assert.equal(metaListeners.size, 0, 'no metadata listener on MMS');
  fire();
  await step(200);
  assert.equal(el.currentTime, 0, 'the dropped start seek is not re-issued by the engine (left to the stall watchdog, as before)');
  assert.equal(p.seekTarget, 4);
  assert.equal(unstarted(p).length, 0);
  assert.equal(assigns.filter((a) => a.t === 4).length, 1);
});

/* A terminal element error before the metadata: the start seek can no longer land. */
async function errorBeforeMetadata(t, fallback) {
  const name = fallback ? 'fallback' : 'MMS';
  const { p, el, metaListeners } = await startBeforeMetadata(t, fallback);
  assert.equal(p.seekTarget, 4, name + ': pending (test setup)');
  assert.equal(metaListeners.size, fallback ? 1 : 0, name + ': metadata listener (test setup)');
  let atEvent = null;
  p.addEventListener('error', () => { if (!atEvent) atEvent = { target: p.seekTarget, listeners: metaListeners.size }; });
  el.error = { code: 4 };
  el.dispatchEvent(new Event('error'));
  assert.deepEqual(atEvent, { target: null, listeners: 0 }, name + ': cleared before the error is forwarded');
  assert.equal(p.seekTarget, null, name); assert.equal(metaListeners.size, 0, name);
  assert.ok(p.traceLog.some((e) => e.type === 'el.error'), name + ': still recorded');
}
test('seek retry: a terminal element error before metadata ends the pending start seek: metadata listener and target (MediaSource fallback)', (t) => errorBeforeMetadata(t, true));
test('seek retry: a terminal element error before metadata ends the pending start seek target (ManagedMediaSource)', (t) => errorBeforeMetadata(t, false));
