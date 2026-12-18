// RouteDPlayer driven against fake browser objects (see fakes.mjs). The source signal is the identity
// ramp x[i] = i / 2^24, so every buffered AAC frame can be checked for the exact source position it
// carries: this pins down the priming/drop/timeline arithmetic, restarts and PEQ splices end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeMediaSource, FakeAudio, FRAME } from './fakes.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { MemorySource } = await import('../src/sources.js');

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); });
async function makePlayer(seconds, opts = {}) {
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR }, opts));
  live.add(p);
  const n = SR * seconds, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = i / SCALE;
  p.tracks = [{ url: 'test' }]; p.index = 0;
  p.cur = { index: 0, src: new MemorySource([L, L], n), frames: n, baseF: 0 };
  await p.attach(0);
  return p;
}
async function pumpUntil(p, cond, rounds = 400) {
  for (let i = 0; i < rounds && !cond(); i++) { p.fill(); await settle(4); }
  assert.ok(cond(), 'condition not reached after ' + rounds + ' rounds');
}
const sbOf = () => FakeMediaSource.last.sb;
const alignUpF = (f) => Math.ceil(f / FRAME) * FRAME;

function checkContiguous(frames, from, to) {
  for (let k = from; k < to; k += FRAME) assert.ok(frames.has(k), 'missing frame at ' + k + ' (' + (k / SR).toFixed(3) + ' s)');
}

test('fresh load: every buffered frame carries its own source position, no gaps, ends in EOS', async () => {
  const p = await makePlayer(20);
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating);
  const f = sbOf().frames;
  checkContiguous(f, 0, p.frames);
  for (const [k, e] of f) if (k < p.frames) assert.equal(e.v, k / SCALE, 'frame ' + k);
  assert.equal(FakeMediaSource.last.readyState, 'ended');
  assert.equal(p.state().ready, true);
  p.destroy();
});

test('seek re-renders from the target with a fade-in and drops all older audio', async () => {
  const p = await makePlayer(60, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  const firstEnc = sbOf().frames.get(0).enc;
  const target = 31.3;
  p.seek(target);
  await pumpUntil(p, () => p.appendedEnd >= (target + 4) * SR && !p.queue.length);
  const f = sbOf().frames, f0 = Math.floor(target * SR), W = p.run.W, fadeEnd = f0 + Math.round(0.008 * SR);
  assert.ok(W <= f0 && f0 - W <= 4096 + PR, 'run starts shortly before the target');
  checkContiguous(f, W, Math.floor((target + 4) * SR / FRAME) * FRAME);
  for (const [k, e] of f) {
    assert.ok(k >= W, 'nothing older than the new run stays buffered: ' + k);
    assert.notEqual(e.enc, firstEnc);
    if (k + FRAME <= f0) assert.equal(e.v, 0, 'silent before the target, frame ' + k);
    else if (k >= fadeEnd) assert.equal(e.v, k / SCALE, 'frame ' + k);
    else if (k >= f0) assert.ok(e.v >= 0 && e.v <= k / SCALE, 'inside the fade-in, frame ' + k);
  }
  assert.equal(FakeAudio.last.currentTime, target);
  assert.ok(p.bufferedAt(target) && p.state().ready);
  p.destroy();
});

test('seek while playing pauses the element, then resumes once the new audio is buffered', async () => {
  const p = await makePlayer(60, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  p.seek(20);
  assert.equal(el.paused, true, 'element paused during the transaction');
  assert.equal(p.state().paused, false, 'listener state stays playing');
  await pumpUntil(p, () => !el.paused, 50);
  assert.equal(el.paused, false, 'resumed');
  assert.ok(p.bufferedAhead() >= 0.2);
  p.pause();
  p.seek(40);
  await pumpUntil(p, () => p.appendedEnd >= 42 * SR, 50);
  assert.equal(p.state().paused, true, 'a seek while paused does not start playback');
  assert.ok(el.paused || (p.silence && el.currentTime * SR >= p.silence.startF), 'element paused or playing silence only');
  p.destroy();
});

test('PEQ switch (transaction) re-renders from the playhead with the new profile and resumes', async () => {
  const p = await makePlayer(30);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 3.0;
  const g = Math.pow(10, -6 / 20);
  p.setProfile({ preampDb: -6, filters: [] });
  assert.equal(el.paused, true); assert.equal(p.state().paused, false);
  await pumpUntil(p, () => !el.paused && p.appendedEnd >= 8 * SR, 80);
  assert.equal(el.paused, false);
  const f = sbOf().frames, f0 = Math.floor(3.0 * SR), fadeEnd = f0 + Math.round(0.008 * SR);
  for (const [k, e] of f) {
    assert.ok(k >= p.run.W);
    if (k >= fadeEnd && k + FRAME <= p.frames) assert.ok(Math.abs(e.v - Math.fround(k / SCALE * g)) <= 1e-7 * k / SCALE + 1e-12, 'frame ' + k);
  }
  p.destroy();
});

test('a seek that WebKit resets on completion is issued again', async () => {
  const p = await makePlayer(60, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 3.0;
  el.clobberTo = 3.12;                   // the pause took effect here and overwrote the target
  p.seek(20);
  await pumpUntil(p, () => !el.paused && !el.seeking, 60);
  assert.equal(el.currentTime, 20);
  assert.ok(p.traceLog.some((e) => e.type === 'seek.lost'));
  assert.equal(el.paused, false);
  p.destroy();
});

test('drain measurement: nothing is removed before the first seeked; an iPhone-length drain is accepted', async () => {
  const p = await makePlayer(30);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last, sb = sbOf();
  el._t = 4.0;
  el.seekDelays = [650];
  const before = p.run, opsBefore = sb.ops.length;
  p.pause();
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(p.run === before, 'still the old run while the tail plays');
  assert.equal(sb.ops.slice(opsBefore).filter((o) => o.op === 'remove').length, 0, 'no removal during the tail');
  assert.ok(p.state().currentTime > 4.25 && p.state().currentTime < 4.4, 'heard position advances during the tail');
  await new Promise((r) => setTimeout(r, 450));
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  assert.ok(p.run !== before);
  const at = p.state().currentTime;
  assert.ok(at > 4.6 && at < 4.75, 'anchor at p0 + 0.65 s: ' + at);
  p.destroy();
});

test('drain measurement that never completes times out and re-renders at the paused position', async () => {
  const p = await makePlayer(30, { drainMaxSec: 0.3 });
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 5.0;
  el.seekDelays = [5000];
  const before = p.run;
  p.pause();
  p.play();                               // the listener resumes during the stuck measurement
  await new Promise((r) => setTimeout(r, 650));
  await pumpUntil(p, () => !p.drain && !el.paused, 80);
  assert.ok(p.traceLog.some((e) => e.type === 'drain.timeout'));
  assert.ok(p.run !== before);
  assert.ok(Math.abs(p.state().currentTime - 5.0) < 0.0015, 'at the paused position (a re-render there moves the seek on by 1 ms): ' + p.state().currentTime);
  assert.equal(el.paused, false, 'play resumes after the timeout');
  p.destroy();
});

test('a PEQ switch or second pause during the drain merges into it (tail not cut, latest profile applied)', async () => {
  const p = await makePlayer(30);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last, sb = sbOf();
  el._t = 6.0;
  el.seekDelays = [300];
  const before = p.run, opsBefore = sb.ops.length;
  p.setProfile({ preampDb: -3, filters: [] });   // first switch: starts the drain
  await new Promise((r) => setTimeout(r, 100));
  p.setProfile({ preampDb: -6, filters: [] });   // second switch inside the drain
  p.pause();                                     // and a pause
  assert.ok(p.run === before, 'merged: no re-render yet');
  assert.equal(sb.ops.slice(opsBefore).filter((o) => o.op === 'remove').length, 0);
  await new Promise((r) => setTimeout(r, 300));
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length && p.appendedEnd > 8 * SR, 80);
  assert.ok(p.run !== before);
  assert.ok(Math.abs(p.run.main.gain - Math.pow(10, -6 / 20)) < 1e-12, 'latest profile applied');
  assert.equal(p.state().paused, true, 'the pause intent holds');
  p.destroy();
});

test('a lost seek during the drain does not add its retry time to the drain', async () => {
  const p = await makePlayer(30);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 4.0;
  el.seekDelays = [200, 250];              // first completion after 200 ms, the re-issued seek takes 250 ms
  el.clobberTo = 4.2;
  p.pause();
  await new Promise((r) => setTimeout(r, 520));
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  const at = p.state().currentTime;
  assert.ok(at > 4.18 && at < 4.27, 'anchor at p0 + first completion only: ' + at);
  p.destroy();
});

test('clip status: profile headroom and runtime sample counters', async () => {
  const p = await makePlayer(2);
  const hot = new Float32Array(SR * 2).fill(0.995);   // above -0.2 dBFS: 'near'; with +1 dB preamp: over
  p.cur.src = new MemorySource([hot, hot]);
  p.setProfile({ preampDb: -3, filters: [] });
  p.restart(0.5, 'test'); await pumpUntil(p, () => p.clips.over + p.clips.near > 0 || p.run.f > SR, 50);
  assert.equal(p.clips.over, 0);
  p.setProfile(null);
  p.restart(0.5, 'test'); await pumpUntil(p, () => p.clips.near > 0, 50);
  assert.equal(p.clipStatus().level, 'y');
  p.setProfile({ preampDb: 0.5, filters: [] }); p.restart(0.5, 'test'); await pumpUntil(p, () => p.clips.over > 0, 50);
  assert.equal(p.clipStatus().level, 'r');
  p.cur.src = new MemorySource([new Float32Array(SR * 2), new Float32Array(SR * 2)]);
  p.setProfile({ preampDb: 3, filters: [] });
  assert.equal(p.clipStatus().level, 'r');
  p.setProfile({ preampDb: -0.5, filters: [] });
  assert.equal(p.clipStatus().level, 'y');
  p.setProfile({ preampDb: -3, filters: [] });
  assert.equal(p.clipStatus().level, 'ok');
  p.destroy();
});

test('pause re-anchors at the paused position; play resumes there (keep-alive off)', async () => {
  const p = await makePlayer(30, { pauseKeepAlive: false });
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 4.321;
  const before = p.run;
  p.pause();
  await pumpUntil(p, () => p.appendedEnd >= 6 * SR && !p.queue.length && !el.seeking, 50);
  assert.ok(p.run !== before, 'a fresh run from the paused position');
  assert.ok(Math.abs(el.currentTime - 4.321) < 0.0015, 'no drain measured (seek completed at once; a re-render at the same position seeks 1 ms on): ' + el.currentTime);
  assert.ok(p.run.W <= Math.floor(4.321 * SR) && p.bufferedAt(4.321));
  p.play();
  assert.equal(el.paused, false);
  p.destroy();
});

test('the anchor moves forward by the measured post-pause drain', async (t) => {
  const vc = virtualClock(t);                // virtual time: the measured drain is the 150 ms seek delay, not machine load
  const p = await vc.run(makePlayer(30, { pauseKeepAlive: false }));
  await vc.pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  el._t = 4.0;
  el.seekDelayMs = 150;                  // WebKit completes the seek once the pause took effect
  p.pause();
  await vc.sleep(200);
  await vc.pumpUntil(p, () => !el.seeking && !p.queue.length, 50);
  assert.ok(el.currentTime > 4.14 && el.currentTime < 4.25, 'anchor at p0 + drain: ' + el.currentTime);
  assert.equal(p.run.fadeAt === null ? true : Math.abs(p.run.fadeAt - Math.floor(el.currentTime * SR)) < 2, true);
  el.seekDelayMs = 1700;                 // implausible delay: keep the anchor where it is
  p.play(); p.pause();
  const at = el.currentTime;
  await vc.sleep(1750);
  await vc.settle(10);
  assert.ok(Math.abs(el.currentTime - at) < 0.0015, 'anchor kept (within the 1 ms of a same-position re-render): ' + el.currentTime);
  p.destroy();
});

test('a later load supersedes an earlier one that finishes last; destroy stops a pending load', async () => {
  const pending = [];
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  globalThis.OfflineAudioContext = class { decodeAudioData() { return new Promise((r) => pending.push(r)); } };
  const buf = (n) => ({ numberOfChannels: 2, getChannelData: () => new Float32Array(n) });
  const p = new RouteDPlayer({ tickMs: 1e7 }); live.add(p);
  const a = p.load('/a'), b = p.load('/b');
  const aErr = a.then(() => null, (e) => e);
  await settle(5);
  assert.equal(pending.length, 1, 'the superseded load stopped before decoding');
  pending[0](buf(SR * 3));
  await b;
  const elB = FakeAudio.last;
  assert.ok(p.element === elB); assert.equal(p.frames, SR * 3);
  assert.equal((await aErr).name, 'AbortError');
  assert.ok(p.element === elB, 'the stale load did not replace the newer one'); assert.equal(p.frames, SR * 3);
  const c = p.load('/c'); const cErr = c.then(() => null, (e) => e); await settle(5);
  p.destroy();
  pending[1](buf(SR));
  assert.equal((await cErr).name, 'AbortError');
  assert.ok(p.element === null);
});

test('a stale play() rejection does not undo a newer play; a pause the engine did not ask for is adopted', async () => {
  const p = await makePlayer(20);
  await pumpUntil(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  const el = FakeAudio.last;
  let rejectFirst;
  el.play = function () { this.paused = false; return new Promise((_, rj) => { rejectFirst = rj; }); };
  p.play().catch(() => {});
  delete el.play;                        // back to the fake's normal play()
  p.pause(); p.play();
  rejectFirst(new DOMException('interrupted', 'AbortError'));
  await settle(5);
  assert.equal(p.state().paused, false, 'intent stays playing');
  const events = [];
  p.addEventListener('pause', () => events.push('pause'));
  await pumpUntil(p, () => !el.paused, 50);
  el.paused = true; el.dispatchEvent(new Event('pause'));   // e.g. a system interruption
  assert.equal(p.state().paused, true);
  assert.deepEqual(events, ['pause']);
  p.seek(10);
  await settle(10);
  assert.equal(el.paused, true, 'no automatic resume after an external pause');
  p.destroy();
});

test('state().ready needs a playable element, not just buffered bytes', async () => {
  const p = await makePlayer(10);
  await pumpUntil(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  const el = FakeAudio.last;
  assert.equal(p.state().ready, true);
  el.readyState = 1; assert.equal(p.state().ready, false);
  el.readyState = 4; el.error = { code: 3 }; assert.equal(p.state().ready, false);
  p.destroy();
});

test('end pad: explicit zero drops flush padding past the source end', async () => {
  const p = await makePlayer(20, { endPadPackets: 0 });
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating);
  const last = Math.max(...sbOf().frames.keys());
  assert.ok(last < p.frames && last + FRAME >= p.frames, 'last frame covers the end: ' + last);
  p.destroy();
});

/* ---------------- playlist and Media Session ---------------- */

// Fake fetch + decoder: the URL picks the track; track k has samples k * 0.25 + i / 2^24 (exact in float32).
const TRACK_SEC = { '/t0': 6, '/t1': 4, '/t2': 5, '/t3': 2 };
function installDecoder() {
  globalThis.fetch = async (url) => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(url).buffer });
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(buf) {
      const url = new TextDecoder().decode(new Uint8Array(buf)), k = +url.slice(2), n = SR * TRACK_SEC[url];
      const hook = globalThis.__decodeHook && globalThis.__decodeHook(url);
      if (hook && hook.delay) await new Promise((r) => setTimeout(r, hook.delay));
      if (hook && hook.fail) throw new Error('decode failed (test)');
      const L = new Float32Array(n); for (let i = 0; i < n; i++) L[i] = k * 0.25 + i / SCALE;
      return { numberOfChannels: 2, getChannelData: () => L };
    }
  };
}
const valueOf = (k, i) => Math.fround(k * 0.25 + i / SCALE);
async function makeList(urls, opts = {}) {
  installDecoder();
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR }, opts));
  live.add(p);
  await p.setPlaylist(urls.map((url, i) => ({ url, title: 'Track ' + i })));
  return p;
}

test('playlist: the next track is decoded early and appended right after the current one; the playhead crosses into it', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = FakeAudio.last, changes = [];
  p.addEventListener('trackchange', (e) => changes.push(e.detail.index));
  p.play();
  el._t = 2.5;
  p.tick();                                                  // played > prefetchAfterSec: prefetch
  await pumpUntil(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length, 200);
  /* The next track's frame 0 directly follows the last frame of this one (no padding to the AAC grid). */
  const baseB = 6 * SR, f = sbOf().frames;
  assert.equal(p.nextTrack.baseF, baseB);
  checkContiguous(f, 0, alignUpF(baseB + 4 * SR) - 2 * FRAME);
  for (const [k, e] of f) {
    if (k + FRAME <= 6 * SR) assert.equal(e.v, valueOf(0, k), 'track 0 frame ' + k);
    else if (k >= baseB && k + FRAME <= baseB + 4 * SR) assert.equal(e.v, valueOf(1, k - baseB), 'track 1 frame ' + (k - baseB));
  }
  assert.ok(!p.traceLog.some((e) => e.type === 'restart' && e.why !== 'load'), 'one run across the boundary');
  assert.equal(FakeMediaSource.last.readyState, 'ended', 'EOS after the last track');
  el._t = baseB / SR + 0.1;
  p.tick();
  assert.deepEqual(changes, [1]);
  const st = p.state();
  assert.equal(st.index, 1); assert.equal(st.duration, 4); assert.ok(Math.abs(st.currentTime - 0.1) < 1e-9);
  p.destroy();
});

test('playlist: a seek in the current track re-appends the prefetched next track after it', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = FakeAudio.last;
  p.play(); el._t = 2.5; p.tick();
  await pumpUntil(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length, 200);
  p.seek(1.0);
  assert.equal(p.nextTrack.state, 'ready', 'next track will be appended again');
  await pumpUntil(p, () => !el.seeking && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length, 200);
  const baseB = 6 * SR, f = sbOf().frames, k = alignUpF(baseB) + 10 * FRAME;
  assert.equal(f.get(k).v, valueOf(1, k - baseB));
  assert.ok(Math.abs(p.state().currentTime - 1.0) < 1e-9);
  p.destroy();
});

test('playlist: next() and previous() change tracks on the same element', async () => {
  const p = await makeList(['/t0', '/t1', '/t2']);
  const el = FakeAudio.last;
  assert.equal(await p.next(), true);
  await pumpUntil(p, () => !el.seeking && !p.queue.length && p.appendedEnd > 2 * SR, 100);
  assert.equal(FakeAudio.last, el, 'same media element');
  assert.equal(p.state().index, 1); assert.equal(p.state().duration, 4);
  assert.equal(sbOf().frames.get(5 * FRAME).v, valueOf(1, 5 * FRAME));
  el._t = 3.5;                                               // more than 3 s in: previous restarts the track
  await p.previous();
  assert.equal(p.state().index, 1); assert.ok(Math.abs(p.state().currentTime) < 1e-9);
  await pumpUntil(p, () => !el.seeking, 50);
  await p.previous();                                        // at the start: previous track
  assert.equal(p.state().index, 0);
  p.destroy();
});

test('Media Session: handlers call the same methods; metadata, playback state and position follow', async () => {
  const calls = { pos: [] }, handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState: (s) => calls.pos.push(s) };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const p0 = await makeList(['/t0', '/t1']);                  // default: ±10 s on the lock screen
    for (const k of ['play', 'pause', 'seekto', 'seekbackward', 'seekforward']) assert.equal(typeof handlers[k], 'function', k);
    assert.equal(handlers.nexttrack, null); assert.equal(handlers.previoustrack, null);
    p0.destroy();
    const p = await makeList(['/t0', '/t1'], { mediaSessionSkip: 'track' });
    const el = FakeAudio.last;
    for (const k of ['play', 'pause', 'seekto', 'nexttrack', 'previoustrack']) assert.equal(typeof handlers[k], 'function', k);
    assert.equal(handlers.seekbackward, null); assert.equal(handlers.seekforward, null);
    assert.equal(ms.metadata.title, 'Track 0');
    handlers.play();
    assert.equal(ms.playbackState, 'playing'); assert.equal(p.state().paused, false);
    handlers.seekto({ seekTime: 3 });
    assert.ok(Math.abs(p.state().currentTime - 3) < 1e-9);
    await pumpUntil(p, () => !el.seeking && !p.resumePending, 60);
    p.seek(-5);
    assert.ok(Math.abs(p.state().currentTime - 0) < 1e-9, 'clamped at 0');
    handlers.pause();
    assert.equal(ms.playbackState, 'paused'); assert.equal(p.state().paused, true);
    handlers.nexttrack();
    await pumpUntil(p, () => p.state().index === 1, 60);
    assert.equal(ms.metadata.title, 'Track 1');
    assert.ok(calls.pos.length > 0 && calls.pos[calls.pos.length - 1].duration === 4);
    p.destroy();
    assert.equal(handlers.play, null, 'handlers cleared on destroy');
  } finally {
    delete globalThis.navigator.mediaSession;
    delete globalThis.MediaMetadata;
  }
});

test('Media Session actions still run if ms.action logging throws', (t) => withMediaSession(async (handlers) => {
  const p = await makeList(['/t0'], { pauseKeepAlive: false });
  const log = p.log.bind(p), logged = [];
  t.mock.method(p, 'log', (type, data) => {
    if (type !== 'ms.action') return log(type, data);
    logged.push(data.action);
    throw new Error('diagnostic log failed');
  });

  handlers.play();
  assert.equal(p.state().paused, false);
  handlers.seekto({ seekTime: 3 });
  assert.equal(p.state().currentTime, 3);
  handlers.pause();
  assert.equal(p.state().paused, true);
  assert.deepEqual(logged, ['play', 'seekto', 'pause']);
  p.destroy();
}));

test('hidden page: a PEQ switch while playing waits until visible; production per tick goes up', async () => {
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.document = doc;
  try {
    for (const [feed, expectMin, expectMax] of [[8, 4, 9], [0, 0, 0]]) {
      const p = await makePlayer(400, { aheadSec: 150, hiddenFeedSec: feed, keepBehindSec: 1000 });
      await pumpUntil(p, () => p.appendedEnd >= 3 * SR && !p.queue.length);
      p.play();
      const el = FakeAudio.last, before = p.run;
      doc.visibilityState = 'hidden';
      await settle(10);                                // let the encoder drain its queue
      el._t = Math.max(0, p.run.f / SR - 100);         // playhead 100 s behind production: 50 s of room
      const f0 = p.run.f;
      assert.ok(f0 / SR - el.currentTime < 140, 'room left to produce');
      p.fill();
      const fed = (p.run.f - f0) / SR;
      assert.ok(fed >= expectMin && fed <= expectMax, 'hiddenFeedSec ' + feed + ': produced ' + fed + ' s');
      if (feed) {
        p.setProfile({ preampDb: -6, filters: [] });
        assert.ok(p.run === before, 'no transaction while hidden');
        assert.equal(el.paused, false);
        assert.equal(p.profile, null);
        doc.visibilityState = 'visible';
        p.visibilityChanged();
        assert.ok(p.profile && p.profile.preampDb === -6, 'applied on return');
      }
      doc.visibilityState = 'visible';
      p.destroy();
    }
  } finally { delete globalThis.document; }
});

test('playlist: audio missing inside the appended range at a track boundary is recovered as a gap', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = FakeAudio.last;
  p.play(); el._t = 2.5; p.tick();
  await pumpUntil(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length, 200);
  const lastA = Math.floor(6 * SR / FRAME) * FRAME - FRAME;   // the last AAC frame entirely in track 0
  sbOf().frames.delete(lastA); sbOf().changed();            // e.g. evicted
  el._t = lastA / SR + 0.001;                                // the element runs out of data there: 'waiting' (fake)
  await settle(3);
  assert.ok(p.traceLog.some((e) => e.type === 'gap'), 'recovered as a gap');
  await pumpUntil(p, () => !el.seeking && sbOf().frames.has(lastA), 100);
  p.destroy();
});

test('playlist: a failed jump does not strand a prefetch that is still running', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = FakeAudio.last;
  let calls = 0;
  globalThis.__decodeHook = (url) => (url === '/t1' ? (++calls === 1 ? { delay: 60 } : { fail: true }) : null);
  try {
    p.play(); el._t = 2.5; p.tick();                         // prefetch of /t1 starts (slow)
    assert.equal(p.nextTrack.state, 'loading');
    await assert.rejects(p.next());                          // the jump's own decode fails
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(p.nextTrack && p.nextTrack.state !== 'loading', 'prefetch finished: ' + (p.nextTrack && p.nextTrack.state));
    assert.equal(p.state().index, 0);
  } finally { delete globalThis.__decodeHook; }
  p.destroy();
});

test('playlist: a pause whose tail runs into the next track anchors in the next track', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = FakeAudio.last;
  p.play(); el._t = 2.5; p.tick();
  await pumpUntil(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length, 200);
  el._t = 5.9;
  el.seekDelays = [200];
  p.pause();
  await new Promise((r) => setTimeout(r, 260));
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  const baseB = 6, st = p.state();
  assert.equal(st.index, 1, 'the listener is in the next track');
  assert.ok(Math.abs(st.currentTime - (5.9 + 0.2 - baseB)) < 0.02, 'anchor ' + st.currentTime);
  p.destroy();
});

test('Media Session: destroy also clears metadata, playback state and position', async () => {
  const handlers = {}, pos = [];
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState: (s) => pos.push(s) };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const p = await makeList(['/t0']);
    p.play();
    assert.equal(ms.playbackState, 'playing'); assert.ok(ms.metadata);
    p.destroy();
    assert.equal(ms.metadata, null); assert.equal(ms.playbackState, 'none'); assert.equal(pos[pos.length - 1], undefined);
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
});

test('trace() records element and MMS events', async () => {
  const p = await makePlayer(10);
  await pumpUntil(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  p.play();
  await settle(5);
  FakeMediaSource.last.dispatchEvent(new Event('endstreaming'));
  FakeMediaSource.last.dispatchEvent(new Event('startstreaming'));
  FakeAudio.last.dispatchEvent(new Event('stalled'));
  const tr = p.traceLog.map((e) => e.type);
  for (const t of ['el.play', 'el.playing', 'el.stalled', 'mms.endstreaming', 'mms.startstreaming']) assert.ok(tr.includes(t), t);
  p.destroy();
});


/* ---------------- pause keep-alive: silence on the same element ---------------- */

async function playingPlayer(opts = {}) {
  const p = await makePlayer(30, opts);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  const el = FakeAudio.last;
  p.play(); await pumpUntil(p, () => !el.paused, 20);
  return { p, el };
}

async function withMediaSession(fn) {
  const handlers = {};
  const ms = { setActionHandler: (k, handler) => { handlers[k] = handler; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  try { await fn(handlers); } finally { delete globalThis.navigator.mediaSession; }
}

async function checkMediaResume(p, el, at) {
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.queue.length, 80);
  assert.equal(p.state().currentTime, at);
  const first = [...sbOf().frames].find(([frame]) => frame >= at * SR);
  const frame = alignUpF(at * SR);
  assert.equal(first[0], frame);
  assert.equal(first[1].v, frame / SCALE, 'first buffered frame after the resume position carries its source sample');
}

async function waitForPlayingSilence(p, el) {
  await pumpUntil(p, () => p.silence && !el.paused && !el.seeking && el.currentTime * SR >= p.silence.startF
    && p.traceLog.some((e) => e.type === 'silence.playing'), 60);
}

test('Media Session pause after interrupted silence is ignored until explicit play', (t) => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ drainMinSec: Infinity });
  el._t = 4;
  p.pause();
  await waitForPlayingSilence(p, el);
  el.paused = true; el.dispatchEvent(new Event('pause'));
  assert.ok(p.traceLog.some((e) => e.type === 'silence.interrupted'));

  const play = t.mock.method(el, 'play');
  handlers.pause();
  await settle(8);
  assert.equal(p.state().paused, true);
  assert.equal(el.paused, true);
  assert.equal(play.mock.callCount(), 0);
  assert.equal(p.resumeAt, 4);
  assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === 'interrupted'));

  handlers.play();
  await checkMediaResume(p, el, 4);
  handlers.pause();
  await waitForPlayingSilence(p, el);
  handlers.pause();
  await checkMediaResume(p, el, 4);
  p.destroy();
}));

test('Media Session pause during playing silence resumes at the original pause position', () => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ drainMinSec: Infinity });
  el._t = 4;
  handlers.pause();
  await waitForPlayingSilence(p, el);
  handlers.pause();
  await checkMediaResume(p, el, 4);
  p.destroy();
}));

test('Media Session pause after an external pause during real audio leaves the element paused', (t) => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer();
  el._t = 4;
  el.paused = true; el.dispatchEvent(new Event('pause'));
  assert.ok(p.traceLog.some((e) => e.type === 'pause.external'));
  const play = t.mock.method(el, 'play');
  handlers.pause();
  await settle(8);
  assert.equal(p.state().paused, true);
  assert.equal(el.paused, true);
  assert.equal(play.mock.callCount(), 0);
  assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === 'external'));
  p.destroy();
}));

test('Media Session pause during the drain is ignored before a silence resume position is set', () => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ drainMinSec: Infinity });
  el._t = 4;
  p.pause();
  assert.ok(p.drain);
  assert.ok(p.resumeAt == null);
  handlers.pause();
  assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === undefined));
  /* A second system pause during the drain of a pause: the session was taken (11-20): no keep-alive, resume at p0. */
  await pumpUntil(p, () => !p.drain && p.traceLog.some((e) => e.type === 'session.lost'), 60);
  assert.ok(!p.traceLog.some((e) => e.type === 'silence.start'));
  assert.equal(p.state().paused, true);
  assert.equal(p.resumeAt, 4);
  p.destroy();
}));

test('Media Session pause while the silent play promise is pending resumes real audio', (t) => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ drainMinSec: Infinity });
  let finishPlay;
  const pending = new Promise((resolve) => { finishPlay = resolve; });
  const play = el.play;
  const silentPlay = t.mock.method(el, 'play', function () { return play.call(this).then(() => pending); });
  el._t = 4;
  p.pause();
  await pumpUntil(p, () => silentPlay.mock.callCount() === 1, 60);
  assert.ok(p.silence);
  assert.ok(!p.traceLog.some((e) => e.type === 'silence.playing'));
  silentPlay.mock.restore();
  handlers.pause();
  finishPlay();
  await checkMediaResume(p, el, 4);
  p.destroy();
}));

