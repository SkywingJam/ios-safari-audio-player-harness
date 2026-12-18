// Commands in the window of a new playlist on the reused element (reuseElement, the default): release() has dropped
// the old playlist (no current track) but the element still holds the old playlist's buffered audio until the new
// list's first track is opened and reattach() replaces it. Commands there (Media Session actions or the page) must not
// play that old audio, must not throw, and a play keeps the listener's intent for the new list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeAudio, FakeMediaSource, FRAME } from './fakes.mjs';
import { makeFakePcm } from './pcm-fake.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24, OFF2 = 2 ** 22;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');

const PCM_FAST = { format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 };
const live = new Set();
let handlers = null;
test.beforeEach(() => {
  handlers = new Map();
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { if (fn) handlers.set(k, fn); else handlers.delete(k); }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
});
test.afterEach(() => {
  for (const p of live) p.destroy();
  live.clear();
  delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata;
});

const wait = async (p, cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
};
/** Uncaught errors (a throwing event listener or timer) while `fn` runs. */
async function catching(fn) {
  const errors = [], on = (e) => errors.push(e);
  process.on('uncaughtException', on);
  try { await fn(); await settle(40); } finally { process.off('uncaughtException', on); }
  return errors;
}
/** The value the buffered AAC frame at the element clock carries (0 = silence / fade, undefined = nothing buffered). */
function heardValue(el) {
  const sb = FakeMediaSource.last.sb, k = Math.floor(el.currentTime * SR / FRAME) * FRAME;
  for (const kk of [k, k + FRAME, k + 2 * FRAME]) { const e = sb.frames.get(kk); if (e && e.v) return e.v; }
  return undefined;
}

/** Track 1 playing at 3 s, then a new playlist (file 2, its info answered after `infoMs`) started but not awaited. */
async function inWindow({ infoMs = 80, keepPlaying = true, player = {} } = {}) {
  const fake = makeFakePcm({ 1: SR * 30, 2: SR * 30, 3: SR * 30 }, { offsets: { 2: OFF2 }, delayMs: (u) => (/files\/2\/pcm\/info/.test(u) ? infoMs : 0) });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }, player));
  live.add(p);
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }, { pcm: '/api/v1/files/3/pcm', title: 'F3' }]);
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  await wait(p, () => !el.paused && !el.seeking && !p.resumePending);
  el._t = 3;
  if (!keepPlaying) { p.pause(); await wait(p, () => !p.drain); }
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  assert.equal(p.cur, null, 'in the window: no current track');
  assert.equal(el.paused, true);
  if (keepPlaying) assert.ok(p.bufferedAt(3), 'the old audio is still buffered');   // (paused: the silence may have replaced it)
  return { p, el, fake, loading };
}

test('window: Media Session play does not start the old audio; the intent is kept and the new list starts once ready', async () => {
  const { p, el, loading } = await inWindow();
  const events = [];
  for (const t of ['play', 'pause']) p.addEventListener(t, () => events.push(t));
  const errors = await catching(async () => {
    handlers.get('play')();
    assert.equal(el.paused, true, 'the element stays paused: nothing of the old list may play');
    assert.equal(p.state().paused, false, 'the listener wants to play');
    assert.deepEqual(events, ['play']);
    await settle(10);
    assert.equal(el.paused, true, 'still paused while the new list opens');
    await loading;
    await wait(p, () => !el.paused && !p.resumePending && !el.seeking);
  });
  assert.deepEqual(errors, []);
  assert.equal(p.state().index, 0);
  assert.equal(p.cur.src.base, '/api/v1/files/2/pcm');
  el.advance(0.5);
  const v = heardValue(el);
  assert.ok(v >= OFF2 / SCALE, 'the new file\'s audio plays: ' + v);
  assert.ok(Math.abs(p.state().currentTime - 0.5) < 0.05, 'from the new list\'s start: ' + p.state().currentTime);
});

