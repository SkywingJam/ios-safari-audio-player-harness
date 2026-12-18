// warmPrevious (README「上一首预热」, W1–W10): with the option off nothing changes; with it on the previous PCM track's
// info and first segment are prepared in their own slot, used by previous() / jumpTo() like a prefetched next track.
// Fakes only (fakes.mjs, pcm-fake.mjs); the element clock is moved by hand (el._t), ticks are called by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { installFakes, settle, FakeAudio, FakeMediaSource, FakeSourceBuffer, parseSegment } from './fakes.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { makeFakePcm } = await import('./pcm-fake.mjs');

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); appendSink = null; });

const sha = (x) => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 16);
/* Every appendBuffer payload (init segment included) goes to appendSink while a test sets it, parsed: the fake
   encoder's frames carry a process-wide encoder number, numbered here by first appearance within the sink so that runs
   in one process compare. hashAppends(): one hash per append. */
let appendSink = null;
const origAppend = FakeSourceBuffer.prototype.appendBuffer;
FakeSourceBuffer.prototype.appendBuffer = function (d) {
  if (appendSink) { const seg = parseSegment(d); appendSink.push(seg.init ? { init: true } : { base: seg.base, frames: seg.frames.map((f) => { const v = new DataView(f.buffer, f.byteOffset); return [v.getUint32(0), v.getFloat32(4)]; }) }); }
  return origAppend.call(this, d);
};
const hashAppends = (list) => {
  const ids = new Map();
  return list.map((a) => sha(a.init ? 'init' : [a.base, a.frames.map(([e, v]) => [ids.has(e) ? ids.get(e) : (ids.set(e, ids.size), ids.size - 1), v])]));
};
const wait = async (p, cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
};
const quiet = async (p, el) => {
  /* Settled for 8 rounds in a row: no pending change or transaction, no SourceBuffer work, no request in flight (so
     responses never land across a step and later fills start nothing new). */
  const idle = () => p.state().pendingIndex == null && !el.seeking && !p.resumePending && !p.queue.length && !(p.sb && p.sb.updating) &&
    p.pcmPool.active === 0 && p.opening.size === 0;
  const t0 = Date.now();
  for (let calm = 0; calm < 8;) {
    if (Date.now() - t0 > 4000) assert.fail('not settled');
    p.fill(); await new Promise((r) => setTimeout(r, 3));
    calm = idle() ? calm + 1 : 0;
  }
};

/* ---------------- W1: option off = as before ---------------- */

/* A fixed scenario on three 30 s PCM tracks: load, play, prefetch, next() onto the prefetched track, a cold previous(),
   a 409 on the current track, a seek near the end and the playhead crossing into the next track. Recorded: every request
   (path, query, how it ended), a hash of every appendBuffer payload in order, every event the player dispatches (trace
   records without their time stamps and wall-clock durations). */
