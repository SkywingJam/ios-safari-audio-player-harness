// seekHead (README「跳转后先出头段」, S1–S11): with the option on, a seek, track change or PEQ switch that will resume playback encodes
// only seekHeadSec past its target until the element is resumed. Fakes only (fakes.mjs, pcm-fake.mjs); the element clock
// is moved by hand (el._t), ticks are called by hand. Nothing here measures latency: the fakes have no main-thread cost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, FakeAudio, FakeMediaSource } from './fakes.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24, HEAD = 1.5;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { makeFakePcm } = await import('./pcm-fake.mjs');

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); delete globalThis.document; });

const wait = async (p, cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
};
const traceOf = (p, type) => p.traceLog.filter((e) => e.type === type);
const lastOf = (p, type) => traceOf(p, type).pop();

/* n PCM files (60 s each unless lens says otherwise) cut from one ramp (file k's frame i carries (offset_k + i) / 2^24),
   every request recorded in order: { id, start (null for info) }. seekHead is on unless opts says otherwise. */
async function make({ n = 3, lens = {}, opts = {}, startIndex = 0 } = {}) {
  const files = {}, offsets = {};
  let off = 0;
  for (let i = 1; i <= n; i++) { files[i] = Math.round(SR * (lens[i] || 60)); offsets[i] = off; off += files[i]; }
  const fake = makeFakePcm(files, { offsets, delayMs: (u) => (/\/info/.test(u) ? 5 : 2) });
  const reqs = [];
  const fetch = (url, init) => {
    const m = /files\/(\d+)\/pcm(\/info)?/.exec(url), q = new URL(url, 'http://x').searchParams;
    reqs.push({ id: +m[1], start: m[2] ? null : +q.get('start') });
    return fake.fetch(url, init);
  };
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, seekHead: true, pcm: { fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } }, opts));
  live.add(p);
  await p.setPlaylist(Object.keys(files).map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })), { startIndex });
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  return { p, el, reqs, fake, files, offsets };
}

/* Play and let the encoder and the source run ahead (the current source then holds PCM well past the playhead). */
async function bringUp({ p, el }, at = 2.5) {
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  el._t = at; p.tick();
  await wait(p, () => p.bufferedAhead() >= 20 && p.pcmPool.active === 0 && !p.opening.size && !p.upcoming.some((t) => t.state === 'loading'));
}

/* Ten fills in the same task as the command (nothing asynchronous lands in between: no resume, no response). */
const fillTimes = (p, k = 10) => { for (let i = 0; i < k; i++) p.fill(); };

/* Every buffered frame from `fromSec` (timeline) to `toSec` carries the ramp value of its own timeline position plus
   `delta` frames (the ramp position of the timeline's frame 0): nothing skipped, repeated or zeroed by the head cap. */
function rampOk(fromSec, toSec, delta = 0) {
  const f = FakeMediaSource.last.sb.frames;
  const a = Math.ceil(fromSec * SR / 1024) * 1024, b = Math.floor(toSec * SR / 1024) * 1024;
  let n = 0;
  for (let k = a; k < b; k += 1024) { const e = f.get(k); assert.ok(e, 'missing frame at ' + k); assert.equal(e.v, (k + delta) / SCALE, 'timeline frame ' + k); n++; }
  return n;
}

/* ---------------- S2 / S3: the head first, the rest after the resume ---------------- */

test('S3 seek while playing onto audio already fetched: the run encodes only the head until the resume, then the rest; the audio is continuous', async () => {
  const w = await make(); const { p, el, reqs } = w;
  await bringUp(w);
  const t = el.currentTime + 5;
  assert.ok(p.cur.src.ready(Math.floor(t * SR), 3 * SR), 'the target and 3 s after it are fetched already');
  const n0 = reqs.length;
  p.seek(t);
  fillTimes(p);
  const f0 = Math.floor(t * SR);
  assert.ok(p.run.head, 'head cap in force');
  assert.ok(p.run.f <= f0 + HEAD * SR, 'fed ' + ((p.run.f - f0) / SR).toFixed(2) + ' s past the target (head ' + HEAD + ' s)');
  assert.ok(p.run.f >= f0 + (HEAD - 0.2) * SR, 'the head itself is fed at once: ' + ((p.run.f - f0) / SR).toFixed(2));
  assert.equal(p.run.head.held, true);
  assert.deepEqual(lastOf(p, 'restart'), Object.assign({}, lastOf(p, 'restart'), { at: +(f0 / SR).toFixed(3), why: 'seek', head: HEAD }));
  assert.equal(reqs.length, n0, 'no request: the head was fetched already');
  await wait(p, () => !p.resumePending);
  const lift = lastOf(p, 'head.lift');
  assert.equal(lift.why, 'resume');
  assert.equal(lift.held, true);
  assert.equal(p.run.head, null);
  assert.ok(traceOf(p, 'resume').length && p.traceLog.indexOf(lift) > p.traceLog.indexOf(lastOf(p, 'resume')), 'lifted at the resume');
  await wait(p, () => p.bufferedAhead() >= 8);   // the rest follows
  assert.ok(rampOk(t + 0.05, t + 7.5) > 300);
  assert.equal(p.state().paused, false);
});