test('window: play then pause (Media Session) does not throw, cancels the intent; the new list loads paused', async () => {
  const { p, el, loading } = await inWindow();
  const errors = await catching(async () => {
    handlers.get('play')();
    handlers.get('pause')();
    assert.equal(p.state().paused, true);
    await loading;
    await wait(p, () => !p.queue.length && !el.seeking && p.bufferedAt(0));
    await settle(20);
  });
  assert.deepEqual(errors, []);
  assert.equal(el.paused, true, 'stays paused');
  assert.equal(p.state().paused, true);
  assert.equal(p.cur.src.base, '/api/v1/files/2/pcm');
  assert.ok(!p.traceLog.some((e) => e.type === 'resume'), 'no resume after the pause');
});

test('window: page play() / pause() behave the same as the Media Session actions', async () => {
  const { p, el, loading } = await inWindow();
  const r = p.play();
  assert.equal(el.paused, true);
  await r;                                              // resolves (no rejection for a deferred start)
  p.pause();
  p.play();
  await loading;
  await wait(p, () => !el.paused && !p.resumePending && !el.seeking);
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});

test('window: pause(), seekto, seekbackward / seekforward, seek(), next(), previous() change nothing and do not throw', async () => {
  const { p, el, loading } = await inWindow({ keepPlaying: false });
  const errors = await catching(async () => {
    p.pause();                                          // page pause with nothing playing
    handlers.get('pause')();
    handlers.get('seekto')({ seekTime: 12 });
    handlers.get('seekbackward')({});
    handlers.get('seekforward')({});
    p.seek(7);
    assert.equal(await p.next(), false);
    assert.equal(await p.previous(), false);
    assert.equal(el.paused, true);
    assert.equal(p.state().pendingIndex, null);
    await loading;
    await wait(p, () => !p.queue.length && !el.seeking && p.bufferedAt(0));
  });
  assert.deepEqual(errors, []);
  assert.equal(el.paused, true);
  assert.equal(p.state().index, 0);
  assert.ok(Math.abs(p.state().currentTime) < 0.01, 'the new list starts at its own start: ' + p.state().currentTime);
});

test('window: a play there, then the load fails: the intent is dropped (status error, element paused)', async () => {
  const fake = makeFakePcm({ 1: SR * 30 });
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) });
  live.add(p);
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  await wait(p, () => !el.paused && !el.seeking && !p.resumePending);
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/9/pcm' }]);   // 404 file_unavailable
  handlers.get('play')();
  await assert.rejects(loading);
  await settle(20);
  assert.equal(el.paused, true);
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().paused, true, 'no playing intent left over a failed load');
  /* A later play is ignored in error (as before); nothing plays. */
  handlers.get('play')();
  await settle(10);
  assert.equal(el.paused, true);
});

test('window: next() and the Media Session nexttrack action do not open the new list\'s track a second time beside the load', async () => {
  const { p, el, fake, loading } = await inWindow({ keepPlaying: false, player: { mediaSessionSkip: 'track' } });
  handlers.get('nexttrack')();
  handlers.get('previoustrack')();
  assert.equal(p.state().pendingIndex, null, 'no pending track change (Media Session)');
  const r = p.next();
  assert.equal(p.state().pendingIndex, null, 'no pending track change');
  assert.equal(await r, false);
  await loading;
  await wait(p, () => !p.queue.length && !el.seeking && p.bufferedAt(0));
  assert.equal(fake.log.filter((e) => e.kind === 'info' && e.id === '2').length, 1, 'file 2 opened once (by the load)');
  assert.ok(!p.traceLog.some((e) => e.type === 'jump'), 'no jump');
});

/* ---------------- round 2: both ends of the window, a refused first start, stale failures, aborts ---------------- */

/** Player on list [1, 3] (file 3 info delayed by `info3Ms`), track 1 buffered; `play`: started and at 3 s. */
async function loaded({ play = true, info2Ms = 80, player = {}, files = {} } = {}) {
  const fake = makeFakePcm(Object.assign({ 1: SR * 30, 2: SR * 30, 3: SR * 30 }, files), { offsets: { 2: OFF2 }, delayMs: (u) => (/files\/2\/pcm\/info/.test(u) ? info2Ms : 0) });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }, player));
  live.add(p);
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }, { pcm: '/api/v1/files/3/pcm', title: 'F3' }]);
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  if (play) { p.play(); await wait(p, () => !el.paused && !el.seeking && !p.resumePending); el._t = 3; }
  return { p, el, fake };
}
/** Every moment the element runs while the old list's audio is under its clock (frames below OFF2 are file 1's). */
function watchOld(p, el) {
  const seen = [];
  const check = (why) => { if (!el.paused) { const v = heardValue(el); if (v !== undefined && v < OFF2 / SCALE) seen.push({ why, t: el.currentTime, v }); } };
  const iv = setInterval(() => check('tick'), 1); iv.unref();
  el.addEventListener('playing', () => check('playing'));
  p.addEventListener('trace', (e) => check('trace:' + e.detail.type));
  return { seen, stop: () => clearInterval(iv), check };
}