async function fixedScenario(opts) {
  /* MMS streaming fixed (no endstreaming at 30 s ahead): where production pauses would otherwise depend on when the
     fake's streaming event lands, and with it whether one more segment is asked before or after a step. */
  FakeMediaSource.staticStreaming = true;
  try { return await scenarioBody(opts); } finally { FakeMediaSource.staticStreaming = false; }
}
async function scenarioBody(opts) {
  const fake = makeFakePcm({ 1: SR * 30, 2: SR * 30, 3: SR * 30 });
  const reqs = [];
  const fetch = async (url, init = {}) => {
    const r = { url, end: 'pending' }; reqs.push(r);
    try { const res = await fake.fetch(url, init); r.end = res.status; return res; } catch (e) { r.end = e.name; throw e; }
  };
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: { fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } }, opts));
  live.add(p);
  const events = [], appends = [];
  const VOLATILE = new Set(['t', 'ms', 'wallMs', 'lateMs', 'adb', 'hdrMs']);
  for (const type of ['play', 'pause', 'trackchange', 'trackpending', 'ended', 'error', 'preparing', 'sourcechanged', 'waiting', 'statuschange', 'playblocked', 'peqswitch', 'peqeffective', 'trace']) {
    p.addEventListener(type, (e) => {
      const d = e.detail || {}, o = {};
      for (const [k, v] of Object.entries(d)) if (!VOLATILE.has(k) && !(v instanceof Error) && !(k === 'track')) o[k] = v;
      events.push(type === 'trace' ? ['trace', o] : [type, o]);
    });
  }
  appendSink = appends;
  await p.setPlaylist([1, 2, 3].map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  await quiet(p, el);
  p.play(); await quiet(p, el);
  el._t = 2.5; p.tick(); await wait(p, () => p.nextTrack && p.nextTrack.state !== 'loading'); await quiet(p, el);
  el._t = 12; p.tick(); await quiet(p, el);
  await p.next(); await quiet(p, el);                       // onto the prefetched track 2
  el._t = p.base + 4; p.tick(); await quiet(p, el);         // prefetches track 3; (option on: warms track 1)
  el._t = p.base + 14; p.tick(); await quiet(p, el);
  el._t = p.base + 1; p.tick(); await quiet(p, el);
  await p.previous(); await quiet(p, el);                   // back to track 1 (cold with the option off)
  el._t = p.base + 3; p.tick(); await quiet(p, el);
  el._t = p.base + 19; p.tick(); await quiet(p, el);        // the PCM before 9 s is dropped (pcmKeepBehindSec)
  fake.versions.set('1', 'v2');                             // the file is replaced: the next segment answers 409
  p.seek(2); await wait(p, () => events.some((e) => e[0] === 'sourcechanged')); await quiet(p, el);
  p.seek(28); await quiet(p, el);
  const b0 = p.base;                                        // track 1's base: the playhead walks into track 2
  for (const t of [28.5, 29.5, 30.3, 31]) { el._t = b0 + t; p.tick(); await quiet(p, el); }
  return { reqs: reqs.map((r) => r.url.replace(/^.*\/files\//, '') + ' ' + r.end), appends: hashAppends(appends), events, index: p.state().index, p };
}

test('W1 option off: the fixed scenario gives the same requests, appends and events as before the change', async () => {
  const r = await fixedScenario({});
  /* Events other than trace in their exact order; trace records as a sorted list (the order of two records within one
     step, e.g. sb.append.first against next.append, depends on when the fake's timers land, before the change too). */
  const ext = r.events.filter((e) => e[0] !== 'trace'), tr = r.events.filter((e) => e[0] === 'trace').map((e) => JSON.stringify(e[1])).sort();
  const got = { reqs: sha(r.reqs), appends: sha(r.appends), events: sha(ext), trace: sha(tr), counts: [r.reqs.length, r.appends.length, ext.length, tr.length], index: r.index };
  if (process.env.WARM_PRINT) console.log(JSON.stringify(got));
  if (process.env.WARM_DUMP) (await import('node:fs')).writeFileSync(process.env.WARM_DUMP, r.reqs.join('\n') + '\n' + r.events.map((e) => JSON.stringify(e)).join('\n'));
  assert.deepEqual(got, BEFORE);
});

/* Recorded on main (5b74057, before warmPrevious existed) with WARM_PRINT=1. */
const BEFORE = { reqs: 'eecf761385edeeb8', appends: '7dee10592ff43339', events: '76b30cd44ba75801', trace: '28d633b27549dc90', counts: [31, 104, 20, 95], index: 1 };

/* seekHead (README「跳转后先出头段」S1) lives in the same fixed scenario: with it off (here set explicitly, its other
   options too) the scenario is the one recorded before either option existed; with warmPrevious on, it is the one recorded
   on main 0e2147b with warmPrevious on (before seekHead). */
const digest = (r) => {
  const ext = r.events.filter((e) => e[0] !== 'trace'), tr = r.events.filter((e) => e[0] === 'trace').map((e) => JSON.stringify(e[1])).sort();
  return { reqs: sha(r.reqs), appends: sha(r.appends), events: sha(ext), trace: sha(tr), counts: [r.reqs.length, r.appends.length, ext.length, tr.length], index: r.index };
};
test('S1 seekHead off (set explicitly): the fixed scenario gives the same requests, appends and events as before', async () => {
  assert.deepEqual(digest(await fixedScenario({ seekHead: false, seekHeadSec: 1.5, seekHeadMaxMs: 1000 })), BEFORE);
});
/* S1 for PEQ switches (README S10): a fixed scenario with every kind of PEQ switch (while playing: drain then re-render;
   while a seek waits to resume: at once; while paused; on the next track), recorded the same way. drainMinSec 10: no fake
   drain counts (the re-render is at the switch position whatever the timers did), so the scenario does not depend on
   how fast the machine runs. PEQ_BEFORE was recorded on main 0e2147b (before seekHead) with WARM_PRINT=1. */
const PROF = { preampDb: -3, filters: [{ on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 1 }] };
const PROF2 = { preampDb: -5, filters: [{ on: true, kind: 'lowshelf', fc: 200, gainDb: 4, q: 0.7 }] };
async function peqScenario(opts) {
  FakeMediaSource.staticStreaming = true;
  try { return await peqBody(opts); } finally { FakeMediaSource.staticStreaming = false; }
}
async function peqBody(opts) {
  const fake = makeFakePcm({ 1: SR * 30, 2: SR * 30, 3: SR * 30 });
  const reqs = [];
  const fetch = async (url, init = {}) => {
    const r = { url, end: 'pending' }; reqs.push(r);
    try { const res = await fake.fetch(url, init); r.end = res.status; return res; } catch (e) { r.end = e.name; throw e; }
  };
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, drainMinSec: 10, pcm: { fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } }, opts));
  live.add(p);
  const events = [], appends = [];
  const VOLATILE = new Set(['t', 'ms', 'wallMs', 'lateMs', 'adb', 'evMs', 'at0', 'at1', 'firstCt', 'late', 'hdrMs']);
  for (const type of ['play', 'pause', 'trackchange', 'trackpending', 'ended', 'error', 'preparing', 'sourcechanged', 'waiting', 'statuschange', 'playblocked', 'peqswitch', 'peqeffective', 'trace']) {
    p.addEventListener(type, (e) => {
      const d = e.detail || {}, o = {};
      for (const [k, v] of Object.entries(d)) if (!VOLATILE.has(k) && !(v instanceof Error) && !(k === 'track')) o[k] = v;
      events.push(type === 'trace' ? ['trace', o] : [type, o]);
    });
  }
  appendSink = appends;
  await p.setPlaylist([1, 2, 3].map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  await quiet(p, el);
  p.play(); await quiet(p, el);
  el._t = 2.5; p.tick(); await wait(p, () => p.nextTrack && p.nextTrack.state !== 'loading'); await quiet(p, el);
  el._t = 6; p.tick(); await quiet(p, el);
  p.setProfile(PROF); await quiet(p, el);                   // while playing: drain, then re-render (peq.drain)
  el._t = 9; p.tick(); await quiet(p, el);
  p.seek(15); p.setProfile(PROF2); await quiet(p, el);      // while the seek waits to resume: at once (peq)
  el._t = 17; p.tick(); await quiet(p, el);
  p.pause(); await quiet(p, el);
  p.setProfile(PROF); await quiet(p, el);                   // paused (into the keep-alive silence: applied at resume)
  p.play(); await quiet(p, el);
  el._t = p.base + 19; p.tick(); await quiet(p, el);
  await p.next(); await quiet(p, el);
  el._t = p.base + 3; p.tick(); await quiet(p, el);
  p.setProfile(null); await quiet(p, el);                   // bypass, on the next track
  return { reqs: reqs.map((r) => r.url.replace(/^.*\/files\//, '') + ' ' + r.end), appends: hashAppends(appends), events, index: p.state().index, p };
}
const PEQ_BEFORE = { reqs: 'd08675106401a582', appends: '463fc3f384b74797', events: '28a69ce77b624e01', trace: 'ea17cbefcec2d25a', counts: [14, 94, 21, 89], index: 1 };
test('S1 seekHead off (set explicitly): the PEQ fixed scenario gives the same requests, appends and events as before', async () => {
  const got = digest(await peqScenario({ seekHead: false, seekHeadSec: 1.5, seekHeadMaxMs: 1000 }));
  if (process.env.WARM_PRINT) console.log('PEQ ' + JSON.stringify(got));
  assert.deepEqual(got, PEQ_BEFORE);
});
test('S1 the PEQ fixed scenario goes through the PEQ restarts: with seekHead on they carry the head', async () => {
  const r = await peqScenario({ seekHead: true });
  const restarts = r.events.filter((e) => e[0] === 'trace' && e[1].type === 'restart').map((e) => e[1].why + (e[1].head ? '+head' : ''));
  if (process.env.WARM_PRINT) console.log('RESTARTS ' + restarts.join(','));
  for (const why of ['peq.drain+head', 'peq+head']) assert.ok(restarts.includes(why), why + ' in ' + restarts.join(','));
  assert.notDeepEqual(digest(r), PEQ_BEFORE);
});
/* Recorded on main 0e2147b (warmPrevious, before seekHead) with WARM_PRINT=1; the same three times there and here. */
const WARM_BEFORE = { reqs: 'eecf761385edeeb8', appends: '64b6cb604d062c02', events: '156b6c9ab1c3949c', trace: '8799abed0f6271ff', counts: [31, 104, 20, 98], index: 1 };
test('S1 seekHead off (set explicitly) with warmPrevious on: the fixed scenario as on main before seekHead', async () => {
  const got = digest(await fixedScenario({ warmPrevious: true, warmMinAheadSec: 0, seekHead: false, seekHeadSec: 1.5 }));
  if (process.env.WARM_PRINT) console.log('WARMON ' + JSON.stringify(got));
  assert.deepEqual(got, WARM_BEFORE);
  assert.ok(got.counts[3] > BEFORE.counts[3], 'warmPrevious records in the scenario: ' + got.counts);
});


/* ---------------- helpers with the option on ---------------- */

const { PcmError } = await import('../src/sources.js');
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
});
const answer = (status, code) => ({ ok: false, status, headers: { get: (k) => (k === 'Retry-After' && status === 503 ? '1' : null) }, json: async () => ({ code }) });

/* n PCM files (60 s each unless lens says otherwise), the list started at startIndex (1: track 0 is the previous one).
   Every request is recorded ({ id, kind, start, version, nth, cur, end, aborted }); hook(r) may answer one request
   differently: { delay, hang, network, status, code }. others(): the most requests of tracks other than the current one
   that were in flight at once (aborted ones not counted: the engine has let them go). */
async function makeWarm({ n = 3, startIndex = 1, lens = {}, opts = {}, pcm = {}, hook = null } = {}) {
  const files = {}; for (let i = 1; i <= n; i++) files[i] = SR * (lens[i] || 60);
  const fake = makeFakePcm(files, { delayMs: (u) => (/\/info/.test(u) ? 5 : 2) });
  const reqs = [], flying = new Set(), nth = {};
  let p = null, maxOthers = 0, maxWithWarm = 0;
  const fetch = async (url, init = {}) => {
    const m = /files\/(\d+)\/pcm(\/info)?/.exec(url), q = new URL(url, 'http://x').searchParams;
    const r = { id: +m[1], kind: m[2] ? 'info' : 'pcm', start: m[2] ? null : +q.get('start'), version: q.get('version'), end: 'pending', aborted: false };
    r.nth = nth[r.kind + r.id] = (nth[r.kind + r.id] || 0) + 1;
    r.cur = p && p.cur ? p.cur.index + 1 : null;
    reqs.push(r); flying.add(r);
    if (init.signal) init.signal.addEventListener('abort', () => { r.aborted = true; }, { once: true });
    let o = 0; for (const x of flying) if (!x.aborted && x.id !== r.cur) o++;
    maxOthers = Math.max(maxOthers, o);
    /* The same, only at moments when a request of track 0 (the warm one while it is not current) is in flight. */
    let wf = false; for (const x of flying) if (!x.aborted && x.id === 1 && x.cur !== 1) wf = true;
    if (wf) maxWithWarm = Math.max(maxWithWarm, o);
    try {
      const h = (hook && hook(r)) || {};
      if (h.delay) await sleep(h.delay, init.signal);
      if (h.hang) await sleep(1e9, init.signal);
      if (h.network) throw new TypeError('network error (fake)');
      if (h.status) { r.end = h.status; return answer(h.status, h.code || 'x'); }
      const res = await fake.fetch(url, init); r.end = res.status; return res;
    } catch (e) { r.end = e.name; throw e; } finally { flying.delete(r); }
  };
  p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, warmPrevious: true,
    pcm: Object.assign({ fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 }, pcm) }, opts));
  live.add(p);
  const ev = [];
  for (const type of ['error', 'sourcechanged', 'preparing', 'trackchange', 'trackpending', 'pause', 'play']) p.addEventListener(type, (e) => ev.push({ type, detail: e.detail }));
  const appends = appendSink = [];
  await p.setPlaylist(Object.keys(files).map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })), { startIndex });
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  return { p, el, reqs, ev, fake, files, appends, others: () => maxOthers, withWarm: () => maxWithWarm, flying };
}
const traceOf = (p, type) => p.traceLog.filter((e) => e.type === type);
const lastJump = (p) => traceOf(p, 'jump').pop();

