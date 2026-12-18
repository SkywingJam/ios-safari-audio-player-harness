// Playback rate (speed): what the engine does when the element plays at a rate other than 1.
// Where a wall-clock duration becomes a media position, the engine converts by the rate (playback-rate notes of the original project
// lists every place and its rule). These tests set the rate through setPlaybackRate (on the element directly when the
// engine has no such method), let the fake clock move by the rate where the element plays, and record what comes out.
//   - "rate 1" tests pin down that rate 1 gives the numbers from before the rate existed.
//   - "rate-aware" tests state the converted behaviour (they were todo before the conversions); readings go to
//     t.diagnostic(). The expected values assume that audio already handed to the output plays at the rate the element
//     had when it was rendered (an inference, not measured on a device; see the document).
//   - "rate change" tests: a change while playing, during a drain, a seek transaction, a pending track change or the
//     keep-alive silence does not move the heard position or the resume point.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeMediaSource, FakeAudio } from './fakes.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { MemorySource } = await import('../src/sources.js');

const RATES = [1.25, 1.5, 2, 0.75];
const live = new Set();
test.afterEach(() => {
  for (const p of live) p.destroy();
  live.clear();
  delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata;
});

/** The element's rate: through the engine when it has setPlaybackRate, else on the element directly. */
function setRate(p, el, r) {
  if (typeof p.setPlaybackRate === 'function') p.setPlaybackRate(r);
  else el.playbackRate = r;
}

async function makePlayer(seconds, opts = {}) {
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR }, opts));
  live.add(p);
  const n = SR * seconds, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = i / SCALE;
  p.tracks = [{ url: 'test', title: 'T' }]; p.index = 0;
  p.cur = { index: 0, src: new MemorySource([L, L], n), frames: n, baseF: 0 };
  await p.attach(0);
  return p;
}
async function pumpUntil(p, cond, rounds = 400) {
  for (let i = 0; i < rounds && !cond(); i++) { p.fill(); await settle(4); }
  assert.ok(cond(), 'condition not reached after ' + rounds + ' rounds');
}
async function waitFor(p, cond, ms) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached in ' + ms + ' ms'); p.fill(); await new Promise((r) => setTimeout(r, 10)); }
}
async function playingAt(rate, opts = {}) {
  const p = await makePlayer(30, opts);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  const el = FakeAudio.last;
  setRate(p, el, rate);
  p.play(); await pumpUntil(p, () => !el.paused, 20);
  return { p, el };
}

/* ---------------- pause anchor: measured drain added in wall seconds ---------------- */

/** Pause at p0 = 4 s while playing at `rate`; the measuring seek completes `drainMs` (wall) later (M3 tail). Returns the
    resume point (direction A: resumeAt) and the measured drain (ms, from the trace). */
async function pauseWithDrain(rate, drainMs = 150, opts = {}) {
  const { p, el } = await playingAt(rate, opts);
  el._t = 4.0;
  el.seekDelays = [drainMs];
  p.pause();
  await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
  const d = p.traceLog.find((e) => e.type === 'drain');
  return { p, el, at: p.resumeAt, measured: d.ms / 1000 };
}

test('rate 1: the pause anchor adds the measured drain (wall seconds), as before the rate existed; the drain record has no rate field', async () => {
  const { p, at, measured } = await pauseWithDrain(1);
  assert.ok(Math.abs(at - (4 + measured)) < 0.002, `anchor ${at} is p0 + drain ${measured}`);
  assert.ok(!('rate' in p.traceLog.find((e) => e.type === 'drain')));
});

test('rate-aware: the pause anchor is p0 + rate × drain', async (t) => {
  for (const r of RATES) {
    const { p, at, measured } = await pauseWithDrain(r);
    const wallOnly = 4 + measured;               // what the engine gave before the conversion
    t.diagnostic(`rate ${r}: drain ${Math.round(measured * 1000)} ms, anchor ${at.toFixed(3)} s (rate-blind would be ${wallOnly.toFixed(3)} s, ${Math.round((wallOnly - at) * 1000)} ms off)`);
    assert.ok(Math.abs(at - (4 + r * measured)) < 0.005, `rate ${r}: anchor ${at}, want ${4 + r * measured}`);
    assert.equal(p.traceLog.find((e) => e.type === 'drain').rate, r, 'the drain record carries its rate');
    p.destroy(); live.delete(p);
  }
});

/* ---------------- heard position while the drain is measured ---------------- */

async function heardDuringDrain(rate) {
  const { p, el } = await playingAt(rate);
  el._t = 4.0;
  el.seekDelays = [650];
  const t0 = performance.now();
  p.pause();
  await new Promise((res) => setTimeout(res, 300));
  const heard = p.state().currentTime, elapsed = (performance.now() - t0) / 1000;
  return { p, heard, elapsed };
}

test('rate 1: state().currentTime during the drain advances one second per wall second, as before the rate existed', async () => {
  const { p, heard, elapsed } = await heardDuringDrain(1);
  assert.ok(Math.abs(heard - (4 + elapsed)) < 0.02, `heard ${heard}`);
});

test('rate-aware: state().currentTime during the drain advances by the rate', async (t) => {
  for (const r of RATES) {
    const { p, heard, elapsed } = await heardDuringDrain(r);
    t.diagnostic(`rate ${r}: ${Math.round(elapsed * 1000)} ms into the drain, heard ${heard.toFixed(3)} s (rate-blind would be ${(4 + elapsed).toFixed(3)} s)`);
    assert.ok(Math.abs(heard - (4 + r * elapsed)) < 0.02, `rate ${r}: heard ${heard}, want ${4 + r * elapsed}`);
    p.destroy(); live.delete(p);
  }
});

/* ---------------- PEQ switch while playing: same drain arithmetic ---------------- */

test('a PEQ switch while playing re-renders at p0 + rate × drain (rate 1: p0 + drain, as before)', async (t) => {
  for (const r of [1, ...RATES]) {
    const { p, el } = await playingAt(r);
    el._t = 3.0;
    el.seekDelays = [150];
    p.setProfile({ preampDb: -6, filters: [] });
    await waitFor(p, () => !p.drain && p.traceLog.some((e) => e.type === 'restart' && e.why === 'peq.drain'), 3000);
    const rs = p.traceLog.find((e) => e.type === 'restart' && e.why === 'peq.drain'), d = p.traceLog.find((e) => e.type === 'drain');
    const measured = d.ms / 1000, rateAware = 3 + r * measured;
    t.diagnostic(`rate ${r}: drain ${d.ms} ms, re-render at ${rs.at} s, rate-aware ${rateAware.toFixed(3)} s (rate-blind would be ${(3 + measured).toFixed(3)} s)`);
    assert.ok(Math.abs(rs.at - rateAware) < 0.002 * Math.max(1, r), `rate ${r}: ${rs.at}`);
    p.destroy(); live.delete(p);
  }
});

/* ---------------- a rate change does not move the heard position or a resume point ---------------- */

/** Run fn with performance.now standing still, so two readings around a call see the same instant. */
function frozenNow(fn) {
  const real = performance.now, at = real.call(performance);
  performance.now = () => at;
  try { return fn(); } finally { performance.now = real; }
}
const anchorRec = (p) => [...p.traceLog].reverse().find((e) => e.type === 'restart' && /\.drain$/.test(e.why));