test('Media Session pause after the silence cap still resumes at the original pause position', () => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ drainMinSec: Infinity });
  el._t = 4;
  p.pause();
  await waitForPlayingSilence(p, el);
  p.setPauseKeepAliveSec(0.001);
  await pumpUntil(p, () => p.state().keepAliveEnded && !p.ownPauses, 60);
  assert.ok(p.silence === null);
  assert.equal(el.paused, true);
  handlers.pause();
  await checkMediaResume(p, el, 4);
  p.destroy();
}));

test('silence: a user pause keeps the element playing digital silence; the position stays; play resumes there', async () => {
  const { p, el } = await playingPlayer();
  el._t = 4.0;
  p.pause();
  await pumpUntil(p, () => p.silence && p.silence.playing && !el.paused && !p.queue.length, 60);
  const st = p.state();
  assert.equal(st.paused, true, 'paused for the listener');
  assert.ok(Math.abs(st.currentTime - 4.0) < 0.02, 'logical position held: ' + st.currentTime);
  const base = p.silence.startF;
  assert.ok(el.currentTime * SR >= base, 'element is in the silent region');
  for (const [k, e] of sbOf().frames) if (k >= base) assert.equal(e.v, 0, 'silence at ' + k);
  assert.ok(p.traceLog.some((e) => e.type === 'silence.start'));
  p.play();
  assert.ok(p.silence === null);
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.queue.length, 60);
  assert.ok(Math.abs(p.state().currentTime - 4.0) < 0.02, 'resumed at the logical position');
  const f0 = Math.floor(4.0 * SR), fr = sbOf().frames;
  assert.ok(![...fr.keys()].some((k) => k >= base), 'silence removed');
  assert.equal(fr.get(alignUpF(f0 + 0.01 * SR)).v, alignUpF(f0 + 0.01 * SR) / SCALE);
  p.destroy();
});

test('silence: the cap really pauses; play still resumes at the logical position', async () => {
  const { p, el } = await playingPlayer({ pauseKeepAliveSec: 0.3 });
  el._t = 6.0;
  p.pause();
  await pumpUntil(p, () => p.silence && p.silence.playing, 60);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(p.silence === null); assert.equal(el.paused, true, 'really paused after the cap');
  assert.ok(Math.abs(p.state().currentTime - 6.0) < 0.02);
  p.play();
  await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 60);
  assert.ok(Math.abs(p.state().currentTime - 6.0) < 0.02);
  p.destroy();
});

test('silence: seek and next track while paused move the logical position; the Media Session pause action resumes', async () => {
  const handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const p = await makeList(['/t0', '/t1']);
    const el = FakeAudio.last;
    p.play(); await pumpUntil(p, () => !el.paused, 20);
    el._t = 2.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    const region = el.currentTime;
    handlers.seekto({ seekTime: 4.5 });
    assert.ok(Math.abs(p.state().currentTime - 4.5) < 1e-9); assert.equal(el.currentTime, region, 'element untouched');
    await p.next();
    assert.equal(p.state().index, 1); assert.equal(p.state().currentTime, 0); assert.ok(p.silence, 'still in silence');
    handlers.pause();                                   // the lock screen shows "pause" while silent: resume
    assert.equal(p.state().paused, false);
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking && !p.queue.length, 80);
    assert.equal(p.state().index, 1); assert.ok(p.state().currentTime < 0.05);
    assert.equal(sbOf().frames.get(10 * FRAME).v, Math.fround(0.25 + 10 * FRAME / SCALE));
    p.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
});

test('silence: an outside pause ends the silence (no restart); a seek or jump during the drain still goes into silence', async () => {
  const { p, el } = await playingPlayer();
  el._t = 3.0; p.pause();
  await pumpUntil(p, () => p.silence && p.silence.playing, 60);
  el.paused = true; el.dispatchEvent(new Event('pause'));      // the system stops the element
  assert.ok(p.silence === null);
  assert.ok(p.traceLog.some((e) => e.type === 'silence.interrupted'));
  p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 60);
  assert.ok(Math.abs(p.state().currentTime - 3.0) < 0.02);
  el.seekDelays = [300];
  p.pause();
  assert.ok(p.drain, 'drain running');
  p.seek(8.0);                                               // cancels the drain
  await pumpUntil(p, () => p.silence && p.silence.playing, 60);
  assert.ok(Math.abs(p.state().currentTime - 8.0) < 1e-9);
  p.destroy();
});

test('silence: a refused resume goes back into silence', async () => {
  const { p, el } = await playingPlayer();
  el._t = 5.0; p.pause();
  await pumpUntil(p, () => p.silence && p.silence.playing, 60);
  el.rejectNextPlay = new DOMException('refused', 'NotAllowedError');
  p.play();
  await pumpUntil(p, () => p.state().paused && p.silence && p.silence.playing, 80);
  assert.ok(Math.abs(p.state().currentTime - 5.0) < 0.02);
  p.destroy();
});

test('external stop without a pause event (element clock frozen) is noticed; the next play really resumes', async () => {
  const { p, el } = await playingPlayer({ frozenCheckSec: 0.1, pauseKeepAlive: false });
  el._t = 7.0;
  p.tick(); await new Promise((r) => setTimeout(r, 150)); p.tick();
  assert.equal(p.state().paused, true, 'engine synced to the real state');
  assert.ok(p.traceLog.some((e) => e.type === 'external.stop'));
  assert.equal(el.paused, true);
  p.play();
  await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 60);
  assert.ok(Math.abs(p.state().currentTime - 7.0) < 0.02);
  p.destroy();
});

test('Media Session during silence: state paused, position held with a near-zero rate, metadata kept', async () => {
  const pos = [];
  const ms = { metadata: null, playbackState: 'none', setActionHandler() {}, setPositionState: (s) => pos.push(s) };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const p = await makeList(['/t0']);
    const el = FakeAudio.last;
    p.play(); await pumpUntil(p, () => !el.paused, 20);
    el._t = 2.5; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    pos.length = 0; p.tick();
    const last = pos[pos.length - 1];
    assert.equal(ms.playbackState, 'paused');
    assert.ok(Math.abs(last.position - 2.5) < 0.02 && last.playbackRate < 0.001, JSON.stringify(last));
    assert.ok(ms.metadata && ms.metadata.title === 'Track 0');
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 60);
    assert.equal(ms.playbackState, 'playing'); assert.equal(pos[pos.length - 1].playbackRate, 1);
    p.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
});

/* ---------------- pause keep-alive variant C: the element really pauses, an AudioContext keeps the page ---------------- */

class FakeAudioContext {
  constructor() {
    this.state = FakeAudioContext.initialState; this.sampleRate = 48000; this.currentTime = 0; this.destination = {};
    this.calls = []; this.sources = []; FakeAudioContext.last = this;
  }
  createBuffer(ch, n) { const d = new Float32Array(n); return { getChannelData: () => d, data: d }; }
  createBufferSource() { const s = { started: false, connect: (to) => { s.to = to; }, start: () => { s.started = true; }, stop: () => { s.started = false; } }; this.sources.push(s); return s; }
  set(state) { this.state = state; if (this.onstatechange) this.onstatechange(); }
  resume() { this.calls.push('resume'); this.set('running'); return Promise.resolve(); }
  suspend() { this.calls.push('suspend'); this.set('suspended'); return Promise.resolve(); }
  close() { this.calls.push('close'); this.set('closed'); return Promise.resolve(); }
}
FakeAudioContext.initialState = 'running';

async function withContext(fn) {
  globalThis.AudioContext = FakeAudioContext;
  FakeAudioContext.initialState = 'running';
  try { await fn(); } finally { delete globalThis.AudioContext; }
}

test('Media Session pause while paused with a running context or keep-alive off is ignored', () => withContext(() => withMediaSession(async (handlers) => {
  for (const pauseKeepAlive of ['context', false]) {
    const { p, el } = await playingPlayer({ pauseKeepAlive, drainMinSec: Infinity });
    el._t = 4;
    p.pause();
    await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
    if (pauseKeepAlive === 'context') assert.equal(FakeAudioContext.last.state, 'running');
    assert.ok(!p.silence);
    handlers.pause();
    await settle(8);
    assert.equal(p.state().paused, true);
    assert.equal(el.paused, true);
    assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === undefined));
    p.destroy();
  }
})));

test('variant C: the first play starts a noise context; a user pause really pauses the element; play resumes there', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context' });
  const ctx = FakeAudioContext.last;
  assert.ok(ctx && ctx.state === 'running', 'context created in the first play');
  const src = ctx.sources[0], d = src.buffer.data;
  assert.ok(src.started && src.loop && src.to === ctx.destination);
  const peak = d.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak > 0 && peak <= 1e-5, 'non-zero, near-inaudible noise: ' + peak);
  el._t = 4.0;
  p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length && p.bufferedAt(4.0), 60);
  assert.ok(!p.silence, 'no silence on the element');
  assert.equal(el.paused, true, 'element really paused');
  assert.ok(Math.abs(p.state().currentTime - 4.0) < 0.02);
  ctx.currentTime = 1; p.tick(); ctx.currentTime = 2; p.tick();
  assert.ok(!p.silence, 'context running: no fallback');
  p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 60);
  assert.ok(Math.abs(p.state().currentTime - 4.0) < 0.02, 'resumed at the paused position');
  assert.equal(FakeAudioContext.last, ctx, 'one context for the player');
  p.destroy();
  assert.ok(ctx.calls.includes('close'));
}));

test('variant C falls back to silence on the element when the context is not running or its clock stops', () => withContext(async () => {
  /* Interrupted before the pause (e.g. WebKit interrupted Web Audio at lock): the pause goes into silence. */
  {
    const { p, el } = await playingPlayer({ pauseKeepAlive: 'context' });
    FakeAudioContext.last.set('interrupted');
    el._t = 3.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    assert.ok(Math.abs(p.state().currentTime - 3.0) < 0.02);
    assert.ok(p.traceLog.some((e) => e.type === 'keepctx.state' && e.state === 'interrupted'));
    p.destroy();
  }
  /* Clock stalls during a C pause: fall back to silence at the paused position. */
  {
    const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', frozenCheckSec: 0.05 });
    const ctx = FakeAudioContext.last;
    el._t = 5.0; p.pause();
    await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
    assert.ok(!p.silence);
    ctx.currentTime = 1; p.tick();
    await new Promise((r) => setTimeout(r, 80));
    p.tick();
    assert.ok(p.traceLog.some((e) => e.type === 'keepctx.fallback'), 'fallback logged');
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    assert.ok(Math.abs(p.state().currentTime - 5.0) < 0.02);
    p.play();
    await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.silence, 60);
    assert.ok(Math.abs(p.state().currentTime - 5.0) < 0.02);
    p.destroy();
  }
}));

test('variant C: the cap suspends the context; the next play resumes it', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', pauseKeepAliveSec: 0.05 });
  const ctx = FakeAudioContext.last;
  el._t = 2.0; p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  ctx.currentTime = 1; p.tick();
  await new Promise((r) => setTimeout(r, 80));
  ctx.currentTime = 2; p.tick();
  assert.equal(ctx.state, 'suspended'); assert.ok(p.traceLog.some((e) => e.type === 'keepctx.cap'));
  ctx.currentTime = 3; p.tick();
  assert.ok(!p.silence, 'no fallback after the cap');
  p.play();
  assert.equal(ctx.state, 'running');
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 60);
  assert.ok(Math.abs(p.state().currentTime - 2.0) < 0.02);
  p.destroy();
}));

/* ---------------- keep-alive limit as a setting (shared by A and C, counted from the pause) ---------------- */

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test('keep-alive limit (A): changed during a pause it counts from the pause start; past it ends at once; none = no limit; the end is reported', async () => {
  /* shortened while paused: ends at the new limit from the pause, not from the change */
  {
    const { p, el } = await playingPlayer({ pauseKeepAliveSec: 5 });
    const ended = []; p.addEventListener('keepaliveend', (e) => ended.push(e.detail));
    el._t = 6.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    await sleepMs(100);
    p.setPauseKeepAliveSec(0.35);
    assert.ok(p.silence, 'still kept alive before the new limit');
    await sleepMs(330);
    assert.ok(p.silence === null, 'ended about 0.35 s after the pause');
    assert.equal(el.paused, true);
    assert.equal(p.state().keepAliveEnded, true);
    assert.deepEqual(ended, [{ afterSec: 0.35 }]);
    assert.ok(Math.abs(p.state().currentTime - 6.0) < 0.02, 'position kept');
    p.play();
    assert.equal(p.state().keepAliveEnded, false, 'cleared by play');
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 60);
    assert.ok(Math.abs(p.state().currentTime - 6.0) < 0.02);
    p.destroy();
  }
  /* already past the new limit: ends at once */
  {
    const { p, el } = await playingPlayer({ pauseKeepAliveSec: 5 });
    el._t = 4.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    await sleepMs(150);
    p.setPauseKeepAliveSec(0.05);
    await settle(5);
    assert.ok(p.silence === null, 'ended at once');
    assert.equal(p.state().keepAliveEnded, true);
    p.destroy();
  }
  /* no limit: the old timer is dropped */
  {
    const { p, el } = await playingPlayer({ pauseKeepAliveSec: 0.2 });
    el._t = 4.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    p.setPauseKeepAliveSec(Infinity);
    await sleepMs(350);
    assert.ok(p.silence && p.silence.playing, 'still kept alive with no limit');
    assert.equal(p.state().keepAliveEnded, false);
    p.destroy();
  }
  /* the next pause uses the new value */
  {
    const { p, el } = await playingPlayer({ pauseKeepAliveSec: 5 });
    p.setPauseKeepAliveSec(0.2);
    el._t = 3.0; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    await sleepMs(300);
    assert.ok(p.silence === null);
    p.destroy();
  }
  const p = await makePlayer(5);
  assert.throws(() => p.setPauseKeepAliveSec(0), RangeError);
  assert.throws(() => p.setPauseKeepAliveSec(-1), RangeError);
  assert.throws(() => p.setPauseKeepAliveSec('x'), RangeError);
  p.setPauseKeepAliveSec(1800); assert.equal(p.o.pauseKeepAliveSec, 1800);
  p.destroy();
});

test('keep-alive limit (C): changed during a pause the context cap uses the new value from the pause start; the end is reported', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', pauseKeepAliveSec: 5 });
  const ctx = FakeAudioContext.last, ended = [];
  p.addEventListener('keepaliveend', (e) => ended.push(e.detail));
  el._t = 2.0; p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  ctx.currentTime = 1; p.tick();
  await sleepMs(120);
  ctx.currentTime = 2; p.tick();
  assert.equal(ctx.state, 'running', 'within the old limit');
  p.setPauseKeepAliveSec(0.1);              // already past it, counted from the pause
  assert.equal(ctx.state, 'suspended');
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.cap'));
  assert.equal(p.state().keepAliveEnded, true);
  assert.deepEqual(ended, [{ afterSec: 0.1 }]);
  p.play();
  assert.equal(p.state().keepAliveEnded, false);
  p.destroy();
}));

/* ---------------- PCM segment sources (backend API, faked) ---------------- */

const { makeFakePcm } = await import('./pcm-fake.mjs');
const PCM_FAST = { format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 };
async function makePcmList(fake, ids, opts = {}) {
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }, opts));
  live.add(p);
  await p.setPlaylist(ids.map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  return p;
}
const pcmWait = async (p, cond, ms = 4000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); } };

test('PCM source: loads through 503 preparing, every buffered frame carries its own source position, memory bounded', async () => {
  const fake = makeFakePcm({ 1: SR * 3 * 3600 + 5 }, { preparing: 1 });
  const p = await makePcmList(fake, [1]);
  assert.equal(p.duration, (SR * 3 * 3600 + 5) / SR);
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 30 * SR && !p.queue.length);
  const f = sbOf().frames;
  checkContiguous(f, alignUpF(4096), 29 * SR);
  for (const [k, e] of f) if (k + FRAME <= 29 * SR) assert.equal(e.v, k / SCALE, 'frame ' + k);
  const reqs = fake.log.filter((e) => e.kind === 'pcm' && e.status === 200);
  assert.equal(reqs[0].frames, 2 * SR, 'first segment is short');
  el._t = 20; p.fill();
  const m = p.memoryStats();
  assert.equal(m.kind, 'pcm');
  /* Kept: from the playhead minus 10 s up to what is encoded (aheadSec 150 s) plus 20 s fetched ahead —
     bounded by those windows, not by the 3 h length (f32le here: 8 bytes per frame). */
  assert.ok(m.sourceBytes <= (150 + 10 + 20 + 12) * SR * 8, 'source bytes ' + m.sourceBytes);
  p.destroy();
});

test('PCM source: a seek deep into a 3 h track fetches a short segment at the target and resumes there', async () => {
  const fake = makeFakePcm({ 1: SR * 3 * 3600 });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  const n0 = fake.log.length, t = 9876.5;
  p.seek(t);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  const first = fake.log.slice(n0).find((e) => e.kind === 'pcm' && e.status === 200);
  assert.ok(first.start <= t * SR && first.start > t * SR - SR, 'first request just before the target: ' + first.start / SR);
  assert.ok(first.frames <= 2 * SR + 16384, 'short: ' + first.frames);
  assert.ok(Math.abs(p.state().currentTime - t) < 0.01);
  const k = alignUpF(Math.floor(t * SR) + 0.05 * SR);
  assert.equal(sbOf().frames.get(k).v, k / SCALE);
  p.destroy();
});

test('PCM source: a network failure makes the engine wait, then continue without skipping audio', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { aheadSec: 30 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  fake.faults.failNext = 4;
  el._t = 25;
  await pcmWait(p, () => p.appendedEnd >= 50 * SR && !p.queue.length, 6000);
  assert.ok(p.cur.src.stats.retries >= 1, 'retried');
  const f = sbOf().frames;
  checkContiguous(f, alignUpF(16 * SR), 49 * SR);
  for (const [k, e] of f) if (k + FRAME <= 49 * SR) assert.equal(e.v, k / SCALE, 'frame ' + k);
  assert.ok(p.traceLog.some((e) => e.type === 'pcm.retry'));
  p.destroy();
});

test('PCM source: the next track is prepared (503) without holding up the current one, then appended right after it', async () => {
  let prep = 0;
  const fake = makeFakePcm({ 1: SR * 6, 2: SR * 4 });
  const base = fake.fetch;
  fake.fetch = async (url, init) => {   // the second file answers pcm_preparing three times first
    if (/files\/2\/pcm/.test(url) && prep < 3) { prep++; return { ok: false, status: 503, headers: { get: (k) => (/retry-after/i.test(k) ? '1' : null) }, json: async () => ({ code: 'pcm_preparing' }) }; }
    return base(url, init);
  };
  const p = await makePcmList(fake, [1, 2]);
  const el = FakeAudio.last;
  p.play(); el._t = 2.5; p.tick();
  await pcmWait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.run.done && !p.held.length && !p.queue.length);
  assert.equal(prep, 3);
  const baseB = 6 * SR, f = sbOf().frames;
  checkContiguous(f, 0, alignUpF(baseB + 4 * SR) - 2 * FRAME);
  for (const [k, e] of f) {
    if (k >= FRAME && k + FRAME <= 6 * SR) assert.equal(e.v, k / SCALE, 'track 1 frame ' + k);
    else if (k >= baseB + FRAME && k + FRAME <= baseB + 4 * SR) assert.equal(e.v, (k - baseB) / SCALE, 'track 2 frame ' + (k - baseB));
  }
  el._t = baseB / SR + 0.1; p.tick();
  assert.equal(p.state().index, 1);
  p.destroy();
});

test('PCM source: 422 stops after the buffered audio and reports, never skips; 409 re-renders from the heard position', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { aheadSec: 20 });
  const el = FakeAudio.last, errors = [];
  p.addEventListener('error', (e) => errors.push(e.detail));
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  /* 409: the file changed; segments dropped, info re-read, re-render from the heard position. */
  el._t = 5;
  fake.versions.set('1', 'v2');
  p.cur.src.need(Math.round(40 * SR));
  await pcmWait(p, () => p.traceLog.some((e) => e.type === 'src.changed'));
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.appendedEnd >= 15 * SR);
  assert.ok(Math.abs(p.state().currentTime - 5) < 0.05);
  /* 422 further on: report, play out what is buffered, then pause. */
  fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  el._t = 18;
  await pcmWait(p, () => errors.length > 0);
  assert.equal(errors[0].code, 'pcm_unsupported');
  assert.equal(p.state().paused, false, 'still playing the buffered audio');
  const end = p.appendedEnd / SR;
  el._t = end - 0.05; p.tick();
  assert.equal(p.state().paused, true); assert.equal(p.state().error, 'pcm_unsupported');
  assert.ok(Math.abs(p.state().currentTime - (end - 0.05)) < 0.01, 'stopped where the audio ran out, nothing skipped');
  p.destroy();
});

test('playlist cut from one continuous recording: the output is one continuous signal across every boundary', async () => {
  /* Three tracks of odd lengths (not multiples of the AAC frame) cut from one ramp: frame k of the
     timeline must carry k / 2^24 everywhere — no dip, no repeat, no gap at the boundaries. */
  const lens = [3 * SR + 333, 2 * SR + 517, 3 * SR], offs = [0, lens[0], lens[0] + lens[1]];
  const fake = makeFakePcm({ 1: lens[0], 2: lens[1], 3: lens[2] }, { offsets: { 1: offs[0], 2: offs[1], 3: offs[2] } });
  const p = await makePcmList(fake, [1, 2, 3]);
  const el = FakeAudio.last, changes = [];
  p.addEventListener('trackchange', (e) => changes.push(e.detail.index));
  p.play();
  /* Walk the playhead through the whole list as the element would. */
  for (let t = 0.1; t < (offs[2] + lens[2]) / SR - 0.1; t += 0.25) {
    el._t = t; p.tick();
    try { await pcmWait(p, () => !p.queue.length && (p.eos || p.appendedEnd >= Math.min(offs[2] + lens[2], (t + 0.5) * SR))); } catch (e) { throw new Error('stuck at t=' + t + ' appendedEnd=' + p.appendedEnd + ' trace ' + JSON.stringify(p.traceLog.slice(-8))); }
  }
  const f = sbOf().frames, end = offs[2] + lens[2];
  assert.ok(fake.log.some((e) => e.kind === 'info' && e.id === '3' && e.t === undefined), 'info of the track after next asked early');
  checkContiguous(f, 0, alignUpF(end) - 2 * FRAME);
  let n = 0;
  for (const [k, e] of f) if (k + FRAME <= end) { assert.equal(e.v, k / SCALE, 'timeline frame ' + k); n++; }
  assert.ok(n > 150, 'checked ' + n + ' frames');
  assert.deepEqual(changes, [1, 2]);
  assert.equal(p.state().index, 2);
  assert.ok(Math.abs(p.state().currentTime - ((el._t * SR - offs[2]) / SR)) < 1e-9, 'positions relative to the track');
  assert.equal(FakeMediaSource.last.readyState, 'ended');
  p.destroy();
});

/* ---------------- user-visible status ---------------- */

test('status: loading → preparing (503) → paused → playing; buffering and retrying on a network stall; Media Session shows paused while no audio flows', async () => {
  const ms = { metadata: null, playbackState: 'none', setActionHandler() {}, setPositionState: (s) => { ms.last = s; } };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const fake = makeFakePcm({ 1: SR * 600 }, { preparing: 2 });
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, starvingAfterMs: 30, aheadSec: 12, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) });
    live.add(p);
    const seen = [];
    p.addEventListener('statuschange', (e) => seen.push(e.detail.status));
    const loading = p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }]);
    assert.equal(p.state().status, 'loading');
    await loading;
    assert.deepEqual(seen.slice(0, 3), ['loading', 'preparing', 'paused']);
    const el = FakeAudio.last;
    await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
    p.play(); await settle(2); p.tick();
    assert.equal(p.state().status, 'playing'); assert.equal(ms.playbackState, 'playing');
    /* The network fails: once what is buffered runs out, buffering + retrying; the lock screen shows paused
       and the progress bar stands still. */
    fake.faults.failNext = 1000;
    el._t = 2; p.tick();
    await pcmWait(p, () => p.cur.src.failures > 0);
    for (let i = 0; i < 400 && !(p.run.blocked && p.bufferedAhead() < 1); i++) { el._t = Math.max(el._t, p.appendedEnd / SR - 0.2); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
    await new Promise((r) => setTimeout(r, 50)); p.fill(); await settle(4);
    el._t = p.appendedEnd / SR - 0.2; p.tick();             // the element played everything that arrived
    const st = p.state();
    assert.equal(st.status, 'buffering'); assert.equal(st.retrying, true); assert.equal(st.paused, false);
    assert.equal(ms.playbackState, 'paused'); assert.ok(ms.last.playbackRate < 0.001);
    /* The network comes back: playing again. */
    fake.faults.failNext = 0;
    await pcmWait(p, () => !p.run.blocked && p.appendedEnd / SR > el._t + 2);
    p.tick();
    assert.equal(p.state().status, 'playing'); assert.equal(p.state().retrying, false); assert.equal(ms.playbackState, 'playing');
    assert.ok(seen.includes('buffering'));
    p.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
});

test('status: a load that fails (422 at info) is an error state with the code; a newer load clears it', async () => {
  const fake = makeFakePcm({ 1: SR * 60 });
  const base = fake.fetch;
  fake.fetch = async (url, init) => (/files\/9\//.test(url) ? { ok: false, status: 422, headers: { get: () => null }, json: async () => ({ code: 'pcm_unsupported' }) } : base(url, init));
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) });
  live.add(p);
  const errs = [];
  p.addEventListener('error', (e) => errs.push(e.detail));
  await assert.rejects(p.setPlaylist([{ pcm: '/api/v1/files/9/pcm' }]));
  assert.equal(p.state().status, 'error'); assert.equal(p.state().error, 'pcm_unsupported');
  assert.equal(errs[0].op, 'load');
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
  assert.equal(p.state().status, 'paused'); assert.equal(p.state().error, null);
  p.destroy();
});

test('status: 409 emits sourcechanged; a seek does not flash buffering', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last, seen = [], changed = [];
  p.addEventListener('statuschange', (e) => seen.push(e.detail.status));
  p.addEventListener('sourcechanged', (e) => changed.push(e.detail));
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  p.seek(300); p.tick();
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused); p.tick();
  assert.ok(!seen.includes('buffering'), 'no buffering flash: ' + seen.join(','));
  fake.versions.set('1', 'v2');
  p.cur.src.need(Math.round(400 * SR));
  await pcmWait(p, () => changed.length > 0);
  assert.equal(changed[0].index, 0);
  p.destroy();
});

test('status: an unreachable backend (502 from the proxy) at load is retried, shown as loading + retrying, then loads', async () => {
  const fake = makeFakePcm({ 1: SR * 60 });
  let down = 3;
  const base = fake.fetch;
  fake.fetch = async (url, init) => (down > 0 && /info/.test(url) ? (down--, { ok: false, status: 502, headers: { get: () => null }, json: async () => ({ code: 'trial_upstream' }) }) : base(url, init));
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) });
  live.add(p);
  const seen = [];
  p.addEventListener('statuschange', (e) => seen.push(e.detail.status + (e.detail.retrying ? '+retrying' : '')));
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
  assert.equal(down, 0);
  assert.ok(seen.includes('loading+retrying'), seen.join(','));
  assert.equal(p.state().status, 'paused'); assert.equal(p.state().retrying, false);
  p.destroy();
});

/* ---------------- a new playlist on the same element ---------------- */

test('reuse: a new playlist keeps the element and MMS; everything buffered is replaced; play() starts it without a new element', async () => {
  const fake = makeFakePcm({ 1: SR * 30, 2: SR * 600 }, { offsets: { 2: 5 * SR } });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last, ms = FakeMediaSource.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  assert.equal(el.paused, false);
  el._t = 3; ms.endOfStream();                                  // e.g. the old list had ended
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }], { startAt: 120 });
  assert.equal(p.state().paused, true); assert.equal(el.paused, true, 'the old audio stops at once');
  await loading;
  assert.equal(FakeAudio.last, el, 'same element'); assert.equal(FakeMediaSource.last, ms, 'same MMS');
  await pcmWait(p, () => !p.queue.length && p.bufferedAt(120) && !el.seeking);
  assert.equal(ms.duration, 600, 'duration set to the new track (after the removal reopened the ended MMS)');
  assert.ok(Math.abs(el.currentTime - 120) < 1e-6, 'element at the new start: ' + el.currentTime);
  const f = sbOf().frames, k = alignUpF(120 * SR + 0.05 * SR);
  assert.equal(f.get(k).v, (5 * SR + k) / SCALE, 'the new file\'s audio');
  assert.ok(![...f.keys()].some((x) => x < 100 * SR), 'nothing of the old track left');
  /* No gesture needed: the element was started before; play() resumes it once ready. */
  p.play();
  await pcmWait(p, () => !el.paused && !p.resumePending);
  assert.equal(p.state().status === 'playing' || p.state().status === 'buffering', true);
  assert.ok(Math.abs(p.state().currentTime - 120) < 0.05);
  p.destroy();
});

test('reuse: a newer playlist supersedes one still loading; paused into silence is left cleanly', async () => {
  const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60, 3: SR * 60 }, { delayMs: (u) => (/files\/2\/pcm\/info/.test(u) ? 60 : 0) });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  el._t = 4; p.pause();
  await pcmWait(p, () => p.silence && p.silence.playing);
  const slow = p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }]);
  assert.ok(p.silence === null, 'silence left');
  const fast = p.setPlaylist([{ pcm: '/api/v1/files/3/pcm' }]);
  await assert.rejects(slow, (e) => e.name === 'AbortError');
  await fast;
  assert.equal(FakeAudio.last, el);
  assert.equal(p.cur.src.base, '/api/v1/files/3/pcm');
  assert.equal(p.state().paused, true); assert.equal(p.state().currentTime, 0);
  p.destroy();
});

/* ---------------- never "playing" without sound: hung requests, stuck seeks, long files ---------------- */