/* Play, cross prefetchAfterSec (the next track's prefetch starts there, as before) and fill until `ahead` seconds are
   buffered past the playhead. No tick after that: the test's own tick decides the warm. */
async function bringUp(w, { at = 2.5, ahead = 11 } = {}) {
  const { p, el } = w;
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  el._t = at; p.tick();
  await wait(p, () => p.bufferedAhead() >= ahead && !p.upcoming.some((t) => t.state === 'loading') && p.pcmPool.active === 0 && !p.opening.size);
}
/* The warm started by a tick has its info and its first segment. */
async function warmed(w) {
  const { p } = w;
  p.tick();
  assert.ok(p.warm, 'a warm started: ' + p.warmBlocked());
  await wait(p, () => p.warm && p.warm.state === 'ready' && p.warm.src.segs.length > 0 && !p.warm.src.flights.length);
}

/* ---------------- W4: a hit commits in the call ---------------- */

test('W4 hit: previous() onto the warm track commits in the same call; no info is asked after the press; its audio is its own', async () => {
  const w = await makeWarm(); const { p, el, reqs } = w;
  await bringUp(w); await warmed(w);
  assert.equal(p.warm.index, 0);
  assert.deepEqual(reqs.filter((r) => r.id === 1).map((r) => [r.kind, r.start, r.end]), [['info', null, 200], ['pcm', 0, 200]], 'warm = info + first segment');
  const n0 = reqs.length;
  const pr = p.previous();
  assert.equal(p.state().index, 0, 'committed in the call');
  assert.equal(p.state().pendingIndex, null);
  assert.equal(p.warm, null);
  assert.equal(lastJump(p).hit, 'warm');
  assert.equal(await pr, true);
  await wait(p, () => p.appendedEnd >= 4 * SR && !p.queue.length);
  const after = reqs.slice(n0);
  assert.equal(after.filter((r) => r.kind === 'info').length, 0, 'no info after the press');
  assert.ok(after.some((r) => r.id === 1 && r.kind === 'pcm' && r.start > 0), 'its PCM goes on from the warm segment');
  assert.ok(!after.some((r) => r.id === 1 && r.start === 0), 'the warm segment is not asked again');
  assert.equal(p.duration, 60);
  const f = FakeMediaSource.last.sb.frames, fadeEnd = Math.round(0.008 * SR);
  let checked = 0;
  for (const [k, e] of f) if (k >= fadeEnd + 1024 && k + 1024 <= 3.5 * SR) { assert.equal(e.v, k / SCALE, 'frame ' + k); checked++; }
  assert.ok(checked > 100, 'checked ' + checked + ' frames of the new track');
  assert.equal(el.paused, false);
});