test('rate change during the drain: the heard position does not move at the change, the anchor uses the rate the drain started with', async (t) => {
  for (const [r0, r1] of [[2, 1], [1, 2], [0.75, 1.5]]) {
    const { p, el } = await playingAt(r0);
    el._t = 4.0;
    el.seekDelays = [300];
    p.pause();
    await new Promise((res) => setTimeout(res, 120));
    const [before, after] = frozenNow(() => { const b = p.state().currentTime; p.setPlaybackRate(r1); return [b, p.state().currentTime]; });
    const name = `${r0} -> ${r1}`;
    assert.ok(p.drain, name + ': still in the drain (test setup)');
    assert.equal(after, before, name + ': heard position at the change');
    assert.equal(el.playbackRate, r1, name);
    const rec = p.traceLog.filter((e) => e.type === 'rate').pop();
    assert.deepEqual({ rate: rec.rate, drain: rec.drain, playing: rec.playing }, { rate: r1, drain: true, playing: false }, name);
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain'), measured = d.ms / 1000;
    t.diagnostic(`${name}: drain ${d.ms} ms, heard ${before.toFixed(3)} s at the change, resume point ${p.resumeAt.toFixed(3)} s (at the new rate it would be ${(4 + r1 * measured).toFixed(3)} s)`);
    assert.ok(Math.abs(p.resumeAt - (4 + r0 * measured)) < 0.0025, `${name}: resume point ${p.resumeAt}, want ${4 + r0 * measured}`);
    if (r0 === 1) assert.ok(!('rate' in d), name + ': a drain started at 1 is recorded as before');
    else assert.equal(d.rate, r0, name);
    p.destroy(); live.delete(p);
  }
});

test('rate change while playing, in a seek transaction, in the keep-alive silence: the heard position and the resume point stay', async () => {
  /* Playing: the position is the element clock, which a rate change does not move. */
  {
    const { p, el } = await playingAt(1);
    el._t = 5.5;
    const [b, a] = frozenNow(() => { const x = p.state().currentTime; p.setPlaybackRate(2); return [x, p.state().currentTime]; });
    assert.equal(a, b, 'playing');
    p.destroy(); live.delete(p);
  }
  /* A seek transaction (element paused, resume pending): the target. */
  {
    const { p, el } = await playingAt(1.5);
    el.seekDelays = [80];
    p.seek(8);
    assert.ok(p.resumePending && el.paused, 'in the seek transaction (test setup)');
    const [b, a] = frozenNow(() => { const x = p.state().currentTime; p.setPlaybackRate(0.75); return [x, p.state().currentTime]; });
    assert.equal(b, 8); assert.equal(a, 8, 'seek transaction');
    await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 80);
    assert.ok(Math.abs(el.currentTime - 8) < 0.002, 'resumed at the target: ' + el.currentTime);
    assert.equal(el.playbackRate, 0.75);
    p.destroy(); live.delete(p);
  }
  /* Paused into the keep-alive silence: the resume point. */
  {
    const { p, el } = await playingAt(2);
    el._t = 6;
    el.seekDelays = [60];
    p.pause();
    await waitFor(p, () => p.silence && p.silence.playing, 3000);
    const at = p.resumeAt;
    const [b, a] = frozenNow(() => { const x = p.state().currentTime; p.setPlaybackRate(1); return [x, p.state().currentTime]; });
    assert.equal(b, at); assert.equal(a, at, 'silence'); assert.equal(p.resumeAt, at);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking && !p.silence, 120);
    assert.ok(Math.abs(p.state().currentTime - at) < 0.002, `resumed at ${p.state().currentTime}, resume point ${at}`);
    assert.equal(el.playbackRate, 1);
    p.destroy(); live.delete(p);
  }
});

test('rate change while a track change is pending: the heard position stays, the new track plays at the new rate', async () => {
  let release;
  installDecoder({ '/t1': new Promise((r) => { release = r; }) });   // the next track's source opens only when released
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
  live.add(p);
  await p.setPlaylist([{ url: '/t0', title: 'A' }, { url: '/t1', title: 'B' }]);
  const el = p.element;
  await pumpUntil(p, () => p.appendedEnd >= 3 * SR && !p.queue.length);
  p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 40);
  el._t = 2.25;
  const pr = p.next();
  assert.equal(p.state().pendingIndex, 1, 'pending (test setup)');
  const [b, a] = frozenNow(() => { const x = p.state().currentTime; p.setPlaybackRate(1.25); return [x, p.state().currentTime]; });
  assert.equal(a, b, 'pending track change');
  release();
  assert.equal(await pr, true);
  await pumpUntil(p, () => p.index === 1 && !el.paused && !p.resumePending && !el.seeking, 80);
  assert.equal(el.playbackRate, 1.25); assert.equal(p.state().rate, 1.25);
  assert.ok(Math.abs(p.state().currentTime) < 0.002, 'the new track from its start: ' + p.state().currentTime);
});

/* ---------------- M15 grid: not used at another rate ---------------- */

test('M15 grid at another rate: not used (anchor.grid mode off), the anchor is p0 + rate × drain; back at 1 after a change while playing: off until the element starts again', async () => {
  const opts = { gridAnchor: true, pauseKeepAlive: false };
  /* c0 must be buffered: otherwise the pause re-renders first (restart), which clears the grid origin, and gridStop
     returns without a record, as it always did. */
  const pauseAt = async (p, el, c0, ms) => {
    await pumpUntil(p, () => p.bufferedAt(c0) && !p.queue.length, 200);
    el._t = c0; el.seekDelays = [ms];
    const n = p.traceLog.length;
    p.pause();
    await waitFor(p, () => !p.drain && p.traceLog.slice(n).some((e) => e.type === 'restart' && /\.drain$/.test(e.why)), 3000);
    const after = p.traceLog.slice(n);
    return { grid: after.filter((e) => e.type === 'anchor.grid'), at: anchorRec(p).at, measured: after.find((e) => e.type === 'drain').ms / 1000 };
  };
  {
    const { p, el } = await playingAt(2, opts);
    await settle(3);
    assert.equal(p.playOrigin, 0, 'grid origin taken (test setup)');
    const r = await pauseAt(p, el, 4, 150);
    assert.deepEqual(r.grid.map((g) => ({ mode: g.mode, why: g.why, rate: g.rate, changed: g.changed })), [{ mode: 'off', why: 'rate', rate: 2, changed: undefined }]);
    assert.ok(Math.abs(r.at - (4 + 2 * r.measured)) < 0.0025, `rate 2: anchor ${r.at}, drain ${r.measured}`);
    p.destroy(); live.delete(p);
  }
  {
    const { p, el } = await playingAt(1, opts);
    await settle(3);                                  // the element's 'playing' (a task later): the grid origin
    assert.equal(p.playOrigin, 0, 'grid origin taken (test setup)');
    p.setPlaybackRate(2); p.setPlaybackRate(1);       // while playing: the grid origin was taken at another rate since
    let r = await pauseAt(p, el, 4, 150);
    assert.deepEqual(r.grid.map((g) => ({ mode: g.mode, rate: g.rate, changed: g.changed })), [{ mode: 'off', rate: 1, changed: true }]);
    assert.ok(Math.abs(r.at - (4 + r.measured)) < 0.0015, `back at 1: anchor ${r.at}`);
    const m = p.traceLog.length;
    p.play();
    /* The element's 'playing' comes a task after it starts: wait for it (it takes the new grid origin) before pausing. */
    await waitFor(p, () => !el.paused && !p.resumePending && !el.seeking && p.traceLog.slice(m).some((e) => e.type === 'el.playing'), 3000);
    assert.equal(p.gridRateChanged, false, 'a new grid origin at 1 (test setup)');
    r = await pauseAt(p, el, 6, 150);
    assert.equal(r.grid.length, 1); assert.notEqual(r.grid[0].mode, 'off', 'started again at 1: the grid is back');
    p.destroy(); live.delete(p);
  }
});