test('S3 contrast, option off: the same seek feeds past the head in the same task (what the cap removes)', async () => {
  const w = await make({ opts: { seekHead: false } }); const { p, el } = w;
  await bringUp(w);
  const t = el.currentTime + 5, f0 = Math.floor(t * SR);
  p.seek(t);
  fillTimes(p);
  assert.equal(p.run.head, undefined);
  assert.ok(p.run.f > f0 + 4 * SR, 'fed ' + ((p.run.f - f0) / SR).toFixed(2) + ' s');
  assert.equal(traceOf(p, 'head.lift').length, 0);
  assert.deepEqual(Object.keys(lastOf(p, 'restart')).sort(), ['at', 't', 'type', 'why']);
});

test('S3 seek onto audio not fetched yet: the head is fed as it arrives, nothing past it before the resume', async () => {
  const w = await make({ lens: { 1: 150 } }); const { p, el } = w;
  await bringUp(w);
  const t = 120, f0 = t * SR;
  assert.ok(!p.cur.src.ready(f0, SR), 'target not fetched');
  p.seek(t);
  let maxF = 0;
  await wait(p, () => { if (p.run.head) maxF = Math.max(maxF, p.run.f); return !p.resumePending; });
  assert.ok(maxF <= f0 + HEAD * SR, 'fed ' + ((maxF - f0) / SR).toFixed(2) + ' s before the resume');
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  await wait(p, () => p.bufferedAhead() >= 8);
  assert.ok(rampOk(t + 0.05, t + 7.5) > 300);
});

/* ---------------- S5 / S6: track changes ---------------- */

test('S5 next() onto the prefetched track: committed in the call, seg true, no request for its first segment after the press, head until the resume', async () => {
  const w = await make({ opts: { seekHead: true } }); const { p, el, reqs } = w;
  await bringUp(w);
  const nt = p.nextTrack;
  assert.ok(nt && nt.state === 'ready' && nt.src.ready(0, 2 * SR), 'the prefetch holds track 1\'s first seconds');
  assert.equal(reqs.filter((r) => r.id === 2 && r.start === 0).length, 1, 'its first segment asked once, by the prefetch');
  const n0 = reqs.length;
  const pr = p.next();
  assert.equal(p.state().index, 1, 'committed in the call');
  assert.deepEqual(lastOf(p, 'jump'), Object.assign({}, lastOf(p, 'jump'), { to: 1, seg: true }));
  fillTimes(p);
  assert.ok(p.run.head && p.run.f <= HEAD * SR, 'fed ' + (p.run.f / SR).toFixed(2) + ' s');
  assert.equal(await pr, true);
  await wait(p, () => !p.resumePending);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  await wait(p, () => p.bufferedAhead() >= 8);
  assert.equal(reqs.slice(n0).filter((r) => r.id === 2 && (r.start === 0 || r.start === null)).length, 0, 'no info, no segment 0 after the press');
  assert.equal(p.cur.baseF, 0);
  assert.ok(rampOk(0.05, 7.5, w.offsets[2]) > 300);       // track 2's own ramp from its start (timeline 0 after the jump)
});

test('S5 cold jump (nothing prefetched): seg false; the head is fed as it arrives, nothing past it before the resume', async () => {
  const w = await make({ opts: { seekHead: true } }); const { p, el } = w;
  await bringUp(w);
  const pr = p.jumpTo(2);
  assert.equal(p.state().pendingIndex, 2);
  let maxF = 0;
  await wait(p, () => { if (p.index === 2 && p.run && p.run.head) maxF = Math.max(maxF, p.run.f); return p.index === 2 && !p.resumePending; });
  assert.equal(await pr, true);
  assert.deepEqual(lastOf(p, 'jump'), Object.assign({}, lastOf(p, 'jump'), { to: 2, seg: false }));
  assert.ok(maxF <= HEAD * SR, 'fed ' + (maxF / SR).toFixed(2) + ' s before the resume');
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  await wait(p, () => p.bufferedAhead() >= 8);
});

test('S6 both options: a warm hit carries hit warm and seg true, its head is the warm segment; no info or segment 0 again', async () => {
  const w = await make({ startIndex: 1, opts: { seekHead: true, warmPrevious: true } }); const { p, el, reqs } = w;
  await bringUp(w);
  p.tick();
  assert.ok(p.warm, 'warm started: ' + p.warmBlocked());
  await wait(p, () => p.warm && p.warm.state === 'ready' && !p.warm.src.flights.length);
  const n0 = reqs.length;
  const pr = p.previous();
  assert.equal(p.state().index, 0, 'committed in the call');
  assert.deepEqual(lastOf(p, 'jump'), Object.assign({}, lastOf(p, 'jump'), { to: 0, hit: 'warm', seg: true }));
  fillTimes(p);
  assert.ok(p.run.head && p.run.f <= HEAD * SR);
  assert.equal(await pr, true);
  await wait(p, () => !p.resumePending);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  await wait(p, () => p.bufferedAhead() >= 8);
  assert.deepEqual(reqs.slice(n0).filter((r) => r.id === 1 && (r.start === 0 || r.start === null)), [], 'neither info nor segment 0 again');
  assert.equal(p.cur.baseF, 0);
  assert.ok(rampOk(0.05, 7.5, w.offsets[1]) > 300);
});