test('W4 hit field of the jump record: warm (jumpTo), prefetch (next onto the prefetched track), none (cold)', async () => {
  const w = await makeWarm({ n: 3 }); const { p, el, reqs } = w;
  await bringUp(w); await warmed(w);
  const n0 = reqs.length;
  const pr = p.jumpTo(0);
  assert.equal(p.state().index, 0, 'jumpTo commits in the call too');
  assert.equal(await pr, true);
  assert.equal(lastJump(p).hit, 'warm');
  assert.equal(reqs.slice(n0).filter((r) => r.kind === 'info').length, 0);
  await wait(p, () => !el.seeking && !p.resumePending);
  el._t = 2.5; p.tick();
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'ready');
  await p.next();
  assert.equal(lastJump(p).hit, 'prefetch');
  await wait(p, () => !el.seeking && !p.resumePending);
  await p.jumpTo(2);
  assert.equal(lastJump(p).hit, 'none');
});

/* ---------------- W3: the start conditions, one by one ---------------- */

/* Each case: every other condition holds; with `block` applied a tick starts no warm and asks nothing of track 0; after
   `unblock` a tick starts it (so the case would see a missing condition). */
const GATES = [
  { name: 'hidden page', block: () => { globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} }; },
    unblock: () => { delete globalThis.document; } },
  /* warmMinAheadSec 0: the pause's re-render empties the buffer, which would block it on its own. */
  { name: 'paused (keep-alive off)', opts: { pauseKeepAlive: false, warmMinAheadSec: 0 },
    block: async ({ p, el }) => { p.pause(); await wait(p, () => el.paused && !p.drain && !el.seeking && p.pcmPool.active === 0 && !p.opening.size); },
    unblock: async (w) => { const { p, el } = w; p.play(); await wait(p, () => !el.paused && !p.resumePending && !el.seeking && p.bufferedAhead() >= 11 && p.pcmPool.active === 0); } },
  { name: 'keep-alive silence', opts: { warmMinAheadSec: 0 },
    block: async ({ p, el }) => { p.pause(); await wait(p, () => p.silence && !p.drain && !el.seeking && p.pcmPool.active === 0 && !p.opening.size); },
    unblock: async (w) => { const { p, el } = w; p.play(); await wait(p, () => !p.silence && !el.paused && !p.resumePending && !el.seeking && p.bufferedAhead() >= 11 && p.pcmPool.active === 0); } },
  { name: 'pending track change', n: 4, hook: (r) => (r.id === 4 && r.kind === 'info' ? { delay: 400 } : null),
    block: ({ p }) => { p.jumpTo(3); assert.equal(p.state().pendingIndex, 3); },
    unblock: ({ p }) => { p.jumpTo(1); assert.equal(p.state().pendingIndex, null); } },
  { name: 'new playlist being set (reloading, injected)', block: ({ p }) => { p.reloading = { gen: p.loadGen, armed: false, injected: true }; },
    unblock: ({ p }) => { p.reloading = null; } },
  { name: 'current track failed', block: ({ p }) => { p.sourceFailed(p.cur.src, 1, new PcmError(422, 'pcm_unsupported'), 30 * SR); assert.ok(p.failure); },
    unblock: ({ p }) => { p.failure = null; } },
  { name: 'played less than prefetchAfterSec', at: 1.5, block: () => {}, unblock: ({ el }) => { el._t = 2.5; } },
  { name: 'less than warmMinAheadSec buffered ahead', opts: { warmMinAheadSec: 1000 }, block: () => {}, unblock: ({ p }) => { p.o.warmMinAheadSec = 10; } },
  { name: 'next track prefetch opening', hook: (r) => (r.id === 3 && r.kind === 'info' ? { delay: 300 } : null), ahead: 0, prefetchOpen: true,
    block: async ({ p }) => { await wait(p, () => p.bufferedAhead() >= 11 && p.upcoming.some((t) => t.state === 'loading')); },
    unblock: async ({ p }) => { await wait(p, () => p.nextTrack && p.nextTrack.state === 'ready' && p.pcmPool.active === 0, 2000); } },
  { name: 'a request of another track in flight', hook: (r) => (r.id === 3 && r.kind === 'pcm' && r.start === 0 ? { delay: 300 } : null), ahead: 0, prefetchOpen: true,
    block: async ({ p }) => { await wait(p, () => p.bufferedAhead() >= 11 && p.pcmPool.active > 0 && p.nextTrack && p.nextTrack.state === 'ready'); },
    unblock: async ({ p }) => { await wait(p, () => p.pcmPool.active === 0, 2000); } }
];
for (const g of GATES) {
  test('W3 no warm while: ' + g.name, async () => {
    const w = await makeWarm({ n: g.n || 3, opts: g.opts || {}, hook: g.hook || null }); const { p, reqs } = w;
    try {
      if (g.prefetchOpen) { const { el } = w; p.play(); await wait(p, () => !el.paused && !p.resumePending); el._t = 2.5; p.tick(); }
      else await bringUp(w, { at: g.at || 2.5 });
      await g.block(w);
      const n0 = reqs.length;
      p.tick(); await settle(5); p.tick();
      assert.equal(traceOf(p, 'warm.start').length, 0, 'no warm (' + p.warmBlocked() + ')');
      assert.equal(p.warm, null);
      assert.ok(!reqs.slice(n0).some((r) => r.id === 1), 'nothing asked of the previous track');
      await g.unblock(w);
      /* (A tick may start the next track's prefetch first: the warm waits for it and for the requests to be done.) */
      p.tick();
      await wait(p, () => p.pcmPool.active === 0 && !p.opening.size && !p.upcoming.some((t) => t.state === 'loading'));
      p.tick();
      assert.equal(traceOf(p, 'warm.start').length, 1, 'starts once the condition holds (' + p.warmBlocked() + ')');
    } finally { delete globalThis.document; }
  });
}

/* ---------------- W5: a press while the warm is still in flight ---------------- */

test('W5 previous() while the warm info is in flight: it is aborted, a new info goes out in the same call and commits without its wait', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'info' && r.nth === 1 ? { delay: 2000 } : null) }); const { p, el, reqs } = w;
  await bringUp(w);
  p.tick();
  assert.equal(p.warm && p.warm.state, 'loading');
  const first = reqs.find((r) => r.id === 1 && r.kind === 'info');
  const t0 = Date.now();
  const pr = p.previous();
  assert.equal(first.aborted, true, 'the warm read is aborted at the press');
  assert.equal(p.warm, null);
  const infos = reqs.filter((r) => r.id === 1 && r.kind === 'info');
  assert.equal(infos.length, 2, 'a new info is asked in the same call');
  assert.equal(p.state().pendingIndex, 0);
  assert.equal(await pr, true);
  assert.ok(Date.now() - t0 < 1000, 'committed without the warm read\'s 2 s wait (' + (Date.now() - t0) + ' ms)');
  assert.equal(p.state().index, 0);
  assert.equal(lastJump(p).hit, 'none');
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => [e.why, e.state]), [['press', 'loading']]);
  await settle(5);
  assert.equal(first.end, 'AbortError');
});