/* ---------------- seek.late: the allowance is wall time, the clock runs at the rate ---------------- */

const TRACK_SEC = { '/t0': 6, '/t1': 4 };
/* `gates`: { url: promise } — decoding that url waits for the promise (a track change kept pending). */
function installDecoder(gates = {}) {
  globalThis.fetch = async (url) => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(url).buffer });
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(buf) {
      const url = new TextDecoder().decode(new Uint8Array(buf)), n = SR * TRACK_SEC[url];
      if (gates[url]) await gates[url];
      const L = new Float32Array(n); for (let i = 0; i < n; i++) L[i] = i / SCALE;
      return { numberOfChannels: 2, getChannelData: () => L };
    }
  };
}
/* Like deliverSeekedLate in engine.test.mjs, on a frozen page clock (performance.now does not move by itself here): the
   next 'seeked' (and the 'playing' after it) are held, the page clock is moved on by lateMs, the element clock by ranSec,
   and then they are dispatched. The event keeps the time stamp of when the seek completed, so the handler sees exactly
   lateMs of delay, however busy the machine is. */
/* `mid` ({ ms, fn }): fn() runs once the page clock is ms into the delay (a rate change inside the handler's delay). */
function deliverSeekedLate(el, clock, lateMs, ranSec, mid = null) {
  const orig = el.dispatchEvent, held = [];
  el.dispatchEvent = function (ev) {
    if (ev.type === 'seeked' && !held.length) {
      const ts = performance.now(), landed = this.currentTime;
      class Seeked extends Event { get timeStamp() { return ts; } }
      held.push(new Seeked('seeked'));
      setTimeout(() => {
        el.dispatchEvent = orig;
        if (mid) { clock.now += mid.ms; mid.fn(); clock.now += lateMs - mid.ms; } else clock.now += lateMs;
        this.__t = landed + ranSec; for (const e of held) orig.call(this, e);
      }, 0);
      return true;
    }
    if (held.length && ev.type === 'playing') { held.push(ev); return true; }
    return orig.call(this, ev);
  };
}
/* A fresh element starts from a saved position (3 s) at `rate`; the start seek's handler runs 70 ms late while the element
   plays. Fixture model (as engine.test.mjs for rate 1, the iPhone reading of 11-21): the clock is 65 ms × rate past the
   target; the allowance is the handler delay + 50 ms = 120 ms, so up to rate 120 / 65 ≈ 1.85 it counts as landed. */
async function startFromSaved(rate, { ranSec = 0.065 * rate, mid = null } = {}) {
  installDecoder();
  const realNow = performance.now, clock = { now: realNow.call(performance) + 1000 };
  performance.now = () => clock.now;
  try {
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    await p.setPlaylist([{ url: '/t0', title: 'Track 0' }], { startAt: 3 });
    const el = p.element;
    setRate(p, el, rate);
    el.seekDelayMs = 5;
    deliverSeekedLate(el, clock, 70, ranSec, mid && { ms: mid.ms, fn: () => mid.fn(p) });
    p.play();
    const seeks = [];
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'currentTime');
    Object.defineProperty(el, 'currentTime', { get() { return desc.get.call(this); }, set(v) { seeks.push(+v.toFixed(3)); desc.set.call(this, v); }, configurable: true });
    await waitFor(p, () => !el.seeking && p.seekTarget == null && p.traceLog.some((e) => e.type === 'el.playing'), 3000);
    const n = (type) => p.traceLog.filter((e) => e.type === type).length;
    return { p, el, seeks, lost: n('seek.lost'), late: n('seek.late'), lateRec: p.traceLog.find((e) => e.type === 'seek.late'), at: el.currentTime };
  } finally { performance.now = realNow; }
}

test('the start seek handled 70 ms late while playing: seek.late by the clock advance at the rate (rate 1 as before; the record carries ranMs only at another rate)', async (t) => {
  const want = {   // seeks given to the element, seek.late, seek.lost, where the clock ends
    1: { seeks: [3], late: 1, lost: 0, at: 3.065 },        // as before the rate existed
    1.25: { seeks: [3], late: 1, lost: 0, at: 3.08125 },
    1.5: { seeks: [3], late: 1, lost: 0, at: 3.0975 },
    2: { seeks: [3], late: 1, lost: 0, at: 3.13 },          // rate-blind: 130 ms > 120 ms, seek.lost and back to 3 s
    0.75: { seeks: [3], late: 0, lost: 0, at: 3.04875 }    // 49 ms: within the plain 50 ms, landed
  };
  for (const r of [1, ...RATES]) {
    const { p, seeks, lost, late, lateRec, at } = await startFromSaved(r);
    t.diagnostic(`rate ${r}: clock ${(0.065 * r * 1000).toFixed(1)} ms past the target, seek.late ${late}${lateRec ? ' (lateMs ' + lateRec.lateMs + ', ranMs ' + lateRec.ranMs + ')' : ''}, seek.lost ${lost}, element seeks [${seeks}], ends at ${at.toFixed(5)} s`);
    assert.deepEqual({ seeks, late, lost }, { seeks: want[r].seeks, late: want[r].late, lost: want[r].lost }, 'rate ' + r);
    assert.ok(Math.abs(at - want[r].at) < 1e-9, `rate ${r}: ends at ${at}`);
    if (lateRec) {
      assert.equal(lateRec.lateMs, 70);
      if (r === 1) assert.ok(!('ranMs' in lateRec), 'rate 1: the record as before'); else assert.ok(Math.abs(lateRec.ranMs - 70 * r) <= 1, 'ranMs ' + lateRec.ranMs);
    }
    p.destroy(); live.delete(p);
  }
});

test('rate-aware: the seek.late allowance scales with the rate (no seek back at rate 2)', async () => {
  for (const r of RATES) {
    const { p, seeks, lost, at } = await startFromSaved(r);
    assert.deepEqual(seeks, [3], `rate ${r}: only the start seek`);
    assert.equal(lost, 0, `rate ${r}: seek.lost`);
    assert.ok(Math.abs(at - (3 + 0.065 * r)) < 1e-9, `rate ${r}: the clock goes on from where it is (${at})`);
    p.destroy(); live.delete(p);
  }
});

test('rate change inside the seek.late window: the allowance adds up each stretch at its own rate (not the current rate, not wall time)', async () => {
  /* 70 ms handler delay; the rate changes 60 ms (or 10 ms) into it. The clock ran 60·2 + 10·1 = 130 ms (or 10·1 + 60·2):
     wall time (120 ms with the 50) and, in the first case, the current rate 1 (120 ms) would both take it for lost. */
  for (const [r0, r1, ms] of [[2, 1, 60], [1, 2, 10]]) {
    const ranSec = (ms * r0 + (70 - ms) * r1) / 1000;
    const { p, seeks, lost, late, lateRec, at } = await startFromSaved(r0, { ranSec, mid: { ms, fn: (q) => q.setPlaybackRate(r1) } });
    const name = `${r0} -> ${r1} at ${ms} ms`;
    assert.equal(p.state().rate, r1, name);
    assert.deepEqual({ seeks, late, lost }, { seeks: [3], late: 1, lost: 0 }, name);
    assert.equal(lateRec.lateMs, 70, name); assert.ok(Math.abs(lateRec.ranMs - ranSec * 1000) <= 1, `${name}: ranMs ${lateRec.ranMs}`);
    assert.ok(Math.abs(at - (3 + ranSec)) < 1e-9, `${name}: ends at ${at}`);
    p.destroy(); live.delete(p);
  }
});