test('hung segment requests do not stop playback: nothing skipped, pool slots not held', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { aheadSec: 30, pcm: Object.assign({ fetch: fake.fetch, segTimeoutMs: 60 }, PCM_FAST) });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  fake.faults.hang = 2;                                    // both pool slots would be held for good
  el._t = 25;
  await pcmWait(p, () => p.appendedEnd >= 50 * SR && !p.queue.length, 6000);
  assert.ok(p.pcmPool.active <= 2);
  const f = sbOf().frames;
  checkContiguous(f, alignUpF(16 * SR), 49 * SR);
  for (const [k, e] of f) if (k + FRAME <= 49 * SR) assert.equal(e.v, k / SCALE, 'frame ' + k);
  p.destroy();
});

test('a seek WebKit never completes is noticed (stuck), reissued, and the status is not "playing" meanwhile', async () => {
  const ms = { metadata: null, playbackState: 'none', setActionHandler() {}, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const fake = makeFakePcm({ 1: SR * 600 });
    const p = await makePcmList(fake, [1], { stallSec: 0.05, stuckSec: 0.1 });
    const el = FakeAudio.last;
    await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
    p.play(); await settle(2); p.tick();
    el.seekDelays = [1e9];                                 // this seek never completes
    p.seek(300); p.tick();
    await new Promise((r) => setTimeout(r, 80)); p.tick();
    assert.notEqual(p.state().status, 'playing'); assert.equal(ms.playbackState, 'paused');
    for (let i = 0; i < 50 && !p.traceLog.some((e) => e.type === 'stuck.reseek'); i++) { await new Promise((r) => setTimeout(r, 20)); p.fill(); p.tick(); }
    assert.ok(p.traceLog.some((e) => e.type === 'stuck'), 'stuck logged');
    assert.ok(p.traceLog.some((e) => e.type === 'stuck.reseek'), 'seek reissued (its target is buffered, it keeps seeking)');
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused);
    p.tick();
    assert.ok(Math.abs(p.state().currentTime - 300) < 0.05);
    el._t += 0.5; p.tick();
    assert.equal(p.state().status, 'playing'); assert.equal(ms.playbackState, 'playing');
    p.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
});

test('long file (3 h, PCM): duration is info.total_frames; deep seek, near the end, beyond the end all end in a definite state', async () => {
  const total = SR * 3 * 3600;
  const fake = makeFakePcm({ 2: total });
  const p = await makePcmList(fake, [2], { stallSec: 0.05, stuckSec: 0.1 });
  const el = FakeAudio.last;
  assert.equal(p.state().duration, 10800, "the long file's exact length");
  await pcmWait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  p.play(); await settle(2);
  const land = async (target, expect) => {
    p.seek(target);
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.1, 6000);
    p.tick();
    assert.ok(Math.abs(p.state().currentTime - expect) < 0.05, `seek ${target}: at ${p.state().currentTime}`);
  };
  await land(6340, 6340);
  await land(930.048, 930.048);
  await land(10799, 10799);
  await land(20000, 10800 - 0.3);                          // beyond the end: clamped to the end
  await pcmWait(p, () => p.eos && !p.queue.length, 6000);
  assert.equal(FakeMediaSource.last.readyState, 'ended', 'the stream ends after the last audio');
  p.destroy();
});

test('deep seek in a later track, far past what is buffered (WebKit clamps seeks to the MediaSource duration): lands, feeds, plays — visible and hidden', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    for (const hide of [false, true]) {
      if (hide) globalThis.document = { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
      try {
        const total = SR * 3 * 3600;
        const fake = makeFakePcm({ 1: SR * 30, 2: total }, { offsets: { 2: SR * 30 } });
        const p = await makePcmList(fake, [1, 2], { stallSec: 0.05, stuckSec: 0.1, aheadSec: 150 });
        const el = FakeAudio.last, ms = FakeMediaSource.last;
        p.play(); await settle(2);
        /* Play into the long track with ~150 s buffered ahead (as on the lock screen). */
        for (let t = 0.5; t < 30 + 60; t += 2) { el._t = t; p.tick(); await pcmWait(p, () => p.queue.length < 3, 3000).catch(() => {}); }
        assert.equal(p.state().index, 1);
        assert.equal(ms.duration, 30 + 10800, 'the duration covers the current track as soon as it plays');
        /* And if the duration had only grown with what was appended (as before this fix), the seek must
           still land: it raises the duration first. */
        ms.duration = el._t + 150;
        p.seek(6340);
        await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.1, 8000);
        p.tick();
        assert.ok(Math.abs(p.state().currentTime - 6340) < 0.05, (hide ? 'hidden' : 'visible') + ': at ' + p.state().currentTime);
        const want = (30 + 6340) * SR + 0.05 * SR, k = Math.min(...[...sbOf().frames.keys()].filter((x) => x >= want));
        assert.equal(sbOf().frames.get(k).v, k / SCALE, 'the audio at the target');
        assert.ok(p.traceLog.some((e) => e.type === 'seek.extend'), 'raised the duration for the seek');
        el._t += 0.5; p.tick();
        assert.equal(p.state().status, 'playing');
        p.destroy();
      } finally { if (hide) delete globalThis.document; }
    }
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('normal waits are not "stuck" loops: a seek while the backend prepares (503 for seconds) is not reissued; status preparing, then plays', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  let prep = 0;
  const base = fake.fetch;
  fake.fetch = async (url, init) => {
    if (prep > 0 && /pcm\?start=/.test(url)) { prep--; return { ok: false, status: 503, headers: { get: (k) => (/retry-after/i.test(k) ? '1' : null) }, json: async () => ({ code: 'pcm_preparing' }) }; }
    return base(url, init);
  };
  /* stuckSec 0.3 s here (4 s in use): the waits below are longer than it, the element's seek (400 ms) is
     shorter than twice it. */
  const p = await makePcmList(fake, [1], { stallSec: 0.05, stuckSec: 0.3, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST, { retryAfterCapMs: 60 }) });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2); p.tick();
  el.seekDelays = [400];                                    // the element seeks while data is on its way
  prep = 14;                                                // ~14 × 60 ms of pcm_preparing (longer than stuckSec)
  p.seek(300);
  const t0 = Date.now(); let sawPreparing = false;
  while (Date.now() - t0 < 1500 && (el.seeking || p.resumePending || el.paused)) { p.tick(); if (p.state().status === 'preparing') sawPreparing = true; await new Promise((r) => setTimeout(r, 20)); }
  p.tick();
  assert.ok(sawPreparing, 'shown as preparing while the backend prepares');
  assert.equal(p.traceLog.filter((e) => e.type === 'stuck.reseek').length, 0, 'no reissued seeks during a normal wait');
  assert.ok(Math.abs(p.state().currentTime - 300) < 0.05);
  el._t += 0.5; p.tick();
  assert.equal(p.state().status, 'playing');
  p.destroy();
});

/* ---------------- review round 1 (Sol) ---------------- */

test('a very short middle track: the encoder prepares the track after it by its own position; playback is continuous through all three', async () => {
  const lens = [6 * SR, Math.round(0.1 * SR), 6 * SR], offs = [0, lens[0], lens[0] + lens[1]];
  const fake = makeFakePcm({ 1: lens[0], 2: lens[1], 3: lens[2] }, { offsets: { 1: 0, 2: offs[1], 3: offs[2] } });
  const p = await makePcmList(fake, [1, 2, 3]);
  const el = FakeAudio.last;
  p.play();
  const end = offs[2] + lens[2];
  for (let t = 0.1; t < end / SR - 0.1; t += 0.25) {
    el._t = t; p.tick();
    try { await pcmWait(p, () => !p.queue.length && (p.eos || p.appendedEnd >= Math.min(end, (t + 0.5) * SR)), 3000); }
    catch (e) { assert.fail('stuck at t=' + t + ' ' + JSON.stringify(p.traceLog.filter((x) => /next|prefetch|src\./.test(x.type)).slice(-6))); }
  }
  const f = sbOf().frames;
  checkContiguous(f, 0, alignUpF(end) - 2 * FRAME);
  for (const [k, e] of f) if (k + FRAME <= end) assert.equal(e.v, k / SCALE, 'timeline frame ' + k);
  assert.equal(p.state().index, 2);
  p.destroy();
});

test('a fatal PCM error (422) on the audio a seek waits for ends in the error state, not endless buffering', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { stallSec: 0.05, stuckSec: 0.1 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  p.seek(300);
  await pcmWait(p, () => { p.tick(); return p.state().status === 'error'; }, 3000);
  const st = p.state();
  assert.equal(st.paused, true); assert.equal(st.error, 'pcm_unsupported'); assert.equal(p.resumePending, false);
  assert.ok(p.traceLog.some((e) => e.type === 'src.stop'));
  p.destroy();
});

test('waiting for data longer than frozenCheckSec, then recovering, is not taken for an external stop', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { frozenCheckSec: 0.1, aheadSec: 12 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  fake.faults.failNext = 1000;                             // the network is down
  for (let i = 0; i < 300 && !(p.run.blocked && p.bufferedAhead() < 0.3); i++) { el._t = Math.max(el._t, p.appendedEnd / SR - 0.1); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
  /* > frozenCheckSec without audio: the element plays up to the end of whatever was appended, then stands. */
  for (let i = 0; i < 10; i++) { el._t = Math.max(el._t, p.appendedEnd / SR - 0.1); p.tick(); await new Promise((r) => setTimeout(r, 30)); }
  fake.faults.failNext = 0;                                // back: data arrives, the clock has not moved yet
  await pcmWait(p, () => p.bufferedAhead() > 0.6);
  p.tick();
  assert.ok(!p.traceLog.some((e) => e.type === 'external.stop'), 'no external stop');
  assert.equal(p.state().paused, false);
  p.destroy();
});

test('a superseded load stops: its source is closed (no more info requests) and does not mark the new load "preparing"', async () => {
  const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60 });
  const base = fake.fetch;
  let old = 0;
  fake.fetch = async (url, init) => {
    if (/files\/1\/pcm\/info/.test(url)) { old++; return { ok: false, status: 503, headers: { get: (k) => (/retry-after/i.test(k) ? '1' : null) }, json: async () => ({ code: 'pcm_preparing' }) }; }
    return base(url, init);
  };
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) });
  live.add(p);
  const first = p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
  const firstErr = first.then(() => null, (e) => e);
  await new Promise((r) => setTimeout(r, 60));
  const seen = [];
  p.addEventListener('statuschange', (e) => seen.push(e.detail.status));
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }]);
  assert.equal((await firstErr).name, 'AbortError');
  const n = old;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(old, n, 'the old source asks no more');
  assert.ok(!seen.includes('preparing'), 'file 2 never answered 503: ' + seen.join(','));
  p.destroy();
});

/* ---------------- variant C preparation: start fade, paused PEQ, lock-screen pause, debug failure ---------------- */

test('every start fades in (also at 0): a constant signal starts from silence, not with a step', async () => {
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
  live.add(p);
  const n = SR * 10, L = new Float32Array(n).fill(0.5);
  p.tracks = [{ url: 'c' }]; p.index = 0;
  p.cur = { index: 0, src: new MemorySource([L, L], n), frames: n, baseF: 0 };
  await p.attach(0);
  await pumpUntil(p, () => p.appendedEnd >= 2 * SR && !p.queue.length);
  const f = sbOf().frames;
  assert.equal(f.get(0).v, 0, 'the first sample is faded to silence');
  assert.equal(f.get(FRAME).v, 0.5, 'full level after the 8 ms fade');
  p.destroy();
});

test('variant C: a PEQ switch while really paused on a hidden page waits until visible; the lock-screen pause action does nothing when paused', () => withContext(async () => {
  const handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const { p, el } = await playingPlayer({ pauseKeepAlive: 'context' });
    el._t = 4; p.pause();
    await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
    globalThis.document = { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
    try {
      const before = p.traceLog.filter((e) => e.type === 'restart').length;
      p.setProfile({ preampDb: -3, filters: [] });
      assert.ok(p.traceLog.some((e) => e.type === 'peq.deferred'), 'deferred');
      assert.equal(p.state().peqDeferred, true, 'visible in state()');
      assert.equal(p.traceLog.filter((e) => e.type === 'restart').length, before, 'no re-render on the lock screen');
      handlers.pause();
      assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored'));
      assert.equal(p.state().paused, true);
    } finally { delete globalThis.document; }
    p.visibilityChanged();
    assert.ok(p.traceLog.some((e) => e.type === 'peq.deferred.apply'), 'applied once visible');
    assert.equal(p.state().peqDeferred, false);
    p.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
}));

test('variant C debug failure: the context is closed a set time into a pause and the engine falls back to silence on the element', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextFailAfterSec: 0.05 });
  el._t = 5; p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  p.tick(); await new Promise((r) => setTimeout(r, 80)); p.tick(); p.tick();
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.debugfail'));
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.fallback'));
  await pumpUntil(p, () => p.silence && p.silence.playing, 60);
  assert.ok(Math.abs(p.state().currentTime - 5) < 0.02);
  p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.silence, 60);
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.out'), 'output samples logged around playback start');
  p.destroy();
}));

/* ---------------- review round 2 (Sol) ---------------- */

test('many very short tracks (six of 1 ms) then a 1 s track: prepared one at a time by the encoding window, no deadlock, continuous', async () => {
  const one = Math.round(0.001 * SR), lens = [one, one, one, one, one, one, SR];
  const offs = []; let o = 0; for (const l of lens) { offs.push(o); o += l; }
  const files = {}, offsets = {}; lens.forEach((l, i) => { files[i + 1] = l; offsets[i + 1] = offs[i]; });
  const fake = makeFakePcm(files, { offsets });
  const p = await makePcmList(fake, lens.map((_, i) => i + 1));
  const el = FakeAudio.last;
  p.play();
  await pcmWait(p, () => p.eos && !p.queue.length, 4000);
  const end = o, f = sbOf().frames;
  checkContiguous(f, 0, alignUpF(end) - 2 * FRAME);
  for (const [k, e] of f) if (k + FRAME <= end) assert.equal(e.v, k / SCALE, 'timeline frame ' + k);
  el._t = (end - 0.2 * SR) / SR; p.tick(); p.tick();
  assert.equal(p.state().index, 6);
  p.destroy();
});

test('a new playlist on the reused element reports its own start at once, even when the old clock is close to it', async () => {
  const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60 });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  el._t = 0.5;
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }]);
  assert.equal(p.state().currentTime, 0, 'the new start, not the old clock (0.5)');
  p.destroy();
});

test('a pause tail running through two very short tracks anchors in the track it ended in', async () => {
  const lens = [6 * SR, Math.round(0.1 * SR), Math.round(0.1 * SR), 6 * SR], offs = [0, lens[0], lens[0] + lens[1], lens[0] + lens[1] + lens[2]];
  const fake = makeFakePcm({ 1: lens[0], 2: lens[1], 3: lens[2], 4: lens[3] }, { offsets: { 1: 0, 2: offs[1], 3: offs[2], 4: offs[3] } });
  const p = await makePcmList(fake, [1, 2, 3, 4], { pauseKeepAlive: false });
  const el = FakeAudio.last;
  p.play();
  for (let t = 0.5; t < 5.9; t += 0.5) { el._t = t; p.tick(); await pcmWait(p, () => p.queue.length < 3, 2000).catch(() => {}); }
  await pcmWait(p, () => p.upcoming.filter((t) => t.state === 'appending').length >= 3, 4000);
  el._t = 5.9;
  el.seekDelays = [500];                                   // the tail plays 500 ms: to timeline 6.4 s
  p.pause();
  await new Promise((r) => setTimeout(r, 600));
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 80);
  const st = p.state();
  assert.equal(st.index, 3, 'in the fourth track');
  assert.ok(Math.abs(st.currentTime - (6.4 - offs[3] / SR)) < 0.03, 'at ' + st.currentTime);
  p.destroy();
});

/* ---------------- the end of the playlist ---------------- */

/** The element reaches the buffered end: with the stream ended it ends (pause, ended), otherwise it waits. */
function playToEnd(el) {
  const b = el._ms.sb.buffered;
  el._t = b.end(b.length - 1);
  if (el._ms.readyState === 'ended') { el.paused = true; el.ended = true; el.dispatchEvent(new Event('pause')); el.dispatchEvent(new Event('ended')); }
  /* otherwise the element runs out of data at the end: the fake reports 'waiting' itself */
}

for (const [requested, packets] of [[1, 1], [1_000_000_000, 16]]) {
  test('end pad: request ' + requested + ' appends ' + packets + ' packets before EOS and keeps the track length', async () => {
    FakeMediaSource.clampSeeks = true;
    try {
      const seconds = 5.375;
      const p = await makePlayer(seconds, { endPadPackets: requested, pauseKeepAlive: false });
      const el = p.element, ms = FakeMediaSource.last, sb = sbOf();
      const start = alignUpF(p.frames), end = start + packets * FRAME;
      const atEos = [];
      const eos = ms.endOfStream.bind(ms);
      ms.endOfStream = () => {
        atEos.push({ updating: sb.updating, frames: [...sb.frames.keys()], duration: ms.duration });
        eos();
      };
      p.play();
      await pumpUntil(p, () => ms.readyState === 'ended' && !el.paused);
      const expected = Array.from({ length: end / FRAME }, (_, i) => i * FRAME);
      assert.deepEqual(atEos, [{ updating: false, frames: expected, duration: end / SR }]);
      assert.equal(sb.frames.get(start - FRAME).v, (start - FRAME) / SCALE);
      for (let f = start; f < end; f += FRAME) assert.equal(sb.frames.get(f).v, 0);
      if (packets === 16) assert.equal(p.run.f, end + PR, 'extra input reaches the last pad packet');
      const logs = p.traceLog.filter((e) => e.type === 'endpad.appended');
      assert.deepEqual(logs.map(({ packets, requested, peqActive }) => ({ packets, requested, peqActive })),
        [{ packets, requested: packets, peqActive: false }]);

      el._t = (start + FRAME / 2) / SR;
      assert.equal(p.state().ended, false, 'element has not reached the padded end');
      assert.equal(p.state().duration, seconds);
      assert.equal(p.state().currentTime, seconds);
      playToEnd(el);
      assert.equal(p.state().ended, true);
      assert.equal(p.state().duration, seconds);
      assert.equal(p.state().currentTime, seconds);
    } finally { FakeMediaSource.clampSeeks = false; }
  });
}

test('end pad: preserves PEQ decay and logs the active filter', async () => {
  const p = await makePlayer(4, { endPadPackets: 8, pauseKeepAlive: false });
  p.setProfile({ preampDb: 0, filters: [{ on: true, kind: 'lowshelf', fc: 15, gainDb: 12, q: 0.707 }] });
  p.play();
  await pumpUntil(p, () => p.ms.readyState === 'ended' && !p.element.paused);
  const start = alignUpF(p.frames), frames = sbOf().frames;
  for (let i = 0; i < 8; i++) assert.notEqual(frames.get(start + i * FRAME).v, 0);
  const log = p.traceLog.find((e) => e.type === 'endpad.appended');
  assert.equal(log.packets, 8);
  assert.equal(log.peqActive, true);
});

test('end pad: reloading a longer playlist clears old padding and waits for the next track', async (t) => {
  const p = await makeList(['/t0'], { pauseKeepAlive: false });
  const el = p.element, changes = [], sb = sbOf();
  p.play();
  await pumpUntil(p, () => p.ms.readyState === 'ended' && !el.paused);
  const boundary = 6 * SR, firstFullFrame = alignUpF(boundary);
  assert.equal(sb.frames.get(firstFullFrame).v, 0, 'the old playlist padded this boundary');
  assert.equal(Math.max(...sb.frames.keys()), firstFullFrame + 2 * FRAME);

  let releaseNext;
  const nextReady = new Promise((resolve) => { releaseNext = resolve; });
  const decode = p.decodeTrack.bind(p);
  t.mock.method(p, 'decodeTrack', async (url, ...args) => {
    if (url === '/t1') await nextReady;
    return decode(url, ...args);
  });
  await p.setPlaylist(['/t0', '/t1']);
  assert.ok(p.element === el);
  p.addEventListener('trackchange', (e) => changes.push(e.detail.index));
  p.play();
  await pumpUntil(p, () => p.run.f === boundary && p.nextTrack?.state === 'loading' && !sb.updating && !p.queue.length);
  assert.equal(p.eos, false);
  assert.equal(p.run.flushed, false);
  assert.ok(!sb.frames.has(firstFullFrame), 'the old padding is gone while the next track loads');

  releaseNext();
  await pumpUntil(p, () => p.ms.readyState === 'ended' && !el.paused);
  checkContiguous(sb.frames, 0, alignUpF(10 * SR) + 3 * FRAME);
  const before = sb.frames.get(firstFullFrame - FRAME), after = sb.frames.get(firstFullFrame);
  assert.equal(before.enc, after.enc);
  assert.equal(before.v, valueOf(0, firstFullFrame - FRAME));
  assert.equal(after.v, valueOf(1, firstFullFrame - boundary));
  assert.equal(Math.max(...sb.frames.keys()), alignUpF(10 * SR) + 2 * FRAME, 'three pad packets at the final end');
  const calls = [];
  for (const method of ['play', 'pause']) {
    const original = el[method].bind(el);
    el[method] = (...args) => { calls.push(method); return original(...args); };
  }
  el._t = 6;
  p.tick();
  assert.deepEqual(changes, [1]);
  assert.deepEqual(calls, []);
  assert.equal(el.seeking, false);
  assert.equal(p.state().currentTime, 0);
  assert.equal(p.state().duration, 4);
  assert.equal(p.state().paused, false);
});

test('end pad: an unplayable next track does not turn an earlier end into a padded playlist end', async () => {
  globalThis.__decodeHook = (url) => ({ fail: url === '/t1' });
  try {
    const p = await makeList(['/t0', '/t1'], { pauseKeepAlive: false });
    const el = p.element;
    p.play();
    el._t = 2.5;
    p.tick();
    await pumpUntil(p, () => p.ms.readyState === 'ended');
    assert.equal(p.prefetchFailed, 1);
    assert.equal(Math.max(...sbOf().frames.keys()), alignUpF(6 * SR) - FRAME);
    assert.ok(!p.traceLog.some((e) => e.type === 'endpad.appended'));
    const end = sbOf().buffered.end(0);
    assert.ok(end > 6, 'the last content packet extends past the source duration');
    el._t = (6 + end) / 2;
    assert.equal(p.state().ended, false);
    assert.equal(p.state().currentTime, 6);
    playToEnd(el);
    assert.equal(p.state().ended, true);
    assert.equal(p.state().index, 0);
    assert.equal(p.state().currentTime, 6);
  } finally { delete globalThis.__decodeHook; }
});

for (const keep of [true, false]) {
  test('end pad: default end and repeated seek-back with keep-alive ' + (keep ? 'A' : 'off'), async () => {
    const seconds = 6, target = 2;
    const p = await makePlayer(seconds, { pauseKeepAlive: keep });
    const el = p.element, ends = [];
    const unpaddedEnd = alignUpF(seconds * SR) / SR;
    const paddedEnd = (alignUpF(seconds * SR) + 3 * FRAME) / SR;
    p.addEventListener('ended', () => ends.push(el.currentTime));
    for (let i = 0; i < 3; i++) {
      if (i > 0) {
        p.seek(target);
        assert.equal(p.state().ended, false);
        assert.equal(p.state().currentTime, target);
      }
      p.play();
      await pumpUntil(p, () => p.ms.readyState === 'ended' && !el.paused && !el.seeking && !p.resumePending);
      assert.equal(p.state().currentTime, i === 0 ? 0 : target);
      el._t = unpaddedEnd + FRAME / SR;
      assert.equal(ends.length, i);
      assert.equal(p.state().ended, false);
      assert.equal(p.state().duration, seconds);
      assert.equal(p.state().currentTime, seconds);
      assert.ok(!p.silence);

      playToEnd(el);
      assert.deepEqual(ends, Array(i + 1).fill(paddedEnd));
      assert.equal(p.state().ended, true);
      assert.equal(p.state().paused, true);
      assert.equal(p.state().duration, seconds);
      assert.equal(p.state().currentTime, seconds);
      assert.ok(!p.endSettle);
      if (keep) {
        assert.ok(p.silence.startF / SR > paddedEnd);
        await waitForPlayingSilence(p, el);
      } else {
        assert.ok(!p.silence);
        assert.equal(el.paused, true);
      }
    }
  });
}

for (const keep of [true, false]) {
  test('end settle: publishes end immediately and defers the engine pause with keep-alive ' + (keep ? 'A' : 'off'), async () => {
    const p = await makePlayer(6, { endSettleMs: 80, keepBehindSec: 0, pauseKeepAlive: keep });
    const el = p.element, pauses = [], events = [], sb = sbOf();
    const pause = p.pauseElement.bind(p);
    p.pauseElement = () => { pauses.push(el.currentTime); pause(); };
    await p.play();
    await pumpUntil(p, () => p.ms.readyState === 'ended');
    for (const type of ['ended', 'pause', 'statuschange']) p.addEventListener(type, () => events.push([type, p.state().ended, p.state().status]));
    const ops = sb.ops.length;
    playToEnd(el);
    p.tick();
    assert.deepEqual(events, [['ended', true, 'paused'], ['pause', true, 'paused'], ['statuschange', true, 'paused']]);
    assert.deepEqual(pauses, []);
    assert.equal(sb.ops.length, ops, 'the tick does not trim the buffer during the wait');
    assert.equal(p.state().currentTime, 6);
    assert.ok(!p.silence);
    assert.deepEqual(p.traceLog.filter((e) => e.type === 'endsettle.start').map((e) => e.ms), [80]);
    await pumpUntil(p, () => p.traceLog.some((e) => e.type === 'endsettle.finish'));
    assert.equal(pauses.length, 1);
    assert.equal(!!p.silence, keep);
    assert.equal(p.state().currentTime, 6);
    assert.equal(events.length, 3);
  });
}

test('end settle: clamps the wait to 2000 ms and counts it against the keep-alive limit', async (t) => {
  const p = await makePlayer(4, { endSettleMs: 1e100, pauseKeepAliveSec: 2.5 });
  await p.play();
  await pumpUntil(p, () => p.ms.readyState === 'ended');
  let now = 10_000;
  t.mock.method(performance, 'now', () => now);
  const scheduled = [];
  t.mock.method(p.timers, 'after', (ms, fn) => { scheduled.push({ ms, fn }); return scheduled.length; });
  playToEnd(p.element);
  assert.deepEqual(scheduled.map((timer) => timer.ms), [2000]);
  assert.equal(p.traceLog.find((e) => e.type === 'endsettle.start').ms, 2000);
  assert.ok(!p.silence);
  now += 2000;
  scheduled[0].fn();
  assert.ok(p.silence);
  assert.deepEqual(scheduled.map((timer) => timer.ms), [2000, 500]);
});

test('end experiments: negative option values disable padding and settling', () => {
  const p = new RouteDPlayer({ endPadPackets: -1, endSettleMs: -10 });
  live.add(p);
  assert.equal(p.o.endPadPackets, 0);
  assert.equal(p.o.endSettleMs, 0);
});

const settleActions = [
  ['play', (p) => p.play(), (p) => !p.state().ended && !p.state().paused && p.state().currentTime === 0 && !p.silence],
  ['seek', (p) => p.seek(0.5), (p) => !p.state().ended && p.state().paused && p.state().currentTime === 0.5 && !!p.silence],
  ['next', (p) => p.next(), (p, result) => result === false && p.state().ended && !!p.silence],
  ['previous', (p) => p.previous(), (p, result) => result === true && p.state().index === 0 && !p.state().ended && p.state().currentTime === 0 && !!p.silence],
  ['reload', (p) => p.load('/t2'), (p) => p.state().duration === 5 && p.state().index === 0 && !p.state().ended && !p.silence],
  ['destroy', (p) => p.destroy(), (p) => !p.element && p.state().status === 'idle']
];

for (const [command, act, check] of settleActions) {
  test('end settle: ' + command + ' cancels the wait and takes effect at once', async () => {
    const ms = 1234;
    const p = command === 'previous'
      ? await makeList(['/t0', '/t3'], { endSettleMs: ms, prefetchAfterSec: 0 })
      : await makeList(['/t1'], { endSettleMs: ms });
    const pending = new Map(), handle = Symbol('end settle timer');
    const after = p.timers.after, clear = p.timers.clear;
    p.timers.after = (delay, fn) => {
      if (delay !== ms) return after(delay, fn);
      pending.set(handle, fn);
      return handle;
    };
    p.timers.clear = (id) => { if (id === handle) pending.delete(id); else clear(id); };
    const el = p.element;
    await p.play();
    await pumpUntil(p, () => p.ms.readyState === 'ended');
    if (command === 'previous') { el._t = 6.5; p.tick(); assert.equal(p.index, 1); }
    let action;
    if (command === 'play') p.addEventListener('ended', () => { assert.equal(pending.size, 1); action = act(p); }, { once: true });
    playToEnd(el);
    if (command !== 'play') { assert.equal(pending.size, 1); action = act(p); }
    const result = await action;
    assert.equal(pending.size, 0, 'cleared the settle timer');
    assert.ok(check(p, result), JSON.stringify(p.state()));
    assert.deepEqual(p.traceLog.filter((e) => e.type === 'endsettle.cancel').map((e) => e.command), [command]);
    assert.ok(!p.traceLog.some((e) => e.type === 'endsettle.finish'));
  });
}

test('Media Session pause at playlist end with playing silence replays from the start', () => withMediaSession(async (handlers) => {
  const p = await makePlayer(5);
  const el = FakeAudio.last;
  p.play();
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 60);
  playToEnd(el);
  await waitForPlayingSilence(p, el);
  assert.equal(p.state().ended, true);
  handlers.pause();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.queue.length, 60);
  assert.equal(p.state().ended, false);
  assert.equal(p.state().currentTime, 0);
  p.destroy();
}));