test('W5 previous() while the warm info is read but its first segment hangs: not a hit; the warm and its segment are cancelled, a new info goes out at once', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'pcm' && r.nth === 1 ? { hang: true } : null) }); const { p, reqs } = w;
  await bringUp(w);
  p.tick();
  await wait(p, () => p.warm && p.warm.state === 'segment' && reqs.some((r) => r.id === 1 && r.kind === 'pcm'));
  const seg = reqs.find((r) => r.id === 1 && r.kind === 'pcm');
  const t0 = Date.now();
  const pr = p.previous();
  assert.equal(seg.aborted, true, 'the hanging first segment is cancelled at the press');
  assert.equal(p.warm, null);
  assert.equal(p.state().pendingIndex, 0, 'not committed in the call (no cached first segment)');
  assert.equal(reqs.filter((r) => r.id === 1 && r.kind === 'info').length, 2, 'a new info in the same call');
  assert.equal(lastJump(p).hit, 'none');
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => [e.why, e.state]), [['press', 'segment']]);
  assert.equal(await pr, true);
  assert.ok(Date.now() - t0 < 1000, 'committed without the segment\'s wait (' + (Date.now() - t0) + ' ms)');
  assert.equal(p.state().index, 0);
});

/* The warm info is read while a current-track request holds the pool (a seek far ahead whose segment is slow): the
   first segment waits for a slot. */
async function warmWaitingForSlot(opts = {}) {
  let slow = false;
  const w = await makeWarm(Object.assign({ lens: { 2: 120 }, hook: (r) => (r.id === 1 && r.kind === 'info' ? { delay: 60 } : slow && r.id === 2 && r.kind === 'pcm' ? { delay: 400 } : null) }, opts));
  const { p, reqs } = w;
  await bringUp(w);
  p.tick();
  assert.equal(p.warm && p.warm.state, 'loading');
  slow = true; p.seek(100);                       // far past what is fetched: the current track asks for segments
  await wait(p, () => p.warm && p.warm.state === 'segment');
  await settle(5);
  assert.ok(!reqs.some((r) => r.id === 1 && r.kind === 'pcm'), 'first segment still waiting for a slot');
  assert.ok(p.pcmPool.active > 0);
  return w;
}

test('W5 jumpTo() while the warm\'s first segment waits for a pool slot: not a hit; cancelled, cold open, the segment never asked', async () => {
  const w = await warmWaitingForSlot(); const { p, reqs } = w;
  const pr = p.jumpTo(0);                        // (previous() at 100 s would restart the current track: the 3 s rule)
  assert.equal(p.warm, null);
  assert.equal(lastJump(p).hit, 'none');
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => [e.why, e.state]), [['press', 'segment']]);
  assert.equal(await pr, true);
  assert.equal(p.state().index, 0);
  await settle(10);
  assert.deepEqual(reqs.filter((r) => r.id === 1).map((r) => [r.kind, r.nth]).slice(0, 2), [['info', 1], ['info', 2]], 'the warm segment was never asked; the jump opened it anew');
});

test('W3 the page turning hidden while the warm\'s first segment waits for a slot drops the whole warm; nothing asked on the hidden page', async () => {
  const w = await warmWaitingForSlot(); const { p, reqs } = w;
  try {
    globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
    p.visibilityChanged();
    assert.equal(p.warm, null);
    assert.deepEqual(traceOf(p, 'warm.drop').map((e) => [e.why, e.state]), [['hidden', 'segment']]);
    await wait(p, () => p.pcmPool.active === 0, 5000);   // the slow current-track segments have all answered
    await settle(10);
    assert.ok(!reqs.some((r) => r.id === 1 && r.kind === 'pcm'), 'no warm segment asked');
  } finally { delete globalThis.document; }
});

/* ---------------- W6: requests in flight ---------------- */

test('W6 current, next and warm together: at most one request of a track other than the current one in flight; the current track always gets a slot', async () => {
  /* The warm info and segment are slow; the current track seeks far (needs segments) while they are in flight. */
  const w = await makeWarm({ hook: (r) => (r.id === 1 ? { delay: 150 } : r.kind === 'pcm' ? { delay: 20 } : null) }); const { p, el, reqs } = w;
  await bringUp(w);
  p.tick();
  assert.equal(p.warm && p.warm.state, 'loading');
  const warmInfo = reqs.find((r) => r.id === 1 && r.kind === 'info');
  p.seek(40);                                     // the current track needs segments now
  await settle(3);
  const curReq = reqs.find((r) => r.id === 2 && r.kind === 'pcm' && r.start >= 39 * SR);
  assert.ok(curReq, 'the current track asked for its segment');
  assert.equal(warmInfo.end, 'pending', 'while the warm info was still in flight');
  await wait(p, () => !el.seeking && !p.resumePending);
  await wait(p, () => p.warm && p.warm.state === 'ready' && p.warm.src.segs.length > 0, 3000);
  /* The next track still fetches while the warm segment is in flight (it is ready: prefetched at 2.5 s). */
  el._t = 52; p.tick();
  await wait(p, () => p.pcmPool.active === 0 && reqs.filter((r) => r.id === 3 && r.kind === 'pcm').length >= 2, 3000);
  assert.ok(reqs.some((r) => r.id === 3 && r.kind === 'info'), 'next track prefetched');
  assert.ok(reqs.some((r) => r.id === 1 && r.kind === 'pcm'), 'warm segment fetched');
  assert.ok(w.others() <= 1, 'requests of other tracks in flight at once: ' + w.others());
  assert.equal(w.others(), 1, 'the measure saw them (not vacuous)');
});

test('W6 the next track\'s prefetch starting while a warm request is in flight drops the warm (the next track goes first)', async () => {
  const w = await makeWarm({ n: 3, hook: (r) => (r.id === 1 && r.kind === 'info' ? { hang: true } : null) }); const { p, reqs } = w;
  await bringUp(w);
  p.tick();
  assert.equal(p.warm && p.warm.state, 'loading');
  /* The prefetched next track failed for good (422 before it was appended): a later prefetch of it (next() etc.) is
     modelled by asking for it directly. */
  for (const t of p.upcoming.splice(0)) t.src.close();
  p.prefetchTrack(2);
  assert.equal(p.warm, null);
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => e.why), ['prefetch']);
  assert.equal(reqs.find((r) => r.id === 1 && r.kind === 'info').aborted, true);
  assert.ok(w.others() <= 1, 'others in flight: ' + w.others());
});

/* ---------------- W7: a failing warm only drops itself ---------------- */