test('r2 1a: commands in a listener of release()\'s pause event (before the new list is set) do not reopen the old list', async () => {
  const { p, el, fake } = await loaded();
  const w = watchOld(p, el);
  let r = null, pending;
  const info3 = () => fake.log.filter((e) => e.kind === 'info' && e.id === '3').length, info3Before = info3();   // (a prefetch may have read it)
  p.addEventListener('pause', () => { p.play(); r = p.next(); pending = p.state().pendingIndex; w.check('in-listener'); }, { once: true });
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  assert.ok(r, 'the listener ran');
  assert.equal(pending, null, 'no pending track change');
  assert.equal(await r, false);
  await loading;
  await wait(p, () => !el.paused && !p.resumePending && !el.seeking, 4000);
  w.stop();
  assert.deepEqual(w.seen, [], 'old audio played');
  assert.equal(p.cur.src.base, '/api/v1/files/2/pcm');
  assert.ok(!p.traceLog.some((e) => e.type === 'jump'), 'no jump');
  assert.equal(info3(), info3Before, 'the old list\'s second file not opened again');
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE, 'the new list plays (intent kept)');
});

test('r2 1b: play() between the new track being set and the old buffer being replaced (decoded trace) does not start the old audio', async () => {
  const { p, el } = await loaded();
  const w = watchOld(p, el);
  let ran = false;
  const onTrace = (e) => { if (e.detail.type === 'decoded') { ran = true; p.play(); w.check('decoded'); } };
  p.addEventListener('trace', onTrace);
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  await loading;
  p.removeEventListener('trace', onTrace);
  assert.ok(ran);
  await wait(p, () => !el.paused && !p.resumePending && !el.seeking, 4000);
  w.stop();
  assert.deepEqual(w.seen, [], 'old audio played');
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});

test('r2 1b: kept element never played: play() right after setPlaylist resolves (old buffer removal still pending) does not start the old audio', async () => {
  const { p, el } = await loaded({ play: false });
  el._t = 3;
  const w = watchOld(p, el);
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  assert.ok(p.queue.length || FakeMediaSource.last.sb.updating, 'the removal of the old buffer is still pending');
  p.play();
  w.check('after play');
  await wait(p, () => !el.paused && !p.resumePending && !el.seeking, 4000);
  w.stop();
  assert.deepEqual(w.seen, [], 'old audio played');
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});

test('r2 2: a refused deferred first start (never played element): the next tap calls el.play() inside its own call', async () => {
  const { p, el } = await loaded({ play: false });
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  el.rejectNextPlay = new DOMException('not allowed', 'NotAllowedError');
  handlers.get('play')();                               // deferred: the start comes later, outside any gesture
  const blocked = new Promise((r) => p.addEventListener('playblocked', r, { once: true }));
  await loading;
  await blocked;
  await settle(10);
  assert.equal(p.state().paused, true);
  assert.equal(el.paused, true);
  let calls = 0; const orig = el.play.bind(el); el.play = () => { calls++; return orig(); };
  p.play();                                             // the user's next tap
  assert.equal(calls, 1, 'el.play() called synchronously in the tap');
  assert.equal(el.paused, false);
  await wait(p, () => !el.seeking && !p.resumePending && p.state().status === 'playing', 4000);
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});