test('end of the playlist: the trim behind the playhead after the end was signalled does not reopen the stream for good; the element ends', async () => {
  const p = await makePlayer(30, { keepBehindSec: 2, aheadSec: 60 });
  const el = FakeAudio.last;
  p.play();
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 80);
  assert.equal(FakeMediaSource.last.readyState, 'ended');
  el._t = 25;                                               // the last seconds play: what is behind is trimmed
  await pumpUntil(p, () => sbOf().ops.some((o) => o.op === 'remove' && o.end > 20) && !p.queue.length && !sbOf().updating, 40);
  assert.equal(FakeMediaSource.last.readyState, 'ended', 'end of stream signalled again after the removal');
  playToEnd(el);
  await settle(4);
  const st = p.state();
  assert.equal(st.ended, true);
  assert.equal(st.paused, true);
  assert.equal(st.status, 'paused');
  assert.ok(Math.abs(st.currentTime - 30) < 0.01, 'position at the end: ' + st.currentTime);
  assert.ok(p.traceLog.some((e) => e.type === 'ended' && e.why === 'element'));
  p.destroy();
});

test('end of the playlist: kept alive like a pause (silence, not clamped to the old end); play replays the last track from its start', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const p = await makePlayer(20, { aheadSec: 60 });
    const el = FakeAudio.last;
    p.play();
    await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 80);
    playToEnd(el);
    await pumpUntil(p, () => p.silence && p.silence.playing && !el.paused && !el.seeking && !p.queue.length, 80);
    assert.ok(el.currentTime * SR >= p.silence.startF, 'element in the silent region (seek not clamped to the ended duration): ' + el.currentTime);
    assert.equal(p.state().ended, true);
    assert.ok(Math.abs(p.state().currentTime - 20) < 0.01, 'the lock screen shows the end');
    p.play();
    assert.equal(p.state().ended, false);
    await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.queue.length, 80);
    assert.ok(p.state().currentTime < 0.5, 'replays from the start: ' + p.state().currentTime);
    assert.equal(p.state().status, 'playing');
    p.destroy();
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('end of the playlist: when the element never ends, the watchdog ends it (not "stuck", never "buffering")', async () => {
  const p = await makePlayer(10, { aheadSec: 60, stallSec: 0.05, stuckSec: 0.1, pauseKeepAlive: false });
  const el = FakeAudio.last;
  p.play();
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 80);
  el._t = sbOf().buffered.end(0);                          // at the end, but no ended event
  const seen = new Set();
  for (let i = 0; i < 40 && !p.state().ended; i++) { p.tick(); seen.add(p.status()); await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(p.state().ended, true, 'ended by the watchdog');
  assert.ok(!seen.has('buffering'), 'never buffering: ' + [...seen]);
  assert.ok(!p.traceLog.some((e) => e.type === 'stuck'), 'not logged as stuck');
  assert.ok(p.traceLog.some((e) => e.type === 'ended' && e.why === 'watchdog'));
  assert.equal(p.state().status, 'paused');
  p.destroy();
});

test('after the end: pause, ticks and the page becoming visible again keep the ended state (no re-render, no "stuck")', async () => {
  for (const keep of [false, true]) {
    const p = await makePlayer(10, { aheadSec: 60, stallSec: 0.05, stuckSec: 0.1, pauseKeepAlive: keep });
    const el = FakeAudio.last;
    p.play();
    await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 80);
    playToEnd(el);
    await settle(10);
    const restarts = p.traceLog.filter((e) => e.type === 'restart').length;
    p.pause();
    p.visibilityChanged();
    for (let i = 0; i < 10; i++) { p.tick(); await new Promise((r) => setTimeout(r, 20)); }
    const st = p.state();
    assert.equal(st.ended, true, 'still ended (keep-alive ' + keep + ')');
    assert.equal(st.paused, true);
    assert.equal(st.status, 'paused');
    assert.ok(Math.abs(st.currentTime - 10) < 0.01, 'at the end: ' + st.currentTime);
    assert.equal(p.traceLog.filter((e) => e.type === 'restart').length, restarts, 'no re-render');
    assert.ok(!p.traceLog.some((e) => e.type === 'stuck'), 'not stuck');
    p.destroy();
  }
});

/* ---------------- iPhone report 16f83a42: start from a saved position, then seeks while playing ----------------
   The first play of the page came right after the load (the backend had made it wait, pcm_preparing):
   the element reported 'waiting' at 0 while the queued start seek and duration change were still behind
   the init segment. The gap repair seeked to 0, which dropped them (start position lost, the duration
   never raised: remove() threw on the NaN duration); from then on every seek while playing resumed
   before it landed and the next 'waiting' pulled the playhead back to the old position. */

async function loadPcmAt(fake, ids, startIndex, startAt, opts = {}) {
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }, opts));
  live.add(p);
  await p.setPlaylist(ids.map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })), { startIndex, startAt });
  return p;
}

test('start from a saved position: play and a "waiting" before the queued start seek lands keep the start; the duration covers the track; no SourceBuffer error', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const fake = makeFakePcm({ 1: SR * 60, 2: SR * 700, 3: SR * 60 });
    const p = await loadPcmAt(fake, [1, 2, 3], 1, 23.4);
    const el = FakeAudio.last, ms = FakeMediaSource.last, errors = [];
    p.addEventListener('error', (e) => errors.push(e.detail && e.detail.op));
    assert.ok(sbOf().updating || p.queue.length, 'the start seek is still queued (the race)');
    p.play();
    el.dispatchEvent(new Event('waiting'));                     // WebKit (iPhone report): 'waiting' at 0 at once, before the queued seek ran
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 23.4) < 0.05, 'started at the saved position: ' + p.state().currentTime);
    assert.deepEqual(errors, [], 'no SourceBuffer error');
    assert.ok(!p.traceLog.some((e) => e.type === 'sb.error'));
    assert.ok(ms.duration >= 700 - 1e-6, 'duration raised to the track: ' + ms.duration);
    /* A seek while playing now lands directly (no extension needed). */
    p.seek(300);
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 300) < 0.05);
    assert.ok(!p.traceLog.some((e) => e.type === 'seek.extend'), 'no seek needed the duration raised');
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('seek while playing beyond the MediaSource duration: no resume before it lands; a "waiting" meanwhile does not pull back to the old position', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const fake = makeFakePcm({ 1: SR * 700 });
    const p = await makePcmList(fake, [1], { aheadSec: 30 });
    const el = FakeAudio.last, ms = FakeMediaSource.last;
    await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
    p.play(); await settle(2);
    el._t = 3.6; p.tick();
    ms.duration = 36.6;                                         // as in the report: only what was appended
    const resumes = () => p.traceLog.filter((e) => e.type === 'resume').length, r0 = resumes();
    p.seek(153);
    assert.ok(p.traceLog.some((e) => e.type === 'seek.extend'));
    assert.equal(resumes(), r0, 'no resume while the seek is queued');
    assert.equal(el.paused, true, 'element paused through the transaction');
    await settle(1);                                            // the removal completes: no audio at the old position
    assert.equal(el.currentTime < 5 || Math.abs(el.currentTime - 153) < 0.05, true);
    /* the removal completes: no audio at the old position -> 'waiting' (fake) */
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 153) < 0.05, 'at the target: ' + p.state().currentTime);
    assert.ok(!p.traceLog.some((e) => e.type === 'seek' && e.to < 10 && e.t >= p.traceLog.find((x) => x.type === 'seek.extend').t), 'never seeked back');
    for (const t of [174.6, 415.9, 100.9]) {                    // and every later seek too
      p.seek(t);
      await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
      assert.ok(Math.abs(p.state().currentTime - t) < 0.05, 'at ' + t + ': ' + p.state().currentTime);
    }
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('a "waiting" while a seek is pending but its queued operation was lost repairs towards the target, not the old position', async () => {
  const fake = makeFakePcm({ 1: SR * 700 });
  const p = await makePcmList(fake, [1], { aheadSec: 30 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
  p.play(); await settle(2);
  el._t = 3.6;
  /* State as if a seek to 200 had been issued and its queued seek dropped: target pending, the run
     already at the target, the old position's audio gone. */
  p.restart(200, 'test'); p.seekTarget = 200 + p.base; p.resumePending = false;
  await pcmWait(p, () => !p.queue.length && !sbOf().updating);
  el.dispatchEvent(new Event('waiting'));
  const gap = p.traceLog.find((e) => e.type === 'gap');
  assert.ok(gap && gap.pending === 200, 'gap repair uses the pending target');
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
  assert.ok(Math.abs(p.state().currentTime - 200) < 0.05, 'at the target: ' + p.state().currentTime);
});

test('pause right after a seek that has not landed keeps the seek target', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    for (const keepAlive of [true, false]) {
      const fake = makeFakePcm({ 1: SR * 700 });
      const p = await makePcmList(fake, [1], { aheadSec: 30, pauseKeepAlive: keepAlive });
      const el = FakeAudio.last, ms = FakeMediaSource.last;
      await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
      p.play(); await settle(2);
      el._t = 3.6; p.tick();
      ms.duration = 36.6;
      p.seek(153);
      p.pause();
      await settle(20);
      assert.ok(Math.abs(p.state().currentTime - 153) < 0.05, 'paused at the target: ' + p.state().currentTime);
      p.play();
      await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5 && !p.silence, 4000);
      assert.ok(Math.abs(p.state().currentTime - 153) < 0.05, 'resumed at the target: ' + p.state().currentTime);
      p.destroy();
    }
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('a failed SourceBuffer operation does not stall the operations behind it; a removal on a NaN duration is skipped', async () => {
  const p = await makePlayer(30, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  const sb = sbOf(), orig = sb.appendBuffer.bind(sb);
  let once = true;
  sb.appendBuffer = (d) => { if (once) { once = false; throw new DOMException('decode', 'InvalidStateError'); } return orig(d); };
  p.enqueue({ type: 'append', data: new Uint8Array(8) });
  p.seekTarget = 12; p.enqueue({ type: 'seekAbs', value: 12 });
  assert.equal(FakeAudio.last.currentTime, 12, 'the seek behind the failed append still ran');
  const ms = FakeMediaSource.last, d = ms.duration;
  ms.duration = NaN;
  p.enqueue({ type: 'remove', start: 0, end: 1e7 });
  assert.ok(!p.traceLog.some((e) => e.type === 'sb.error' && e.op === 'remove'), 'no TypeError');
  ms.duration = d;
});

/* ---------------- review round 3 (Sol): pending targets vs. transactions, MSE windows ---------------- */

const PROFILE_X = 'Preamp: -3 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1';

test('R3-1 a PEQ switch right after a seek that has not landed keeps the seek target', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const { parseProfile } = await import('../src/index.js');
    const fake = makeFakePcm({ 1: SR * 700 });
    const p = await makePcmList(fake, [1], { aheadSec: 30 });
    const el = FakeAudio.last, ms = FakeMediaSource.last;
    await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
    p.play(); await settle(2);
    el._t = 3.6; p.tick();
    ms.duration = 36.6;
    p.seek(153);
    p.setProfile(parseProfile(PROFILE_X));
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 153) < 0.05, 'at the seek target: ' + p.state().currentTime);
    const sw = p.traceLog.find((e) => e.type === 'peq.switch' && e.mode === 'transaction');
    assert.ok(sw && Math.abs(sw.at - 153) < 0.05, 'the PEQ transaction re-renders from the target: ' + (sw && sw.at));
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('R3-2 a refused first play while the start position is still queued keeps the start position (silence and retry)', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const fake = makeFakePcm({ 1: SR * 60, 2: SR * 700 });
    const p = await loadPcmAt(fake, [1, 2], 1, 23.4);
    const el = FakeAudio.last;
    assert.ok(sbOf().updating || p.queue.length, 'start seek still queued');
    el.rejectNextPlay = new DOMException('not allowed', 'NotAllowedError');
    await p.play().catch(() => {});
    await settle(10);
    assert.ok(Math.abs(p.state().currentTime - 23.4) < 0.05, 'position after the refusal: ' + p.state().currentTime);
    assert.ok(p.resumeAt == null || Math.abs(p.resumeAt - 23.4) < 0.05, 'resume point: ' + p.resumeAt);
    await pcmWait(p, () => !p.queue.length && !sbOf().updating && !el.seeking, 4000);
    assert.ok(Math.abs(p.state().currentTime - 23.4) < 0.05, 'the old start seek did not move it: ' + p.state().currentTime);
    p.play();
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && !p.silence && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 23.4) < 0.05, 'retry plays from the start position: ' + p.state().currentTime);
    assert.ok(!p.traceLog.some((e) => e.type === 'sb.error'), 'no SourceBuffer error (the init segment was not aborted)');
  } finally { FakeMediaSource.clampSeeks = false; }
});

test('R3-3 new playlist on the kept element with a start 20 ms from the old position: no resume before the queued seek ran', async () => {
  const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60 }, { offsets: { 2: 7 * SR } });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  el._t = 3.60;
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm', title: 'F2' }], { startAt: 3.62 });
  assert.ok(p.queue.some((op) => op.type === 'seekTo'), 'start seek queued');
  p.play();
  assert.equal(el.paused, true, 'not resumed on the old audio');
  assert.equal(p.state().ready, false, 'not reported ready on the old audio');
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
  const k = alignUpF(3.62 * SR + 0.05 * SR);
  assert.equal(sbOf().frames.get(k).v, (7 * SR + k) / SCALE, 'the new file\'s audio at the start');
  assert.ok(Math.abs(p.state().currentTime - 3.62) < 0.05);
});

test('R3-4 a PEQ switch after the end of the playlist keeps the ended state (keep-alive off); play replays from the start', async () => {
  const { parseProfile } = await import('../src/index.js');
  const p = await makePlayer(10, { aheadSec: 60, pauseKeepAlive: false });
  const el = FakeAudio.last;
  p.play();
  await pumpUntil(p, () => p.eos && !p.queue.length && !sbOf().updating && !el.paused, 80);
  playToEnd(el);
  await settle(5);
  assert.equal(p.state().ended, true);
  p.setProfile(parseProfile(PROFILE_X));
  await settle(10);
  assert.equal(p.state().ended, true, 'still ended after the PEQ change');
  assert.equal(p.profile && p.profile.filters.length, 1, 'new profile kept for the replay');
  p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.queue.length, 80);
  assert.ok(p.state().currentTime < 0.5, 'replays from the start: ' + p.state().currentTime);
  p.destroy();
});

test('R3-5 a seek or a track change before the first MediaSource opened: no exception, the final target is applied when it opens', async () => {
  FakeAudio.openDelayMs = 40;
  try {
    for (const action of ['seek', 'next']) {
      const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60 }, { offsets: { 2: 9 * SR } });
      const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }));
      live.add(p);
      const loading = p.setPlaylist([1, 2].map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm' })));
      await pcmWait(p, () => p.el && !p.sb, 2000);
      let thrown = null;
      try { if (action === 'seek') p.seek(40); else await p.next(); } catch (e) { thrown = e; }
      assert.equal(thrown, null, action + ' threw: ' + thrown);
      await loading;
      const el = FakeAudio.last;
      await pcmWait(p, () => !p.queue.length && !sbOf().updating && !el.seeking && p.bufferedAhead() > 0.5, 4000);
      if (action === 'seek') {
        assert.ok(Math.abs(p.state().currentTime - 40) < 0.05, 'at the seek target: ' + p.state().currentTime);
      } else {
        assert.equal(p.state().index, 1);
        const k = alignUpF(0.05 * SR);
        assert.equal(sbOf().frames.get(k).v, (9 * SR + k) / SCALE, 'the second file\'s audio');
      }
      p.destroy();
    }
  } finally { FakeAudio.openDelayMs = 0; }
});

test('R3-6 a new playlist while the first init segment is still being appended does not abort it (media segments stay decodable)', async () => {
  const fake = makeFakePcm({ 1: SR * 60, 2: SR * 60 }, { offsets: { 2: 5 * SR } });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, reuseElement: true, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }));
  live.add(p);
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
  assert.ok(sbOf().updating, 'init segment still in flight');
  await p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }], { startAt: 10 });
  const el = FakeAudio.last;
  await pcmWait(p, () => !p.queue.length && !sbOf().updating && !el.seeking && p.bufferedAhead() > 0.5, 4000);
  assert.ok(!p.traceLog.some((e) => e.type === 'sb.error'), 'no append error: ' + JSON.stringify(p.traceLog.filter((e) => e.type === 'sb.error').slice(0, 2)));
  const k = alignUpF(10 * SR + 0.05 * SR);
  assert.equal(sbOf().frames.get(k).v, (5 * SR + k) / SCALE);
});

test('R3-7 previous() while paused into silence (and after the keep-alive cap) goes to the previous track when less than 3 s were heard', async () => {
  for (const capped of [false, true]) {
    const fake = makeFakePcm({ 1: SR * 30, 2: SR * 30 });
    const p = await makePcmList(fake, [1, 2], { pauseKeepAliveSec: capped ? 0.05 : 600 });
    const el = FakeAudio.last;
    await pcmWait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
    await p.jumpTo(1);
    p.play();
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    el._t += 1; p.tick();
    p.pause();
    await pcmWait(p, () => p.silence && p.silence.playing, 4000);
    if (capped) await pcmWait(p, () => !p.silence, 4000);
    assert.ok(p.state().currentTime < 3, 'heard about 1 s: ' + p.state().currentTime);
    await p.previous();
    assert.equal(p.state().index, 0, (capped ? 'after the cap' : 'in silence') + ': previous track');
    p.destroy();
  }
});

/* ---------------- M14: seek while paused, then play (variant C / no keep-alive) ---------------- */

test('M14 seek while paused then play (no keep-alive, as variant C): one restart for the seek, play resumes directly (no second same-position seek)', async () => {
  const fake = makeFakePcm({ 1: SR * 900 });
  const p = await makePcmList(fake, [1], { aheadSec: 30, pauseKeepAlive: false });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
  p.play(); await settle(2);
  el._t = 10; p.tick();
  p.pause();
  await pcmWait(p, () => !p.drain && !p.queue.length && !sbOf().updating && !el.seeking, 4000);
  p.seek(130);
  await pcmWait(p, () => !p.queue.length && !sbOf().updating && !el.seeking && p.bufferedAt(130.1), 4000);
  assert.equal(p.resumeAt, null, 'no logical position kept apart (the element is at the target)');
  const n = p.traceLog.length;
  p.play();
  await pcmWait(p, () => !el.paused && !p.resumePending, 4000);
  const after = p.traceLog.slice(n);
  assert.ok(!after.some((e) => e.type === 'restart'), 'no second restart: ' + after.map((e) => e.type).join(','));
  assert.ok(!after.some((e) => e.type === 'seek'), 'no second seek');
  assert.ok(Math.abs(p.state().currentTime - 130) < 0.0015, 'plays from the target: ' + p.state().currentTime);
});

test('M14 a restart followed by a seek to the position the element already has seeks 1 ms on (a real seek)', async () => {
  const p = await makePlayer(30, { aheadSec: 5, pauseKeepAlive: false });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  const el = FakeAudio.last;
  el._t = 2.5;
  let seeks = 0; el.addEventListener('seeking', () => seeks++);
  p.seek(2.5);
  await pumpUntil(p, () => !p.queue.length && !el.seeking, 50);
  assert.ok(seeks >= 1, 'the element seeked');
  assert.ok(Math.abs(el.currentTime - 2.501) < 1e-9, 'moved on by 1 ms: ' + el.currentTime);
  assert.ok(p.traceLog.some((e) => e.type === 'seek.nudge'));
  /* A different target is not touched; a seek without a restart (drain measurement) is not touched. */
  p.seek(7);
  await pumpUntil(p, () => !p.queue.length && !el.seeking, 50);
  assert.equal(el.currentTime, 7);
  p.destroy();
});

test('M14 trace records webkitAudioDecodedByteCount while playing (only where the browser has it)', async () => {
  const p = await makePlayer(30, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  const el = FakeAudio.last;
  p.play(); await settle(2);
  assert.ok(!p.traceLog.some((e) => e.type === 'el.decoded'), 'nothing when the browser has no count');
  el.webkitAudioDecodedByteCount = 1234;
  p.tick();
  const e = p.traceLog.find((x) => x.type === 'el.decoded');
  assert.ok(e && e.adb === 1234);
  p.destroy();
});

test('a "waiting" while the first appends are still in flight is not a gap (no repair restart)', async () => {
  const fake = makeFakePcm({ 1: SR * 60 });
  const p = await makePcmList(fake, [1]);
  const el = FakeAudio.last;
  p.play();
  /* the moment WebKit reports it: segments for 0.1 s are queued or being appended, none has completed */
  await pcmWait(p, () => p.appendedEnd > 0.3 * SR && !p.bufferedAt(0.1) && (p.queue.some((op) => op.type === 'append') || (sbOf().updating && p.inflight && p.inflight.type === 'append' && !p.inflight.init)), 2000);
  el._t = 0.1;
  el.dispatchEvent(new Event('waiting'));                      // WebKit: playing, nothing buffered yet
  await pcmWait(p, () => !p.queue.length && !sbOf().updating && p.bufferedAhead() > 1, 4000);
  assert.ok(!p.traceLog.some((e) => e.type === 'gap'), 'no gap repair');
  assert.equal(p.traceLog.filter((e) => e.type === 'restart').length, 0, 'no restart (the first load starts its run without one)');
  checkContiguous(sbOf().frames, 0, 2 * SR);
});

test('play() superseded before playback started resolves (no unhandled AbortError); a refused play still rejects', async () => {
  const p = await makePlayer(10, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 2 * SR && !p.queue.length);
  const el = FakeAudio.last;
  el.rejectNextPlay = new DOMException('The operation was aborted.', 'AbortError');   // a pause came first
  await assert.doesNotReject(p.play(), 'superseded play resolves');
  const q = await makePlayer(10, { aheadSec: 5 });
  const el2 = FakeAudio.last;
  el2.rejectNextPlay = new DOMException('not allowed', 'NotAllowedError');
  await assert.rejects(q.play(), /not allowed/);
  assert.equal(q.state().paused, true);
  p.destroy(); q.destroy();
});

/* ---------------- M15: grid anchor (where the audio really stops after a pause / PEQ switch) ---------------- */

const GP = 4096 / SR;
const gridStopAt = (origin, c0, L = 0.1125, off = 0.024) => { const o = origin + off; return o + Math.ceil((c0 + L - o) / GP - 1e-9) * GP; };
async function gridPlayer(opts = {}) {
  const p = await makePlayer(60, Object.assign({ aheadSec: 10, pauseKeepAlive: false, gridAnchor: true }, opts));
  await pumpUntil(p, () => p.appendedEnd >= 9 * SR && !p.queue.length);
  const el = FakeAudio.last;
  p.play(); await settle(3);
  assert.equal(p.playOrigin, 0, 'grid origin: where the element started playing');
  return { p, el };
}
/* gridPlayer on virtual time (virtualClock): the measured drain is the seek delay. */
async function vGridPlayer(vc, opts = {}) {
  const p = await vc.run(makePlayer(60, Object.assign({ aheadSec: 10, pauseKeepAlive: false, gridAnchor: true }, opts)));
  await vc.pumpUntil(p, () => p.appendedEnd >= 9 * SR && !p.queue.length);
  const el = FakeAudio.last;
  p.play(); await vc.settle(3);
  assert.equal(p.playOrigin, 0, 'grid origin: where the element started playing');
  return { p, el };
}
const anchorAt = (p) => { const r = [...p.traceLog].reverse().find((e) => e.type === 'restart' && /\.drain$/.test(e.why)); return r && r.at; };
const lastGrid = (p) => [...p.traceLog].reverse().find((e) => e.type === 'anchor.grid');

test('M15 pause: the anchor is the grid point, whatever the drain measured within the guard (incl. the 109 ms under-measurement)', async () => {
  /* the last case is the iPhone-report-like under-measurement: real tail 150 ms, drain measured 40 ms */
  const c150 = 0.024 + 80 * GP - 0.150;
  for (const [c0, drainMs] of [[4.0, 150], [5.31, 120], [6.7, 60], [c150, 40]]) {
    const { p, el } = await gridPlayer();
    el._t = c0; el.seekDelayMs = drainMs;
    p.pause();
    await new Promise((r) => setTimeout(r, drainMs + 30));
    await pumpUntil(p, () => !p.drain && anchorAt(p) != null, 60);
    const want = gridStopAt(0, c0);
    const g = lastGrid(p);
    assert.equal(g.mode, 'grid', 'drain ' + drainMs + ': ' + JSON.stringify(g));
    assert.ok(Math.abs(anchorAt(p) - want) < 0.0015, `c0 ${c0} drain ${drainMs}: anchor ${anchorAt(p)} want ${want.toFixed(4)}`);
    p.destroy();
  }
});

test('M15 PEQ switch: the re-render starts at the grid point', async () => {
  const { parseProfile } = await import('../src/index.js');
  const { p, el } = await gridPlayer();
  el._t = 3.3; el.seekDelayMs = 140;
  p.setProfile(parseProfile(PROFILE_X));
  await new Promise((r) => setTimeout(r, 180));
  await pumpUntil(p, () => !p.drain && anchorAt(p) != null, 60);
  assert.equal(lastGrid(p).mode, 'grid');
  assert.ok(Math.abs(anchorAt(p) - gridStopAt(0, 3.3)) < 0.0015, 'anchor ' + anchorAt(p));
  p.destroy();
});

test('M15 falls back to the measured drain when the grid disagrees by more than its guard (another output route)', async (t) => {
  const vc = virtualClock(t);
  /* slower route: the drain says much later than the grid (> one block) */
  {
    const { p, el } = await vGridPlayer(vc);
    el._t = 4.0; el.seekDelayMs = 400;
    p.pause();
    await vc.sleep(440);
    await vc.pumpUntil(p, () => !p.drain && anchorAt(p) != null, 60);
    assert.equal(lastGrid(p).mode, 'fallback');
    assert.ok(anchorAt(p) > 4.38 && anchorAt(p) < 4.45, 'measured anchor: ' + anchorAt(p));
    p.destroy();
  }
  /* faster route: the grid would be more than 1.5 blocks later than the drain */
  {
    const c0 = 4.0, grid = gridStopAt(0, c0);
    const { p, el } = await vGridPlayer(vc);
    el._t = c0; el.seekDelayMs = 21;
    p.pause();
    await vc.sleep(60);
    await vc.pumpUntil(p, () => !p.drain && anchorAt(p) != null, 60);
    const g = lastGrid(p);
    if ((grid - c0) * 1000 - 21 > 1.5 * GP * 1000) assert.equal(g.mode, 'fallback', JSON.stringify(g));
    p.destroy();
  }
});

test('M15 a smaller L only ever gives an earlier stop (a repeat), never a later one (a skip)', async () => {
  for (let i = 0; i < 2000; i++) {
    const origin = Math.random() * 30, c0 = origin + Math.random() * 60;
    const exact = gridStopAt(origin, c0, 0.1125), smaller = gridStopAt(origin, c0, 0.110), larger = gridStopAt(origin, c0, 0.115);
    assert.ok(smaller <= exact + 1e-9, 'smaller L never later');
    assert.ok(exact - smaller < GP + 1e-9 && (exact - smaller < 1e-9 || Math.abs(exact - smaller - GP) < 1e-9), 'at most one block earlier');
    assert.ok(larger >= exact - 1e-9, 'larger L never earlier');
  }
});

test('M15 enabled only on macOS with the element\'s own output: not iPhone / iPad, not variant C, off by option', async () => {
  const set = (ua, tp) => { Object.defineProperty(globalThis.navigator, 'userAgent', { value: ua, configurable: true }); Object.defineProperty(globalThis.navigator, 'maxTouchPoints', { value: tp, configurable: true }); };
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
  try {
    const p = await makePlayer(5);
    set(mac, 0); assert.equal(p.gridEnabled(), false, 'off by default, even on macOS');
    p.o.gridAnchor = 'auto';
    assert.equal(p.gridEnabled(), true, 'auto: macOS Safari');
    set(mac, 5); assert.equal(p.gridEnabled(), false, 'iPad in desktop mode');
    set('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/27.2 Mobile/15E148 Safari/604.1', 5); assert.equal(p.gridEnabled(), false, 'iPhone');
    set(mac, 0); p.o.pauseKeepAlive = 'context'; assert.equal(p.gridEnabled(), false, 'variant C');
    p.o.pauseKeepAlive = true; p.o.gridAnchor = false; assert.equal(p.gridEnabled(), false, 'off');
    p.o.gridAnchor = true; set('', 0); assert.equal(p.gridEnabled(), true, 'forced on');
    p.destroy();
  } finally { delete globalThis.navigator.userAgent; delete globalThis.navigator.maxTouchPoints; }
});

test('M15 the grid origin is where real audio started (not the silent region); a restart clears it until the next start', async () => {
  const { p, el } = await gridPlayer({ pauseKeepAlive: true });
  el._t = 4.0; p.pause();
  await pumpUntil(p, () => p.silence && p.silence.playing && !el.paused, 80);
  await settle(3);
  assert.equal(p.playOrigin, 0, 'the silent region does not move it');
  p.play();
  await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking && !p.silence, 80);
  await settle(3);
  assert.ok(p.playOrigin != null && Math.abs(p.playOrigin - el.currentTime) < 0.05, 'set again where it resumed: ' + p.playOrigin);
  p.destroy();
});