test('S6 both options: a prefetch hit with a warm ready (the warm is dropped at the press), seg true, head until the resume', async () => {
  const w = await make({ startIndex: 1, opts: { seekHead: true, warmPrevious: true } }); const { p } = w;
  await bringUp(w);
  p.tick();
  await wait(p, () => p.warm && p.warm.state === 'ready' && !p.warm.src.flights.length);
  p.next();
  assert.equal(p.state().index, 2);
  assert.deepEqual(lastOf(p, 'jump'), Object.assign({}, lastOf(p, 'jump'), { to: 2, hit: 'prefetch', seg: true }));
  assert.equal(lastOf(p, 'warm.drop').why, 'press');
  fillTimes(p);
  assert.ok(p.run.head && p.run.f <= HEAD * SR);
  await wait(p, () => !p.resumePending);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
});

/* ---------------- S4: when the cap lifts without a resume; S2: when there is none ---------------- */

test('S4 pause during the head: the pause re-renders without a head; an intent turned paused lifts the cap (paused); S2 a seek while paused has no head', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  p.seek(el.currentTime + 5);
  fillTimes(p);
  assert.ok(p.run.head);
  /* The intent alone (the branch for any path that clears it without a new run). */
  const run = p.run;
  p.want = false; p.fill(); p.want = true;
  assert.equal(run.head, null);
  assert.equal(lastOf(p, 'head.lift').why, 'paused');
  await wait(p, () => !p.resumePending);
  p.seek(el.currentTime + 5);
  fillTimes(p);
  assert.ok(p.run.head);
  p.pause();                                      // re-renders at the anchor: a new run, no head on it
  assert.equal(lastOf(p, 'restart').why, 'anchor');
  assert.equal(p.run.head, undefined);
  await wait(p, () => !el.seeking && !p.drain && !p.queue.length);
  const nLift = traceOf(p, 'head.lift').length;
  p.seek(30);
  assert.deepEqual(Object.keys(lastOf(p, 'restart')).sort(), ['at', 't', 'type', 'why'], 'no head field');
  assert.equal(p.run.head, undefined);
  fillTimes(p);
  assert.equal(traceOf(p, 'head.lift').length, nLift);
});

test('S4 the resume does not come within seekHeadMaxMs: the cap lifts (timeout) and production goes on', async () => {
  const w = await make({ opts: { seekHead: true, seekHeadMaxMs: 100 } }); const { p, el } = w;
  await bringUp(w);
  const orig = p.readyToResume;
  p.readyToResume = () => false;                  // the resume is held back (e.g. a seek that does not land)
  const t = el.currentTime + 5, f0 = Math.floor(t * SR);
  p.seek(t);
  fillTimes(p);
  assert.ok(p.run.head && p.run.f <= f0 + HEAD * SR);
  await new Promise((r) => setTimeout(r, 120));
  p.fill();
  assert.equal(lastOf(p, 'head.lift').why, 'timeout');
  fillTimes(p);
  assert.ok(p.run.f > f0 + 4 * SR, 'production goes on: ' + ((p.run.f - f0) / SR).toFixed(2));
  p.readyToResume = orig;
  await wait(p, () => !p.resumePending);
});

test('S4 the page turning hidden during the head lifts it (hidden); S2 a seek on a hidden page has no head', async () => {
  const w = await make({ opts: { seekHead: true } }); const { p, el } = w;
  await bringUp(w);
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.document = doc;
  p.seek(el.currentTime + 5);
  fillTimes(p);
  const run = p.run;
  assert.ok(run.head);
  doc.visibilityState = 'hidden';
  p.fill();
  assert.ok(!run.head);
  assert.equal(lastOf(p, 'head.lift').why, 'hidden');
  await wait(p, () => !p.resumePending);
  p.seek(el.currentTime + 3);
  assert.equal(p.run.head, undefined, 'no head on a hidden page');
});

/* ---------------- S8: boundaries ---------------- */

test('S8 three tracks cut from one ramp, a seek 0.8 s before the first boundary (the head reaches into the next track): one continuous signal; each first segment asked once', async () => {
  const lens = { 1: 3 + 333 / SR, 2: 2 + 517 / SR, 3: 3 };
  const w = await make({ lens, opts: { seekHead: true } }); const { p, el, reqs, files, offsets } = w;
  const changes = [];
  p.addEventListener('trackchange', (e) => changes.push(e.detail.index));
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  el._t = 0.5; p.tick();
  await wait(p, () => p.nextTrack && p.nextTrack.state !== 'loading' && !p.pcmPool.active);
  el._t = 1; p.tick();
  p.seek(files[1] / SR - 0.8);
  fillTimes(p);
  assert.ok(p.run.head, 'head cap in force across the boundary');
  await wait(p, () => !p.resumePending);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  const end = offsets[3] + files[3];
  for (let t = el.currentTime; t < end / SR - 0.1; t += 0.25) {
    el._t = t; p.tick();
    await wait(p, () => !p.queue.length && (p.eos || p.appendedEnd >= Math.min(end, (t + 0.5) * SR)));
  }
  assert.ok(rampOk(files[1] / SR - 0.8 + 0.05, end / SR - 2 * 1024 / SR) > 150);
  assert.deepEqual(changes, [1, 2]);
  for (const id of [2, 3]) assert.equal(reqs.filter((r) => r.id === id && r.start === 0).length, 1, 'track ' + id + ' segment 0 asked once');
  assert.equal(FakeMediaSource.last.readyState, 'ended');
});