const FAILS = [
  { name: 'info 409', hook: (r) => r.kind === 'info' && { status: 409, code: 'pcm_source_changed' }, n: 1 },
  { name: 'info 416', hook: (r) => r.kind === 'info' && { status: 416, code: 'pcm_range_unsatisfiable' }, n: 1 },
  { name: 'info 422', hook: (r) => r.kind === 'info' && { status: 422, code: 'pcm_unsupported' }, n: 1 },
  { name: 'info 503 preparing', hook: (r) => r.kind === 'info' && { status: 503, code: 'pcm_preparing' }, n: 1 },
  { name: 'info 502', hook: (r) => r.kind === 'info' && { status: 502, code: 'bad_gateway' }, n: 1 },
  { name: 'info network failure', hook: (r) => r.kind === 'info' && { network: true }, n: 1 },
  { name: 'info timeout', hook: (r) => r.kind === 'info' && { hang: true }, n: 1, pcm: { infoTimeoutMs: 60 } },
  { name: 'segment 409', hook: (r) => r.kind === 'pcm' && { status: 409, code: 'pcm_source_changed' }, n: 2 },
  { name: 'segment 416', hook: (r) => r.kind === 'pcm' && { status: 416, code: 'pcm_range_unsatisfiable' }, n: 2 },
  { name: 'segment 422', hook: (r) => r.kind === 'pcm' && { status: 422, code: 'pcm_unsupported' }, n: 2 },
  { name: 'segment 503', hook: (r) => r.kind === 'pcm' && { status: 503, code: 'pcm_preparing' }, n: 2 },
  { name: 'segment network failure', hook: (r) => r.kind === 'pcm' && { network: true }, n: 2 },
  { name: 'segment timeout', hook: (r) => r.kind === 'pcm' && { hang: true }, n: 2, pcm: { segTimeoutMs: 60 } }
];
for (const f of FAILS) {
  test('W7 warm fails (' + f.name + '): only the warm goes; no error, sourcechanged or preparing; nothing of the current track changes; not retried', async () => {
    const w = await makeWarm({ pcm: f.pcm || {}, hook: (r) => (r.id === 1 && r.nth === 1 ? f.hook(r) || null : null) }); const { p, el, reqs, ev } = w;
    await bringUp(w);
    const e0 = ev.length, st0 = p.state();
    p.tick();
    assert.ok(p.warm, 'warm started');
    await wait(p, () => !p.warm, 3000);
    await settle(10); p.tick(); await settle(5); p.tick();
    assert.deepEqual(ev.slice(e0).map((e) => e.type), [], 'no event');
    assert.equal(traceOf(p, 'warm.error').length, 1);
    assert.equal(traceOf(p, 'warm.start').length, 1, 'not tried again for this track');
    assert.equal(reqs.filter((r) => r.id === 1).length, f.n, 'no retry: ' + JSON.stringify(reqs.filter((r) => r.id === 1)));
    assert.equal(p.prefetchFailed, -1);
    assert.equal(p.failure, null);
    const st = p.state();
    assert.deepEqual([st.index, st.paused, st.error, st.preparing, st.retrying], [st0.index, false, null, false, false]);
    assert.equal(el.paused, false);
    /* The previous track itself is fine afterwards: a press opens it cold. */
    assert.equal(await p.previous(), true);
    assert.equal(p.state().index, 0);
    assert.equal(lastJump(p).hit, 'none');
  });
}

/* A deterministic run (MMS streaming fixed, every step settled): the current track's appends and the events. */
async function warmScenario(opts, hook) {
  FakeMediaSource.staticStreaming = true;
  try {
    const w = await makeWarm({ opts, hook }); const { p, el, ev } = w;
    await quiet(p, el);
    p.play(); await quiet(p, el);
    el._t = 2.5; p.tick(); await quiet(p, el);
    p.tick(); await quiet(p, el);                     // option on: the warm starts here
    el._t = 10; p.tick(); await quiet(p, el);
    el._t = 20; p.tick(); await quiet(p, el);
    el._t = 35; p.tick(); await quiet(p, el);
    return { appends: hashAppends(w.appends), events: ev.map((e) => e.type + ':' + JSON.stringify(Object.assign({}, e.detail, { track: undefined, error: undefined }))), warm: traceOf(p, 'warm.start').length, err: traceOf(p, 'warm.error').length };
  } finally { FakeMediaSource.staticStreaming = false; }
}
test('W7 the current track\'s appends and events are the same with the option off, a warm that succeeds, one whose info fails and one whose segment gets 409', async () => {
  const off = await warmScenario({ warmPrevious: false });
  const ok = await warmScenario({});
  const info422 = await warmScenario({}, (r) => (r.id === 1 && r.kind === 'info' ? { status: 422, code: 'pcm_unsupported' } : null));
  const seg409 = await warmScenario({}, (r) => (r.id === 1 && r.kind === 'pcm' ? { status: 409, code: 'pcm_source_changed' } : null));
  assert.deepEqual([off.warm, ok.warm, info422.warm, seg409.warm], [0, 1, 1, 1], 'the warms ran');
  assert.deepEqual([ok.err, info422.err, seg409.err], [0, 1, 1]);
  assert.ok(off.appends.length > 30, off.appends.length + ' appends');
  for (const [name, r] of Object.entries({ ok, info422, seg409 })) {
    assert.deepEqual(r.appends, off.appends, name + ': append hashes');
    assert.deepEqual(r.events, off.events, name + ': events');
  }
});

/* ---------------- W8: every warm request belongs to the warm and is cancelled with it ---------------- */

const DROPS = [
  { name: 'a jump elsewhere (next() onto the prefetched track)', why: 'press', act: ({ p }) => { p.next(); } },
  { name: 'the playhead crossing into the next track', why: 'track', lens: { 2: 14 }, act: ({ p, el }) => { el._t = 14.3; p.tick(); assert.equal(p.state().index, 2); } },
  { name: 'a new playlist', why: 'reload', act: ({ p }) => { p.setPlaylist([{ pcm: '/api/v1/files/2/pcm' }, { pcm: '/api/v1/files/3/pcm' }]).catch(() => {}); } },
  { name: 'destroy', why: 'teardown', act: ({ p }) => { p.destroy(); } },
  { name: 'the keep-alive silence (pause)', why: 'silence', act: async ({ p }) => { p.pause(); await wait(p, () => p.silence); } },
  { name: 'the current track failing for good (422 on its segment)', why: 'error', curFail: true, lens: { 2: 120 },
    act: async ({ p }) => { p.seek(100); await wait(p, () => p.failure); } },
  { name: 'the page turning hidden', why: 'hidden',
    act: ({ p }) => { globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} }; p.visibilityChanged(); } }
];
for (const d of DROPS) for (const stage of ['info', 'segment']) {
  test('W8 ' + d.name + ' aborts the warm ' + stage + ' in flight', async () => {
    const kind = stage === 'info' ? 'info' : 'pcm';
    const w = await makeWarm({ lens: d.lens || {}, hook: (r) => (r.id === 1 && r.kind === kind ? { hang: true }
      : d.curFail && r.id === 2 && r.kind === 'pcm' && r.start >= 90 * SR ? { status: 422, code: 'pcm_unsupported' } : null) }); const { p, reqs } = w;
    try {
      await bringUp(w);
      p.tick();
      await wait(p, () => reqs.some((r) => r.id === 1 && r.kind === kind));
      const req = reqs.find((r) => r.id === 1 && r.kind === kind);
      assert.equal(req.end, 'pending');
      await d.act(w);
      assert.equal(req.aborted, true, 'its request is aborted');
      assert.equal(p.warm, null);
      if (!p.destroyed) assert.deepEqual(traceOf(p, 'warm.drop').map((e) => e.why), [d.why]);
      await settle(10);
      assert.equal(req.end, 'AbortError');
      assert.equal(reqs.filter((r) => r.id === 1).length, stage === 'info' ? 1 : 2, 'nothing more asked of it');
    } finally { delete globalThis.document; }
  });
}