test('audio evicted under the playhead is repaired even while later audio is still being appended', async () => {
  FakeMediaSource.staticStreaming = true;                     // keep production going (no endstreaming)
  try {
  const fake = makeFakePcm({ 1: SR * 120 });
  const p = await makePcmList(fake, [1], { aheadSec: 40 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(3);
  el._t = 5;
  /* later audio on its way (production goes on), then the browser drops what is under the playhead */
  await pcmWait(p, () => p.queue.some((op) => op.type === 'append') || (sbOf().updating && p.inflight && p.inflight.type === 'append'), 2000);
  for (const k of [...sbOf().frames.keys()]) if (k / SR >= 4 && k / SR < 9) sbOf().frames.delete(k);
  el.dispatchEvent(new Event('waiting'));
  assert.ok(p.traceLog.some((e) => e.type === 'gap'), 'repaired as a gap');
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 1, 4000);
  assert.ok(Math.abs(p.state().currentTime - 5) < 0.05);
  } finally { FakeMediaSource.staticStreaming = false; }
});

/* ---------------- ManagedMediaSource streaming and eviction (fakes round, item 18) ---------------- */

test('MMS streaming: visible, production stops once the source says enough (endstreaming); hidden, it goes on to aheadSec', async () => {
  for (const hide of [false, true]) {
    if (hide) globalThis.document = { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
    try {
      const fake = makeFakePcm({ 1: SR * 300 });
      const p = await makePcmList(fake, [1], { aheadSec: 120 });
      for (let i = 0; i < 300; i++) { p.fill(); await settle(3); if (!p.queue.length && !sbOf().updating && p.appendedEnd > 100 * SR) break; }
      const ahead = p.appendedEnd / SR - FakeAudio.last.currentTime;
      if (!hide) { assert.equal(FakeMediaSource.last.streaming, false); assert.ok(ahead < 45, 'visible: stopped near the end of streaming: ' + ahead.toFixed(1)); }
      else assert.ok(ahead > 90, 'hidden: produced on regardless: ' + ahead.toFixed(1));
      p.destroy();
    } finally { if (hide) delete globalThis.document; }
  }
});

test('MMS eviction under the playhead while playing: waiting, re-rendered from there, plays on', async () => {
  const fake = makeFakePcm({ 1: SR * 120 });
  const p = await makePcmList(fake, [1], { aheadSec: 30 });
  const el = FakeAudio.last;
  await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
  p.play(); await settle(3);
  el._t = 5;
  sbOf().evict(4, 9);                                         // the browser drops it (memory)
  await pcmWait(p, () => p.traceLog.some((e) => e.type === 'gap'), 2000);
  await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 1, 4000);
  assert.ok(Math.abs(p.state().currentTime - 5) < 0.05, 'plays on at 5 s: ' + p.state().currentTime);
  const k = alignUpF(5.05 * SR);
  assert.equal(sbOf().frames.get(k).v, k / SCALE, 'the re-rendered audio is right');
});

test('MMS eviction of the old position while a seek is still queued: no pull-back, the seek lands', async () => {
  FakeMediaSource.clampSeeks = true;
  try {
    const fake = makeFakePcm({ 1: SR * 700 });
    const p = await makePcmList(fake, [1], { aheadSec: 30 });
    const el = FakeAudio.last, ms = FakeMediaSource.last;
    await pcmWait(p, () => p.appendedEnd >= 20 * SR && !p.queue.length);
    p.play(); await settle(3);
    el._t = 3.6; p.tick();
    ms.duration = 36.6;
    p.seek(153);
    assert.ok(p.seekQueued() || sbOf().updating);
    sbOf().evict(0, 30);                                      // while the removal / seek are pending
    await pcmWait(p, () => !el.seeking && !p.resumePending && !el.paused && p.bufferedAhead() > 0.5, 4000);
    assert.ok(Math.abs(p.state().currentTime - 153) < 0.05, 'at the target: ' + p.state().currentTime);
    assert.ok(!p.traceLog.some((e) => e.type === 'gap' && e.ct < 10), 'never repaired towards the old position');
  } finally { FakeMediaSource.clampSeeks = false; }
});

/* ---------------- diagnostics of the variant-C output overloads (diag/c-overload only) ---------------- */

test('diag C: defaults keep 7967e00 behaviour (no latencyHint, noise connected, context runs while playing, no extra logs)', () => withContext(async () => {
  let ctorArgs = null;
  const Orig = globalThis.AudioContext;
  globalThis.AudioContext = class extends Orig { constructor(...a) { super(...a); ctorArgs = a; } };
  const { p } = await playingPlayer({ pauseKeepAlive: 'context' });
  const ctx = FakeAudioContext.last;
  assert.deepEqual(ctorArgs, []);
  assert.equal(ctx.sources[0].to, ctx.destination);
  assert.equal(ctx.state, 'running');
  assert.ok(!ctx.calls.includes('suspend'));
  assert.ok(!p.traceLog.some((e) => e.type === 'sb.append' || e.type === 'keepctx.clk' || e.type === 'keepctx.clksum'));
  p.destroy();
}));

test('diag C: latencyHint is passed; ctxconnect off leaves the noise unconnected (context still runs)', () => withContext(async () => {
  let ctorArgs = null;
  const Orig = globalThis.AudioContext;
  globalThis.AudioContext = class extends Orig { constructor(...a) { super(...a); ctorArgs = a; } };
  const { p } = await playingPlayer({ pauseKeepAlive: 'context', keepContextLatencyHint: 'playback', keepContextConnect: false });
  const ctx = FakeAudioContext.last;
  assert.deepEqual(ctorArgs, [{ latencyHint: 'playback' }]);
  assert.ok(ctx.sources[0].started && !ctx.sources[0].to, 'source started, not connected');
  assert.equal(ctx.state, 'running');
  const st = p.traceLog.find((e) => e.type === 'keepctx.start');
  assert.equal(st.hint, 'playback'); assert.equal(st.connect, false);
  p.destroy();
}));

/* A context whose resume()/suspend() settle only when the test says so (WebKit: the state changes, statechange
   fires, then the promise resolves). ctl.next(kind) returns the oldest pending call of that kind. */
function delayedContext(ctx) {
  const pending = [];
  for (const kind of ['resume', 'suspend']) {
    ctx[kind] = () => {
      ctx.calls.push(kind);
      let call;
      const promise = new Promise((resolve, reject) => {
        call = { kind, release: () => { pending.splice(pending.indexOf(call), 1); ctx.set(kind === 'resume' ? 'running' : 'suspended'); resolve(); },
          refuse: (name = 'NotAllowedError') => { pending.splice(pending.indexOf(call), 1); reject(new DOMException('no', name)); } };
      });
      pending.push(call);
      return promise;
    };
  }
  return { pending, next: (kind) => pending.find((c) => c.kind === kind) };
}
async function pausedSettled(p, el, at = 4.0) {
  el._t = at; p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length && p.bufferedAt(at), 60);
}
/* Element play() calls with the context state at that moment. */
function watchPlays(el, ctx) { const seen = []; const orig = el.play.bind(el); el.play = () => { seen.push(ctx.state); return orig(); }; return seen; }

test('diag C pause mode: suspended while playing; no resume while the drain runs; resumed once settled; play waits for the suspend', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause' });
  const ctx = FakeAudioContext.last;
  await pumpUntil(p, () => ctx.state === 'suspended', 20);
  assert.ok(!el.paused, 'first play not held up');
  const ctl = delayedContext(ctx);
  el._t = 4.0; p.pause();
  assert.ok(p.drain, 'drain running');
  p.tick(); p.tick();
  assert.ok(!ctl.next('resume') && ctx.state === 'suspended', 'no resume while the element may still sound (drain)');
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length && p.bufferedAt(4.0), 60);
  p.tick();
  assert.ok(ctl.next('resume'), 'resume asked once the pause settled');
  ctl.next('resume').release();
  await settle(4);
  assert.ok(ctx.state === 'running' && el.paused && !p.silence, 'C pause');
  const plays = watchPlays(el, ctx);
  p.play();
  await settle(10);
  assert.deepEqual(plays, [], 'element waits for the suspend');
  assert.ok(ctl.next('suspend'));
  ctl.next('suspend').release();
  await pumpUntil(p, () => !el.paused && !p.resumePending, 60);
  assert.deepEqual(plays, ['suspended']);
  assert.ok(Math.abs(p.state().currentTime - 4.0) < 0.02, 'resumed at the paused position');
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.gate' && e.how === 'stopped'));
  p.destroy();
}));

test('diag C pause mode: a suspend that never settles lets the element play after 1 s', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause' });
  const ctx = FakeAudioContext.last;
  await pausedSettled(p, el); p.tick(); await pumpUntil(p, () => ctx.state === 'running', 20);
  ctx.suspend = () => new Promise(() => {});
  p.play();
  await settle(10);
  assert.ok(el.paused, 'held while the suspend is pending');
  await new Promise((r) => setTimeout(r, 1100));
  await pumpUntil(p, () => !el.paused && !p.resumePending, 60);
  assert.ok(p.traceLog.some((e) => e.type === 'keepctx.gate' && e.how === 'timeout'));
  p.destroy();
}));

test('diag C pause mode (review 1a): play while the pause\'s resume is still pending: the late resume is followed by a suspend before the element plays', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause' });
  const ctx = FakeAudioContext.last;
  await pumpUntil(p, () => ctx.state === 'suspended', 20);
  const ctl = delayedContext(ctx);
  await pausedSettled(p, el); p.tick();
  const r = ctl.next('resume'); assert.ok(r && ctx.state === 'suspended');
  const plays = watchPlays(el, ctx);
  p.play();
  await settle(10);
  assert.deepEqual(plays, [], 'no play while the resume is pending');
  r.release();                                          // the late resume makes the context run
  await settle(4);
  assert.ok(ctl.next('suspend'), 'followed by a suspend');
  assert.deepEqual(plays, [], 'still waiting');
  ctl.next('suspend').release();
  await pumpUntil(p, () => !el.paused && !p.resumePending, 60);
  assert.deepEqual(plays, ['suspended'], 'element started only with the context stopped');
  assert.equal(ctx.state, 'suspended');
  p.destroy();
}));

test('diag C pause mode (review 1b): a resume past the grace time falls back to A (element plays silence); when it completes later the context is suspended again', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause', keepContextResumeGraceMs: 40 });
  const ctx = FakeAudioContext.last;
  await pumpUntil(p, () => ctx.state === 'suspended', 20);
  const ctl = delayedContext(ctx);
  await pausedSettled(p, el); p.tick();
  const r = ctl.next('resume'); assert.ok(r);
  await new Promise((res) => setTimeout(res, 60));
  for (let i = 0; i < 40 && !(p.silence && p.silence.playing); i++) { p.tick(); p.fill(); await settle(4); }
  assert.ok(p.silence && p.silence.playing && !el.paused, 'element really plays silence (A)');
  assert.equal(p.traceLog.filter((e) => e.type === 'keepctx.fallback').length, 1, 'one fallback record');
  r.release();                                          // the resume completes after all
  await settle(4);
  assert.ok(ctl.next('suspend'), 'context suspended again while A keeps the page');
  ctl.next('suspend').release();
  await settle(4);
  assert.equal(ctx.state, 'suspended');
  p.destroy();
}));

test('diag C pause mode (review 2a): pause again while the play\'s suspend is pending: still a C pause (resumed after the suspend settles), no fallback', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause' });
  const ctx = FakeAudioContext.last;
  await pausedSettled(p, el); p.tick(); await pumpUntil(p, () => ctx.state === 'running', 20);
  const ctl = delayedContext(ctx);
  p.play();
  const sus = ctl.next('suspend'); assert.ok(sus);
  ctx.state = 'suspended';                              // WebKit may report suspended before the promise settles
  p.pause();
  await pumpUntil(p, () => !p.drain && !el.seeking && !p.queue.length, 60);
  p.tick();
  assert.ok(!p.silence, 'no fallback to A');
  sus.release();
  await settle(4); p.tick();
  assert.ok(ctl.next('resume'), 'resumed once the suspend settled');
  ctl.next('resume').release();
  await settle(4);
  assert.ok(ctx.state === 'running' && el.paused && !p.silence);
  assert.ok(!p.traceLog.some((e) => e.type === 'keepctx.fallback'));
  p.destroy();
}));

test('diag C pause mode: a refused or hanging resume falls back to A with the element really playing silence, one record per pause', () => withContext(async () => {
  for (const kind of ['refused', 'hangs']) {
    const { p, el } = await playingPlayer({ pauseKeepAlive: 'context', keepContextMode: 'pause', keepContextResumeGraceMs: 50 });
    const ctx = FakeAudioContext.last;
    await pumpUntil(p, () => ctx.state === 'suspended', 20);
    ctx.resume = kind === 'refused' ? () => Promise.reject(new DOMException('no', 'NotAllowedError')) : () => new Promise(() => {});
    await pausedSettled(p, el);
    for (let i = 0; i < 40 && !(p.silence && p.silence.playing); i++) { p.tick(); p.fill(); await new Promise((r) => setTimeout(r, 10)); }
    assert.ok(p.silence && p.silence.playing && !el.paused, kind + ': element plays silence');
    for (let i = 0; i < 5; i++) p.tick();
    assert.equal(p.traceLog.filter((e) => e.type === 'keepctx.fallback').length, 1, kind + ': one record');
    p.destroy();
  }
}));

test('diag C: a pause decided straight into A (context not running at the pause) is recorded as a fallback too', () => withContext(async () => {
  const { p, el } = await playingPlayer({ pauseKeepAlive: 'context' });
  const ctx = FakeAudioContext.last;
  ctx.set('interrupted');
  el._t = 4.0; p.pause();
  await pumpUntil(p, () => !!p.silence, 60);
  const fb = p.traceLog.filter((e) => e.type === 'keepctx.fallback');
  assert.equal(fb.length, 1); assert.equal(fb[0].state, 'interrupted');
  p.destroy();
}));

test('diag C: the clock sampler: pairs of one running stretch and source only; every change over 2 ms is kept and classified (loss, gap, recent, jitter)', () => withContext(async () => {
  /* Driven sample by sample with a controlled performance.now (the sampler's own timer is set far apart). */
  const { p } = await playingPlayer({ pauseKeepAlive: 'context', diagContextClockMs: 1000 });
  const ctx = FakeAudioContext.last, k = p.keepCtx;
  let perf = 1000, ctxT = 0, now = performance.now() + 5000;
  const tsOf = () => ({ performanceTime: perf, contextTime: ctxT });
  ctx.getOutputTimestamp = tsOf;
  const realNow = performance.now.bind(performance);
  performance.now = () => now;
  const clk = () => p.traceLog.filter((e) => e.type === 'keepctx.clk');
  try {
    const sample = (dNow, dPerf, dCtx) => { now += dNow; perf += dPerf; ctxT += dCtx / 1000; k.clockSample(); };
    k.stateAt = now - 10000;
    sample(0, 0, 0); sample(1000, 1000, 1000); sample(1000, 1000, 1000);
    assert.equal(clk().length, 0);
    /* a real loss: one 1024-frame cycle not rendered */
    sample(1000, 1000, 1000 - 21.33);
    /* timestamp rounding: small steps are jitter, not loss */
    sample(1000, 1000, 1000 - 2.67); sample(1000, 1000, 1000 + 2.67);
    /* an offset change over a long interval (frozen page): kept as gap */
    sample(4000, 4000, 4000 - 300);
    /* a statechange between two samples: not compared */
    ctx.set('suspended'); ctx.set('running'); sample(500, 4000, 500);
    /* a change shortly after the state change: kept as recent */
    sample(500, 500, 500 - 19);
    /* the state seen as not running at a sample (no statechange yet): that sample starts a new stretch */
    ctx.state = 'suspended'; sample(1000, 1000, 0); ctx.state = 'running'; sample(1000, 5000, 1000);
    /* a source change (getOutputTimestamp unusable at one sample): not compared */
    ctx.getOutputTimestamp = () => ({ performanceTime: 0, contextTime: 0 }); sample(1000, 1000, 1000);
    ctx.getOutputTimestamp = tsOf; sample(1000, 1000, 1000);
    /* route changes (iPhone, AirPods): timestamps re-based by tens to hundreds of ms either way: shift, not loss */
    sample(1000, 1000, 1000 + 84); sample(1000, 1000, 1000 - 129.66); sample(1000, 1000, 1000 - 45);
  } finally { performance.now = realNow; }
  const kinds = clk().map((e) => e.kind + ':' + e.d);
  assert.deepEqual(kinds, ['loss:21.33', 'jitter:2.67', 'jitter:-2.67', 'gap:300', 'recent:19', 'shift:-84', 'shift:129.66', 'shift:45'], JSON.stringify(clk()));
  const loss = clk()[0];
  assert.ok(loss.gapMs === 1000 && loss.nominalMs === 1000 && loss.a.state === 'running' && loss.b.state === 'running' && loss.a.src === 'ts' && loss.b.src === 'ts' && loss.sinceStateMs >= 2000, JSON.stringify(loss));
  assert.deepEqual(k.clk.kinds, { loss: 1, shift: 3, gap: 1, recent: 1, jitter: 2 });
  assert.ok(k.clk.skips.state === 1 && k.clk.skips.src === 2, JSON.stringify(k.clk));
  p.destroy();
}));

test('diag C: under a throttled lock screen (samples every ~2 s) a loss is still classified as loss (the median interval follows)', () => withContext(async () => {
  const { p } = await playingPlayer({ pauseKeepAlive: 'context', diagContextClockMs: 1000 });
  const ctx = FakeAudioContext.last, k = p.keepCtx;
  let perf = 1000, ctxT = 0, now = performance.now() + 5000;
  ctx.getOutputTimestamp = () => ({ performanceTime: perf, contextTime: ctxT });
  const realNow = performance.now.bind(performance); performance.now = () => now;
  try {
    k.stateAt = now - 60000;
    const sample = (dNow, dCtx) => { now += dNow; perf += dNow; ctxT += dCtx / 1000; k.clockSample(); };
    for (let i = 0; i < 8; i++) sample(2000, 2000);
    sample(2000, 2000 - 18.7);
  } finally { performance.now = realNow; }
  const c = p.traceLog.filter((e) => e.type === 'keepctx.clk');
  assert.equal(c.length, 1); assert.equal(c[0].kind, 'loss'); assert.equal(c[0].medMs, 2000);
  p.destroy();
}));

test('diag C (review 5): sampler: a freeze inside a long interval is gap; one long first interval does not widen the usual interval; after 2 s -> 1 s sampling a 5 s interval is gap; ±80 ms is shift', () => withContext(async () => {
  const { p } = await playingPlayer({ pauseKeepAlive: 'context', diagContextClockMs: 1000 });
  const ctx = FakeAudioContext.last, k = p.keepCtx;
  let perf = 1000, ctxT = 0, now = performance.now() + 5000;
  ctx.getOutputTimestamp = () => ({ performanceTime: perf, contextTime: ctxT });
  const realNow = performance.now.bind(performance); performance.now = () => now;
  const kinds = () => p.traceLog.filter((e) => e.type === 'keepctx.clk').map((e) => e.kind + ':' + Math.round(e.d));
  try {
    k.stateAt = now - 60000;
    const sample = (dNow, dCtx, dPerf = dNow) => { now += dNow; perf += dPerf; ctxT += dCtx / 1000; k.clockSample(); };
    sample(0, 0);
    sample(4500, 4500);                                    // one long first interval
    sample(1000, 1000); sample(1000, 1000); sample(1000, 1000);
    sample(7000, 7000 - 20);                               // 7 s later with a 20 ms change: gap, not loss
    for (let i = 0; i < 6; i++) sample(2000, 2000);        // lock screen
    for (let i = 0; i < 12; i++) sample(1000, 1000);       // visible again
    sample(5000, 5000 - 20);                               // 5 s interval: gap
    sample(1000, 1000); sample(1000, 1000); sample(1000, 1000);
    sample(2300, 2300 - 20);                               // a 1.3 s freeze inside a 2.3 s interval: gap
    sample(1000, 1000); sample(1000, 1000); sample(1000, 1000);
    sample(1000, 1000 - 80); sample(1000, 1000 + 80);      // route latency change: shift both ways
    for (let i = 0; i < 10; i++) sample(5000, 5000);       // timers throttled to 5 s: the usual interval stays <= 2.5 s
    sample(9000, 9000 - 20);                               // so a 9 s interval is a gap
  } finally { performance.now = realNow; }
  assert.deepEqual(kinds(), ['gap:20', 'gap:20', 'gap:20', 'shift:80', 'shift:-80', 'gap:20']);
  p.destroy();
}));
test('diag: every Media Session action is logged with the player\'s mode (A too); C logs outputLatency changes', () => withContext(async () => {
  const handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const { p, el } = await playingPlayer();               // default A
    handlers.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 60);
    handlers.pause();                                      // during silence: resumes (unchanged behaviour)
    await pumpUntil(p, () => !el.paused && !p.silence && p.want, 60);
    handlers.seekto({ seekTime: 7 });
    const acts = p.traceLog.filter((e) => e.type === 'ms.action').map((e) => e.action + '@' + e.mode);
    assert.deepEqual(acts.slice(0, 3), ['pause@playing', 'pause@silence', 'seekto@playing']);
    assert.equal(p.traceLog.find((e) => e.type === 'ms.action' && e.action === 'seekto').seekTime, 7);
    p.destroy();
    const { p: c, el: el2 } = await playingPlayer({ pauseKeepAlive: 'context' });
    const ctx = FakeAudioContext.last;
    ctx.outputLatency = 0.163; c.tick(); c.tick();
    ctx.outputLatency = 0.02; c.tick();
    const ol = c.traceLog.filter((e) => e.type === 'keepctx.outlat');
    assert.deepEqual(ol.map((e) => [e.from, e.to]), [[0.163, 0.02]], JSON.stringify(ol));
    el2._t = 3; handlers.pause();
    await pumpUntil(c, () => !c.drain && !el2.seeking && !c.queue.length, 60); c.tick();
    handlers.pause();
    assert.ok(c.traceLog.some((e) => e.type === 'ms.action' && e.action === 'pause' && e.mode === 'cpause'), 'C pause mode named');
    c.destroy();
  } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
}));

test('diag: appends are logged with their frames; an append aborted by a seek is logged as aborted, not completed', async () => {
  const p = await makePlayer(30, { diagAppendLog: true });
  let caught = null;
  for (let i = 0; i < 400 && !caught; i++) {
    p.fill();
    const op = p.inflight;
    if (sbOf().updating && op && op.type === 'append' && !op.init) { caught = op; p.seek(12); }
    await settle(2);
  }
  assert.ok(caught, 'caught an append in flight');
  await pumpUntil(p, () => !p.queue.length && !sbOf().updating, 200);
  const s = +(caught.start / SR).toFixed(4);
  assert.ok(p.traceLog.some((e) => e.type === 'sb.append.aborted' && e.s === s), 'logged as aborted');
  assert.ok(!p.traceLog.some((e) => e.type === 'sb.append' && e.s === s), 'not as completed');
  const ap = p.traceLog.filter((e) => e.type === 'sb.append');
  assert.ok(ap.length >= 1 && ap.every((a) => a.n > 0 && a.ms >= 0 && a.e > a.s));
  p.destroy();
});

/* ---------------- drain during a taken or interrupted audio session (iPhone + AirPods) ---------------- */

/* Real-time wait (the engine's own timers), pumping meanwhile. */
async function waitFor(p, cond, ms) { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached in ' + ms + ' ms'); p.fill(); await new Promise((r) => setTimeout(r, 10)); } }

/* The drain tests below run on virtual time (virtualClock, defined with the audioSession tests): the seek delay, the late
   pause event and the drain the engine measures share one clock, so a busy machine cannot stretch them. A `mid` callback
   (sleepMs, setTimeout) runs while the clock steps. */
async function drainRun({ t, opts = {}, p0 = 4.0, evDelay = 0, seekDelay, during } = {}) {
  const vc = virtualClock(t);
  const handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try {
    const { p, el } = await vc.playingPlayer(Object.assign({ pauseKeepAliveSec: 600 }, opts));
    const out = { p, el, handlers, vc };
    out.pauseAt = async (at, ev, sd, mid) => {
      el._t = at; el.pauseEventDelayMs = ev; el.seekDelayMs = sd;
      p.pause();
      if (mid) await vc.run(mid(out));
      const t0 = Date.now();
      while (p.drain || !(p.silence || p.keepCtx || p.silenceInterrupted === 'session')) { if (Date.now() - t0 > 4000) assert.fail('drain did not settle'); p.fill(); await vc.step(10); }
      await vc.settle(10);
      return p.resumeAt != null ? p.resumeAt : p.state().currentTime;
    };
    out.untrusted = () => p.traceLog.filter((e) => e.type === 'drain.untrusted');
    out.done = () => { p.destroy(); delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; };
    if (seekDelay != null) { out.at = await out.pauseAt(p0, evDelay, seekDelay, during); }
    return out;
  } catch (e) { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; throw e; }
}

test('drain: the own pause event 974 ms late (drain 1214 ms) is not trusted: resume at the pause position', async (t) => {
  const r = await drainRun({ t, evDelay: 974, seekDelay: 1214 });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    const u = r.untrusted();
    assert.equal(u.length, 1); assert.deepEqual(u[0].why, ['late-pause-event']); assert.ok(u[0].measuredMs >= 1200 && u[0].usedMs === 0, JSON.stringify(u[0]));
  } finally { r.done(); }
});

test('drain: a second system pause during the drain (another device took the route; drain 938 ms) is not trusted', async (t) => {
  const r = await drainRun({ t, seekDelay: 938, during: async (o) => { await new Promise((res) => setTimeout(res, 300)); o.handlers.pause(); } });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    assert.deepEqual(r.untrusted()[0].why, ['system-pause']);
    assert.ok(r.p.traceLog.some((e) => e.type === 'ms.action' && e.action === 'pause' && e.mode === 'paused'));
  } finally { r.done(); }
});

test('drain: the element paused by the system during the drain is not trusted', async (t) => {
  const r = await drainRun({ t, seekDelay: 600, during: async (o) => { await new Promise((res) => setTimeout(res, 100)); o.el.dispatchEvent(new Event('pause')); } });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    assert.deepEqual(r.untrusted()[0].why, ['element-paused']);
  } finally { r.done(); }
});

test('drain: variant C, the context interrupted during the drain is not trusted', (t) => withContext(async () => {
  const r = await drainRun({ t, opts: { pauseKeepAlive: 'context' }, seekDelay: 600, during: async () => { await new Promise((res) => setTimeout(res, 100)); FakeAudioContext.last.set('interrupted'); } });
  try {
    assert.deepEqual(r.untrusted()[0].why, ['context-interrupted']);
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume point p0: ' + r.at);
  } finally { r.done(); }
}));

test('drain: a normal pause (event at once, 55-72 ms) is used as measured; nothing is logged as untrusted', async (t) => {
  const r = await drainRun({ t, seekDelay: 64 });
  try {
    assert.ok(r.at > 4.05 && r.at < 4.09, 'p0 + measured drain: ' + r.at);
    assert.equal(r.untrusted().length, 0);
  } finally { r.done(); }
});

test('drain: without a signal, a drain over drainTrustMaxMs (within drainMaxSec) uses the median of the recent trusted drains', async (t) => {
  const r = await drainRun({ t });
  try {
    const { p, el } = r;
    const a1 = await r.pauseAt(4.0, 0, 60);              // trusted: 60 ms
    p.play(); await r.vc.waitFor(p, () => !el.paused && !p.resumePending && !p.silence, 3000);
    const a2 = await r.pauseAt(8.0, 0, 1200);            // no signal, 1.2 s: not trusted
    assert.ok(a1 > 4.05 && a1 < 4.08, 'first: measured ' + a1);
    assert.ok(Math.abs(a2 - (8.0 + (a1 - 4.0))) < 0.01, 'second: p0 + median of trusted (' + (a1 - 4.0) + '): ' + a2);
    const u = r.untrusted();
    assert.equal(u.length, 1); assert.deepEqual(u[0].why, ['long']);
  } finally { r.done(); }
});

/* ---- review of 54172a4: one fix round ---- */

/* Holds back the element's next 'pause' event; returns a function that fires it (the element fires its pause events in
   the order of the pause() calls). */
function holdNextPauseEvent(el) {
  let fire = null;
  const orig = el.pause;
  el.pause = function () { el.pause = orig; this.paused = true; fire = (ev) => this.dispatchEvent(ev || new Event('pause')); };
  return (ev) => fire(ev);
}

test('drain: the pause event of an earlier pause, arriving 70 ms into the next drain, is not taken for that drain\'s own (own event 500 ms late)', async (t) => {
  const r = await drainRun({ t });
  try {
    const { p, el } = r;
    const fireStale = holdNextPauseEvent(el);
    await r.pauseAt(4.0, 0, 40);
    p.play(); await r.vc.waitFor(p, () => !el.paused && !p.resumePending && !p.silence, 3000);
    const at = await r.pauseAt(6.0, 500, 650, async () => { await sleepMs(70); fireStale(); });
    assert.ok(Math.abs(at - 6.0) < 0.002, 'resume at p0: ' + at);
    assert.deepEqual(r.untrusted().map((u) => u.why), [['late-pause-event']]);
  } finally { r.done(); }
});

test('drain: the own pause event still missing when the drain settles (900 ms late, drain 650 ms) is late too', async (t) => {
  const r = await drainRun({ t, evDelay: 900, seekDelay: 650 });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    assert.deepEqual(r.untrusted().map((u) => u.why), [['late-pause-event']]);
    const d = r.p.traceLog.find((e) => e.type === 'drain');
    assert.equal(d.evMs, null); assert.equal(d.evPending, true);
  } finally { r.done(); }
});

test('drain: pause, play and then a system pause, all within one 938 ms drain: not trusted', async (t) => {
  const r = await drainRun({ t, seekDelay: 938, during: async (o) => { await sleepMs(20); o.p.play().catch(() => {}); await sleepMs(20); assert.ok(o.p.want && o.p.drain); o.handlers.pause(); } });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    assert.deepEqual(r.untrusted().map((u) => u.why), [['system-pause']]);
  } finally { r.done(); }
});

test('drain: with the grid anchor, a long drain replaced by the recent drains never resumes later than the measurement would (grid stop)', async (t) => {
  const L = 500;
  const r = await drainRun({ t, opts: { gridAnchor: true, gridLatencyMs: L, drainTrustMaxMs: 520 } });
  try {
    const { p } = r;
    await r.vc.waitFor(p, () => p.playOrigin != null, 2000);
    /* p0 such that p0 + L lands 1 ms before a grid point: the grid stop is p0 + L + 1 ms = p0 + 0.501. */
    const P = 4096 / SR, o = p.playOrigin + 0.024;
    const n = Math.ceil((5.0 + p.base + L / 1000 - o) / P);
    const p0 = o + n * P - 0.001 - L / 1000 - p.base, stop = p0 + L / 1000 + 0.001;
    p.trustedDrains = [0.51];                              // a recent trusted drain later than the grid stop
    const at = await r.pauseAt(p0, 0, 540);                // over drainTrustMaxMs: not trusted, the recent 510 ms instead
    assert.ok(at <= stop + 1e-6, 'not later than the grid stop ' + stop.toFixed(4) + ': ' + at.toFixed(4) + ' (p0 + 0.51 = ' + (p0 + 0.51).toFixed(4) + ')');
    assert.ok(at >= p0 + 0.5, 'still past p0: ' + at);
    const g = p.traceLog.filter((e) => e.type === 'anchor.grid');
    assert.equal(g.length, 1); assert.equal(g[0].mode, 'grid', JSON.stringify(g[0]));
    assert.deepEqual(r.untrusted().map((u) => u.why), [['long']]);
  } finally { r.done(); }
});