test('r2 2: the first in-gesture start refused: the next tap again calls el.play() inside its own call', async () => {
  const { p, el } = await loaded({ play: false });
  el.rejectNextPlay = new DOMException('not allowed', 'NotAllowedError');
  const r = p.play();
  await assert.rejects(r, (e) => e.name === 'NotAllowedError');
  await settle(10);
  let calls = 0; const orig = el.play.bind(el); el.play = () => { calls++; return orig(); };
  p.play();
  assert.equal(calls, 1, 'el.play() called synchronously in the tap');
  await wait(p, () => !el.seeking && !p.resumePending && p.state().status === 'playing', 4000);
});

test('r2 3: a load failure after a play in the window: a retry from the pause listener is not marked failed by the old load', async () => {
  const { p, el } = await loaded();
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/9/pcm' }]);   // 404
  handlers.get('play')();
  let retry = null;
  p.addEventListener('pause', () => { retry = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }]); }, { once: true });
  await assert.rejects(loading);
  assert.ok(retry, 'the listener retried');
  await retry;
  await settle(10);
  assert.equal(p.state().error, null);
  assert.notEqual(p.state().status, 'error');
  p.play();
  await wait(p, () => !el.paused && !p.resumePending && !el.seeking, 4000);
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});

test('r2 4: kept element broken in the window, a new element is attached; an abort during its opening stops everything', async () => {
  const { p, el } = await loaded();
  const ctl = new AbortController();
  FakeAudio.openDelayMs = 30;
  try {
    const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }], { signal: ctl.signal });
    handlers.get('play')();
    el.error = { code: 4 };                             // the kept element fails: no reuse
    p.addEventListener('trace', (e) => { if (e.detail.type === 'decoded') setTimeout(() => ctl.abort(), 5); });
    await assert.rejects(loading, (e) => e.name === 'AbortError');
    const el2 = FakeAudio.last;
    assert.notEqual(el2, el, 'a new element');
    await settle(60);
    for (let i = 0; i < 30; i++) { p.fill(); await settle(3); }
    assert.equal(el2.paused, true, 'the new element does not start');
    assert.equal(p.state().paused, true);
    assert.notEqual(p.state().status, 'loading');
    assert.equal(p.loading, null);
  } finally { FakeAudio.openDelayMs = 0; }
});

/* ---------------- round 3: the removal of the old buffer fails or does not end; nested reloads ---------------- */

/** The formal frontend's order: the old work plays, `await setPlaylist()` for another work, then play(). `breakRemove`
    replaces the kept SourceBuffer's remove() right before the new list's first track is put in place. */
async function frontendSwitch(breakRemove, player = {}) {
  const { p, el } = await loaded({ player: Object.assign({ reloadTimeoutMs: 150 }, player) });
  const sb = FakeMediaSource.last.sb, w = watchOld(p, el);
  const onTrace = (e) => { if (e.detail.type === 'decoded') { p.removeEventListener('trace', onTrace); breakRemove(sb); } };
  p.addEventListener('trace', onTrace);
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  p.play();
  w.check('after play');
  return { p, el, sb, w };
}
async function playsNewOnFreshElement(p, el, w) {
  await wait(p, () => FakeAudio.last !== el && FakeMediaSource.last.sb && !FakeAudio.last.paused && !FakeAudio.last.seeking && FakeAudio.last.readyState >= 3 && !p.resumePending && p.bufferedAhead() > 1, 4000);
  w.stop();
  assert.deepEqual(w.seen, [], 'old audio played');
  assert.equal(el.paused, true, 'the kept element stays paused');
  const el2 = FakeAudio.last;
  el2.advance(0.5);
  const sb2 = FakeMediaSource.last.sb, k = Math.floor(el2.currentTime * SR / FRAME) * FRAME;
  const v = [k, k + FRAME, k + 2 * FRAME].map((x) => sb2.frames.get(x)).find((e) => e && e.v);
  assert.ok(v && v.v >= OFF2 / SCALE, 'the new list plays on the new element: ' + JSON.stringify(v));
  assert.ok(p.traceLog.some((e) => e.type === 'reload.failed'), 'recorded');
  assert.equal(p.state().error, null);
}

test('r3 1: remove() throws: the kept element is not used; a new element plays the new list, nothing old is heard', async () => {
  const { p, el, w } = await frontendSwitch((sb) => { sb.remove = () => { throw new DOMException('remove failed', 'InvalidStateError'); }; });
  await playsNewOnFreshElement(p, el, w);
});