/* ---------------- W9: once current it is an ordinary source; the file replaced after the warm ---------------- */

test('W9 file replaced after the warm: the old first segment plays, the next segment\'s 409 gives one sourcechanged, re-render from the heard position, new length', async () => {
  let hold = false;
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'pcm' && hold && r.start > 0 ? { delay: 150 } : null) }); const { p, el, reqs, ev, fake, files } = w;
  await bringUp(w); await warmed(w);
  assert.equal(p.warm.src.version, 'v1');
  files[1] = SR * 45; fake.versions.set('1', 'v2');      // replaced: 45 s now
  hold = true;                                           // the segment after the warm one answers late
  let heardAt = null;
  p.addEventListener('sourcechanged', () => { if (heardAt == null) heardAt = p.heardTime(); });
  const e0 = ev.length, n0 = reqs.length;
  assert.equal(await p.previous(), true);
  assert.equal(p.state().index, 0);
  assert.equal(p.duration, 60, 'the length of the warm\'s info until told otherwise');
  await wait(p, () => !el.seeking && !p.resumePending);
  el._t = 1.2; p.tick();                                 // playing the warm (old) first segment
  await wait(p, () => ev.slice(e0).some((e) => e.type === 'sourcechanged'), 3000);
  await wait(p, () => !el.seeking && !p.resumePending && !p.queue.length, 3000);
  await settle(10);
  const changes = ev.slice(e0).filter((e) => e.type === 'sourcechanged');
  assert.equal(changes.length, 1, 'one sourcechanged');
  assert.deepEqual(changes[0].detail, { index: 0, frames: 45 * SR, oldFrames: 60 * SR });
  assert.equal(p.duration, 45, 'length from the new info');
  assert.ok(Math.abs(heardAt - 1.2) < 0.05, 'heard at ' + heardAt);
  const rs = traceOf(p, 'restart').pop();
  assert.equal(rs.why, 'seek');
  assert.ok(Math.abs(rs.at - heardAt) < 0.01, 're-rendered from the heard position: ' + rs.at + ' vs ' + heardAt);
  const after = reqs.slice(n0).filter((r) => r.id === 1);
  /* The old version's segments after the warm one: the first answers 409, any other in flight is dropped with it; the
     info is read again once; from then on only the new version. */
  const k = after.findIndex((r) => r.kind === 'info');
  assert.ok(k >= 1, 'info read again');
  assert.deepEqual([after[0].kind, after[0].version, after[0].end], ['pcm', 'v1', 409]);
  assert.ok(after.slice(1, k).every((r) => r.kind === 'pcm' && r.version === 'v1' && r.end === 'AbortError'), 'other old requests aborted');
  assert.equal(after.filter((r) => r.kind === 'info').length, 1, 'info read again once');
  assert.ok(after.slice(k + 1).length > 0 && after.slice(k + 1).every((r) => r.kind === 'pcm' && r.version === 'v2'), 'then the new version only');
  assert.ok(!ev.slice(e0).some((e) => e.type === 'error'), 'no error');
});

/* ---------------- W10: the option on changes nothing else ---------------- */

test('W10 option on: the three-track ramp cut from one recording is still one continuous signal (warm active on the way)', async () => {
  /* engine.test.mjs "playlist cut from one continuous recording", with warmPrevious on (warmMinAheadSec 0, so the warm
     really runs on these short tracks). */
  const lens = [3 * SR + 333, 2 * SR + 517, 3 * SR], offs = [0, lens[0], lens[0] + lens[1]];
  const fake = makeFakePcm({ 1: lens[0], 2: lens[1], 3: lens[2] }, { offsets: { 1: offs[0], 2: offs[1], 3: offs[2] } });
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR, warmPrevious: true, warmMinAheadSec: 0, pcm: { fetch: fake.fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } });
  live.add(p);
  await p.setPlaylist([1, 2, 3].map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  const el = FakeAudio.last, changes = [];
  p.addEventListener('trackchange', (e) => changes.push(e.detail.index));
  p.play();
  for (let t = 0.1; t < (offs[2] + lens[2]) / SR - 0.1; t += 0.25) {
    el._t = t; p.tick();
    await wait(p, () => !p.queue.length && (p.eos || p.appendedEnd >= Math.min(offs[2] + lens[2], (t + 0.5) * SR)));
  }
  await wait(p, () => !p.warm || (p.warm.state === 'ready' && p.warm.src.segs.length && !p.warm.src.flights.length));   // the warm started last
  const f = FakeMediaSource.last.sb.frames, end = offs[2] + lens[2];
  for (let k = 0; k < Math.ceil(end / 1024) * 1024 - 2 * 1024; k += 1024) assert.ok(f.has(k), 'missing frame at ' + k);
  let n = 0;
  for (const [k, e] of f) if (k + 1024 <= end) { assert.equal(e.v, k / SCALE, 'timeline frame ' + k); n++; }
  assert.ok(n > 150, 'checked ' + n + ' frames');
  assert.deepEqual(changes, [1, 2]);
  assert.equal(FakeMediaSource.last.readyState, 'ended');
  assert.ok(traceOf(p, 'warm.ready').length >= 1, 'a warm ran: ' + JSON.stringify(p.traceLog.slice(p.traceLog.findIndex((e) => e.type === 'warm.start'))));
  assert.ok(fake.log.some((e) => e.kind === 'pcm' && e.id === '2' && e.start === 0 && fake.log.indexOf(e) > fake.log.findIndex((x) => x.id === '3')), 'the warm fetched track 2\'s first segment again while track 3 played');
});

/* ---------------- fix round 1 (2026-11-26): terminal errors, next.warm, the jump record order, re-entrant listeners ---------------- */