test('drain: variant C, a route interruption between pauses forgets the recent drains: a later long drain resumes at p0', (t) => withContext(async () => {
  const r = await drainRun({ t, opts: { pauseKeepAlive: 'context' } });
  try {
    const { p, el } = r;
    const a1 = await r.pauseAt(4.0, 0, 60);
    assert.ok(a1 > 4.05, 'first: trusted ' + a1);
    p.play(); await r.vc.waitFor(p, () => !el.paused && !p.resumePending, 3000);
    FakeAudioContext.last.set('interrupted'); FakeAudioContext.last.set('running');
    const a2 = await r.pauseAt(8.0, 0, 1200);
    assert.ok(Math.abs(a2 - 8.0) < 0.002, 'resume at p0: ' + a2);
    const u = r.untrusted();
    assert.equal(u.length, 1); assert.deepEqual(u[0].why, ['long']); assert.equal(u[0].usedMs, 0);
  } finally { r.done(); }
}));

test('drain: two recent trusted drains (60 and 300 ms): a long drain uses the lower one', async (t) => {
  const r = await drainRun({ t });
  try {
    const { p, el } = r;
    const resume = async () => { p.play(); await r.vc.waitFor(p, () => !el.paused && !p.resumePending && !p.silence, 3000); };
    const a1 = await r.pauseAt(4.0, 0, 60); await resume();
    const a2 = await r.pauseAt(6.0, 0, 300); await resume();
    const a3 = await r.pauseAt(9.0, 0, 1200);
    assert.ok(a2 - 6.0 > 0.25, 'second trusted: ' + a2);
    assert.ok(Math.abs(a3 - (9.0 + (a1 - 4.0))) < 0.01, 'p0 + the lower (' + (a1 - 4.0) + '): ' + a3);
  } finally { r.done(); }
});

test('drain: variant C, a context already interrupted when the drain starts is not a signal for it (its statechange delivered later)', (t) => withContext(async () => {
  const r = await drainRun({ t, opts: { pauseKeepAlive: 'context' } });
  try {
    const ctx = FakeAudioContext.last;
    ctx.state = 'interrupted';                               // changed before the pause, its event not delivered yet
    const at = await r.pauseAt(4.0, 0, 600, async () => { await sleepMs(100); ctx.onstatechange(); });
    assert.ok(at > 4.55 && at < 4.65, 'p0 + measured: ' + at);
    assert.equal(r.untrusted().length, 0);
  } finally { r.done(); }
}));

test('drain: an own pause event 300.25 ms after pause() is late (compared before rounding)', async (t) => {
  const r = await drainRun({ t });
  try {
    const { p, el } = r;
    const fire = holdNextPauseEvent(el);
    const at = await r.pauseAt(4.0, 0, 600, async () => {
      await sleepMs(320);
      const ev = new Event('pause'); Object.defineProperty(ev, 'timeStamp', { value: p.drain.t0 + 300.25 });
      fire(ev);
    });
    assert.ok(Math.abs(at - 4.0) < 0.002, 'resume at p0: ' + at);
    assert.deepEqual(r.untrusted().map((u) => u.why), [['late-pause-event']]);
  } finally { r.done(); }
});

test('drain: a signal and then the drain timeout logs drain.untrusted too', async (t) => {
  const r = await drainRun({ t, seekDelay: 5000, during: async (o) => { await sleepMs(50); o.handlers.pause(); } });
  try {
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'resume at p0: ' + r.at);
    assert.ok(r.p.traceLog.some((e) => e.type === 'drain.timeout'));
    const u = r.untrusted();
    assert.equal(u.length, 1); assert.deepEqual(u[0].why, ['system-pause']); assert.equal(u[0].timeout, true); assert.equal(u[0].usedMs, 0);
    /* The session was taken (second system pause in the drain): no keep-alive on the timeout path either. */
    assert.ok(!r.p.traceLog.some((e) => e.type === 'silence.start'), 'no keep-alive silence');
    assert.deepEqual(r.p.traceLog.find((e) => e.type === 'session.lost')?.via, ['system-pause']);
  } finally { r.done(); }
});

test('drain: the element paused by the system while playing, and an external stop, forget the recent drains', async () => {
  {
    const { p, el } = await playingPlayer({ pauseKeepAlive: false });
    p.trustedDrains = [0.06];
    el.paused = true; el.dispatchEvent(new Event('pause')); await settle(10);
    assert.ok(p.traceLog.some((e) => e.type === 'pause.external'));
    assert.ok(!p.trustedDrains || !p.trustedDrains.length, 'forgotten after pause.external');
    p.destroy();
  }
  {
    const { p, el } = await playingPlayer({ frozenCheckSec: 0.1, pauseKeepAlive: false });
    p.trustedDrains = [0.06];
    el._t = 7.0;
    p.tick(); await sleepMs(150); p.tick();
    assert.ok(p.traceLog.some((e) => e.type === 'external.stop'));
    assert.ok(!p.trustedDrains || !p.trustedDrains.length, 'forgotten after external.stop');
    p.destroy();
  }
});

test('drain: a system pause during a PEQ drain while playing is the user\'s pause, not a signal: the measurement is used', async (t) => {
  const r = await drainRun({ t });
  try {
    const { p, el, handlers } = r;
    el._t = 4.0; el.seekDelayMs = 300;
    p.setProfile({ preampDb: -3, filters: [] });
    await r.vc.waitFor(p, () => p.drain && p.drain.why === 'peq', 2000);
    await r.vc.sleep(50);
    handlers.pause();
    assert.equal(p.want, false);
    await r.vc.waitFor(p, () => !p.drain && p.silence, 4000);
    assert.equal(r.untrusted().length, 0);
    assert.ok(p.resumeAt > 4.25 && p.resumeAt < 4.36, 'p0 + measured: ' + p.resumeAt);
  } finally { r.done(); }
});

/* ---------------- external pause (11-20 AirPods test: an iPad took the route) ---------------- */

async function externalPauseRun() {
  const handlers = {};
  const ms = { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  const { p, el } = await playingPlayer({ pauseKeepAliveSec: 600 });
  await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 60);
  const X = 5.0;
  el._t = X;
  el.paused = true; el.dispatchEvent(new Event('pause'));   // the system paused the element (no own pause)
  await settle(10);
  assert.ok(p.traceLog.some((e) => e.type === 'pause.external'));
  assert.equal(p.state().paused, true);
  /* About 0.8 s later the system's own 'pause' action follows: ignored, nothing starts playing (no keep-alive). */
  handlers.pause();
  await settle(10);
  assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === 'external'), 'follow-up system pause ignored');
  assert.equal(el.paused, true, 'nothing plays after the follow-up pause');
  assert.ok(!p.silence, 'no keep-alive after an external pause');
  const done = () => { p.destroy(); delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; };
  return { p, el, handlers, X, done };
}

test('external pause, then system play and pause 6 ms apart with the element clock jumping +0.938 s: pause position and resume point stay at the external pause', async () => {
  const r = await externalPauseRun();
  const { p, el, handlers, X } = r;
  try {
    /* The element clock jumps when the element is simply played again, with no seek since the external pause (seen:
       329.807 -> 330.745 within 6 ms; the later resume through a seek transaction did not jump). */
    const play0 = el.play, seek0 = el._seekTimer;
    el.play = function () { el.play = play0; if (this._seekTimer === seek0) this._t = X + 0.938; return play0.call(this); };
    el.seekDelayMs = 50;
    handlers.play();
    await sleepMs(6);
    handlers.pause();
    await pumpUntil(p, () => !p.drain && p.resumeAt != null && (p.silence || el.paused), 80);
    assert.ok(Math.abs(p.resumeAt - X) < 0.002, 'pause position ' + p.resumeAt + ', expected ' + X);
    assert.ok(Math.abs(p.state().currentTime - X) < 0.002, 'shown position ' + p.state().currentTime);
    p.play();                                                  // the page's play button
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking && !p.silence, 80);
    assert.ok(Math.abs(p.state().currentTime - X) < 0.002, 'resumed at ' + p.state().currentTime + ', expected ' + X);
  } finally { r.done(); }
});

test('external pause, then a single system play: resumes at the external pause position', async () => {
  const r = await externalPauseRun();
  const { p, el, handlers, X } = r;
  try {
    const from = p.traceLog.length;
    handlers.play();
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 80);
    assert.equal(p.state().paused, false);
    const seek = p.traceLog.slice(from).find((e) => e.type === 'seek');
    assert.ok(seek && Math.abs(seek.to - X) < 0.002, 'resumed through a seek transaction to the external pause position: ' + JSON.stringify(seek));
    assert.ok(Math.abs(p.state().currentTime - X) < 0.002, 'resumed at ' + p.state().currentTime + ', expected ' + X);
    assert.ok(Math.abs(el.currentTime - p.base - X) < 0.002, 'element at ' + el.currentTime);
  } finally { r.done(); }
});

/* ---------------- page.gap: was the page running? (diagnostics only) ---------------- */

test('page.gap: ticks at the normal interval log nothing; a tick or a Media Session action after a long gap logs one record with the gap and the hidden state', () => withMediaSession(async (handlers) => {
  const { p } = await playingPlayer({ tickMs: 120 });       // makePlayer's default 1e7 would not tick at all
  const ticks = [];
  const tick0 = p.tick; p.tick = function () { ticks.push(performance.now()); return tick0.call(this); };
  await sleepMs(400);                                      // real ticks every 120 ms
  assert.ok(ticks.length >= 2, 'ticks ran: ' + ticks.length);
  assert.equal(p.traceLog.filter((e) => e.type === 'page.gap').length, 0, 'no record at the normal interval');
  const doc = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  globalThis.document = doc;
  try {
    p.tickAt = { now: performance.now() - 15900, wall: Date.now() - 15900, hid: true };
    handlers.play();                                         // pressed on the lock screen, handled when the page runs again
    const i = p.traceLog.findIndex((e) => e.type === 'page.gap');
    assert.ok(i >= 0, 'page.gap logged');
    const g = p.traceLog[i];
    assert.ok(g.ms >= 15900 && g.ms < 16500, 'ms ' + g.ms); assert.ok(g.wallMs >= 15900 && g.wallMs < 16500, 'wallMs ' + g.wallMs);
    assert.equal(g.hidBefore, true); assert.equal(g.hidden, true); assert.equal(g.want, true);
    assert.equal(p.traceLog[i + 1].type, 'ms.action', 'logged before the action');
    p.tick();
    assert.equal(p.traceLog.filter((e) => e.type === 'page.gap').length, 1, 'one record per gap');
  } finally { delete globalThis.document; p.destroy(); }
}));

test('page.gap: at most pageGapMax records, then one page.gap.capped; pageGapMs 0 turns it off', async () => {
  const { p } = await playingPlayer({ pageGapMax: 3 });
  for (let i = 0; i < 6; i++) { p.tickAt = { now: performance.now() - 6000, wall: Date.now() - 6000, hid: false }; p.tick(); }
  assert.equal(p.traceLog.filter((e) => e.type === 'page.gap').length, 3);
  assert.equal(p.traceLog.filter((e) => e.type === 'page.gap.capped').length, 1);
  p.destroy();
  const q = (await playingPlayer({ pageGapMs: 0 })).p;
  q.tickAt = { now: performance.now() - 60000, wall: Date.now() - 60000, hid: false }; q.tick();
  assert.equal(q.traceLog.filter((e) => /^page\.gap/.test(e.type)).length, 0);
  q.destroy();
});

/* ---------------- the session taken during a pause's drain: no keep-alive (11-20, diagnostic 553d2a94cd27) ---------------- */

test('session taken during the drain (system pause, then a second one 1006 ms later, drain 1015 ms): no silence, follow-up pause ignored, system play resumes at the pause position', async (t) => {
  const r = await drainRun({ t });
  const { p, el, handlers } = r;
  try {
    const X = 6.0;
    el._t = X; el.seekDelayMs = 1015;
    handlers.pause();                                        // 873742: pause, mode playing
    assert.ok(p.drain);
    await r.vc.sleep(1006);
    handlers.pause();                                        // 874748: pause, mode paused -> ignored, signal
    await r.vc.waitFor(p, () => !p.drain, 3000);
    await r.vc.settle(20);
    assert.ok(!p.traceLog.some((e) => e.type === 'silence.start'), 'no keep-alive silence');
    const lost = p.traceLog.find((e) => e.type === 'session.lost');
    assert.ok(lost, 'session.lost logged'); assert.deepEqual(lost.via, ['system-pause']);
    assert.ok(Math.abs(p.resumeAt - X) < 0.002, 'resume point ' + p.resumeAt);
    assert.equal(el.paused, true);
    handlers.pause();                                        // a later system pause: only logged
    assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === 'session'));
    assert.equal(el.paused, true); assert.ok(!p.silence);
    handlers.play();                                         // 884005: play
    await r.vc.waitFor(p, () => !el.paused && !p.resumePending && !el.seeking, 3000);
    assert.ok(Math.abs(p.state().currentTime - X) < 0.002, 'resumed at ' + p.state().currentTime);
  } finally { r.done(); }
});

test('session taken: a rapid pause, play, pause burst within one drain still starts the keep-alive (the play between)', async (t) => {
  const r = await drainRun({ t });
  const { p, el, handlers } = r;
  try {
    el._t = 6.0; el.seekDelayMs = 300;
    handlers.pause(); await r.vc.sleep(20); handlers.play(); await r.vc.sleep(20); handlers.pause();
    await r.vc.waitFor(p, () => !p.drain && p.silence, 3000);
    assert.ok(!p.traceLog.some((e) => e.type === 'session.lost'));
    assert.ok(Math.abs(p.resumeAt - 6.0) < 0.002, 'p0 (system-pause signal): ' + p.resumeAt);
  } finally { r.done(); }
});

test('session taken: a late own pause event alone (974 ms, drain 1214 ms) keeps the keep-alive; resume point p0', async (t) => {
  const r = await drainRun({ t, evDelay: 974, seekDelay: 1214 });
  try {
    assert.ok(r.p.silence, 'keep-alive silence');
    assert.ok(!r.p.traceLog.some((e) => e.type === 'session.lost'));
    assert.ok(Math.abs(r.at - 4.0) < 0.002, 'p0: ' + r.at);
  } finally { r.done(); }
});

test('session taken: the element paused by the system during the drain: no keep-alive', async (t) => {
  const r = await drainRun({ t, seekDelay: 600, during: async (o) => { await sleepMs(100); o.el.dispatchEvent(new Event('pause')); } });
  try {
    assert.ok(!r.p.traceLog.some((e) => e.type === 'silence.start'));
    assert.deepEqual(r.p.traceLog.find((e) => e.type === 'session.lost').via, ['element-paused']);
  } finally { r.done(); }
});

/* ---------------- navigator.audioSession.state, logged only ---------------- */

test('audioSession.state: logged on Media Session actions, external pause, drain and statechange (capped); nothing when absent or throwing', () => withMediaSession(async (handlers) => {
  const as = new EventTarget(); as.state = 'active'; as.type = 'playback';
  Object.defineProperty(globalThis.navigator, 'audioSession', { value: as, configurable: true });
  try {
    const { p, el } = await playingPlayer({ audioSessionLogMax: 2 });
    el._t = 4; el.seekDelayMs = 60;
    handlers.pause();
    await pumpUntil(p, () => !p.drain, 60);
    assert.equal(p.traceLog.find((e) => e.type === 'ms.action').as, 'active');
    assert.equal(p.traceLog.find((e) => e.type === 'drain').as, 'active');
    handlers.play();
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking && !p.silence, 80);
    as.state = 'interrupted';
    el.paused = true; el.dispatchEvent(new Event('pause'));
    assert.equal(p.traceLog.find((e) => e.type === 'pause.external').as, 'interrupted');
    for (let i = 0; i < 4; i++) as.dispatchEvent(new Event('statechange'));
    const st = p.traceLog.filter((e) => e.type === 'asession.state');
    assert.equal(st.length, 2); assert.equal(st[0].state, 'interrupted'); assert.equal(st[0].kind, 'playback');
    assert.equal(p.traceLog.filter((e) => e.type === 'asession.capped').length, 1);
    p.destroy();
    as.dispatchEvent(new Event('statechange'));
    assert.equal(p.traceLog.filter((e) => e.type === 'asession.state').length, 2, 'listener removed on destroy');
  } finally { delete globalThis.navigator.audioSession; }
  for (const value of [undefined, { get state() { throw new Error('no'); }, addEventListener() { throw new Error('no'); } }]) {
    if (value) Object.defineProperty(globalThis.navigator, 'audioSession', { value, configurable: true });
    try {
      const { p, el } = await playingPlayer();
      el._t = 4; handlers.pause();
      await pumpUntil(p, () => !p.drain, 60);
      assert.ok(!('as' in p.traceLog.find((e) => e.type === 'ms.action')) || p.traceLog.find((e) => e.type === 'ms.action').as === undefined);
      assert.equal(p.traceLog.filter((e) => /^asession/.test(e.type)).length, 0);
      p.destroy();
    } finally { delete globalThis.navigator.audioSession; }
  }
}));


/* ---------------- review of f657d25 (gpt-6.2-sol): track changes and boundaries after an external pause ---------------- */

function externalPause(el) { el.paused = true; el.dispatchEvent(new Event('pause')); }

test('external pause, then next: the new track starts at 0 and the closed old source is not read again', async () => {
  const p = await makeList(['/t0', '/t1', '/t2'], { aheadSec: 3 });
  const el = p.element;
  await pumpUntil(p, () => p.appendedEnd > 2 * SR && !p.queue.length);
  await p.play();
  el._t = 4;
  externalPause(el);                                        // the encoder has not finished the first track
  assert.equal(p.resumeAt, 4);
  await p.next();
  await pumpUntil(p, () => !p.queue.length && !p.sb.updating);
  for (let i = 0; i < 12; i++) { p.tick(); await settle(4); }   // threw TypeError in MemorySource.read on f657d25
  assert.equal(p.index, 1);
  assert.ok(p.resumeAt == null || p.resumeAt === 0, 'no old-track anchor: ' + p.resumeAt);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  assert.equal(p.index, 1);
  assert.ok(p.state().currentTime < 0.01, 'new track from 0: ' + p.state().currentTime);
});

test('external pause just after the playhead crossed into the next track (boundary not handled yet): resumes in the next track', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = p.element;
  await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR);
  await p.play();
  el._t = 6.1;                                              // track 0 is 6 s long: 0.1 s into track 1
  externalPause(el);
  p.tick();
  assert.equal(p.index, 1);
  assert.ok(Math.abs(p.resumeAt - 0.1) < 0.002, 'anchor in track 1: ' + p.resumeAt);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  assert.equal(p.index, 1);
  assert.ok(Math.abs(p.state().currentTime - 0.1) < 0.01, 'resumed at ' + p.state().currentTime);
});

test('external pause during a PEQ drain just past a track boundary: the anchor is carried into the next track', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = p.element;
  await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR);
  await p.play();
  el._t = 6.1;
  el.seekDelayMs = 60;
  p.setProfile({ preampDb: -3, filters: [] });
  await pumpUntil(p, () => p.drain && !p.ownPauses);
  externalPause(el);                                        // between the own pause and the measuring seeked
  await pumpUntil(p, () => !p.drain && !el.seeking);
  assert.equal(p.index, 1);
  assert.ok(Math.abs(p.resumeAt - 0.1) < 0.002, 'anchor in track 1: ' + p.resumeAt);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  assert.equal(p.index, 1);
  assert.ok(Math.abs(p.state().currentTime - 0.1) < 0.01, 'resumed at ' + p.state().currentTime);
});

test('external.stop: a system pause afterwards is only logged (no resume); play resumes at the stop position', () => withMediaSession(async (handlers) => {
  const { p, el } = await playingPlayer({ frozenCheckSec: 0.01, pauseKeepAlive: false });
  el._t = 7;
  p.tick(); await sleepMs(20); p.tick();
  assert.ok(p.traceLog.some((e) => e.type === 'external.stop'));
  assert.equal(p.resumeAt, 7);
  await pumpUntil(p, () => !p.ownPauses);
  handlers.pause();
  await settle(20);
  assert.ok(p.traceLog.some((e) => e.type === 'ms.pause.ignored' && e.after === 'external-stop'));
  assert.equal(el.paused, true); assert.equal(p.state().paused, true);
  handlers.play();
  await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 80);
  assert.ok(Math.abs(p.state().currentTime - 7) < 0.002, 'resumed at ' + p.state().currentTime);
}));

test('page.gap: a wall-clock-only gap is logged too; a gap ending at a visibility change is logged before the visibility record', async () => {
  const { p } = await playingPlayer();
  p.tickAt = { now: performance.now(), wall: Date.now() - 15900, hid: true };   // page clock kept still (device asleep?)
  p.tick();
  const g = p.traceLog.filter((e) => e.type === 'page.gap');
  assert.equal(g.length, 1); assert.ok(g[0].wallMs >= 15900 && g[0].ms < 100, JSON.stringify(g[0]));
  p.tickAt = { now: performance.now() - 8000, wall: Date.now() - 8000, hid: true };
  p.visibilityChanged();
  const i = p.traceLog.findIndex((e) => e.type === 'visibility');
  assert.equal(p.traceLog[i - 1].type, 'page.gap');
  p.destroy();
});


test('session taken: a seek that cancels a drain which saw the session taken does not start the keep-alive', async (t) => {
  const r = await drainRun({ t });
  const { p, el, handlers } = r;
  try {
    el._t = 4.0; el.seekDelayMs = 600;
    handlers.pause();                                        // pause: drain
    await r.vc.sleep(50);
    handlers.pause();                                        // second system pause: the session was taken
    assert.ok(p.drain && p.drain.signals.includes('system-pause'));
    p.seek(7);
    await r.vc.settle(30);
    assert.ok(!p.traceLog.some((e) => e.type === 'silence.start'), 'no keep-alive silence');
    assert.deepEqual(p.traceLog.find((e) => e.type === 'session.lost')?.via, ['system-pause']);
    assert.equal(p.resumeAt, 7);
  } finally { r.done(); }
});

test('session taken: a track switch that cancels a drain which saw the session taken does not start the keep-alive', () => withMediaSession(async (handlers) => {
  const p = await makeList(['/t0', '/t1'], { pauseKeepAliveSec: 600 });
  const el = p.element;
  await pumpUntil(p, () => p.appendedEnd > 3 * SR && !p.queue.length);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  el._t = 2.0; el.seekDelayMs = 600;
  handlers.pause();
  await sleepMs(50);
  handlers.pause();
  assert.ok(p.drain && p.drain.signals.includes('system-pause'));
  assert.equal(await p.next(), true);
  await settle(30);
  assert.equal(p.index, 1);
  assert.ok(!p.traceLog.some((e) => e.type === 'silence.start'), 'no keep-alive silence');
  assert.deepEqual(p.traceLog.find((e) => e.type === 'session.lost')?.via, ['system-pause']);
  assert.equal(p.resumeAt, 0);
}));

/* ---------------- lock-screen hint (lockHint): paused with nothing keeping the page alive ---------------- */

const HINT = 'If nothing happens, unlock to continue';

/* A Media Session that records every metadata assignment ({ title, artist, album }) and playbackState write. */
async function withRecordingSession(fn) {
  const handlers = {}, sets = [], states = [];
  const ms = { setActionHandler: (k, h) => { handlers[k] = h; }, setPositionState() {} };
  let meta = null, st = 'none';
  Object.defineProperty(ms, 'metadata', { get: () => meta, set: (v) => { meta = v; sets.push(v && { title: v.title, artist: v.artist, album: v.album }); }, configurable: true });
  Object.defineProperty(ms, 'playbackState', { get: () => st, set: (v) => { st = v; states.push(v); }, configurable: true });
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  try { await fn({ ms, handlers, sets, states }); } finally { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; }
}

async function hintPlayer(opts = {}) {
  const p = await makeList(['/t0', '/t1'], Object.assign({ lockHint: HINT, pauseKeepAliveSec: 600 }, opts));
  const el = p.element;
  await pumpUntil(p, () => p.appendedEnd > 3 * SR && !p.queue.length);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  return { p, el };
}
/* hintPlayer and pauseIntoSilence on virtual time (virtualClock), for the tests below that measure a drain or compare
   records between runs. */
async function vHintPlayer(vc, opts = {}) {
  const p = await vc.run(makeList(['/t0', '/t1'], Object.assign({ lockHint: HINT, pauseKeepAliveSec: 600 }, opts)));
  const el = p.element;
  await vc.pumpUntil(p, () => p.appendedEnd > 3 * SR && !p.queue.length);
  await vc.run(p.play());
  await vc.pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  return { p, el };
}
async function vPauseIntoSilence(vc, p, el, handlers, at = 2) {
  el._t = at; el.seekDelayMs = 20;
  handlers.pause();
  await vc.waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
}
const hints = (p) => p.traceLog.filter((e) => e.type === 'ms.hint').map((e) => (e.on ? 'on:' : 'off:') + e.why);
const shown = (ms) => ms.metadata && { title: ms.metadata.title, artist: ms.metadata.artist };

test('lock hint: an external pause shows it at once (title = hint, artist = track title); play restores the metadata', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer();
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
  el._t = 2;
  externalPause(el);                                          // no await: set in the same task as pause.external
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
  assert.deepEqual(hints(p), ['on:external']);
  const rec = p.traceLog.find((e) => e.type === 'ms.hint');
  assert.deepEqual(Object.keys(rec).sort(), ['on', 't', 'type', 'why'], 'no text in the record');
  p.play();                                                   // restored in play() itself
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
  assert.deepEqual(hints(p), ['on:external', 'off:play']);
}));

test('lock hint: the session taken during a pause\'s drain shows it when the drain settles (not during the drain)', (t) => withRecordingSession(async ({ ms, handlers }) => {
  const vc = virtualClock(t);
  const { p, el } = await vHintPlayer(vc);
  el._t = 2; el.seekDelayMs = 300;
  handlers.pause();
  await vc.sleep(50);
  handlers.pause();                                           // second system pause: the session was taken
  assert.deepEqual(hints(p), [], 'nothing during the drain');
  await vc.waitFor(p, () => !p.drain, 3000);
  assert.ok(p.traceLog.some((e) => e.type === 'session.lost'));
  assert.ok(!p.silence);
  assert.deepEqual(hints(p), ['on:session']);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
}));

test('lock hint: external.stop (frozen clock, no pause event) shows it', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer({ frozenCheckSec: 0.01 });
  el._t = 2;
  p.tick(); await sleepMs(20); p.tick();
  assert.ok(p.traceLog.some((e) => e.type === 'external.stop'));
  assert.deepEqual(hints(p), ['on:external-stop']);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
}));

async function pauseIntoSilence(p, el, handlers, at = 2) {
  el._t = at; el.seekDelayMs = 20;
  handlers.pause();
  await waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
}

test('lock hint: a normal pause into silence does not show it; silence interrupted by the system does', () => withRecordingSession(async ({ ms, handlers, sets }) => {
  const { p, el } = await hintPlayer();
  await pauseIntoSilence(p, el, handlers);
  assert.deepEqual(hints(p), []);
  assert.ok(sets.every((m) => m.title !== HINT), 'never shown during the pause and its drain');
  externalPause(el);                                          // the system stops the silent element
  assert.ok(p.traceLog.some((e) => e.type === 'silence.interrupted'));
  assert.deepEqual(hints(p), ['on:interrupted']);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
}));

test('lock hint: the silence reaching its cap shows it', () => withRecordingSession(async ({ ms, handlers }) => {
  const { p, el } = await hintPlayer({ pauseKeepAliveSec: 0.3 });
  await pauseIntoSilence(p, el, handlers);
  assert.deepEqual(hints(p), []);
  await waitFor(p, () => p.traceLog.some((e) => e.type === 'silence.cap'), 3000);
  assert.deepEqual(hints(p), ['on:cap']);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
}));

test('lock hint: with the keep-alive off a user pause shows it at once', () => withRecordingSession(async ({ ms, handlers }) => {
  const { p, el } = await hintPlayer({ pauseKeepAlive: false });
  el._t = 2;
  handlers.pause();
  assert.deepEqual(hints(p), ['on:off']);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 0' });
  handlers.play();
  assert.deepEqual(hints(p), ['on:off', 'off:play']);
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
}));

test('lock hint: entering the silence keep-alive restores the metadata', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer();
  el._t = 2;
  externalPause(el);
  assert.deepEqual(hints(p), ['on:external']);
  /* No engine path goes from here into silence without a play() first (which already restores it): the keep-alive
     entry is called directly. */
  p.enterSilence(2);
  assert.ok(p.silence);
  assert.deepEqual(hints(p), ['on:external', 'off:silence']);
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
}));

test('lock hint: a track switch while it is shown keeps it with the new title (still nothing keeps the page alive); play restores', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer();
  el._t = 2;
  externalPause(el);
  assert.equal(await p.next(), true);
  assert.equal(p.index, 1);
  assert.deepEqual(shown(ms), { title: HINT, artist: 'Track 1' });
  assert.deepEqual(hints(p), ['on:external']);
  p.play();
  assert.deepEqual(shown(ms), { title: 'Track 1', artist: '' });
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  assert.deepEqual(hints(p), ['on:external', 'off:play']);
}));

test('lock hint: the playhead crossing into the next track and a track switch while paused into silence show the normal metadata', () => withRecordingSession(async ({ ms, handlers, sets }) => {
  const { p, el } = await hintPlayer();
  el._t = 5.5;
  p.tick();
  await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR);
  el._t = 6.1; p.tick();                                      // crossed into track 1 while playing
  assert.equal(p.index, 1);
  assert.deepEqual(shown(ms), { title: 'Track 1', artist: '' });
  await pauseIntoSilence(p, el, handlers, 6.5);
  assert.equal(await p.previous(), true);                    // 0.5 s into track 1: back to track 0
  assert.equal(p.index, 0);
  assert.ok(p.silence, 'still paused into silence');
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
  assert.deepEqual(hints(p), []);
  assert.ok(sets.every((m) => m.title !== HINT));
}));