test('mediaSpan: the wall interval itself while the rate has been 1 (bit for bit), each stretch at its own rate otherwise', async () => {
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
  live.add(p);
  const t0 = 1000.123456789, t1 = 1070.987654321;
  assert.equal(p.rateLog, null);
  assert.equal(p.mediaSpan(t0, t1), (t1 - t0) / 1000);
  p.rateLog = [{ at: -Infinity, rate: 1 }, { at: 1050, rate: 2 }, { at: 1060, rate: 0.75 }, { at: 1100, rate: 1 }];
  assert.ok(Math.abs(p.mediaSpan(1040, 1070) - (10 + 20 + 7.5) / 1000) < 1e-12);
  assert.equal(p.mediaSpan(1100.5, 1180.25), (1180.25 - 1100.5) / 1000, 'a window at rate 1 after changes: the plain arithmetic');
  assert.equal(p.mediaSpan(1010, 1020), (1020 - 1010) / 1000);
  const q = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 1.5 });
  live.add(q);
  assert.ok(Math.abs(q.mediaSpan(t0, t1) - 1.5 * (t1 - t0) / 1000) < 1e-12, 'a rate given by option counts from the start');
});

/* ---------------- Media Session position state ---------------- */

test('status quo: setPositionState reports playbackRate 1 while the element plays at another rate (set behind the engine)', async (t) => {
  const pos = [];
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: { metadata: null, playbackState: 'none', setActionHandler() {}, setPositionState: (s) => pos.push(s) }, configurable: true });
  const p = await makePlayer(30);
  await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
  const el = FakeAudio.last;
  p.play(); await pumpUntil(p, () => !el.paused, 20);
  el.playbackRate = 2;                           // the engine does not know
  el._t = 5; pos.length = 0; p.updatePosition(true);
  const a = pos[pos.length - 1];
  el._t = 7; p.updatePosition(true);             // one wall second later at rate 2
  const b = pos[pos.length - 1];
  /* The lock screen extrapolates position + playbackRate × elapsed between updates: 1 s instead of 2 s per second. */
  t.diagnostic(`rate 2: reported ${a.position} -> ${b.position} s over 1 wall second with playbackRate ${a.playbackRate}; ` +
    `extrapolated at the second update ${a.position + a.playbackRate} s, actual ${b.position} s (behind by ${b.position - a.position - a.playbackRate} s per second)`);
  assert.equal(a.playbackRate, 1); assert.equal(b.playbackRate, 1);
});

/* ---------------- stall / frozen watchdogs: only "has the clock moved", so the rate does not matter ---------------- */

test('status quo: stall and external-stop watchdogs stay quiet at every rate while the clock moves (virtual 12 s per rate)', async (t) => {
  const realNow = performance.now.bind(performance);
  for (const r of [1, ...RATES, 0.5]) {
    const p = await makePlayer(60);
    await pumpUntil(p, () => p.appendedEnd >= 10 * SR && !p.queue.length);
    const el = FakeAudio.last;
    setRate(p, el, r);
    p.play(); await pumpUntil(p, () => !el.paused, 20);
    let now = realNow() + 1000;
    performance.now = () => now;
    const notPlaying = new Set();
    try {
      for (let i = 0; i < 100; i++) {                 // 100 ticks of 120 ms = 12 s wall
        now += 120;
        el._t = Math.min(el.currentTime + 0.12 * r, p.appendedEnd / SR - 0.5);
        p.tick();
        if (p.state().status !== 'playing') notPlaying.add(p.state().status);
        await settle(3);
      }
    } finally { performance.now = realNow; }
    const n = (type) => p.traceLog.filter((e) => e.type === type).length;
    t.diagnostic(`rate ${r}: media ${el.currentTime.toFixed(2)} s after 12 s wall, stuck ${n('stuck')}, external.stop ${n('external.stop')}, status other than playing: ${[...notPlaying].join(',') || 'none'}`);
    assert.equal(n('stuck'), 0); assert.equal(n('external.stop'), 0); assert.equal(notPlaying.size, 0);
    p.destroy(); live.delete(p);
  }
});

/* ---------------- setPlaybackRate (minimal implementation: the element's rate and the position state only) ---------------- */

function recordSession() {
  const pos = [];
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  const ms = { metadata: null, playbackState: 'none', setActionHandler() {}, setPositionState: (s) => pos.push(s) };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  return { ms, pos, last: () => pos[pos.length - 1] };
}

const RATE_KEYS = ['playbackRate', 'defaultPlaybackRate', 'preservesPitch', 'webkitPreservesPitch'];
/** Elements built while `fn` runs record every write of the rate properties from their creation on (`writes`); `setter`
    may replace what a write does (to model an element that refuses). */
async function withRateSpy(fn, setter = null) {
  const writes = [], Base = globalThis.Audio;
  globalThis.Audio = class SpyAudio extends Base {
    constructor() {
      super();
      for (const k of RATE_KEYS) {
        let v = this[k];
        Object.defineProperty(this, k, { configurable: true, enumerable: true, get: () => v,
          set: (x) => { writes.push(k + '=' + x); if (setter) v = setter(k, x, v); else v = x; } });
      }
    }
  };
  try { return await fn(writes); } finally { globalThis.Audio = Base; }
}

/** One scenario through the public entry points (setPlaylist, play, pause, seek, next): load two tracks, play, pause into
    the keep-alive silence, resume, seek, next track, pause. `before` / `after` run right before / after the load. The drain
    is not trusted (drainMinSec Infinity) so the positions do not depend on how long a real timer took. The page clock
    (performance.now) stands still for the whole run: the heard position during a drain is p0 + the time since the pause,
    and on a busy machine two runs differed by 1 ms there (2.000 / 2.001, 0.501 / 0.502; review 2026-11-27). */
async function defaultPathRun(args = {}) {
  const realNow = performance.now, at = realNow.call(performance);
  performance.now = () => at;
  try { return await defaultPathRunBody(args); } finally { performance.now = realNow; }
}
async function defaultPathRunBody({ opts = {}, before = () => {}, after = () => {} } = {}) {
  installDecoder();
  const s = recordSession();
  return withRateSpy(async (writes) => {
    const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, drainMinSec: Infinity }, opts));
    live.add(p);
    before(p);
    await p.setPlaylist([{ url: '/t0', title: 'A' }, { url: '/t1', title: 'B' }]);
    after(p);
    const el = p.element;
    await pumpUntil(p, () => p.appendedEnd >= 3 * SR && !p.queue.length);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 40);
    for (let i = 0; i < 8; i++) { el._t += 0.25; p.tick(); await settle(3); }
    p.pause(); await pumpUntil(p, () => p.silence && p.silence.playing, 80);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 80);
    p.seek(4); await pumpUntil(p, () => !el.paused && !p.resumePending && !el.seeking, 80);
    await p.next(); await pumpUntil(p, () => p.index === 1 && !el.paused && !p.resumePending && !el.seeking, 80);
    el._t += 0.5; p.tick();
    p.pause(); await pumpUntil(p, () => p.silence && p.silence.playing, 80);
    const out = {
      writes: writes.slice(),
      rateRecords: p.traceLog.filter((e) => e.type === 'rate' || e.type === 'rate.error').length,
      pos: s.pos.map((x) => x ? { duration: x.duration, position: Math.round(x.position * 1000) / 1000, playbackRate: x.playbackRate } : x),
      types: p.traceLog.map((e) => e.type)
    };
    p.destroy(); live.delete(p);
    return out;
  });
}