test('W8 an encoder failure aborts the warm in flight', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'info' ? { hang: true } : null) }); const { p, reqs } = w;
  await bringUp(w); p.tick();
  const req = reqs.find((r) => r.id === 1);
  assert.ok(req && p.warm);
  p.encoderFailed(p.run, new Error('encoder (test)'));
  assert.equal(req.aborted, true); assert.equal(p.warm, null);
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => e.why), ['error']);
  assert.ok(p.pcmPool.active === 0 || !p.pcmPool.sources.has(req), 'no slot held by it');
});

test('W8 a media element error aborts the warm in flight; W3 no warm while the element has an error', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'pcm' ? { hang: true } : null) }); const { p, el, reqs } = w;
  await bringUp(w); p.tick();
  await wait(p, () => reqs.some((r) => r.id === 1 && r.kind === 'pcm'));
  const seg = reqs.find((r) => r.id === 1 && r.kind === 'pcm');
  el.error = { code: 3 }; el.dispatchEvent(new Event('error'));
  assert.equal(seg.aborted, true); assert.equal(p.warm, null);
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => e.why), ['error']);
  /* The gate: with the error still on the element, warmFailed cleared, a tick starts nothing. */
  p.warmFailed = null; p.failure = null;
  const n0 = reqs.length;
  p.tick(); await settle(5);
  assert.equal(p.warm, null); assert.equal(p.warmBlocked(), 'not-playing');
  assert.ok(!reqs.slice(n0).some((r) => r.id === 1));
  el.error = null;
  await wait(p, () => p.pcmPool.active === 0 && !p.opening.size);
  assert.equal(p.warmBlocked(), null, 'only the element error blocked it');
});

test('W6 next.warm (the look-ahead info of the track after next) in flight: no warm until it answered', async () => {
  /* A short current track: the next one is appended within the buffer, which sends next.warm for the one after. */
  const w = await makeWarm({ n: 4, lens: { 2: 14 }, hook: (r) => (r.id === 4 && r.kind === 'info' ? { delay: 400 } : null) }); const { p, reqs } = w;
  await bringUp(w);
  assert.ok(traceOf(p, 'next.warm').length === 1 && reqs.find((r) => r.id === 4).end === 'pending', 'next.warm in flight');
  p.tick(); await settle(5); p.tick();
  assert.equal(p.warm, null); assert.equal(p.warmBlocked(), 'requests');
  await wait(p, () => reqs.find((r) => r.id === 4).end !== 'pending', 3000);
  await settle(5);
  p.tick();
  assert.ok(p.warm, 'starts after it answered (' + p.warmBlocked() + ')');
  await wait(p, () => p.warm && p.warm.state === 'ready', 3000);
  /* (next.warm and the next track's own segments may overlap: that was so before the change. What is checked: no other
     track's request in flight whenever a warm request is.) */
  assert.equal(w.withWarm(), 1, 'requests of other tracks in flight together with a warm request: ' + w.withWarm());
});

test('W6 next.warm about to be sent while the warm is not complete: the warm is dropped first', async () => {
  const w = await makeWarm({ n: 4, hook: (r) => (r.id === 1 && r.kind === 'info' ? { hang: true } : null) }); const { p, reqs } = w;
  await bringUp(w);
  await wait(p, () => !p.nextWarmBusy(), 3000);
  p.tick();
  assert.equal(p.warm && p.warm.state, 'loading');
  p.tracks[3].warmed = false;                     // as for a track whose look-ahead read was not made yet
  p.warmTrack(3);
  assert.equal(p.warm, null);
  assert.deepEqual(traceOf(p, 'warm.drop').map((e) => e.why), ['next-warm']);
  assert.equal(reqs.find((r) => r.id === 1).aborted, true);
  await settle(3);
  assert.ok(w.others() <= 1, 'others in flight: ' + w.others());
});

test('W1 option off: runJump reads the next track only after the jump record (the order before the change)', async () => {
  const w = await makeWarm({ opts: { warmPrevious: false } }); const { p, el } = w;
  p.play(); await wait(p, () => !el.paused && !p.resumePending);
  el._t = 2.5; p.tick();
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'ready');
  const seq = [];
  let armed = false;
  const proto = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p), 'nextTrack');
  Object.defineProperty(p, 'nextTrack', { configurable: true, get() { if (armed) seq.push('read'); return proto.get.call(this); }, set(v) { proto.set.call(this, v); } });
  p.addEventListener('trackpending', () => { armed = true; });
  p.addEventListener('trace', (e) => { if (armed && e.detail.type === 'jump') seq.push('jump'); });
  await p.next();
  assert.equal(seq[0], 'jump', 'first the record, then the read: ' + seq.join(','));
});

test('fix: a warm.start listener that destroys the player: nothing is asked', async () => {
  const w = await makeWarm(); const { p, reqs } = w;
  await bringUp(w);
  p.addEventListener('trace', (e) => { if (e.detail.type === 'warm.start') p.destroy(); });
  const n0 = reqs.length;
  p.tick(); await settle(10);
  assert.ok(p.destroyed);
  assert.ok(!reqs.slice(n0).some((r) => r.id === 1), 'no request of the warm');
});

test('fix: a warm.drop listener that calls play() when the pause enters the silence: playback resumes (not overwritten by the silence)', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'info' ? { hang: true } : null) }); const { p, el } = w;
  await bringUp(w); p.tick();
  assert.ok(p.warm);
  let called = false;
  p.addEventListener('trace', (e) => { if (e.detail.type === 'warm.drop' && e.detail.why === 'silence' && !called) { called = true; p.play(); } });
  p.pause();
  await wait(p, () => called, 3000);
  await wait(p, () => !p.silence && p.resumeAt == null && !el.paused && !p.resumePending && !el.seeking, 3000);
  const st = p.state();
  assert.equal(st.paused, false);
  assert.ok(Math.abs(st.currentTime - 2.5) < 0.6, 'resumed near the pause position: ' + st.currentTime);
});

test('fix: a pcm.warm.error listener that presses previous() gets a cold open, not the failed source', async () => {
  const w = await makeWarm({ hook: (r) => (r.id === 1 && r.kind === 'pcm' && r.nth === 1 ? { status: 422, code: 'pcm_unsupported' } : null) }); const { p, reqs } = w;
  await bringUp(w);
  let pr = null;
  p.addEventListener('trace', (e) => { if (e.detail.type === 'pcm.warm.error' && !pr) pr = p.previous(); });
  p.tick();
  await wait(p, () => pr, 3000);
  assert.equal(lastJump(p).hit, 'none');
  assert.equal(await pr, true);
  assert.equal(p.state().index, 0);
  assert.equal(reqs.filter((r) => r.id === 1 && r.kind === 'info').length, 2, 'opened anew');
  assert.equal(p.state().error, null);
});