/* Without the option the Media Session writes are those of the engine before lockHint (624d8ab; the expected sequence
   was recorded with that engine running this scenario). */
async function hintFreeScenario(t, opts) {
  let out;
  await withRecordingSession(async ({ handlers, sets, states }) => {
    const vc = virtualClock(t);                                           // virtual time: the drain, the waits and the frozen check
    const p = await vc.run(makeList(['/t0', '/t1'], Object.assign({ pauseKeepAliveSec: 600, frozenCheckSec: 0.01 }, opts)));
    const el = p.element;
    await vc.pumpUntil(p, () => p.appendedEnd > 3 * SR && !p.queue.length);
    const resumed = async () => { await vc.pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80); };
    await vc.run(p.play()); await resumed();
    el._t = 2; externalPause(el); handlers.pause();                         // external pause, follow-up ignored
    handlers.play(); await resumed();
    await vPauseIntoSilence(vc, p, el, handlers, 2.5);                    // normal pause into silence
    externalPause(el);                                                    // silence interrupted
    handlers.play(); await resumed();
    el._t = 3; el.seekDelayMs = 300; handlers.pause(); await vc.sleep(50); handlers.pause();   // session taken
    await vc.waitFor(p, () => !p.drain, 3000);
    el.seekDelayMs = 0;
    handlers.play(); await resumed();
    el._t = 3.5; p.tick(); await vc.sleep(20); p.tick();                  // external.stop
    assert.ok(p.traceLog.some((e) => e.type === 'external.stop'));
    handlers.play(); await resumed();
    el._t = 4; externalPause(el);
    await vc.run(p.next());                                               // track switch while externally paused
    handlers.play(); await resumed();
    const types = new Set(p.traceLog.map((e) => e.type));
    for (const k of ['pause.external', 'silence.interrupted', 'session.lost', 'external.stop', 'jump']) assert.ok(types.has(k), k);
    out = { meta: sets.map((m) => m && m.title + '|' + m.artist), states: states.join(','), hints: hints(p).length };
  });
  return out;
}

test('lock hint: without the option the metadata and playback-state writes are the same as before (external pause, silence interrupted, session taken, external.stop, track switch)', async (t) => {
  const r = await hintFreeScenario(t, {});
  assert.deepEqual(r.meta, ['Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 0|', 'Track 1|', 'Track 1|']);
  assert.equal(r.states, 'paused,paused,playing,playing,playing,paused,playing,playing,playing,paused,paused,paused,paused,playing,playing,playing,playing,playing,paused,paused,paused,playing,playing,playing,playing,paused,paused,playing,playing,playing,playing,paused,paused,playing,playing');
  assert.equal(r.hints, 0);
});

/* ---- lock hint: fix round after the review of 052bd43 ---- */

/* A trackchange listener makes a field of the new track throw when read (review probe). Recorded with 624d8ab (before
   destroy): next() resolves true, the metadata write for the new track is skipped, the position is still reported. */
async function throwingFieldScenario(opts) {
  let out;
  await withRecordingSession(async ({ ms, sets, states }) => {
    const p = await makeList(['/t0', '/t1'], opts);
    let positions = 0;
    ms.setPositionState = () => { positions++; };
    p.addEventListener('trackchange', ({ detail }) => {
      Object.defineProperty(detail.track, 'artwork', { get() { throw new Error('artwork getter'); } });
    });
    let result, error;
    try { result = await p.next(); } catch (e) { error = e.message; }
    out = { result, error, index: p.index, positions, meta: sets.map((m) => m && m.title + '|' + m.artist), states: states.join(','), hints: hints(p).length };
    p.destroy();
  });
  return out;
}

test('lock hint: without the option a track field that throws when read is handled as before (next() resolves, position reported)', async () => {
  const r = await throwingFieldScenario({});
  assert.deepEqual(r, { result: true, error: undefined, index: 1, positions: 1, meta: ['Track 0|'], states: 'paused,paused,paused', hints: 0 });
});

test('lock hint: silence that the element refuses to play shows it; the keep-alive and session handling stay as without the option', async (t) => {
  /* Both runs on virtual time (one virtualClock): their full traces, element and buffer events included, are compared. */
  const vc = virtualClock(t);
  const run = async (lockHint) => {
    let out;
    await withRecordingSession(async ({ ms, handlers }) => {
      const { p, el } = await vHintPlayer(vc, { lockHint, pauseKeepAliveSec: 0.2 });
      el._t = 2; el.seekDelayMs = 20;
      el.rejectNextPlay = new DOMException('silence not allowed', 'NotAllowedError');
      handlers.pause();
      await vc.waitFor(p, () => p.traceLog.some((e) => e.type === 'silence.error'), 2000);
      const at = { hints: hints(p), shown: shown(ms), silenceInterrupted: p.silenceInterrupted };
      await vc.sleep(225);                                    // past the (unarmed) cap
      handlers.pause();                                       // a system pause: handled as before (resume)
      await vc.pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
      out = { at, after: { hints: hints(p), shown: shown(ms) }, trace: p.traceLog.filter((e) => e.type !== 'ms.hint').map((e) => e.type).join(',') };
      p.destroy();
    });
    return out;
  };
  const hinted = await run(HINT), plain = await run(null);
  assert.deepEqual(hinted.at, { hints: ['on:silence-error'], shown: { title: HINT, artist: 'Track 0' }, silenceInterrupted: false });
  assert.deepEqual(hinted.after, { hints: ['on:silence-error', 'off:play'], shown: { title: 'Track 0', artist: '' } });
  assert.equal(hinted.trace, plain.trace, 'every other record (keep-alive, session, play) as without the option');
  assert.ok(/silence\.error.*ms\.action.*play/.test(hinted.trace));
});

test('lock hint: a refused metadata write changes neither the hint state nor its record; the next update writes it', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer();
  el._t = 2;
  externalPause(el);
  assert.deepEqual(hints(p), ['on:external']);
  const Ctor = globalThis.MediaMetadata;
  globalThis.MediaMetadata = class { constructor() { throw new TypeError('metadata rejected'); } };
  p.play();
  assert.deepEqual(hints(p), ['on:external'], 'no "off" record for a write that did not happen');
  assert.equal(p.lockHintOn, true);
  assert.equal(ms.metadata.title, HINT);
  globalThis.MediaMetadata = Ctor;
  p.seek(2.5);                                                // the next update
  assert.deepEqual(hints(p), ['on:external', 'off:play']);
  assert.deepEqual(shown(ms), { title: 'Track 0', artist: '' });
}));

test('lock hint: a refused hint write does not swallow the ordinary metadata write of the same update (track switch)', () => withRecordingSession(async ({ ms }) => {
  const { p, el } = await hintPlayer();
  const Ctor = globalThis.MediaMetadata;
  globalThis.MediaMetadata = class extends Ctor { constructor(m) { if (m.title === HINT) throw new TypeError('hint rejected'); super(m); } };
  el._t = 2;
  externalPause(el);
  assert.deepEqual(hints(p), []);
  assert.equal(p.lockHintOn, undefined);
  assert.equal(await p.next(), true);
  assert.deepEqual(shown(ms), { title: 'Track 1', artist: '' });
  assert.deepEqual(hints(p), []);
}));

test('lock hint: destroy() from the ms.hint trace listener is not followed by another metadata write', () => withRecordingSession(async ({ ms, sets }) => {
  const { p, el } = await hintPlayer();
  p.addEventListener('trace', ({ detail }) => { if (detail.type === 'ms.hint' && detail.on) p.destroy(); });
  el._t = 2;
  externalPause(el);
  assert.equal(p.destroyed, true);
  assert.equal(ms.playbackState, 'none');
  assert.equal(sets.at(-1), null, 'cleared last');
  assert.equal(ms.metadata, null);
}));

/* ---------------- the start seek of a fresh element's first play (11-21: seek.lost 65 ms past the target) ---------------- */

/* The element's next 'seeked' (and the 'playing' that follows it) reach the page `lateMs` later, with the clock moved on
   by `ranSec` past where the seek landed meanwhile (the element plays: main-thread work delayed the handlers). The event
   keeps the time stamp of when the seek completed. */
function deliverSeekedLate(el, lateMs, ranSec, stampOf = (now) => now) {
  const orig = el.dispatchEvent, held = [];
  el.dispatchEvent = function (ev) {
    if (ev.type === 'seeked' && !held.length) {
      const ts = stampOf(performance.now()), landed = this.currentTime;
      class Seeked extends Event { get timeStamp() { return ts; } }
      held.push(new Seeked('seeked'));
      setTimeout(() => { el.dispatchEvent = orig; this.__t = landed + ranSec; for (const e of held) orig.call(this, e); }, lateMs);
      return true;
    }
    if (held.length && ev.type === 'playing') { held.push(ev); return true; }
    return orig.call(this, ev);
  };
}

/* Fresh element, playlist loaded at a saved position; play() in the gesture before the queued start seek is issued. */
async function startFromSaved(startAt, lateMs, ranSec, opts = {}, stampOf) {
  installDecoder();
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR }, opts));
  live.add(p);
  await p.setPlaylist([{ url: '/t0', title: 'Track 0' }], { startAt });
  const el = p.element;
  assert.ok(p.seekTarget != null && p.seekQueued() && el.currentTime === 0, 'start seek still queued');
  el.seekDelayMs = 5;
  deliverSeekedLate(el, lateMs, ranSec, stampOf && ((now) => stampOf(p, now)));
  p.play();
  assert.equal(el.paused, false);
  const seeks = [];
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'currentTime');
  Object.defineProperty(el, 'currentTime', { get() { return desc.get.call(this); }, set(v) { seeks.push(+v.toFixed(3)); desc.set.call(this, v); }, configurable: true });
  await waitFor(p, () => !el.seeking && p.seekTarget == null && p.traceLog.some((e) => e.type === 'el.playing'), 3000);
  return { p, el, seeks, types: p.traceLog.map((e) => e.type) };
}

test('start seek: the handler of the start seek runs 70 ms late while the element plays (clock 65 ms past the target): no seek.lost, no second seek', async () => {
  const { p, el, seeks, types } = await startFromSaved(3, 70, 0.065);
  assert.deepEqual(seeks, [3], 'only the start seek');
  assert.ok(!types.includes('seek.lost'), 'not taken for a lost seek');
  const late = p.traceLog.find((e) => e.type === 'seek.late');
  assert.ok(late && late.ct === 3.065 && late.target === 3 && late.lateMs >= 60, JSON.stringify(late));
  assert.ok(Math.abs(el.currentTime - 3.065) < 1e-9, 'the clock goes on from where it is');
  assert.equal(el.paused, false);
});

test('start seek: further past the target than the handler was late (0.4 s after 70 ms) is still a lost seek, issued again', async () => {
  const { p, el, seeks, types } = await startFromSaved(3, 70, 0.4);
  assert.ok(types.includes('seek.lost'));
  assert.ok(!types.includes('seek.late'));
  assert.deepEqual(seeks, [3, 3]);
  assert.equal(el.currentTime, 3);
});

test('start seek: a clock before the target while playing is still a lost seek, issued again', async () => {
  const { p, el, seeks, types } = await startFromSaved(3, 70, -2.5);
  assert.ok(types.includes('seek.lost'));
  assert.deepEqual(seeks, [3, 3]);
  assert.equal(el.currentTime, 3);
});

test('seek transaction (element paused): a clock past the target is a lost seek even when the handler runs late (WebKit race M7 unchanged)', async () => {
  const p = await makePlayer(60, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  await pumpUntil(p, () => !el.paused, 20);
  el._t = 3.0;
  el.seekDelayMs = 5;
  el.clobberTo = 20.065;                 // the seek completes 65 ms off its target (race M7): no resume before the handler
  deliverSeekedLate(el, 70, 0);
  p.seek(20);
  assert.equal(el.paused, true, 'the transaction pauses first');
  await waitFor(p, () => p.traceLog.some((e) => e.type === 'seek.lost') && !el.paused && !el.seeking && !p.resumePending, 3000);
  assert.ok(p.traceLog.some((e) => e.type === 'seek.lost' && e.ct === 20.065 && e.target === 20));
  assert.ok(!p.traceLog.some((e) => e.type === 'seek.late'));
  assert.equal(el.currentTime, 20);
});

test('seek transaction: the element resumed (tryResume) before the late seeked handler ran: the clock past the target is not a lost seek', async () => {
  const p = await makePlayer(60, { aheadSec: 5 });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  p.play();
  const el = FakeAudio.last;
  await pumpUntil(p, () => !el.paused, 20);
  el._t = 3.0;
  el.seekDelayMs = 5;
  deliverSeekedLate(el, 70, 0.065);
  const seeks = [];
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'currentTime');
  Object.defineProperty(el, 'currentTime', { get() { return desc.get.call(this); }, set(v) { seeks.push(+v.toFixed(3)); desc.set.call(this, v); }, configurable: true });
  p.seek(20);
  await waitFor(p, () => p.traceLog.some((e) => e.type === 'seek.late' || e.type === 'seek.lost'), 3000);
  const resumeAt = p.traceLog.findIndex((e) => e.type === 'resume'), checkAt = p.traceLog.findIndex((e) => e.type === 'seek.late' || e.type === 'seek.lost');
  assert.ok(resumeAt >= 0 && resumeAt < checkAt, 'resumed before the handler ran');
  assert.ok(!p.traceLog.some((e) => e.type === 'seek.lost'));
  assert.deepEqual(seeks, [20]);
  assert.ok(Math.abs(el.currentTime - 20.065) < 1e-9);
});

test('start seek: a seeked time stamp from before this seek was issued counts as no wait: the clock 65 ms past the target is a lost seek, issued again', async () => {
  const { p, el, seeks, types } = await startFromSaved(3, 70, 0.065, {}, (p) => p.seekAt - 1);
  assert.ok(types.includes('seek.lost'));
  assert.ok(!types.includes('seek.late'));
  assert.deepEqual(seeks, [3, 3]);
  assert.equal(el.currentTime, 3);
});

/* Deliberate (review of ad0d261): M7 resets a short backward seek to where the pause took effect, 40 ms off the target,
   which readyToResume accepts (50 ms), so tryResume starts the element before the late seeked handler runs. The handler
   then sees the clock past the target by about its delay and takes the seek as landed (seek.late), as it already did when
   the handler was on time: at most 50 ms off the target, instead of a seek issued again while playing. */
test('seek transaction: a short backward seek reset 40 ms by M7 and resumed before the late handler stays where it is (seek.late, no second seek; deliberate)', async () => {
  const p = await makePlayer(60, { aheadSec: 5, pauseKeepAlive: false });
  await pumpUntil(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  await p.play();
  const el = p.element;
  el._t = 20.040;
  el.clobberTo = 20.040;                 // M7: the seek completes where the pause took effect
  el.seekDelayMs = 5;
  deliverSeekedLate(el, 120, 0.12);
  const seeks = [];
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'currentTime');
  Object.defineProperty(el, 'currentTime', { get() { return desc.get.call(this); }, set(v) { seeks.push(+v.toFixed(3)); desc.set.call(this, v); }, configurable: true });
  p.seek(20);
  await waitFor(p, () => p.traceLog.some((e) => e.type === 'seek.late' || e.type === 'seek.lost'), 3000);
  const events = p.traceLog.filter((e) => ['resume', 'seek.lost', 'seek.late'].includes(e.type)).map((e) => e.type);
  assert.deepEqual(events, ['resume', 'seek.late'], 'resumed before the handler; taken as landed');
  assert.deepEqual(seeks, [20], 'no second seek while playing');
  assert.equal(el.paused, false);
  assert.ok(Math.abs(el.currentTime - 20.16) < 1e-9);
});

/* ---------------- listeners that act synchronously on an event the engine emits before it is done ---------------- */

async function lostDrainBeforeSwitch(handlers) {
  const p = await makeList(['/t0', '/t1'], { pauseKeepAliveSec: 600 });
  const el = p.element;
  await pumpUntil(p, () => p.appendedEnd > 3 * SR && !p.queue.length);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  el._t = 2;
  el.seekDelayMs = 600;
  handlers.pause();
  await sleepMs(50);
  handlers.pause();                                           // second system pause: the drain saw the session taken
  assert.ok(p.drain?.signals.includes('system-pause'));
  return { p, el };
}

test('trackchange listener: play() there after a switch that cancelled a lost drain plays, and a system pause then stops it', () => withMediaSession(async (handlers) => {
  const { p, el } = await lostDrainBeforeSwitch(handlers);
  p.addEventListener('trackchange', () => { p.play().catch(() => {}); }, { once: true });
  assert.equal(await p.next(), true);
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  assert.equal(p.want, true);
  assert.equal(p.silenceInterrupted, false, 'no stale ignore flag');
  assert.equal(p.resumeAt, null, 'no stale resume point');
  handlers.pause();
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
}));

test('trackchange listener: seek() there after a switch that cancelled a lost drain keeps its target', () => withMediaSession(async (handlers) => {
  const { p, el } = await lostDrainBeforeSwitch(handlers);
  p.addEventListener('trackchange', () => { p.seek(2); }, { once: true });
  assert.equal(await p.next(), true);
  assert.ok(p.traceLog.some((e) => e.type === 'session.lost'));
  assert.equal(p.state().currentTime, 2);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  assert.equal(p.index, 1);
  assert.ok(Math.abs(p.state().currentTime - 2) < 0.002);
}));

test('trackchange listener: play() when a lost drain\'s tail crossed into the next track (settleDrain) is not overridden by the session loss', () => withMediaSession(async (handlers) => {
  const p = await makeList(['/t0', '/t1'], { pauseKeepAliveSec: 600 });
  const el = p.element;
  await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 80);
  el._t = 6.1;                                                // past the boundary (6 s), not yet seen by a tick
  el.seekDelayMs = 300;
  handlers.pause();
  await sleepMs(50);
  handlers.pause();
  p.addEventListener('trackchange', () => { p.play().catch(() => {}); }, { once: true });
  await waitFor(p, () => !p.drain, 3000);
  assert.equal(p.index, 1);
  assert.ok(p.traceLog.some((e) => e.type === 'session.lost.skipped'));
  assert.equal(p.want, true);
  assert.equal(p.silenceInterrupted, false);
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  handlers.pause();
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
}));

test('seek.late trace listener: a seek() there keeps its new target', async () => {
  let pendingAfter;
  const { p, el } = await (async () => {
    installDecoder();
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    await p.setPlaylist([{ url: '/t0', title: 'Track 0' }], { startAt: 3 });
    const el = p.element;
    el.seekDelayMs = 5;
    deliverSeekedLate(el, 70, 0.065);
    /* What is pending once the seeked handler has returned (a microtask runs right after it). */
    p.addEventListener('trace', ({ detail }) => { if (detail.type === 'seek.late') { p.seek(1); queueMicrotask(() => { pendingAfter = p.seekTarget; }); } });
    p.play();
    await waitFor(p, () => p.traceLog.some((e) => e.type === 'seek.late'), 3000);
    return { p, el };
  })();
  assert.equal(pendingAfter, 1 + p.base, 'the listener\'s seek is still pending after the handler (checked when it lands, M7)');
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && p.seekTarget == null, 150);
  assert.ok(Math.abs(el.currentTime - 1) < 0.002, 'landed on the listener\'s target: ' + el.currentTime);
});

test('PCM info that never becomes available (503 for good): the load ends in error pcm_info_timeout after infoRetryMaxMs', async () => {
  const fake = makeFakePcm({ 1: SR * 60 }, { preparing: 1e9 });
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST, { infoRetryMaxMs: 200 }) });
  live.add(p);
  const t0 = Date.now();
  await assert.rejects(p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }]), (e) => e.code === 'pcm_info_timeout');
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'pcm_info_timeout');
  assert.ok(p.traceLog.some((e) => e.type === 'pcm.info.giveup'));
});

/* ---------------- play() after a source failed for good ---------------- */

test('play after a fatal segment error has stopped playback: stays in error, nothing starts, play.ignored', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], { stallSec: 0.05, stuckSec: 0.1 });
  const el = p.element;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  p.seek(300);
  await pcmWait(p, () => { p.tick(); return p.state().status === 'error'; }, 3000);
  const events = [], requests = fake.log.length;
  for (const k of ['play', 'statuschange', 'trackchange']) p.addEventListener(k, (e) => events.push(k + (e.detail && e.detail.status ? ':' + e.detail.status : '')));
  await p.play();
  for (let i = 0; i < 20; i++) { p.tick(); await settle(2); }
  assert.deepEqual(events, []);
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'pcm_unsupported');
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
  assert.equal(fake.log.length, requests, 'no request');
  assert.ok(p.traceLog.some((e) => e.type === 'play.ignored' && e.why === 'error'));
});

test('play while a failed source\'s buffered audio still plays is as before (no play.ignored, keeps playing)', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1]);
  const el = p.element;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  p.sourceFailed(p.cur.src, 0, { code: 'pcm_unsupported', status: 422 }, 30 * SR);   // fails ahead; 10 s are buffered
  assert.ok(p.failure && p.want);
  await p.play();
  assert.ok(!p.traceLog.some((e) => e.type === 'play.ignored'));
  assert.equal(p.want, true);
  assert.equal(el.paused, false);
});

/* ---------------- navigator.audioSession 'statechange' as a session-taken signal (audioSessionSignal) ---------------- */

/* A navigator.audioSession whose state is not a string (as read on the iPhone) and the Media Session. */
async function withAudioSession(fn) {
  const as = new EventTarget(); as.state = undefined; as.type = 'playback';
  Object.defineProperty(globalThis.navigator, 'audioSession', { value: as, configurable: true });
  const change = () => as.dispatchEvent(new Event('statechange'));
  try { await withMediaSession((handlers) => fn({ handlers, change })); } finally { delete globalThis.navigator.audioSession; }
}
const types = (p) => p.traceLog.map((e) => e.type);

/* Virtual time (node:test mock timers, as in seek-dropped.test.mjs and system-actions.test.mjs) for the tests below whose
   assertions measure time: the fake element's seek delay, the drain the engine measures with performance.now, the
   audioSession wait and the trace timestamps all run on the same clock, so a busy machine (the full suite runs the files in
   parallel) cannot stretch them. Timers move only in step(): 1 ms per tick, with a turn of the event loop after each
   (promise callbacks and MessageChannel messages run there). The helpers mirror the real-time ones of this file
   (playingPlayer, pumpUntil, waitFor, sleepMs, settle) on that clock. */
function virtualClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  t.mock.method(performance, 'now', () => Date.now());
  /* Node runs setTimeout(fn, 0) after at least 1 ms, in a later turn (after the promise callbacks queued meanwhile); the
     mock runs a 0 ms timer added during tick() in that same tick, before them (a fake element's 'playing' then came
     ahead of the engine's own continuations). Delays below 1 ms are raised to 1 ms, as Node does. The mock puts the
     real functions back when the test ends. */
  const mockTimeout = globalThis.setTimeout, mockInterval = globalThis.setInterval;
  globalThis.setTimeout = (fn, ms, ...args) => mockTimeout(fn, Math.max(1, +ms || 0), ...args);
  globalThis.setInterval = (fn, ms, ...args) => mockInterval(fn, Math.max(1, +ms || 0), ...args);
  const turn = () => new Promise((r) => setImmediate(r));
  const step = async (ms = 1) => { for (let i = 0; i < ms; i++) { t.mock.timers.tick(1); await turn(); } };
  const vc = {
    step,
    sleep: (ms) => step(ms),
    settle: (n = 30) => step(n),
    /* Steps until the promise settles (a call that waits on the fakes' timers). */
    async run(promise, maxMs = 5000) {
      let done = false;
      const r = promise.then((v) => { done = true; return v; }, (e) => { done = true; throw e; });
      for (let i = 0; i < maxMs && !done; i++) await step(1);
      assert.ok(done, 'not settled within ' + maxMs + ' ms (virtual)');
      return r;
    },
    /* pumpUntil: rounds of fill() and settle(4); settle(4) is four setTimeout(0) turns, about 4 ms. */
    async pumpUntil(p, cond, rounds = 400) {
      for (let i = 0; i < rounds && !cond(); i++) { p.fill(); await step(4); }
      assert.ok(cond(), 'condition not reached after ' + rounds + ' rounds (virtual)');
    },
    /* waitFor: fill() every 10 ms until cond, at most ms. */
    async waitFor(p, cond, ms) {
      const t0 = Date.now();
      while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached in ' + ms + ' ms (virtual)'); p.fill(); await step(10); }
    },
    async playingPlayer(opts = {}) {
      const p = await vc.run(makePlayer(30, opts));
      await vc.pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
      const el = FakeAudio.last;
      p.play(); await vc.pumpUntil(p, () => !el.paused, 20);
      return { p, el };
    }
  };
  return vc;
}

test('audioSession signal: a statechange during a pause\'s drain (one system pause only): the session is taken, no keep-alive', (t) => withAudioSession(async ({ handlers, change }) => {
  const vc = virtualClock(t);
  const { p, el } = await vc.playingPlayer({ pauseKeepAliveSec: 600 });
  el._t = 4; el.seekDelayMs = 300;
  handlers.pause();                                          // a single system pause: taken for the user's
  await vc.sleep(50);
  change();
  assert.ok(p.drain.signals.includes('audio-session'));
  await vc.waitFor(p, () => !p.drain, 3000);
  await vc.settle(10);
  assert.deepEqual(p.traceLog.find((e) => e.type === 'session.lost')?.via, ['audio-session']);
  assert.ok(!types(p).includes('silence.start'), 'no keep-alive');
  assert.equal(p.resumeAt, 4);
  assert.equal(el.paused, true);
  const rec = p.traceLog.find((e) => e.type === 'asession.state');
  assert.equal(rec.stateType, 'undefined'); assert.equal(rec.stateText, 'undefined'); assert.equal(rec.want, false);
  handlers.pause();                                          // a later system pause is only logged
  assert.equal(p.want, false);
  assert.equal(p.traceLog.at(-1).type, 'ms.pause.ignored');
}));

test('audioSession signal: a statechange while the silence keep-alive runs (second system pause after the silence started): stopped at once, resume point kept', () => withAudioSession(async ({ handlers, change }) => {
  const { p, el } = await playingPlayer({ pauseKeepAliveSec: 600 });
  el._t = 4; el.seekDelayMs = 20;
  handlers.pause();
  await waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
  const at = p.resumeAt;                                     // p0 + the measured drain
  change();
  assert.ok(p.silence === null);
  assert.equal(el.paused, true, 'the silent element is paused (no sound that holds the route)');
  assert.deepEqual(p.traceLog.find((e) => e.type === 'session.lost')?.via, ['audio-session']);
  assert.equal(p.resumeAt, at);
  assert.equal(p.silenceInterrupted, 'session');
  handlers.pause();                                          // the late second system pause: only logged, not "resume"
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  assert.ok(Math.abs(p.state().currentTime - at) < 0.002);
}));

test('audioSession signal: only logged while playing, after an external pause, and after the keep-alive cap; a user pause without it keeps the keep-alive', () => withAudioSession(async ({ handlers, change }) => {
  const { p, el } = await playingPlayer({ pauseKeepAliveSec: 0.3 });
  change();                                                  // playing (e.g. the first play, a resume)
  assert.equal(p.want, true); assert.ok(!types(p).includes('session.lost'));
  el._t = 4; el.seekDelayMs = 20;
  handlers.pause();                                          // a user pause, no statechange: keep-alive as before
  await waitFor(p, () => p.silence && p.silence.playing && !el.paused, 3000);
  assert.ok(!types(p).includes('session.lost'));
  await waitFor(p, () => types(p).includes('silence.cap'), 3000);
  const n = p.traceLog.length;
  change();                                                  // after the cap
  assert.deepEqual(p.traceLog.slice(n).map((e) => e.type), ['asession.state']);
  await p.play();
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  el._t = 6;
  externalPause(el);                                         // already taken
  const m = p.traceLog.length;
  change();
  assert.deepEqual(p.traceLog.slice(m).map((e) => e.type), ['asession.state']);
  assert.equal(p.silenceInterrupted, 'external');
}));

/* audioSessionSignal: false — the scenario's records are those of main (17674a5), recorded with that engine. */
async function asessionScenario(t, opts) {
  let out;
  await withAudioSession(async ({ handlers, change }) => {
    const vc = virtualClock(t);
    const { p, el } = await vc.playingPlayer(Object.assign({ pauseKeepAliveSec: 600 }, opts));
    el._t = 4; el.seekDelayMs = 300;
    handlers.pause(); await vc.sleep(50); change();
    await vc.waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
    change();
    handlers.pause();                                        // during silence: resume, as before
    await vc.pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.silence, 150);
    /* The engine's decisions (element and buffer events are left out, as when this ran on real time). */
    out = { types: types(p).filter((t) => !/^(el\.|sb\.|status|enc\.|pcm\.|mms\.|endpad)/.test(t)).join(','), want: p.want, at: +p.state().currentTime.toFixed(3) };
    p.destroy();
  });
  return out;
}

test('audioSession signal off: the same records and outcome as main (statechange during the drain and during silence, then a system pause resumes)', async (t) => {
  const r = await asessionScenario(t, { audioSessionSignal: false });
  assert.equal(r.types, 'play,ms.action,pause,play.error,asession.state,drain,silence.start,seek.extend,silence.playing,asession.state,ms.action,play,silence.stop,seek,restart,resume');
  assert.equal(r.want, true);
  assert.ok(Math.abs(r.at - 4.3) < 0.02, 'p0 + the measured drain (300 ms seek delay, virtual time): ' + r.at);
});

/* ---- the order seen on the iPhone: the system pause first, its statechange 0-1 ms after (review of 13d4fdf) ---- */

async function inSilence(opts = {}) {
  const { p, el } = await playingPlayer(Object.assign({ pauseKeepAliveSec: 600 }, opts));
  el._t = 4; el.seekDelayMs = 20;
  p.pause();                                                   // the user's pause (page button)
  await waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
  return { p, el, at: p.resumeAt, from: p.traceLog.length };
}
async function vInSilence(vc, opts = {}) {
  const { p, el } = await vc.playingPlayer(Object.assign({ pauseKeepAliveSec: 600 }, opts));
  el._t = 4; el.seekDelayMs = 20;
  p.pause();                                                   // the user's pause (page button)
  await vc.waitFor(p, () => !p.drain && p.silence && p.silence.playing && !el.paused, 3000);
  return { p, el, at: p.resumeAt, from: p.traceLog.length };
}
const recordsFrom = (p, from, re) => p.traceLog.slice(from).filter((e) => re.test(e.type));