test('rate never changed (default, option 1, setPlaybackRate(1) while at 1): no rate property written from the element\'s creation on, no rate record, the same position reports', async (t) => {
  const base = await defaultPathRun();
  assert.deepEqual(base.writes, [], 'default: no rate property written');
  assert.equal(base.rateRecords, 0);
  assert.ok(base.pos.length > 10 && base.pos.every((x) => x && (x.playbackRate === 1 || x.playbackRate === 1e-6)), 'reports 1 or held still');
  const variants = {
    'option 1': { opts: { playbackRate: 1 } },
    'setPlaybackRate(1) before and after the load': { before: (p) => p.setPlaybackRate(1), after: (p) => p.setPlaybackRate(1) }
  };
  for (const [name, v] of Object.entries(variants)) {
    const r = await defaultPathRun(v);
    t.diagnostic(`${name}: ${r.writes.length} rate writes, ${r.rateRecords} rate records, ${r.pos.length} position reports (default ${base.pos.length}), ${r.types.length} trace records (default ${base.types.length})`);
    assert.deepEqual(r.writes, [], name);
    assert.equal(r.rateRecords, 0, name);
    assert.deepEqual(r.pos, base.pos, name + ': position reports');
    assert.deepEqual(r.types, base.types, name + ': trace record types');
  }
});

test('setPlaybackRate while playing: preservesPitch, default rate and rate written once, no element pause or play, one position report with the rate; held still while paused', async () => {
  const s = recordSession();
  await withRateSpy(async (writes) => {
    const { p, el } = await playingAt(1);
    const calls = { pause: 0, play: 0 };
    const pause0 = el.pause, play0 = el.play;
    el.pause = function () { calls.pause++; return pause0.call(this); };
    el.play = function () { calls.play++; return play0.call(this); };
    s.pos.length = 0;
    p.setPlaybackRate(1.5);
    assert.deepEqual(calls, { pause: 0, play: 0 }, 'nothing paused or started for the change');
    assert.deepEqual(writes, ['preservesPitch=true', 'webkitPreservesPitch=true', 'defaultPlaybackRate=1.5', 'playbackRate=1.5'], 'preservesPitch before the rate');
    assert.equal(p.state().rate, 1.5);
    assert.equal(s.pos.length, 1, 'reported once');
    assert.equal(s.last().playbackRate, 1.5);
    const rec = p.traceLog.filter((e) => e.type === 'rate');
    assert.equal(rec.length, 1);
    assert.deepEqual({ rate: rec[0].rate, live: rec[0].live, playing: rec[0].playing }, { rate: 1.5, live: true, playing: true });
    p.setPlaybackRate(1.5);                       // the element already plays at it
    assert.equal(writes.length, 4); assert.equal(s.pos.length, 1);
    el.pause = pause0; el.play = play0;
    el._t = 4; p.pause();
    await pumpUntil(p, () => p.silence && p.silence.playing, 80);
    p.tick();
    assert.ok(s.last().playbackRate < 0.001, 'paused into silence: held still');
    assert.equal(el.playbackRate, 1.5, 'the silence plays at the same element rate');
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 80);
    assert.equal(s.last().playbackRate, 1.5);
    /* Back to 1: written, recorded and reported like any change. */
    const n = s.pos.length;
    p.setPlaybackRate(1);
    assert.deepEqual(writes.slice(4), ['preservesPitch=true', 'webkitPreservesPitch=true', 'defaultPlaybackRate=1', 'playbackRate=1']);
    assert.equal(s.pos.length, n + 1); assert.equal(s.last().playbackRate, 1);
    assert.equal(p.traceLog.filter((e) => e.type === 'rate').length, 2);
  });
});

test('the element refuses the rate (throws, or reads back another value): rate.error, the old rate stays and is reported, the same value can be tried again', async () => {
  const s = recordSession();
  let mode = 'throw';
  await withRateSpy(async () => {
    const { p, el } = await playingAt(1);
    s.pos.length = 0;
    p.setPlaybackRate(1.5);
    let err = p.traceLog.filter((e) => e.type === 'rate.error');
    assert.equal(err.length, 1); assert.deepEqual({ rate: err[0].rate, at: err[0].at, e: err[0].e }, { rate: 1.5, at: 'set', e: 'NotSupportedError' });
    assert.equal(p.state().rate, 1);
    assert.equal(el.defaultPlaybackRate, 1, 'the default rate put back');
    assert.ok(!p.traceLog.some((e) => e.type === 'rate'));
    assert.equal(s.pos.length, 0, 'nothing reported with the refused rate');
    mode = 'ignore';                                // reads back unchanged
    p.setPlaybackRate(1.5);
    err = p.traceLog.filter((e) => e.type === 'rate.error');
    assert.equal(err.length, 2); assert.deepEqual({ e: err[1].e, got: err[1].got }, { e: 'readback', got: 1 });
    assert.equal(p.state().rate, 1); assert.equal(s.pos.length, 0);
    mode = 'ok';
    p.setPlaybackRate(1.5);                         // the same value again: tried, taken now
    assert.equal(el.playbackRate, 1.5); assert.equal(p.state().rate, 1.5);
    assert.equal(s.pos.length, 1); assert.equal(s.last().playbackRate, 1.5);
  }, (k, x, v) => {
    if (k !== 'playbackRate' || x === 1 || mode === 'ok') return x;
    if (mode === 'throw') throw new DOMException('refused (test)', 'NotSupportedError');
    return v;
  });
});

test('a new element refuses the rate: it plays at 1, rate.error is recorded once the element is complete; a listener that destroys the player there ends the load', async () => {
  installDecoder();
  const refuse = (k, x) => { if (k === 'playbackRate' && x !== 1) throw new DOMException('refused (test)', 'NotSupportedError'); return x; };
  await withRateSpy(async () => {
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 2 });
    live.add(p);
    let seen = null;
    p.addEventListener('trace', (e) => { if (e.detail.type === 'rate.error') seen = { el: !!p.element, ms: !!p.ms, rate: p.state().rate }; });
    await p.setPlaylist([{ url: '/t0' }]);
    assert.deepEqual(seen, { el: true, ms: true, rate: 1 }, 'recorded with the element in place and the rate already back at 1');
    const err = p.traceLog.find((e) => e.type === 'rate.error');
    assert.deepEqual({ rate: err.rate, at: err.at, e: err.e }, { rate: 2, at: 'attach', e: 'NotSupportedError' });
    assert.equal(p.element.playbackRate, 1); assert.equal(p.state().rate, 1);
    await pumpUntil(p, () => p.appendedEnd >= 3 * SR && !p.queue.length);
    p.play(); await pumpUntil(p, () => !p.element.paused, 40);

    const q = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 2 });
    live.add(q);
    q.addEventListener('trace', (e) => { if (e.detail.type === 'rate.error') q.destroy(); });
    await assert.rejects(q.setPlaylist([{ url: '/t0' }]), (e) => e.name === 'AbortError');
    await settle(10);
    assert.equal(q.element, null); assert.equal(q.ms, null);
    assert.ok(!q.traceLog.some((e) => e.type === 'attach.error'));
  }, refuse);
});

test('input: numbers in PLAYBACK_RATE_RANGE only (null and undefined too throw RangeError, in the option as in the method); after destroy() any value is ignored', async () => {
  const { PLAYBACK_RATE_RANGE } = await import('../src/index.js');
  assert.deepEqual([...PLAYBACK_RATE_RANGE], [0.25, 4]);
  assert.ok(Object.isFrozen(PLAYBACK_RATE_RANGE));
  const { p, el } = await playingAt(1);
  p.setPlaybackRate(1.25);
  for (const bad of [0, -1, 0.2, 4.01, NaN, Infinity, '2', null, undefined]) {
    assert.throws(() => p.setPlaybackRate(bad), RangeError, String(bad));
    assert.throws(() => new RouteDPlayer({ playbackRate: bad }), RangeError, 'option ' + String(bad));
  }
  assert.equal(p.state().rate, 1.25); assert.equal(el.playbackRate, 1.25);
  p.setPlaybackRate(0.25); p.setPlaybackRate(4);   // both ends included
  assert.equal(el.playbackRate, 4);
  p.destroy();
  const n = p.traceLog.length;
  for (const v of [2, 'x', null, undefined, -1]) p.setPlaybackRate(v);   // no throw
  assert.equal(el.playbackRate, 4); assert.equal(p.traceLog.length, n);
});