test('S8 natural boundary with the option on: no head (no restart), the next track is appended back to back, its first segment asked once', async () => {
  const lens = { 1: 3 + 333 / SR, 2: 2 + 517 / SR, 3: 3 };
  const w = await make({ lens, opts: { seekHead: true } }); const { p, el, reqs, files, offsets } = w;
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  const end = offsets[3] + files[3];
  for (let t = 0.1; t < end / SR - 0.1; t += 0.25) {
    el._t = t; p.tick();
    await wait(p, () => !p.queue.length && (p.eos || p.appendedEnd >= Math.min(end, (t + 0.5) * SR)));
  }
  assert.equal(traceOf(p, 'head.lift').length, 0);
  assert.ok(rampOk(0.1, end / SR - 2 * 1024 / SR) > 150);
  for (const id of [2, 3]) assert.equal(reqs.filter((r) => r.id === id && r.start === 0).length, 1);
});

/* ---------------- S10: PEQ switches ---------------- */

const PROF = { preampDb: -3, filters: [{ on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 1 }] };
const PROF2 = { preampDb: -5, filters: [{ on: true, kind: 'lowshelf', fc: 200, gainDb: 4, q: 0.7 }] };

/* One list of trace types and PEQ / playing events in the order they happened; at each 'resume' record, where the run
   was fed to (f) and whether its cap was still on. With fillAfter: ten fills in a microtask right after a PEQ restart
   (before the seek that follows it can land, so before any resume). */
function watchPeq(p, { fillAfter = true } = {}) {
  const seq = [], atResume = [];
  for (const type of ['peqswitch', 'peqeffective', 'playing']) p.addEventListener(type, () => seq.push(type));
  p.addEventListener('trace', (e) => {
    const d = e.detail;
    seq.push(d.type);
    if (fillAfter && d.type === 'restart' && /^peq/.test(d.why)) queueMicrotask(() => fillTimes(p));
    if (d.type === 'resume' && p.run) atResume.push({ f: p.run.f, head: !!p.run.head });
  });
  return { seq, atResume };
}

test('S10 PEQ switch while playing (re-rendered after its drain): head until the resume; peqswitch, drain, restart, resume, then peqeffective with playing', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  el._t = 6; p.tick();
  const { seq, atResume } = watchPeq(p);
  p.setProfile(PROF);
  await wait(p, () => seq.includes('peqeffective'));
  const r = lastOf(p, 'restart');
  assert.equal(r.why, 'peq.drain');
  assert.equal(r.head, HEAD);
  const f0 = Math.round(r.at * SR);
  assert.equal(atResume.length, 1);
  assert.ok(atResume[0].f <= f0 + HEAD * SR + 48, 'fed ' + ((atResume[0].f - f0) / SR).toFixed(2) + ' s before the resume');
  const lift = lastOf(p, 'head.lift');
  assert.equal(lift.why, 'resume');
  assert.equal(lift.held, true, 'the cap stopped the run at the head');
  const order = seq.filter((x) => ['peqswitch', 'peq.switch', 'drain', 'restart', 'resume', 'head.lift', 'peqeffective', 'playing'].includes(x));
  assert.deepEqual(order, ['peq.switch', 'peqswitch', 'drain', 'restart', 'resume', 'head.lift', 'peqeffective', 'playing']);
  await wait(p, () => p.bufferedAhead() >= 8);
  assert.equal(p.state().paused, false);
});