test('r3 1: the removal never ends (updating for good): after the timeout a new element plays the new list', async () => {
  const { p, el, w } = await frontendSwitch((sb) => { sb.remove = function () { this.updating = true; }; });
  await playsNewOnFreshElement(p, el, w);
});

test('r3 1: the removal completes without updateend: after the timeout a new element plays the new list', async () => {
  const { p, el, w } = await frontendSwitch((sb) => {
    sb.remove = function (start, end) {
      this.updating = true;
      setTimeout(() => { for (const k of [...this.frames.keys()]) { const t = k / this.sr; if (t >= start && t < end) this.frames.delete(k); } this.updating = false; }, 0);
    };
  });
  await playsNewOnFreshElement(p, el, w);
});

test('r3 1: the removal fails and the new element cannot be built either: a retryable error, never silent "playing"', async () => {
  const orig = FakeMediaSource.prototype.addSourceBuffer;
  let p, el, w;
  try {
    ({ p, el, w } = await frontendSwitch((sb) => {
      FakeMediaSource.prototype.addSourceBuffer = function () { throw new DOMException('no', 'NotSupportedError'); };
      sb.remove = () => { throw new DOMException('remove failed', 'InvalidStateError'); };
    }));
    await wait(p, () => p.state().status === 'error', 4000);
  } finally { FakeMediaSource.prototype.addSourceBuffer = orig; }
  w.stop();
  assert.deepEqual(w.seen, []);
  assert.equal(p.state().paused, true);
  assert.ok(p.state().error);
  p.play();                                             // ignored in error (as after any failure)
  await settle(5);
  assert.equal(p.state().status, 'error');
  /* Retry: a new load works (a fresh element). */
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }]);
  assert.equal(p.state().error, null);
  p.play();
  const el3 = FakeAudio.last;
  await wait(p, () => !el3.paused && !el3.seeking && !p.resumePending, 4000);
});

test('r3 2: a listener of release()\'s pause event that sets another playlist wins; the outer load stops without writing over it', async () => {
  const { p } = await loaded();
  let inner = null;
  p.addEventListener('pause', () => { inner = p.setPlaylist([{ pcm: '/api/v1/files/3/pcm', title: 'C' }]); }, { once: true });
  const outer = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'B' }, { pcm: '/api/v1/files/1/pcm', title: 'B2' }]);
  assert.ok(inner, 'the listener ran');
  await assert.rejects(outer, (e) => e.name === 'AbortError');
  await inner;
  assert.equal(p.tracks.length, 1, 'the inner list');
  assert.equal(p.tracks[0].title, 'C');
  assert.ok(p.cur, 'a current track');
  assert.equal(p.cur.src.base, '/api/v1/files/3/pcm');
  assert.equal(p.state().index, 0);
  assert.equal(p.loading, null);
});

test('r3 1: a timeout timer that comes late (page suspended) waits once more; the removal completing then reuses the element', async () => {
  let finish = null;
  const { p, el, w } = await frontendSwitch((sb) => {
    sb.remove = function (start, end) {
      this.updating = true;
      finish = () => { for (const k of [...this.frames.keys()]) { const t = k / this.sr; if (t >= start && t < end) this.frames.delete(k); } this.updating = false; this.dispatchEvent(new Event('updateend')); };
    };
  }, { reloadTimeoutMs: 60000 });
  const r = p.reloading;
  assert.ok(r && r.armed && finish);
  r.armedAt -= 65000;                                   // as if the timer fired 5 s late
  p.reloadTimeout(r);
  assert.equal(p.reloading, r, 'still waiting');
  assert.ok(p.traceLog.some((e) => e.type === 'reload.wait'));
  finish();
  await wait(p, () => !el.paused && !el.seeking && !p.resumePending && p.bufferedAhead() > 1, 4000);
  w.stop();
  assert.deepEqual(w.seen, []);
  assert.equal(FakeAudio.last, el, 'the kept element is reused');
  assert.ok(!p.traceLog.some((e) => e.type === 'reload.failed'));
  el.advance(0.5);
  assert.ok(heardValue(el) >= OFF2 / SCALE);
});