test('a rate set before the element exists, by option or for a new element, is on the element before its source', async () => {
  installDecoder();
  /* Option: the element has it when the MediaSource is attached (the load algorithm then keeps it from the default). */
  const seen = [];
  const desc = Object.getOwnPropertyDescriptor(FakeAudio.prototype, 'srcObject');
  Object.defineProperty(FakeAudio.prototype, 'srcObject', { configurable: true, get: desc.get, set(ms) { if (ms) seen.push([this.playbackRate, this.defaultPlaybackRate, this.preservesPitch]); desc.set.call(this, ms); } });
  try {
    const a = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 2 });
    live.add(a);
    await a.setPlaylist([{ url: '/t0' }]);
    assert.deepEqual(seen, [[2, 2, true]]);
    assert.equal(a.state().rate, 2);
    /* setPlaybackRate before any playlist: kept (rate record, live false), applied when the element is built. */
    const b = new RouteDPlayer({ tickMs: 1e7, priming: PR, reuseElement: false });
    live.add(b);
    b.setPlaybackRate(1.25);
    assert.ok(b.traceLog.some((e) => e.type === 'rate' && e.live === false));
    await b.setPlaylist([{ url: '/t0' }]);
    const first = b.element;
    assert.equal(first.playbackRate, 1.25);
    /* A new playlist on a new element (reuseElement false): the new element gets the rate as well. */
    await b.setPlaylist([{ url: '/t0' }]);
    assert.notEqual(b.element, first);
    assert.equal(b.element.playbackRate, 1.25);
    assert.deepEqual(seen.slice(1), [[1.25, 1.25, true], [1.25, 1.25, true]]);
  } finally { Object.defineProperty(FakeAudio.prototype, 'srcObject', desc); }
});

/* ---------------- after the load: the rate the element really plays at ---------------- */

/** While `fn` runs, attaching a source runs the part of the media load algorithm that matters here: playbackRate is set
    from defaultPlaybackRate (HTML). `onLoad(el)` runs right after that. With `fallback`, there is no ManagedMediaSource:
    the engine takes window.MediaSource and el.src = URL.createObjectURL(ms) (the fake maps the URL back to srcObject). */
async function withLoadReset(fn, { fallback = false, onLoad = () => {} } = {}) {
  const desc = Object.getOwnPropertyDescriptor(FakeAudio.prototype, 'srcObject');
  Object.defineProperty(FakeAudio.prototype, 'srcObject', { configurable: true, get: desc.get,
    set(ms) { if (ms) { this.playbackRate = this.defaultPlaybackRate; onLoad(this); } desc.set.call(this, ms); } });
  const mms = globalThis.ManagedMediaSource, mse = globalThis.MediaSource, create = URL.createObjectURL;
  if (fallback) {
    let n = 0;
    FakeAudio.urlMap = new Map();
    delete globalThis.ManagedMediaSource;
    globalThis.MediaSource = FakeMediaSource;
    URL.createObjectURL = (obj) => { const u = 'blob:fake/' + (++n); FakeAudio.urlMap.set(u, obj); return u; };
  }
  try { return await fn(); } finally {
    Object.defineProperty(FakeAudio.prototype, 'srcObject', desc);
    if (fallback) { globalThis.ManagedMediaSource = mms; if (mse === undefined) delete globalThis.MediaSource; else globalThis.MediaSource = mse; URL.createObjectURL = create; FakeAudio.urlMap = null; }
  }
}

test('after the load: an element that ignores defaultPlaybackRate is back at 1 after its source; the engine writes the rate again (both MediaSource paths, a new element for a new playlist), rate.loaded', async () => {
  installDecoder();
  /* An element whose load does not touch the rate: one rate.loaded with what it reads, nothing written again. */
  await withRateSpy(async (writes) => {
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 2 });
    live.add(p);
    await p.setPlaylist([{ url: '/t0' }]);
    const rec = p.traceLog.filter((e) => e.type === 'rate.loaded');
    assert.equal(rec.length, 1);
    assert.deepEqual({ rate: rec[0].rate, got: rec[0].got, def: rec[0].def, mse: rec[0].mse, rewritten: rec[0].rewritten }, { rate: 2, got: 2, def: 2, mse: false, rewritten: undefined });
    assert.equal(writes.filter((w) => w.startsWith('playbackRate')).length, 1, 'written once, before the source');
  });
  for (const fallback of [false, true]) {
    const name = fallback ? 'MediaSource fallback' : 'ManagedMediaSource';
    await withLoadReset(() => withRateSpy(async () => {
      const s = recordSession();
      const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 2, reuseElement: false });
      live.add(p);
      await p.setPlaylist([{ url: '/t0' }]);
      const el = p.element;
      assert.equal(el.playbackRate, 2, name + ': the element plays at the rate again');
      assert.equal(el.defaultPlaybackRate, 1, name + ': its default stays 1 (test setup)');
      assert.equal(p.state().rate, 2, name);
      assert.ok(!p.traceLog.some((e) => e.type === 'rate.error'), name + ': no rate.error');
      let rec = p.traceLog.filter((e) => e.type === 'rate.loaded');
      assert.equal(rec.length, 1, name);
      assert.deepEqual({ rate: rec[0].rate, got: rec[0].got, def: rec[0].def, first: rec[0].first, rewritten: rec[0].rewritten, mse: rec[0].mse },
        { rate: 2, got: 2, def: 1, first: 1, rewritten: true, mse: fallback }, name);
      assert.ok(s.pos.every((x) => x.playbackRate === 2 || x.playbackRate < 0.001), name + ': never reported at 1');
      /* A new playlist on a new element: the same again. */
      await p.setPlaylist([{ url: '/t1' }]);
      assert.notEqual(p.element, el, name + ': a new element (test setup)');
      assert.equal(p.element.playbackRate, 2, name + ': new element');
      rec = p.traceLog.filter((e) => e.type === 'rate.loaded');
      assert.equal(rec.length, 2, name); assert.equal(rec[1].rewritten, true, name);
    }, (k, x, v) => (k === 'defaultPlaybackRate' ? v : x)), { fallback });
  }
});