test('S10 contrast, option off: the same PEQ switch has fed past the head when it resumes', async () => {
  const w = await make({ opts: { seekHead: false, pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  el._t = 6; p.tick();
  const { seq, atResume } = watchPeq(p);
  p.setProfile(PROF);
  await wait(p, () => seq.includes('peqeffective'));
  const r = lastOf(p, 'restart');
  assert.deepEqual([r.why, r.head], ['peq.drain', undefined]);
  assert.ok(atResume[0].f > Math.round(r.at * SR) + 3 * SR, 'fed ' + ((atResume[0].f - Math.round(r.at * SR)) / SR).toFixed(2) + ' s');
  assert.equal(traceOf(p, 'head.lift').length, 0);
});

test('S10 PEQ switch while a seek waits to resume (no drain: re-rendered at once, why peq): head until the resume', async () => {
  const w = await make(); const { p, el } = w;
  await bringUp(w);
  const t = el.currentTime + 5;
  const { seq } = watchPeq(p, { fillAfter: false });
  p.seek(t);
  p.setProfile(PROF);
  const r = lastOf(p, 'restart');
  assert.deepEqual([r.why, r.head], ['peq', HEAD]);
  fillTimes(p);
  assert.ok(p.run.head && p.run.f <= Math.round(r.at * SR) + HEAD * SR + 48, 'fed ' + ((p.run.f - r.at * SR) / SR).toFixed(2));
  await wait(p, () => seq.includes('peqeffective'));
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
});

test('S10 PEQ switch whose measuring seek never completes (peq.timeout): head until the resume', async () => {
  const w = await make({ opts: { drainMaxSec: 0.1, pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  el._t = 6; p.tick();
  const { seq, atResume } = watchPeq(p);
  el.seekDelayMs = 20000;                          // the drain's seek (one-shot): never lands within the test
  p.setProfile(PROF);
  await wait(p, () => seq.includes('peqeffective'));
  assert.ok(seq.includes('drain.timeout'));
  const r = lastOf(p, 'restart');
  assert.deepEqual([r.why, r.head], ['peq.timeout', HEAD]);
  assert.ok(atResume[0].f <= Math.round(r.at * SR) + HEAD * SR + 48);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
});

test('S10 PEQ switch while paused: re-rendered as before, no head', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  p.pause();
  await wait(p, () => !p.drain && !el.seeking && !p.queue.length);
  const n = traceOf(p, 'restart').length;
  p.setProfile(PROF);
  const r = lastOf(p, 'restart');
  assert.equal(traceOf(p, 'restart').length, n + 1);
  assert.deepEqual(Object.keys(r).sort(), ['at', 't', 'type', 'why']);
  assert.equal(r.why, 'peq');
  assert.equal(p.run.head, undefined);
});

test('S10 PEQ switch on a hidden page: deferred as before, no restart; applied when visible, with the head', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.document = doc;
  await bringUp(w);
  el._t = 6; p.tick();
  const { seq } = watchPeq(p);
  doc.visibilityState = 'hidden'; p.visibilityChanged();
  const n = traceOf(p, 'restart').length;
  p.setProfile(PROF);
  assert.ok(seq.includes('peq.deferred') && p.state().peqDeferred);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(traceOf(p, 'restart').length, n, 'nothing re-rendered while hidden');
  doc.visibilityState = 'visible'; p.visibilityChanged();
  await wait(p, () => seq.includes('peqeffective'));
  assert.ok(seq.includes('peq.deferred.apply'));
  assert.deepEqual([lastOf(p, 'restart').why, lastOf(p, 'restart').head], ['peq.drain', HEAD]);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
});

test('S10 PEQ drain started on a visible page that turns hidden before it settles: the re-render has no head', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.document = doc;
  await bringUp(w);
  el._t = 6; p.tick();
  const { seq } = watchPeq(p);
  el.seekDelayMs = 30;
  p.setProfile(PROF);
  assert.ok(p.drain, 'measuring the drain');
  doc.visibilityState = 'hidden'; p.visibilityChanged();
  await wait(p, () => seq.includes('peqeffective'));
  const r = lastOf(p, 'restart');
  assert.deepEqual(Object.keys(r).sort(), ['at', 't', 'type', 'why']);
  assert.equal(r.why, 'peq.drain');
  assert.equal(traceOf(p, 'head.lift').length, 0);
});

test('S10 the audio after a PEQ switch is the same with the option on and off: every sample of both channels into the encoder, and the buffered AAC frames', async () => {
  /* Every encode() input, both channels, by encoder: the fake encoder keeps only the left channel's first sample per
     frame, so the comparison is made where the samples go in. */
  const inputs = new Map();
  const Enc = globalThis.AudioEncoder, origEncode = Enc.prototype.encode;
  Enc.prototype.encode = function (ad) {
    if (!inputs.has(this.id)) inputs.set(this.id, []);
    inputs.get(this.id).push({ ts: ad.timestamp, n: ad.numberOfFrames, data: Float32Array.from(ad.data) });
    return origEncode.call(this, ad);
  };
  const run = async (seekHead) => {
    /* drainMinSec 10: no fake drain counts, the re-render is at the switch position itself in both runs. */
    const w = await make({ opts: { seekHead, pauseKeepAlive: false, drainMinSec: 10 } }); const { p, el } = w;
    await bringUp(w);
    el._t = 6; p.tick();
    const { seq } = watchPeq(p);
    p.setProfile(PROF);
    await wait(p, () => seq.includes('peqeffective'));
    await wait(p, () => p.bufferedAhead() >= 8 && !p.queue.length);
    const r = lastOf(p, 'restart'), f = FakeMediaSource.last.sb.frames, out = [];
    for (let k = Math.floor(r.at * SR / 1024) * 1024; k < (r.at + 7) * SR; k += 1024) { const e = f.get(k); out.push(e ? e.v : null); }
    /* The new run's input, joined in time order (chunk sizes differ: the head cuts one short), its first 7 s per channel. */
    const list = inputs.get(p.run.enc.id).slice().sort((a, b) => a.ts - b.ts), N = 7 * SR, L = new Float32Array(N), R = new Float32Array(N);
    let o = 0;
    for (const c of list) { for (let i = 0; i < c.n && o + i < N; i++) { L[o + i] = c.data[i]; R[o + i] = c.data[c.n + i]; } o += c.n; if (o >= N) break; }
    const chunks = list.length;
    p.destroy(); live.delete(p);
    return { at: r.at, head: r.head, out, L, R, got: Math.min(o, N), chunks, sizes: list.slice(0, 6).map((c) => c.n) };
  };
  try {
    const on = await run(true), off = await run(false);
    assert.equal(on.head, HEAD); assert.equal(off.head, undefined);
    assert.equal(on.at, off.at);
    assert.equal(on.got, 7 * SR); assert.equal(off.got, 7 * SR);
    assert.notDeepEqual(on.sizes, off.sizes, 'the chunking differs (the head cut one chunk short): ' + JSON.stringify([on.sizes, off.sizes]));
    let diffs = 0;
    for (let i = 0; i < 7 * SR; i++) if (on.L[i] !== off.L[i] || on.R[i] !== off.R[i]) diffs++;
    assert.equal(diffs, 0, 'samples that differ (of ' + 7 * SR + ' per channel)');
    assert.ok(on.out.length > 300 && !on.out.includes(null), 'frames ' + on.out.length);
    assert.deepEqual(on.out, off.out);
    const k0 = Math.ceil(on.at * SR / 1024) * 1024;
    assert.notEqual(on.out[10], (k0 + 9 * 1024) / SCALE, 'the PEQ is applied (not the bare ramp)');
  } finally { Enc.prototype.encode = origEncode; }
});

/* ---------------- S11: commands inside a head.lift listener ---------------- */

/* Review 2026-11-27: the lift record was dispatched inside fill()'s feeding loop; a listener that switched the run (PEQ,
   seek) let the outer fill go on with the old run: the old run's encoded packets still waiting to be handed over went
   into the new queue and appendedEnd moved past the new run's audio at the target (then skipped: buffer from 6.1 s,
   element waiting at 5.0 s for good); a listener that destroyed the player gave a null dereference.
   timeout: deterministic. After the seek only microtasks run (the encoder's output lands: the old run holds packets not
   handed over yet, they are handed over at the end of the next fill), then the cap's start is moved back, and the next
   fill() lifts it (timeout) at the top of its loop, before that hand-over. resume: the lift in tryResume. */
async function liftListener({ why, act }) {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  let fired = 0, err = null, pendingAtLift = null, afterFill = null;
  p.addEventListener('trace', (e) => {
    if (e.detail.type !== 'head.lift' || e.detail.why !== why || fired++) return;
    pendingAtLift = p.run ? p.run.pending.length : null;
    try { act(p); } catch (x) { err = x; }
  });
  p.seek(5);
  if (why === 'timeout') {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.ok(p.run.head && p.run.pending.length > 0, 'packets waiting: ' + (p.run && p.run.pending.length));
    p.run.head.at = -1e9;
    try { p.fill(); } catch (x) { err = x; }
    assert.equal(fired, 1, 'lifted in that fill');
    /* Synchronously after that fill (the new run's own output lands in later microtasks): what is held and queued. */
    if (p.run && !p.destroyed) afterFill = { appendedEnd: p.appendedEnd, runStart: p.run.W + p.run.baseF, held: p.held.length,
      appends: p.queue.filter((o) => o.type === 'append').length };
  }
  return { w, p, el, fired: () => fired, err: () => err, pendingAtLift: () => pendingAtLift, afterFill: () => afterFill };
}

for (const why of ['timeout', 'resume']) {
  test(`S11 a head.lift (${why}) listener that switches PEQ: no packet of the old run is appended, playback resumes with the new run's audio`, async () => {
    const { p, el, fired, err, pendingAtLift, afterFill } = await liftListener({ why, act: (p) => p.setProfile(PROF) });
    if (why === 'timeout') {
      /* Right after the fill whose lift listener re-rendered: nothing of the old run was handed over (the old run had
         packets waiting), so nothing is held or queued for appending and appendedEnd is the new run's start. */
      const a = afterFill();
      assert.ok(pendingAtLift() > 0, 'the old run had packets waiting');
      assert.deepEqual({ held: a.held, appends: a.appends }, { held: 0, appends: 0 });
      assert.equal(a.appendedEnd, a.runStart, 'appendedEnd ' + (a.appendedEnd / SR).toFixed(3) + ' run start ' + (a.runStart / SR).toFixed(3));
    }
    await wait(p, () => fired() && !p.resumePending && !p.drain && p.state().ready && !el.paused);
    assert.equal(err(), null);
    const r = lastOf(p, 'restart');
    assert.match(r.why, /^peq/);
    const b = FakeMediaSource.last.sb.buffered;
    assert.ok(b.length && b.start(0) <= el.currentTime + 0.01 && el.currentTime < b.end(0), 'buffer ' + (b.length ? b.start(0).toFixed(3) + '–' + b.end(0).toFixed(3) : 'none') + ' at ' + el.currentTime.toFixed(3));
    el._t = el.currentTime + 1; p.tick();
    await wait(p, () => p.bufferedAhead() >= 5);
    /* Every buffered frame from the re-render position on comes from the newest encoder (no old-run packet). */
    const f = FakeMediaSource.last.sb.frames, encs = new Set();
    for (const [k, e] of f) if (k >= Math.ceil(r.at * SR / 1024) * 1024) encs.add(e.enc);
    assert.equal(encs.size, 1, 'encoders in the buffer after the re-render: ' + [...encs].join(','));
  });

  test(`S11 a head.lift (${why}) listener that seeks: playback resumes at the new target with its own audio`, async () => {
    const { p, el, fired, err } = await liftListener({ why, act: (p) => p.seek(20) });
    await wait(p, () => fired() && !p.resumePending && p.state().ready && !el.paused);
    assert.equal(err(), null);
    assert.ok(Math.abs(el.currentTime - 20) < 0.3, 'at ' + el.currentTime);
    await wait(p, () => p.bufferedAhead() >= 5);
    assert.ok(rampOk(20.05, 24.5) > 150);
  });

  test(`S11 a head.lift (${why}) listener that destroys the player: no exception, nothing more happens`, async () => {
    const { p, fired, err } = await liftListener({ why, act: (p) => p.destroy() });
    await wait(p, () => fired() > 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(err(), null);
    assert.equal(p.destroyed, true);
  });
}

test('S11 a resume listener that switches PEQ (a new run with its own head): the outer resume does not lift the new run', async () => {
  const w = await make({ opts: { pauseKeepAlive: false } }); const { p, el } = w;
  await bringUp(w);
  let snap = null, done = false;
  p.addEventListener('trace', (e) => {
    if (e.detail.type !== 'resume' || done) return;
    done = true;
    p.setProfile(PROF);                           // element still paused here: re-rendered at once (peq), with a head
    const run = p.run;
    queueMicrotask(() => { snap = { same: p.run === run, head: !!run.head, lifts: traceOf(p, 'head.lift').map((x) => x.why) }; });
  });
  p.seek(5);
  await wait(p, () => snap);
  assert.equal(snap.same, true);
  assert.ok(traceOf(p, 'restart').some((r) => r.why === 'peq' && r.head === HEAD), 'the listener re-rendered with a head');
  assert.deepEqual(snap.lifts, [], 'the seek\'s run went with the re-render, the new run keeps its head: ' + snap.lifts);
  assert.equal(snap.head, true);
});

/* ---------------- S4: the end of the playlist inside the head ---------------- */

test('S4 a seek 1 s before the end of the last track: the cap lifts (end), the end padding and the end of stream follow', async () => {
  const w = await make({ n: 1, lens: { 1: 30 } }); const { p, el } = w;
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  el._t = 2.5; p.tick();
  await wait(p, () => p.bufferedAhead() >= 10 && !p.pcmPool.active);
  p.seek(29);
  await wait(p, () => traceOf(p, 'head.lift').length > 0);
  const lift = lastOf(p, 'head.lift');
  assert.equal(lift.why, 'end');
  await wait(p, () => !p.resumePending && FakeMediaSource.last.readyState === 'ended');
  assert.ok(traceOf(p, 'endpad.appended').length >= 1);
  assert.equal(p.run.head, null);
});

/* ---------------- S2: option values ---------------- */

test('S2 option values: seekHeadSec below the resume threshold is raised (0.1 → 0.5, resumes without waiting for the timeout); bad values fall back; the head scales with a rate above 1', async () => {
  const w = await make({ opts: { seekHeadSec: 0.1, seekHeadMaxMs: 5000 } }); const { p, el } = w;
  await bringUp(w);
  const t0 = performance.now();
  p.seek(el.currentTime + 5);
  assert.equal(lastOf(p, 'restart').head, 0.5);
  await wait(p, () => !p.resumePending);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  assert.ok(performance.now() - t0 < 1000, 'resumed after ' + Math.round(performance.now() - t0) + ' ms');
  for (const [v, want] of [[NaN, 1000], [Infinity, 1000], [-5, 1000], [0, 1000], ['x', 1000], [250, 250], [1e9, 10000], [1, 100], [50, 100], [Number.MIN_VALUE, 100]]) { p.o.seekHeadMaxMs = v; assert.equal(p.headMaxMs(), want, 'seekHeadMaxMs ' + v); }
  for (const [v, want] of [[NaN, 1.5], [Infinity, 1.5], [-1, 1.5], [0, 1.5], [2, 2], [0.2, 0.5], [1e308, 150], [Number.MAX_VALUE, 150]]) { p.o.seekHeadSec = v; assert.equal(p.headSec(), want, 'seekHeadSec ' + v); }
  p.o.seekHeadSec = 1.5;
  p.setPlaybackRate(2);
  assert.equal(p.headSec(), 3);
  p.o.seekHeadSec = 1e308; p.setPlaybackRate(4);
  assert.equal(p.headSec(), 150, 'no Infinity after the rate');
  p.o.seekHeadSec = 1.5; p.setPlaybackRate(2);
  p.setPlaybackRate(0.5);
  assert.equal(p.headSec(), 1.5, 'not shortened below 1×');
});

/* ---------------- S6: fetching after a warm hit ---------------- */

test('S6 both options, warm hit: the cap limits encoding only; the segments after the warm one (2 s, 12 s) are asked in the same call, before the resume', async () => {
  const w = await make({ startIndex: 1, opts: { warmPrevious: true } }); const { p, reqs } = w;
  await bringUp(w);
  p.tick();
  await wait(p, () => p.warm && p.warm.state === 'ready' && !p.warm.src.flights.length);
  let atResume = null;
  p.addEventListener('trace', (e) => { if (e.detail.type === 'resume' && atResume == null) atResume = reqs.length; });
  const n0 = reqs.length;
  p.previous();
  const inCall = reqs.slice(n0).filter((r) => r.id === 1).map((r) => r.start);
  assert.deepEqual(inCall, [2 * SR, 12 * SR], 'asked in the call');
  assert.ok(p.run.head, 'while encoding is capped');
  await wait(p, () => atResume != null);
  assert.ok(atResume >= n0 + 2);
});

/* ---------------- final round (2026-11-27): no lift inside restart(); the end of the last track; seg ---------------- */

test('S4 no head.lift inside the restart that set the cap, even with seekHeadMaxMs at its smallest and a slow start', async () => {
  const w = await make({ opts: { seekHeadMaxMs: Number.MIN_VALUE } }); const { p, el } = w;
  await bringUp(w);
  assert.equal(p.headMaxMs(), 100);
  /* 120 ms pass between the cap being set and its first fill (a busy page: here a restart-record listener that only
     waits, no engine call): that fill already sees the timeout passed. */
  let inSeek = false, liftsInSeek = 0;
  p.addEventListener('trace', (e) => {
    if (!inSeek) return;
    if (e.detail.type === 'restart') { const t = performance.now(); while (performance.now() - t < 120) { /* busy */ } }
    if (e.detail.type === 'head.lift') liftsInSeek++;
  });
  try { inSeek = true; p.seek(el.currentTime + 5); } finally { inSeek = false; }
  assert.equal(liftsInSeek, 0, 'lifts inside seek()');
  assert.ok(p.run.head && p.run.head.armed, 'the cap is in force after the call');
  p.fill();
  assert.equal(lastOf(p, 'head.lift').why, 'timeout', 'the next fill lifts it');
  await wait(p, () => !p.resumePending);
});

for (const at of [28.5, 28.52]) {
  test(`S4 a seek to ${at} s on a 30 s single track (the head reaches or just passes its end), the seek landing late: the cap lifts (end) once the content is fed, the end of stream follows before the seek lands`, async () => {
    const w = await make({ n: 1, lens: { 1: 30 } }); const { p, el } = w;
    p.play(); await wait(p, () => !el.paused && !p.resumePending);
    el._t = 2.5; p.tick();
    await wait(p, () => p.bufferedAhead() >= 10 && !p.pcmPool.active);
    el.seekDelays = [1000000, 1000000];          // the element's next seeks do not land within the test (unref'd timers)
    p.seek(at);
    await wait(p, () => traceOf(p, 'head.lift').length > 0, 2000);
    const lift = lastOf(p, 'head.lift');
    assert.equal(lift.why, 'end');
    assert.ok(lift.ms < 900, 'lifted after ' + lift.ms + ' ms (not the timeout)');
    assert.ok(el.seeking, 'the seek has not landed');
    await wait(p, () => p.eos && !p.queue.length, 2000);
    assert.ok(traceOf(p, 'endpad.appended').length >= 1);
  });
}

test('S7 seg uses the cap\'s own head: at rate 2 (head 3 s) a warm hit holding only a 2 s segment has seg false, a prefetch hit holding 22 s has seg true', async () => {
  const w = await make({ startIndex: 1, opts: { warmPrevious: true } }); const { p } = w;
  await bringUp(w);
  p.setPlaybackRate(2);
  assert.equal(p.headSec(), 3);
  p.tick();
  await wait(p, () => p.warm && p.warm.state === 'ready' && !p.warm.src.flights.length);
  p.previous();
  assert.deepEqual(lastOf(p, 'jump'), Object.assign({}, lastOf(p, 'jump'), { to: 0, hit: 'warm', seg: false }));
  assert.equal(lastOf(p, 'restart').head, 3);
  await wait(p, () => !p.resumePending);
  const w2 = await make({ opts: { warmPrevious: true } }); const p2 = w2.p;
  await bringUp(w2);
  p2.setPlaybackRate(2);
  await wait(p2, () => p2.nextTrack && p2.nextTrack.src && p2.nextTrack.src.ready(0, 3 * SR));
  p2.next();
  assert.deepEqual(lastOf(p2, 'jump'), Object.assign({}, lastOf(p2, 'jump'), { to: 1, hit: 'prefetch', seg: true }));
});