test('audioSession signal: silence plays, a system pause, then its statechange (same task): no resume, the session is taken', () => withAudioSession(async ({ handlers, change }) => {
  const { p, el, at, from } = await inSilence();
  handlers.pause();
  assert.equal(p.want, false, 'the pause waits');
  change();
  assert.ok(p.pauseHold === null, 'the wait ended with the statechange');
  assert.ok(p.traceLog.slice(from).some((e) => e.type === 'ms.pause.ignored' && e.after === 'session'), 'logged then, not when the wait would have ended');
  assert.equal(p.want, false);
  assert.ok(p.silence === null);
  assert.equal(el.paused, true);
  assert.deepEqual(p.traceLog.find((e) => e.type === 'session.lost')?.via, ['audio-session']);
  assert.equal(p.resumeAt, at);
  await sleepMs(60);                                           // past the wait
  assert.equal(p.want, false, 'not resumed later either');
  assert.equal(el.paused, true);
  assert.deepEqual(recordsFrom(p, from, /^(ms\.pause\.|play$|session\.lost)/).map((e) => e.type + (e.after ? ':' + e.after : '')), ['ms.pause.held', 'session.lost', 'ms.pause.ignored:session']);
}));

test('audioSession signal: the statechange 10 ms after the system pause (within the wait): no resume either', (t) => withAudioSession(async ({ handlers, change }) => {
  const vc = virtualClock(t);
  const { p, el } = await vInSilence(vc);
  handlers.pause();
  await vc.sleep(10);
  assert.equal(p.want, false);
  change();
  assert.ok(p.pauseHold === null, 'the wait ended with the statechange');
  await vc.sleep(60);
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
  assert.ok(p.traceLog.some((e) => e.type === 'session.lost'));
}));

test('audioSession signal: a system pause in silence with no statechange resumes when the wait ends, at the resume point', (t) => withAudioSession(async ({ handlers }) => {
  const vc = virtualClock(t);
  const { p, el, at, from } = await vInSilence(vc);
  handlers.pause();
  assert.equal(p.want, false, 'waits');
  await vc.waitFor(p, () => p.want, 1000);
  const held = p.traceLog.find((e) => e.type === 'ms.pause.held'), play = p.traceLog.slice(from).find((e) => e.type === 'play');
  assert.ok(play.t - held.t >= 25 && play.t - held.t < 200, 'after the wait: ' + (play.t - held.t) + ' ms');
  await vc.pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  assert.ok(Math.abs(p.state().currentTime - at) < 0.002);
  assert.ok(!p.traceLog.some((e) => e.type === 'session.lost'));
}));

test('audioSession signal: commands while a system pause waits: play now (once), pause stays, a second system pause voids both, a seek moves the resume', () => withAudioSession(async ({ handlers }) => {
  {
    const { p, from } = await inSilence();
    handlers.pause();
    handlers.play();                                           // lock-screen play: at once
    assert.equal(p.want, true);
    await sleepMs(60);
    assert.equal(recordsFrom(p, from, /^play$/).length, 1, 'no second play when the wait would have ended');
    p.destroy();
  }
  {
    const { p, el } = await inSilence();
    handlers.pause();
    p.pause();                                                 // page pause: stays paused, at once
    await sleepMs(60);
    assert.equal(p.want, false); assert.ok(p.silence && !el.paused, 'still kept alive');
    p.destroy();
  }
  {
    const { p, el, from } = await inSilence();
    handlers.pause(); handlers.pause();                        // two presses
    await sleepMs(60);
    assert.equal(p.want, false); assert.ok(p.silence && !el.paused);
    assert.equal(recordsFrom(p, from, /^(play|pause)$/).length, 0);
    p.destroy();
  }
  {
    const { p, el } = await inSilence();
    handlers.pause();
    p.seek(7);                                                 // moves the resume point; the wait goes on
    await waitFor(p, () => p.want, 1000);
    await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
    assert.ok(Math.abs(p.state().currentTime - 7) < 0.002);
  }
}));

test('audioSession signal: a system pause after the keep-alive cap still resumes in the same call (no wait)', () => withAudioSession(async ({ handlers }) => {
  const { p, el } = await playingPlayer({ pauseKeepAliveSec: 0.3 });
  el._t = 4; el.seekDelayMs = 20;
  p.pause();
  await waitFor(p, () => p.traceLog.some((e) => e.type === 'silence.cap'), 3000);
  handlers.pause();
  assert.equal(p.want, true);
  assert.ok(!p.traceLog.some((e) => e.type === 'ms.pause.held'));
}));

/* audioSessionWaitMs 0 or audioSessionSignal off: a system pause in silence resumes in the same call, as on main; the
   records of the scenario are those of main (17674a5), recorded with that engine. */
async function pauseInSilenceScenario(opts) {
  let out;
  await withAudioSession(async ({ handlers }) => {
    const { p, el, from } = await inSilence(opts);
    handlers.pause();
    const sync = p.want;
    await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending && !p.silence, 150);
    out = { sync, types: recordsFrom(p, from, /./).map((e) => e.type).filter((t) => !/^(el\.|sb\.|status|enc\.|pcm\.|mms\.|endpad)/.test(t)).join(',') };
    p.destroy();
  });
  return out;
}

test('audioSession signal: wait 0 or the signal off: a system pause in silence resumes in the same call, the same records as main', async () => {
  for (const o of [{ audioSessionWaitMs: 0 }, { audioSessionSignal: false }]) {
    assert.deepEqual(await pauseInSilenceScenario(o), { sync: true, types: 'ms.action,play,silence.stop,seek,restart,resume' }, JSON.stringify(o));
  }
});

test('audioSession signal: the wait ends by the clock even when the engine timers are throttled (hidden page: ~2 s)', (t) => withAudioSession(async ({ handlers }) => {
  const vc = virtualClock(t);
  const { p, from } = await vInSilence(vc);
  const after = p.timers.after;
  p.timers.after = (ms, fn) => after.call(p.timers, ms + 2000, fn);   // a hidden page's timer: about 2 s late
  handlers.pause();
  await vc.waitFor(p, () => p.want, 1000);
  const held = p.traceLog.find((e) => e.type === 'ms.pause.held'), play = p.traceLog.slice(from).find((e) => e.type === 'play');
  assert.ok(play.t - held.t >= 29 && play.t - held.t < 150, 'about 30 ms, not the late timer: ' + (play.t - held.t) + ' ms');
  p.timers.after = after;
}));

/* ---------------- the encoder fails (WebCodecs error callback, or encode() throwing) ---------------- */

async function playingPcm(opts = {}) {
  const fake = makeFakePcm({ 1: SR * 600 });
  const p = await makePcmList(fake, [1], Object.assign({ stallSec: 0.05, stuckSec: 0.1 }, opts));
  const el = p.element;
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play(); await settle(2);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  return { p, el, fake };
}
/* WebCodecs: the error callback runs and the encoder is closed (encode() would throw). */
function breakEncoder(enc) { enc.state = 'closed'; enc.closed = true; enc.error(new DOMException('encoder broke (test)', 'EncodingError')); }
/* Plays the clock on through what is buffered (the fake clock does not move by itself). */
async function playOut(p, el, until) {
  for (let i = 0; i < 400 && !until(); i++) { el._t = Math.min(el.currentTime + 0.5, p.appendedEnd / SR); p.fill(); p.tick(); await settle(3); }
}

test('encoder error while playing: what is buffered plays, then playback stops in error (encoder_error); play() then stays in error', async () => {
  const { p, el } = await playingPcm();
  const errors = [], statuses = [];
  p.addEventListener('error', (e) => errors.push(e.detail.op + ':' + e.detail.code));
  p.addEventListener('statuschange', (e) => statuses.push(e.detail.status));
  breakEncoder(p.run.enc);
  assert.deepEqual(errors, ['encoder:encoder_error']);
  assert.equal(p.want, true, 'the buffered audio still plays');
  const buffered = p.appendedEnd / SR;
  await playOut(p, el, () => p.state().status === 'error');
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'encoder_error');
  assert.equal(el.paused, true);
  assert.ok(Math.abs(el.currentTime - buffered) < 0.5, 'stopped where the buffered audio ended: ' + el.currentTime + ' / ' + buffered);
  assert.ok(!statuses.includes('buffering'), 'never "buffering" for audio that cannot come: ' + statuses.join(','));
  assert.ok(p.traceLog.some((e) => e.type === 'src.stop' && e.code === 'encoder_error'));
  await p.play();
  assert.equal(p.state().status, 'error');
  assert.ok(p.traceLog.some((e) => e.type === 'play.ignored'));
});

test('encoder closed without a callback (encode() throws): the same fatal error, fill() does not throw', async () => {
  const { p, el } = await playingPcm();
  p.run.enc.closed = true;                                   // fake: encode() throws 'encode after close'
  let thrown = 0;
  for (let i = 0; i < 400 && p.state().status !== 'error'; i++) {
    el._t = Math.min(el.currentTime + 0.5, p.appendedEnd / SR);
    try { p.fill(); p.tick(); } catch (e) { thrown++; }
    await settle(3);
  }
  assert.equal(thrown, 0);
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'encoder_error');
});

test('encoder error during a seek transaction (waiting for the new audio): ends in error instead of waiting for good', async () => {
  const { p, el } = await playingPcm();
  p.seek(300);
  assert.ok(p.resumePending || el.seeking);
  breakEncoder(p.run.enc);
  await playOut(p, el, () => p.state().status === 'error');
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'encoder_error');
  assert.equal(p.resumePending, false);
});

test('after an encoder error a new load of the track (setPlaylist) plays with a new encoder', async () => {
  const { p, el } = await playingPcm();
  const broken = p.run.enc;
  breakEncoder(broken);
  await playOut(p, el, () => p.state().status === 'error');
  assert.equal(p.state().status, 'error');
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }], { startAt: 5 });
  assert.notEqual(p.run.enc, broken);
  assert.equal(p.state().error, null);
  await pcmWait(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  p.play();
  await pcmWait(p, () => { p.tick(); return !el.paused && !el.seeking && !p.resumePending && p.state().status === 'playing'; });
  assert.ok(Math.abs(p.state().currentTime - 5) < 0.01);
});

/* ---- review of e650864: the failure belongs to the failed run; silence; late callbacks; track index; PEQ switch ---- */

async function pauseResumes(p, el) {
  p.pause();
  await pcmWait(p, () => !p.drain && (p.silence ? p.silence.playing : true));
  assert.notEqual(p.state().status, 'error');
  await p.play();
  await pcmWait(p, () => { p.tick(); return !el.paused && !el.seeking && !p.resumePending && p.state().status === 'playing'; });
  assert.ok(!p.traceLog.some((e) => e.type === 'play.ignored'));
}

test('encoder error, then a seek before the buffer ran out: the new run has a new encoder, the record goes; pause and play work', async () => {
  const { p, el } = await playingPcm();
  breakEncoder(p.run.enc);
  assert.equal(p.state().error, 'encoder_error');
  p.seek(3);
  assert.ok(p.traceLog.some((e) => e.type === 'encoder.replaced'));
  assert.equal(p.state().error, null);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  await pauseResumes(p, el);
});

test('encoder error, then the automatic repair of a gap in the buffer (waiting -> seek): the record goes; pause and play work', async () => {
  const { p, el } = await playingPcm();
  breakEncoder(p.run.enc);
  const f = Math.floor(5 * SR / FRAME) * FRAME;
  sbOf().frames.delete(f); sbOf().changed();                  // e.g. evicted by MMS
  el._t = f / SR + 0.001;                                     // runs out of data there: 'waiting'
  await settle(3);
  assert.ok(p.traceLog.some((e) => e.type === 'gap'));
  assert.ok(p.traceLog.some((e) => e.type === 'encoder.replaced'));
  assert.equal(p.state().error, null);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  await pauseResumes(p, el);
});

test('encoder error while paused into silence (keep-alive without limit): silence ends, the element pauses, error; the resume point stays', async () => {
  const { p, el } = await playingPcm({ pauseKeepAliveSec: Infinity });
  el._t = 4;
  p.pause();
  await pcmWait(p, () => !p.drain && p.silence && p.silence.playing && !el.paused);
  const at = p.resumeAt;
  breakEncoder(p.run.enc);
  assert.ok(p.silence === null);
  assert.equal(el.paused, true);
  assert.equal(p.state().status, 'error');
  assert.equal(p.state().error, 'encoder_error');
  assert.equal(p.resumeAt, at);
  await sleepMs(50);
  assert.equal(el.paused, true, 'stays paused');
});

test('late callbacks of a replaced encoder (error, output) do not touch the current playback', async () => {
  const { p, el } = await playingPcm();
  const old = p.run.enc;
  p.seek(20);
  await pcmWait(p, () => !el.paused && !el.seeking && !p.resumePending);
  const errors = [];
  p.addEventListener('error', (e) => errors.push(e.detail.code));
  old.error(new DOMException('late (test)', 'EncodingError'));
  old.output({ byteLength: 8, copyTo: (dst) => dst.set(new Uint8Array(8)) });
  assert.deepEqual(errors, []);
  assert.equal(p.state().error, null);
  assert.equal(p.state().status, 'playing');
});

test('encoder error after a gapless switch: the error and the record name the current track', async () => {
  const p = await makeList(['/t0', '/t1']);
  const el = p.element;
  const errors = [];
  p.addEventListener('error', (e) => errors.push(e.detail.index));
  p.play(); el._t = 2.5; p.tick();
  await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR);
  el._t = 6.1; p.tick();
  assert.equal(p.index, 1);
  breakEncoder(p.run.enc);
  assert.deepEqual(errors, [1]);
  assert.equal(p.failure.index, 1);
});

test('encoder error while a PEQ switch waits for its new audio: the switch is dropped (no stale peqeffective later)', async () => {
  const { p, el } = await playingPcm();
  el.seekDelayMs = 30;
  p.setProfile({ preampDb: -3, filters: [] });
  await pcmWait(p, () => p.pendingSwitch && !p.drain);
  breakEncoder(p.run.enc);
  assert.ok(p.pendingSwitch === null);
});

test('a system pause waiting in silence (audioSession signal) when the silence encoder fails: the wait ends, nothing resumes, error', () => withAudioSession(async ({ handlers }) => {
  const { p, el, from } = await inSilence();
  handlers.pause();
  assert.ok(p.pauseHold, 'waiting');
  breakEncoder(p.run.enc);
  assert.ok(p.pauseHold === null);
  await sleepMs(60);
  assert.equal(p.want, false);
  assert.equal(el.paused, true);
  assert.equal(p.state().status, 'error');
  assert.deepEqual(recordsFrom(p, from, /^(play|play\.ignored|ms\.pause\.ignored)$/).map((e) => e.type + (e.after ? ':' + e.after : '')), ['ms.pause.ignored:encoder']);
}));

/* ---- review of the wait (sol2): the keep-alive cap inside the wait; the port in two error branches ---- */

/* In silence, a system pause waits; the keep-alive cap is reached inside the wait (cap shortened to now). */
async function capInsideWait(handlers) {
  const r = await inSilence();
  handlers.pause();
  assert.ok(r.p.pauseHold, 'waiting');
  r.p.setPauseKeepAliveSec(0.001);                             // the cap is due at once
  await settle(2);
  assert.ok(r.p.traceLog.some((e) => e.type === 'silence.cap.deferred'));
  assert.ok(r.p.silence && !r.el.paused, 'everything as before while it waits');
  return r;
}
const capRecs = (p, from) => recordsFrom(p, from, /^(silence\.cap|silence\.cap\.deferred|play|session\.lost|ms\.pause\.ignored)$/).map((e) => e.type + (e.after ? ':' + e.after : ''));

test('wait and cap: the statechange in the wait after a deferred cap: no resume, no cap, no keepaliveend', () => withAudioSession(async ({ handlers, change }) => {
  const { p, el, from } = await capInsideWait(handlers);
  let ends = 0; p.addEventListener('keepaliveend', () => ends++);
  change();
  await sleepMs(60);
  assert.equal(p.want, false); assert.equal(el.paused, true);
  assert.equal(ends, 0);
  assert.deepEqual(capRecs(p, from), ['silence.cap.deferred', 'session.lost', 'ms.pause.ignored:session']);
}));

test('wait and cap: no statechange: the wait resumes as before, the deferred cap is dropped (no keepaliveend)', () => withAudioSession(async ({ handlers }) => {
  const { p, el, from } = await capInsideWait(handlers);
  let ends = 0; p.addEventListener('keepaliveend', () => ends++);
  await waitFor(p, () => p.want, 1000);
  await pumpUntil(p, () => !el.paused && !el.seeking && !p.resumePending, 150);
  assert.equal(ends, 0);
  assert.deepEqual(capRecs(p, from), ['silence.cap.deferred', 'play']);
}));

test('wait and cap: a page pause or a second system pause ends the wait with the silence going on: the cap applies then', () => withAudioSession(async ({ handlers }) => {
  for (const via of ['page pause', 'second system pause']) {
    const { p, el, from } = await capInsideWait(handlers);
    let ends = 0; p.addEventListener('keepaliveend', () => ends++);
    if (via === 'page pause') p.pause(); else handlers.pause();
    assert.ok(p.pauseHold === null, via);
    assert.ok(p.silence === null, 'the cap ended the silence');
    assert.equal(el.paused, true);
    assert.equal(ends, 1);
    assert.equal(p.state().keepAliveEnded, true);
    await sleepMs(60);
    assert.equal(p.want, false);
    assert.deepEqual(capRecs(p, from), ['silence.cap.deferred', 'ms.pause.ignored:pause', 'silence.cap']);
    p.destroy();
  }
}));

test('wait: the first postMessage throws: the port is closed and the engine timer still ends the wait', () => withAudioSession(async ({ handlers }) => {
  const { p } = await inSilence();
  const MC = globalThis.MessageChannel, closed = [];
  globalThis.MessageChannel = class {
    constructor() {
      const port = (k) => ({ onmessage: null, close: () => closed.push(k), postMessage: () => { if (k === 2) throw new Error('postMessage (test)'); } });
      this.port1 = port(1); this.port2 = port(2);
    }
  };
  try {
    handlers.pause();
    assert.deepEqual(closed.sort(), [1, 2]);
  } finally { globalThis.MessageChannel = MC; }
  await waitFor(p, () => p.want, 1000);
}));

test('wait: destroy() from the ms.pause.held trace listener: no port or timer is made after it', () => withAudioSession(async ({ handlers }) => {
  const { p } = await inSilence();
  const MC = globalThis.MessageChannel;
  let made = 0;
  globalThis.MessageChannel = class extends MC { constructor() { super(); made++; } };
  try {
    p.addEventListener('trace', ({ detail }) => { if (detail.type === 'ms.pause.held') p.destroy(); });
    handlers.pause();
    assert.equal(made, 0);
    assert.ok(p.pauseHold === null);
  } finally { globalThis.MessageChannel = MC; }
}));

/* ---- recheck of the fix rounds: a load aborted while reading an error body; source and encoder failures together;
   the record cleared only once the new encoder exists ---- */

test('a load aborted by its signal while the body of an error answer (422) is read: AbortError, no error event, not in error', async () => {
  const fetch = async (url, init) => {
    const body = new ReadableStream({ start(c) { init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true }); } });
    return new Response(body, { status: 422 });
  };
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch }, PCM_FAST) });
  live.add(p);
  const errors = [];
  p.addEventListener('error', (e) => errors.push(e.detail.op + ':' + e.detail.code));
  const ctl = new AbortController();
  const load = p.setPlaylist([{ pcm: '/api/v1/files/1/pcm', title: 'F1' }], { signal: ctl.signal });
  await sleepMs(30);
  ctl.abort();
  await assert.rejects(load, (e) => e.name === 'AbortError');
  assert.deepEqual(errors, []);
  assert.notEqual(p.state().status, 'error');
  assert.equal(p.state().error, null);
});

/* Playing; the source fails for good at 300 s (a seek there: 422). */
async function sourceFailedAt300() {
  const r = await playingPcm();
  r.fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  r.p.seek(300);
  await pcmWait(r.p, () => r.p.failure && r.p.failure.code === 'pcm_unsupported', 3000);
  return r;
}
/* Waits until the player settles; never accepts 'buffering' without an error code as the end. */
async function settled(p, el) {
  for (let i = 0; i < 300 && p.state().status !== 'error'; i++) { el._t = Math.min(el.currentTime + 0.5, Math.max(el.currentTime, p.appendedEnd / SR)); p.fill(); p.tick(); await settle(3); }
  return { status: p.state().status, error: p.state().error };
}

test('source failure first, then the encoder fails: the source record stays; a seek with a new encoder still ends in error, not buffering', async () => {
  const { p, el } = await sourceFailedAt300();
  const errors = [];
  p.addEventListener('error', (e) => errors.push(e.detail.op + ':' + e.detail.code));
  breakEncoder(p.run.enc);
  assert.equal(p.state().error, 'pcm_unsupported', 'not overwritten');
  assert.deepEqual(errors, ['encoder:encoder_error'], 'the encoder failure is still reported');
  p.seek(300);                                              // a new run, a new encoder; the source is still failed
  assert.ok(!p.traceLog.some((e) => e.type === 'encoder.replaced'));
  assert.equal(p.state().error, 'pcm_unsupported');
  assert.deepEqual(await settled(p, el), { status: 'error', error: 'pcm_unsupported' });
});

test('encoder failure first, then the source fails: the source record replaces it; still error at the end', async () => {
  const { p, el, fake } = await playingPcm();
  breakEncoder(p.run.enc);
  assert.equal(p.state().error, 'encoder_error');
  fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  p.seek(300);                                              // new run (record cleared), then the source fails there
  await pcmWait(p, () => p.failure && p.failure.code === 'pcm_unsupported', 3000);
  assert.deepEqual(await settled(p, el), { status: 'error', error: 'pcm_unsupported' });
});

test('a new run whose encoder cannot be built (AudioEncoder throws): the encoder record stays, still error', async () => {
  const { p, el } = await playingPcm();
  breakEncoder(p.run.enc);
  await playOut(p, el, () => p.state().status === 'error');
  assert.equal(p.state().status, 'error');
  const AE = globalThis.AudioEncoder;
  globalThis.AudioEncoder = class { constructor() { throw new DOMException('no encoder (test)', 'NotSupportedError'); } };
  try { assert.throws(() => p.seek(5)); } finally { globalThis.AudioEncoder = AE; }
  await settle(2);
  assert.equal(p.state().error, 'encoder_error');
  assert.equal(p.state().status, 'error');
  assert.ok(!p.traceLog.some((e) => e.type === 'encoder.replaced'));
});

/* ---------------- Media Session: switching the skip pair while running (setMediaSessionSkip) ---------------- */

const SKIP_PAIRS = { seek: ['seekbackward', 'seekforward'], track: ['previoustrack', 'nexttrack'] };
/** A Media Session fake that counts every handler registration and every metadata / playbackState write. */
function skipSession() {
  const handlers = {}, n = { set: 0, meta: 0, state: 0 };
  let meta = null, st = 'none';
  const ms = {
    setActionHandler: (k, fn) => { n.set++; handlers[k] = fn; }, setPositionState() {},
    get metadata() { return meta; }, set metadata(v) { n.meta++; meta = v; },
    get playbackState() { return st; }, set playbackState(v) { n.state++; st = v; }
  };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  return { handlers, n, ms };
}
const endSkipSession = () => { delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; };
function assertSkipPair(handlers, mode) {
  const other = mode === 'track' ? 'seek' : 'track';
  for (const k of ['play', 'pause', 'seekto', ...SKIP_PAIRS[mode]]) assert.equal(typeof handlers[k], 'function', mode + ': ' + k);
  for (const k of SKIP_PAIRS[other]) assert.equal(handlers[k], null, mode + ': ' + k + ' cleared');
  assert.deepEqual(Object.keys(handlers).sort(), ['nexttrack', 'pause', 'play', 'previoustrack', 'seekbackward', 'seekforward', 'seekto']);
}
/** Count el.play / el.pause calls and currentTime writes on this element. */
function watchElement(el) {
  const c = { play: 0, pause: 0, time: 0 }, play = el.play, pause = el.pause;
  const d = Object.getOwnPropertyDescriptor(FakeAudio.prototype, 'currentTime');
  el.play = function (...a) { c.play++; return play.apply(this, a); };
  el.pause = function (...a) { c.pause++; return pause.apply(this, a); };
  Object.defineProperty(el, 'currentTime', { get() { return d.get.call(this); }, set(v) { c.time++; d.set.call(this, v); }, configurable: true });
  return c;
}
/** Switch the pair and check, in the same call, that nothing about playback moved. */
function switchSkip(p, s, mode, c) {
  const before = { ...c, meta: s.n.meta, state: s.n.state, playbackState: s.ms.playbackState, silence: p.silence, keepCtx: p.keepCtx,
    want: p.want, reloading: p.reloading, t: p.state().currentTime, paused: p.state().paused };
  const traces = p.traceLog.length;
  p.setMediaSessionSkip(mode);
  assert.equal(p.mediaSessionSkip, mode);
  assert.deepEqual({ ...c, meta: s.n.meta, state: s.n.state, playbackState: s.ms.playbackState, silence: p.silence, keepCtx: p.keepCtx,
    want: p.want, reloading: p.reloading, t: p.state().currentTime, paused: p.state().paused }, before, 'nothing about playback changed');
  const added = p.traceLog.slice(traces).map((e) => e.type);
  assert.deepEqual(added, ['ms.skip']);
  assert.equal(p.traceLog[p.traceLog.length - 1].mode, mode);
}

test('setMediaSessionSkip without an element only stores the mode; the element registers by it', async () => {
  const s = skipSession();
  try {
    installDecoder();
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    assert.equal(p.mediaSessionSkip, 'seek');
    p.setMediaSessionSkip('track');
    assert.equal(p.mediaSessionSkip, 'track');
    assert.equal(s.n.set, 0, 'nothing registered before there is an element');
    assert.equal(p.traceLog.filter((e) => e.type === 'ms.skip').at(-1).mode, 'track');
    await p.setPlaylist(['/t0', '/t1'].map((url, i) => ({ url, title: 'Track ' + i })));
    assertSkipPair(s.handlers, 'track');
    p.destroy();
  } finally { endSkipSession(); }
});

test('setMediaSessionSkip while playing swaps the pair in place without touching playback', async () => {
  const s = skipSession();
  try {
    const { p, el } = await playingPlayer();
    assertSkipPair(s.handlers, 'seek');
    const c = watchElement(el);
    switchSkip(p, s, 'track', c);
    assertSkipPair(s.handlers, 'track');
    assert.equal(el.paused, false); assert.equal(p.state().paused, false);
    switchSkip(p, s, 'seek', c);
    assertSkipPair(s.handlers, 'seek');
    p.destroy();
  } finally { endSkipSession(); }
});

test('setMediaSessionSkip during the pause keep-alive leaves the silence running', async () => {
  const s = skipSession();
  try {
    const { p, el } = await playingPlayer();
    p.pause();
    await waitForPlayingSilence(p, el);
    const c = watchElement(el);
    switchSkip(p, s, 'track', c);
    assertSkipPair(s.handlers, 'track');
    assert.ok(p.silence && p.silence.playing && !el.paused, 'still playing silence');
    assert.equal(s.ms.playbackState, 'paused');
    p.destroy();
  } finally { endSkipSession(); }
});

test('setMediaSessionSkip while a new playlist is being set (reloading) swaps the pair; the new list keeps it', async () => {
  const s = skipSession();
  try {
    const p = await makeList(['/t0', '/t1']);
    const el = FakeAudio.last;
    p.play(); await pumpUntil(p, () => !el.paused, 40);
    const load = p.setPlaylist(['/t1', '/t0'].map((url, i) => ({ url, title: 'New ' + i })));
    assert.ok(p.reloading, 'in the reload window');
    const c = watchElement(el);
    switchSkip(p, s, 'track', c);
    assertSkipPair(s.handlers, 'track');
    await load;
    assertSkipPair(s.handlers, 'track');
    p.destroy();
  } finally { endSkipSession(); }
});

test('setMediaSessionSkip: the new pair reaches the engine (track: next track; seek: +10 s)', async () => {
  const s = skipSession();
  try {
    const p = await makeList(['/t0', '/t1']);
    p.setMediaSessionSkip('track');
    s.handlers.nexttrack();
    await pumpUntil(p, () => p.state().index === 1, 60);
    s.handlers.previoustrack();
    await pumpUntil(p, () => p.state().index === 0, 60);
    p.destroy();
    const q = await makePlayer(30, { mediaSessionSkip: 'track' });
    assertSkipPair(s.handlers, 'track');
    q.setMediaSessionSkip('seek');
    assertSkipPair(s.handlers, 'seek');
    s.handlers.seekforward();
    assert.ok(Math.abs(q.state().currentTime - 10) < 1e-9, 'seekforward: +10 s');
    s.handlers.seekbackward({ seekOffset: 4 });
    assert.ok(Math.abs(q.state().currentTime - 6) < 1e-9, 'seekbackward with an offset');
    q.destroy();
  } finally { endSkipSession(); }
});

test('setMediaSessionSkip: invalid values throw and change nothing; the same value and calls after destroy do nothing', async () => {
  const s = skipSession();
  try {
    const p = await makeList(['/t0']);
    const sets = s.n.set, traces = p.traceLog.length;
    for (const bad of ['next', 'SEEK', undefined, null, 1, {}]) assert.throws(() => p.setMediaSessionSkip(bad), TypeError);
    p.setMediaSessionSkip('seek');                             // already 'seek'
    assert.equal(p.mediaSessionSkip, 'seek');
    assert.equal(s.n.set, sets, 'no registration');
    assert.equal(p.traceLog.length, traces, 'no trace');
    assertSkipPair(s.handlers, 'seek');
    p.destroy();
    assert.equal(s.handlers.play, null);
    const afterDestroy = s.n.set;
    p.setMediaSessionSkip('track');
    assert.equal(s.n.set, afterDestroy, 'nothing registered after destroy');
    assert.equal(s.handlers.nexttrack, null); assert.equal(s.handlers.play, null);
  } finally { endSkipSession(); }
});