test('after the load: an element that will not play at the rate any more: rate.error at "loaded" with the values read, state().rate follows the element, the position state is reported with it', async () => {
  installDecoder();
  for (const mode of ['ignore', 'throw']) {
    let loaded = false;
    await withLoadReset(() => withRateSpy(async () => {
      const s = recordSession();
      const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 1.5 });
      live.add(p);
      let seen = null;
      p.addEventListener('trace', (e) => { if (e.detail.type === 'rate.error') seen = { rate: p.state().rate, reports: s.pos.length }; });
      await p.setPlaylist([{ url: '/t0' }]);
      const err = p.traceLog.filter((e) => e.type === 'rate.error');
      assert.equal(err.length, 1, mode);
      assert.deepEqual({ rate: err[0].rate, at: err[0].at, e: err[0].e, got: err[0].got, first: err[0].first, mse: err[0].mse },
        { rate: 1.5, at: 'loaded', e: mode === 'throw' ? 'NotSupportedError' : 'readback', got: 1, first: 1, mse: false }, mode);
      assert.deepEqual(seen, { rate: 1, reports: 0 }, mode + ': recorded with state().rate already 1, before the report');
      assert.equal(p.element.playbackRate, 1, mode); assert.equal(p.state().rate, 1, mode);
      assert.ok(s.pos.length >= 1 && s.pos[0].playbackRate === 1, mode + ': reported at the rate the element plays at');
      assert.ok(!p.traceLog.some((e) => e.type === 'rate.loaded'), mode);
      /* The page asks again: tried on the element (refused the same way, at 'set'). */
      p.setPlaybackRate(1.5);
      const again = p.traceLog.filter((e) => e.type === 'rate.error');
      assert.equal(again.length, 2, mode); assert.equal(again[1].at, 'set', mode);
      assert.equal(p.state().rate, 1, mode);
    }, (k, x, v) => {
      if (k !== 'playbackRate' || !loaded || x === 1) return x;
      if (mode === 'throw') throw new DOMException('refused (test)', 'NotSupportedError');
      return v;
    }), { onLoad: (el) => { loaded = true; el.playbackRate = 1; } });
  }
});

/* ---------------- review fixes (engine/rate-review-fixes) ---------------- */

/** Drop the buffered audio from `sec` (timeline seconds) on, without telling the engine: what was buffered when the
    element paused ends there (e.g. the next track not in the SourceBuffer yet). Returns the buffered end left. */
function cutBufferAt(p, sec) {
  const sb = p.sb;
  for (const k of [...sb.frames.keys()]) if (k + 1024 > sec * SR) sb.frames.delete(k);
  const b = sb.buffered;
  return b.end(b.length - 1);
}

test('review 1: a drain estimate past the audio buffered from the pause is clamped 50 ms before its end, and does not cross into the next track (rate 1: same input, same result as before)', async (t) => {
  /* The review's probe: track 0 is 6 s, buffered contiguously to about 5.952 s, the next track appending but not
     buffered; paused at 5.4 s with a 350 ms drain. At 2 the estimate is 6.1 s: before the fix a trackchange 'auto' and
     the resume point 0.1 s into track 1 (48 ms of track 0 and 100 ms of track 1 skipped, track 0 counted as heard). */
  for (const r of [2, 1]) {
    installDecoder();
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    await p.setPlaylist([{ url: '/t0', title: 'A' }, { url: '/t1', title: 'B' }]);
    const el = p.element;
    await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length, 400);
    if (r !== 1) p.setPlaybackRate(r);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 40);
    const end = cutBufferAt(p, 5.952);
    assert.ok(end > 5.93 && end <= 5.952, 'buffered end ' + end + ' (test setup)');
    el._t = 5.4;
    el.seekDelays = [350];
    const changes = [];
    p.addEventListener('trackchange', (e) => changes.push(e.detail.cause));
    p.pause();
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain'), clamp = p.traceLog.find((e) => e.type === 'drain.clamp');
    t.diagnostic(`rate ${r}: drain ${d.ms} ms, estimate ${(5.4 + r * d.ms / 1000).toFixed(3)} s, buffered to ${end.toFixed(3)} s, clamp ${clamp ? JSON.stringify(clamp) : 'none'}, index ${p.index}, resume point ${p.resumeAt}`);
    assert.deepEqual(changes, [], `rate ${r}: no track change`);
    assert.equal(p.index, 0, `rate ${r}`);
    assert.equal(p.resumeAt, 6 - 0.3, `rate ${r}: the resume point, at the usual end bound of track 0`);
    if (r === 1) assert.equal(clamp, undefined, 'rate 1: 5.75 s is before the buffered end, nothing clamped');
    else {
      assert.equal(clamp.at, +(end - 0.05).toFixed(3));
      assert.ok(Math.abs(clamp.want - (5.4 + r * d.ms / 1000)) <= 0.0025, 'the estimate: ' + clamp.want);
    }
    p.destroy(); live.delete(p);
  }
  /* The next track buffered: the tail estimate still crosses into it (as at 1 in engine.test.mjs). */
  {
    installDecoder();
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    await p.setPlaylist([{ url: '/t0', title: 'A' }, { url: '/t1', title: 'B' }]);
    const el = p.element;
    await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length, 400);
    p.setPlaybackRate(2);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 40);
    el._t = 5.9;
    el.seekDelays = [100];
    const changes = [];
    p.addEventListener('trackchange', (e) => changes.push(e.detail.cause));
    p.pause();
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain');
    assert.deepEqual(changes, ['auto']); assert.equal(p.index, 1);
    assert.ok(Math.abs(p.resumeAt - (5.9 + 2 * d.ms / 1000 - 6)) < 0.0025, 'resume point in track 1: ' + p.resumeAt);
    assert.ok(!p.traceLog.some((e) => e.type === 'drain.clamp'));
    p.destroy(); live.delete(p);
  }
});

test('review 1: mid-track, the anchor and the heard position during the drain stop 50 ms before the end of what was buffered from the pause', async () => {
  const { p, el } = await playingAt(2);
  const end = cutBufferAt(p, 4.2);
  assert.ok(end > 4.17 && end <= 4.2, 'buffered end ' + end + ' (test setup)');
  el._t = 4.0;
  el.seekDelays = [400];
  p.pause();
  await new Promise((res) => setTimeout(res, 250));
  assert.ok(p.drain, 'still in the drain (test setup)');
  const reach = end - 0.05;
  assert.ok(Math.abs(p.state().currentTime - reach) < 1e-9, 'heard during the drain: ' + p.state().currentTime + ', bound ' + reach);
  await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
  assert.ok(Math.abs(p.resumeAt - reach) < 1e-9, `resume point ${p.resumeAt}, want ${reach}`);
  const clamp = p.traceLog.find((e) => e.type === 'drain.clamp');
  assert.equal(clamp.at, +reach.toFixed(3));
  assert.ok(clamp.want > 4.75, 'the estimate (4 + 2 × ~400 ms): ' + clamp.want);
});

test('review 1, rate 1: past the end of the buffered audio less 50 ms, the drain is used as before (no reach read, no drain.clamp; values from the main engine)', async (t) => {
  /* Mid-track: buffered to about 4.2 s, paused at 4.1 s, drain 400 ms. The main engine gives p0 + drain (about 4.5 s)
     and the heard position during the drain is not bounded by the buffered end. */
  {
    const { p, el } = await playingAt(1);
    const end = cutBufferAt(p, 4.2);
    assert.ok(end > 4.17 && end <= 4.2, 'buffered end ' + end + ' (test setup)');
    el._t = 4.1;
    el.seekDelays = [400];
    p.pause();
    assert.ok(p.drain.reach == null, 'no bound at 1');
    await new Promise((res) => setTimeout(res, 250));
    assert.ok(p.drain, 'still in the drain (test setup)');
    assert.ok(p.state().currentTime > end, 'heard during the drain, not bounded: ' + p.state().currentTime);
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain');
    t.diagnostic(`mid-track: drain ${d.ms} ms, buffered to ${end.toFixed(3)} s, resume point ${p.resumeAt}`);
    assert.ok(Math.abs(p.resumeAt - (4.1 + d.ms / 1000)) < 0.0025, `resume point ${p.resumeAt}, want ${4.1 + d.ms / 1000}`);
    assert.ok(!p.traceLog.some((e) => e.type === 'drain.clamp'));
    p.destroy(); live.delete(p);
  }
  /* The review's track end at 1, paused closer to it: track 0 (6 s) buffered to about 5.952 s, the next track appending
     but not buffered; paused at 5.7 s, drain 350 ms. The main engine crosses into track 1 (trackchange 'auto') at
     p0 + drain − 6 s. */
  {
    installDecoder();
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
    live.add(p);
    await p.setPlaylist([{ url: '/t0', title: 'A' }, { url: '/t1', title: 'B' }]);
    const el = p.element;
    await pumpUntil(p, () => p.nextTrack?.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length, 400);
    p.play(); await pumpUntil(p, () => !el.paused && !p.resumePending, 40);
    const end = cutBufferAt(p, 5.952);
    assert.ok(end > 5.93 && end <= 5.952, 'buffered end ' + end + ' (test setup)');
    el._t = 5.7;
    el.seekDelays = [350];
    const changes = [];
    p.addEventListener('trackchange', (e) => changes.push(e.detail.cause));
    p.pause();
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain');
    t.diagnostic(`track end: drain ${d.ms} ms, buffered to ${end.toFixed(3)} s, index ${p.index}, resume point ${p.resumeAt}, trackchange [${changes}]`);
    assert.deepEqual(changes, ['auto']); assert.equal(p.index, 1);
    assert.ok(Math.abs(p.resumeAt - (5.7 + d.ms / 1000 - 6)) < 0.0025, `resume point ${p.resumeAt}, want ${5.7 + d.ms / 1000 - 6}`);
    assert.ok(!p.traceLog.some((e) => e.type === 'drain.clamp'));
    p.destroy(); live.delete(p);
  }
});

test('review 2: a rate change in a listener of the pause event does not change the rate the drain converts at', async () => {
  const { p, el } = await playingAt(1);
  el._t = 4.0;
  el.seekDelays = [150];
  p.addEventListener('pause', () => p.setPlaybackRate(2), { once: true });
  p.pause();
  assert.equal(p.state().rate, 2, 'the listener changed the rate (test setup)');
  assert.equal(p.drain.rate, 1, 'the drain keeps the rate the element paused at');
  await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
  const d = p.traceLog.find((e) => e.type === 'drain');
  assert.ok(!('rate' in d), 'a drain at 1 is recorded as before');
  assert.ok(Math.abs(p.resumeAt - (4 + d.ms / 1000)) < 0.0025, `resume point ${p.resumeAt}, want ${4 + d.ms / 1000} (at 2 it would be ${4 + 2 * d.ms / 1000})`);
  assert.equal(el.playbackRate, 2);
});

test('review 3: the element lands on another rate and will not go back: the engine takes the rate the element reads (rate.error now), reports it, converts at it', async () => {
  const s = recordSession();
  let mode = 'ok';
  await withRateSpy(async () => {
    const { p, el } = await playingAt(2);
    assert.equal(p.state().rate, 2, 'test setup');
    s.pos.length = 0;
    mode = 'stuck';
    p.setPlaybackRate(0.75);
    const err = p.traceLog.filter((e) => e.type === 'rate.error');
    assert.equal(err.length, 1);
    assert.deepEqual({ rate: err[0].rate, at: err[0].at, e: err[0].e, got: err[0].got, now: err[0].now }, { rate: 0.75, at: 'set', e: 'readback', got: 1, now: 1 });
    assert.equal(el.playbackRate, 1, 'the element plays at 1 (test setup)');
    assert.equal(p.state().rate, 1, 'the engine follows the element');
    assert.deepEqual(p.rateLog.map((x) => x.rate).slice(-1), [1], 'recorded in the rate history');
    assert.equal(s.pos.length, 1); assert.equal(s.last().playbackRate, 1);
    el._t = 4.0;
    el.seekDelays = [150];
    p.pause();
    await waitFor(p, () => !p.drain && p.resumeAt != null, 3000);
    const d = p.traceLog.find((e) => e.type === 'drain');
    assert.ok(!('rate' in d));
    assert.ok(Math.abs(p.resumeAt - (4 + d.ms / 1000)) < 0.0025, `resume point ${p.resumeAt}, want ${4 + d.ms / 1000}`);
    /* Put back as asked (the usual case): no now, the old rate stays. */
    mode = 'ok';
    p.setPlaybackRate(1.5);
    mode = 'refuse';
    p.setPlaybackRate(0.75);
    const last = p.traceLog.filter((e) => e.type === 'rate.error').pop();
    assert.ok(!('now' in last), 'put back: no now');
    assert.equal(p.state().rate, 1.5);
  }, (k, x, v) => {
    if (k !== 'playbackRate' || mode === 'ok') return x;
    if (mode === 'stuck') return x === 0.75 ? 1 : v;   // 0.75 lands on 1; 2 is not taken back
    return x === 0.75 ? v : x;                           // refuse: 0.75 not taken, 1.5 back is
  });
  /* A new element: the same at the attach (it plays at what it reads, not at 1). */
  installDecoder();
  await withRateSpy(async () => {
    const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, playbackRate: 0.75 });
    live.add(p);
    await p.setPlaylist([{ url: '/t0' }]);
    const err = p.traceLog.find((e) => e.type === 'rate.error');
    assert.deepEqual({ at: err.at, got: err.got, now: err.now }, { at: 'attach', got: 1.25, now: 1.25 });
    assert.equal(p.element.playbackRate, 1.25); assert.equal(p.state().rate, 1.25);
  }, (k, x, v) => (k === 'playbackRate' ? (x === 0.75 ? 1.25 : x === 1 ? v : x) : x));
});

test('review 4: changes past the history size while a seek.late window is open keep the stretches that window needs', async () => {
  /* 70 ms handler delay, 60 ms at 2, then a batch of changes ending at 1: the clock ran 60·2 + 10·1 = 130 ms. Before
     the fix 9 changes dropped the 2 stretch (allowance 120 ms: seek.lost and a seek back to 3 s while playing). */
  for (const batch of [[1, 1.5, 1, 1.5, 1, 1.5, 1], [1, 1.5, 1, 1.5, 1, 1.5, 1, 1.5, 1], [1, 1.5, 1, 1.5, 1, 1.5, 1, 1.5, 1, 1.5, 1, 1.5, 1, 1.5, 1]]) {
    const ranSec = 0.13;
    const { p, seeks, lost, late, lateRec, at } = await startFromSaved(2, { ranSec, mid: { ms: 60, fn: (q) => batch.forEach((r) => q.setPlaybackRate(r)) } });
    const name = batch.length + ' changes';
    assert.equal(p.state().rate, 1, name);
    assert.deepEqual({ seeks, late, lost }, { seeks: [3], late: 1, lost: 0 }, name);
    assert.ok(Math.abs(lateRec.ranMs - 130) <= 1, `${name}: ranMs ${lateRec.ranMs}`);
    assert.ok(Math.abs(at - 3.13) < 1e-9, `${name}: ends at ${at}`);
    /* Once the seek has landed, the next change trims the history back to its usual size. */
    p.setPlaybackRate(1.25);
    assert.ok(p.rateLog.length <= 9, `${name}: history ${p.rateLog.length}`);
    p.destroy(); live.delete(p);
  }
});

test('review: setPositionState refused once: the fallback reports the engine\'s rate (1 at rate 1, as before)', async () => {
  for (const r of [1, 2]) {
    const s = recordSession();
    let fails = 0;
    const set = s.ms.setPositionState;
    s.ms.setPositionState = (x) => { if (fails-- > 0) throw new TypeError('refused (test)'); set(x); };
    const { p, el } = await playingAt(r);
    s.pos.length = 0;
    fails = 1;
    el._t = 5;
    p.updatePosition(true);
    assert.equal(s.pos.length, 1, `rate ${r}`);
    assert.equal(s.last().playbackRate, r, `rate ${r}: the fallback report`);
    p.destroy(); live.delete(p);
  }
});
