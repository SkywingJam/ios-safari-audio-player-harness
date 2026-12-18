// next() / previous() pressed quickly in a row (UI buttons, lock-screen nexttrack / previoustrack): the target is known
// in the same call, N presses land on (target at the first press) ± N, only the last target is opened, intent kept.
// Fakes only (fakes.mjs, pcm-fake.mjs); the backend info answers after a delay so that a jump stays pending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeAudio } from './fakes.mjs';

const SR = 48000, PR = 2112;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { makeFakePcm } = await import('./pcm-fake.mjs');

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata; });

/* n files of 60 s; every request is recorded with how it ended (HTTP status or the error name). */
async function makeList(n, { infoDelay = 30, fail = {}, opts = {}, lens = {}, extra = null, segFail = null } = {}) {
  const files = {}; for (let i = 1; i <= n; i++) files[i] = SR * (lens[i] || 60);
  const nth = {};
  const fake = makeFakePcm(files, { delayMs: (u) => (/\/info/.test(u) ? infoDelay : 2) });
  const reqs = [];
  const fetch = async (url, init = {}) => {
    const m = /files\/(\d+)\/pcm(\/info)?/.exec(url), r = { id: +m[1], kind: m[2] ? 'info' : 'pcm', end: 'pending' };
    reqs.push(r);
    if (r.kind === 'info') r.nth = nth[r.id] = (nth[r.id] || 0) + 1;
    else r.nth = nth['s' + r.id] = (nth['s' + r.id] || 0) + 1;
    if (r.kind === 'pcm' && segFail && segFail(r.id, r.nth)) {
      await new Promise((res) => setTimeout(res, 2));
      r.end = 422;
      return { ok: false, status: 422, headers: { get: () => null }, json: async () => ({ code: 'pcm_unsupported' }) };
    }
    const x = extra && r.kind === 'info' ? extra(r.id, r.nth) : 0;
    if (x) {
      try {
        await new Promise((res, rej) => { const t = setTimeout(res, x); if (init.signal) init.signal.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); }, { once: true }); });
      } catch (e) { r.end = e.name; throw e; }
    }
    if (r.kind === 'info' && (typeof fail[r.id] === 'number' ? r.nth <= fail[r.id] : fail[r.id])) {
      await new Promise((res) => setTimeout(res, infoDelay));
      r.end = 422;
      return { ok: false, status: 422, headers: { get: () => null }, json: async () => ({ code: 'pcm_unsupported' }) };
    }
    try { const res = await fake.fetch(url, init); r.end = res.status; return res; } catch (e) { r.end = e.name; throw e; }
  };
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: { fetch, format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 } }, opts));
  live.add(p);
  await p.setPlaylist(Object.keys(files).map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  const el = FakeAudio.last;
  const ev = [];
  p.addEventListener('trackchange', (e) => ev.push({ type: 'trackchange', index: e.detail.index, pending: p.state().pendingIndex }));
  const causes = [];
  p.addEventListener('trackchange', (e) => causes.push(e.detail.index + ':' + e.detail.cause));
  p.addEventListener('trackpending', (e) => ev.push({ type: 'trackpending', index: e.detail.index, from: e.detail.from }));
  p.addEventListener('error', (e) => ev.push({ type: 'error', code: e.detail.code }));
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  return { p, el, reqs, ev, causes };
}
async function wait(p, cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
}
async function settled(p, el) {
  await wait(p, () => p.state().pendingIndex == null && !el.seeking && !p.resumePending && !p.queue.length);
  await new Promise((r) => setTimeout(r, 60)); p.fill(); await settle(5);
}
const startPlaying = async (p, el) => { p.play(); await wait(p, () => !el.paused && !p.resumePending); };
const byId = (reqs, from = 0) => {
  const o = {};
  for (const r of reqs.slice(from)) { (o[r.id] = o[r.id] || { info: [], pcm: 0 }); if (r.kind === 'info') o[r.id].info.push(r.end); else o[r.id].pcm++; }
  return o;
};
const press = (p, keys) => keys.split('').map((k) => (k === 'n' ? p.next() : p.previous()));

test('skip: next() gives its target in the same call (pendingIndex, trackpending); index follows at commit', async () => {
  const { p, el, ev } = await makeList(3);
  await startPlaying(p, el); el._t = 1.0;
  const pr = p.next();
  const s = p.state();
  assert.equal(s.pendingIndex, 1, 'target known synchronously');
  assert.equal(p.targetIndex, 1);
  assert.equal(s.index, 0, 'current track unchanged until the change commits');
  assert.deepEqual(ev, [{ type: 'trackpending', index: 1, from: 0 }]);
  assert.equal(await pr, true);
  assert.equal(p.state().index, 1); assert.equal(p.state().pendingIndex, null); assert.equal(p.targetIndex, 1);
  assert.deepEqual(ev.slice(1), [{ type: 'trackchange', index: 1, pending: null }], 'trackchange listeners see nothing pending');
});

for (const playing of [true, false]) {
  for (const n of [2, 5]) {
    test(`skip: ${n} quick next() ${playing ? 'while playing' : 'while paused'} land ${n} tracks on, only the last one is loaded, intent kept`, async () => {
      const { p, el, reqs, ev } = await makeList(8);
      if (playing) await startPlaying(p, el);
      el._t = 1.0;
      const r0 = reqs.length;
      const proms = press(p, 'n'.repeat(n));
      assert.equal(p.state().pendingIndex, n, 'the last press is the target');
      const results = await Promise.all(proms);
      assert.deepEqual(results, [...Array(n - 1).fill(false), true], 'superseded presses resolve false');
      await settled(p, el);
      const s = p.state();
      assert.equal(s.index, n);
      assert.equal(s.paused, !playing);
      assert.equal(s.status, playing ? 'playing' : 'paused');
      assert.equal(el.paused, !playing);
      assert.ok(s.currentTime < 0.05);
      const got = byId(reqs, r0);
      for (let id = 2; id <= n; id++) assert.deepEqual(got[id], { info: ['AbortError'], pcm: 0 }, 'intermediate track ' + id + ': info aborted, no PCM');
      assert.deepEqual(got[n + 1].info, [200]); assert.ok(got[n + 1].pcm > 0);
      assert.deepEqual(ev.filter((e) => e.type === 'trackchange').map((e) => e.index), [n]);
      assert.ok(!ev.some((e) => e.type === 'error'));
    });
  }
}

test('skip: with the next track already prefetched the first press commits at once, the rest count from it', async () => {
  const { p, el, reqs } = await makeList(8);
  await startPlaying(p, el);
  el._t = 2.5; p.tick();
  await wait(p, () => p.nextTrack && p.nextTrack.state !== 'loading');
  const r0 = reqs.length;
  const proms = press(p, 'nnnnn');
  assert.deepEqual(await Promise.all(proms), [true, false, false, false, true]);
  await settled(p, el);
  assert.equal(p.state().index, 5); assert.equal(p.state().status, 'playing');
  assert.deepEqual(Object.keys(byId(reqs, r0)).filter((id) => byId(reqs, r0)[id].info.includes(200)), ['6']);
});

test('skip: quick next() stop at the end of the playlist', async () => {
  const { p, el, reqs } = await makeList(5);
  await p.jumpTo(3); await settled(p, el);
  await startPlaying(p, el);
  const r0 = reqs.length;
  assert.deepEqual(await Promise.all(press(p, 'nnn')), [true, false, false]);
  await settled(p, el);
  assert.equal(p.state().index, 4); assert.equal(p.state().status, 'playing');
  assert.deepEqual(byId(reqs, r0)[5].info, [200]);
});

test('skip: previous() more than 3 s in restarts the track; the next quick presses go back one track each', async () => {
  const { p, el, reqs } = await makeList(5);
  await p.jumpTo(2); await settled(p, el);
  await startPlaying(p, el);
  el._t = p.base + 5;
  const r0 = reqs.length;
  const proms = press(p, 'ppp');
  assert.equal(p.state().pendingIndex, 0);
  assert.deepEqual(await Promise.all(proms), [true, false, true]);
  await settled(p, el);
  assert.equal(p.state().index, 0); assert.equal(p.state().status, 'playing');
  const got = byId(reqs, r0);
  assert.deepEqual(got[2].info, ['AbortError']); assert.equal(got[2].pcm, 0);
});

test('skip: quick previous() less than 3 s in go back one track per press and stop at the first track', async () => {
  const { p, el, reqs } = await makeList(5);
  await p.jumpTo(2); await settled(p, el);
  await startPlaying(p, el);
  el._t = p.base + 1;
  assert.deepEqual(await Promise.all(press(p, 'pp')), [false, true]);
  await settled(p, el);
  assert.equal(p.state().index, 0);
  /* From track 1: the first press goes to track 0, further presses keep that target (one open). */
  await p.jumpTo(1); await settled(p, el);
  el._t = p.base + 1;
  const r0 = reqs.length;
  assert.deepEqual(await Promise.all(press(p, 'ppp')), [true, false, false], 'the clamped presses resolve false');
  await settled(p, el);
  assert.equal(p.state().index, 0); assert.equal(p.state().status, 'playing');
  assert.deepEqual(byId(reqs, r0), { 1: { info: [200], pcm: byId(reqs, r0)[1].pcm } });
});

test('skip: next() then previous() before the change commits leaves the playing track untouched', async () => {
  const { p, el, reqs, ev } = await makeList(5);
  await p.jumpTo(2); await settled(p, el);
  await startPlaying(p, el);
  el._t = p.base + 5;
  const r0 = reqs.length, e0 = ev.length, appendsBefore = p.traceLog.filter((e) => e.type === 'restart').length;
  const proms = press(p, 'npnp');
  assert.equal(p.state().pendingIndex, null);
  assert.deepEqual(await Promise.all(proms), [false, true, false, true]);
  await settled(p, el);
  const s = p.state();
  assert.equal(s.index, 2); assert.ok(Math.abs(s.currentTime - 5) < 1e-9, 'position kept: ' + s.currentTime);
  assert.equal(el.paused, false, 'never paused'); assert.equal(s.status, 'playing');
  assert.equal(p.traceLog.filter((e) => e.type === 'restart').length, appendsBefore, 'nothing re-rendered');
  assert.deepEqual(byId(reqs, r0), { 4: { info: ['AbortError', 'AbortError'], pcm: 0 } });
  assert.deepEqual(ev.slice(e0), [
    { type: 'trackpending', index: 3, from: 2 }, { type: 'trackpending', index: null, from: 2 },
    { type: 'trackpending', index: 3, from: 2 }, { type: 'trackpending', index: null, from: 2 }]);
  assert.ok(p.traceLog.some((e) => e.type === 'jump.cancel'));
});

test('skip: the pending target failing clears it (trackpending null) and rejects; a superseded failure resolves false', async () => {
  const { p, el, ev } = await makeList(5, { fail: { 2: true, 3: true } });
  await startPlaying(p, el);
  await assert.rejects(p.next());
  assert.equal(p.state().pendingIndex, null); assert.equal(p.state().index, 0);
  assert.deepEqual(ev.filter((e) => e.type === 'trackpending').map((e) => e.index), [1, null]);
  /* Targets 1 and 2 (files 2 and 3, both failing): the superseded one resolves false, the last one rejects; the
     playing track stays. */
  const proms = press(p, 'nn');
  const res = await Promise.all(proms.map((x) => x.then((v) => v, () => 'rejected')));
  assert.deepEqual(res, [false, 'rejected']);
  assert.equal(p.state().pendingIndex, null);
  await settled(p, el);
  assert.equal(p.state().index, 0); assert.equal(p.state().status, 'playing'); assert.equal(el.paused, false);
});

test('skip: a new playlist while a change is pending drops it without a trackpending event', async () => {
  const { p, el, ev } = await makeList(5, { infoDelay: 80 });
  await startPlaying(p, el);
  const pr = p.next();
  assert.equal(p.state().pendingIndex, 1);
  const n0 = ev.length;
  await p.setPlaylist([{ pcm: '/api/v1/files/4/pcm', title: 'F4' }]);
  assert.equal(await pr, false);
  assert.equal(p.state().pendingIndex, null); assert.equal(p.state().index, 0);
  assert.ok(!ev.slice(n0).some((e) => e.type === 'trackpending'));
});

test('skip: lock-screen nexttrack pressed three times goes three tracks on', async () => {
  const handlers = {};
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: { metadata: null, playbackState: 'none', setActionHandler: (k, fn) => { handlers[k] = fn; }, setPositionState() {} }, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
  const { p, el } = await makeList(6, { opts: { mediaSessionSkip: 'track' } });
  await startPlaying(p, el);
  handlers.nexttrack(); handlers.nexttrack(); handlers.nexttrack();
  assert.equal(p.state().pendingIndex, 3);
  await settled(p, el);
  assert.equal(p.state().index, 3); assert.equal(navigator.mediaSession.metadata.title, 'F4');
  handlers.previoustrack(); handlers.previoustrack();
  assert.equal(p.state().pendingIndex, 1, 'at 0 s: previous goes back one track per press');
  await settled(p, el);
  assert.equal(p.state().index, 1); assert.equal(p.state().status, 'playing');
});

/* ---------------- round 2 (review of 20c3fb3) ---------------- */

/* Records the order of trackchange events and of each call's promise settling. */
function order(p) {
  const log = [];
  p.addEventListener('trackchange', (e) => log.push('tc:' + e.detail.index));
  const track = (k, pr) => pr.then((v) => { log.push('settle:' + k + ':' + v); return v; }, (e) => { log.push('settle:' + k + ':reject'); throw e; });
  return { log, track };
}

test('skip: like the trial page, a "user jump" flag cleared when next() resolves is still set at the trackchange (second-to-last track, two presses)', async () => {
  const { p, el } = await makeList(3);
  await p.jumpTo(1); await settled(p, el);
  await startPlaying(p, el);
  /* the original app's trial page: jump() sets userJump, clears it when the call settles; trackchange with !userJump to
     prev + 1 saves the previous file as finished. */
  let userJump = false, shown = p.state().index;
  const finished = [];
  p.addEventListener('trackchange', (e) => {
    if (!userJump && e.detail.index === shown + 1) finished.push(shown);
    shown = e.detail.index; userJump = false;
  });
  const { log, track } = order(p);
  const jump = (k) => { userJump = true; return track(k, p.next()).then(() => { userJump = false; }, () => { userJump = false; }); };
  await Promise.all([jump(0), jump(1)]);
  await settled(p, el);
  assert.equal(p.state().index, 2);
  assert.deepEqual(finished, [], 'not taken for a track played to its end');
  assert.deepEqual(log, ['tc:2', 'settle:0:true', 'settle:1:false']);
});

test('skip: superseded calls resolve false only after the final change has its outcome (commit, cancel, failure, new playlist)', async () => {
  {
    const { p, el } = await makeList(5);
    const { log, track } = order(p);
    await Promise.all(['a', 'b', 'c'].map((k) => track(k, p.next())));
    assert.deepEqual(log, ['tc:3', 'settle:c:true', 'settle:a:false', 'settle:b:false']);
    await settled(p, el);
  }
  {
    const { p, el } = await makeList(5);
    const { log, track } = order(p);
    await Promise.all([track('n', p.next()), track('p', p.previous())]);
    assert.deepEqual(log, ['settle:n:false', 'settle:p:true'], 'cancelled: the change is known not to happen');
    await settled(p, el);
  }
  {
    const { p } = await makeList(5, { fail: { 3: true } });
    const { log, track } = order(p);
    const a = track('a', p.next()), b = track('b', p.next());
    await assert.rejects(b);
    await a;
    assert.deepEqual(log, ['settle:b:reject', 'settle:a:false']);
  }
  {
    const { p } = await makeList(5, { infoDelay: 80 });
    const { log, track } = order(p);
    const a = track('a', p.next()), b = track('b', p.next());
    await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }]);
    assert.deepEqual([await a, await b], [false, false]);
    assert.ok(log.indexOf('settle:a:false') >= 0 && log.indexOf('settle:b:false') >= 0);
  }
});

/* A command called from inside the first (synchronous) trackpending listener. */
async function inListener(cmd, { start = 0, playing = true, n = 5 } = {}) {
  const ctx = await makeList(n);
  const { p, el, reqs } = ctx;
  if (start) { await p.jumpTo(start); await settled(p, el); }
  if (playing) await startPlaying(p, el);
  el._t = p.base + 1;
  const r0 = reqs.length;
  let inner, once = true;
  p.addEventListener('trackpending', (e) => { if (once && e.detail.index != null) { once = false; inner = cmd(p); } });
  ctx.r0 = r0;
  Object.defineProperty(ctx, 'inner', { get: () => inner });
  return ctx;
}
const isPromise = (x) => !!x && typeof x.then === 'function';

test('skip: commands inside a trackpending listener: next / previous / jumpTo get promises, no stale request', async () => {
  {
    const c = await inListener((p) => p.next());
    const outer = c.p.next();
    assert.ok(isPromise(outer) && isPromise(c.inner));
    assert.deepEqual([await outer, await c.inner], [false, true]);
    await settled(c.p, c.el);
    assert.equal(c.p.state().index, 2);
    assert.deepEqual(Object.keys(byId(c.reqs, c.r0)), ['3'], 'the superseded target 1 (file 2) is never requested');
  }
  {
    const c = await inListener((p) => p.jumpTo(1));
    const outer = c.p.next();
    assert.ok(isPromise(c.inner), 'jumpTo to the pending target gets a promise');
    assert.deepEqual([await outer, await c.inner], [true, false]);
    await settled(c.p, c.el);
    assert.equal(c.p.state().index, 1);
    assert.deepEqual(byId(c.reqs, c.r0)[2].info, [200]);
  }
  {
    const c = await inListener((p) => p.previous(), { start: 1 });
    const outer = c.p.previous();
    assert.equal(c.p.state().pendingIndex, 0);
    assert.ok(isPromise(c.inner), 'previous with the first track pending gets a promise');
    assert.deepEqual([await outer, await c.inner], [true, false]);
    await settled(c.p, c.el);
    assert.equal(c.p.state().index, 0);
  }
});

test('skip: setPlaylist / destroy / play / pause inside a trackpending listener', async () => {
  {
    const c = await inListener((p) => p.setPlaylist([{ pcm: '/api/v1/files/4/pcm', title: 'F4' }]));
    const outer = c.p.next();
    assert.ok(isPromise(outer) && isPromise(c.inner));
    await c.inner;
    assert.equal(await outer, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(c.p.state().index, 0); assert.equal(c.p.state().count, 1);
    assert.deepEqual(byId(c.reqs, c.r0), { 4: { info: [200], pcm: byId(c.reqs, c.r0)[4].pcm } }, 'nothing requested for the old target');
  }
  {
    const c = await inListener((p) => p.destroy());
    const outer = c.p.next();
    assert.ok(isPromise(outer));
    assert.equal(await outer, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(byId(c.reqs, c.r0), {}, 'no request after destroy');
  }
  {
    const c = await inListener((p) => p.play(), { playing: false });
    const outer = c.p.next();
    assert.ok(isPromise(c.inner));
    assert.equal(await outer, true);
    await settled(c.p, c.el);
    assert.equal(c.p.state().index, 1); assert.equal(c.p.state().status, 'playing'); assert.equal(c.el.paused, false);
  }
  {
    const c = await inListener((p) => p.pause());
    const outer = c.p.next();
    assert.equal(await outer, true);
    await settled(c.p, c.el);
    assert.equal(c.p.state().index, 1); assert.equal(c.p.state().paused, true);
  }
});

test('skip: a real failure after the target opened (encoder configure throws) rejects, with trackpending null', async () => {
  const { p, el, ev } = await makeList(4);
  await startPlaying(p, el);
  const proto = globalThis.AudioEncoder.prototype, configure = proto.configure;
  let armed = false;
  proto.configure = function (cfg) { if (armed) { armed = false; throw new Error('configure failed (test)'); } return configure.call(this, cfg); };
  try {
    const pr = p.next();
    armed = true;
    await assert.rejects(pr, /configure failed/);
  } finally { proto.configure = configure; }
  assert.equal(p.state().pendingIndex, null);
  assert.deepEqual(ev.filter((e) => e.type === 'trackpending').map((e) => e.index), [1, null]);
});

test('skip: the target failing, a trackpending(null) listener retrying at once: the failed call still rejects', async () => {
  const { p, el } = await makeList(4, { fail: { 2: 1 } });   // file 2 fails once
  await startPlaying(p, el);
  let retry = null;
  p.addEventListener('trackpending', (e) => { if (e.detail.index === null && !retry) retry = p.next(); });
  await assert.rejects(p.next());
  assert.ok(isPromise(retry));
  assert.equal(await retry, true);
  await settled(p, el);
  assert.equal(p.state().index, 1);
});

test('skip: the playhead plays into the pending target by itself: the change is done, no second switch', async () => {
  /* Track 0 is 6 s. The prefetch reads file 2 quickly; the jump's own info for it (second request) is slow. */
  const { p, el, reqs, ev } = await makeList(3, { lens: { 1: 6 }, extra: (id, nth) => (id === 2 && nth === 2 ? 3000 : 0) });
  await startPlaying(p, el);
  el._t = 2.5; p.tick();                                      // prefetch of track 1 starts
  const pr = p.next();
  assert.equal(p.state().pendingIndex, 1);
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length);
  const restarts = p.traceLog.filter((e) => e.type === 'restart').length;
  el._t = 6.1; p.tick();                                      // played into track 1
  assert.equal(p.state().index, 1);
  assert.equal(p.state().pendingIndex, null);
  assert.deepEqual(ev.filter((e) => e.type === 'trackchange'), [{ type: 'trackchange', index: 1, pending: null }], 'trackchange listeners see nothing pending');
  assert.equal(await pr, true);
  await new Promise((r) => setTimeout(r, 80)); p.fill(); await settle(5);
  assert.equal(ev.filter((e) => e.type === 'trackchange').length, 1, 'no second trackchange');
  assert.equal(p.traceLog.filter((e) => e.type === 'restart').length, restarts, 'no switch back to 0');
  assert.ok(Math.abs(p.state().currentTime - 0.1) < 0.02, 'position kept: ' + p.state().currentTime);
  assert.deepEqual(reqs.filter((r) => r.id === 2 && r.kind === 'info').map((r) => r.end), [200, 'AbortError']);
});

test('skip: the playhead playing into another track than the pending one leaves that change pending', async () => {
  /* Two presses while the prefetch of track 1 is still reading info: target 2 pending. The playhead then enters track 1
     by itself (trackchange 1, still pending 2); the change to 2 commits when file 3's info arrives. */
  const { p, el, ev } = await makeList(4, { lens: { 1: 6 }, extra: (id) => (id === 3 ? 400 : 0) });
  await startPlaying(p, el);
  el._t = 2.5; p.tick();
  const pr = Promise.all(press(p, 'nn'));
  assert.equal(p.state().pendingIndex, 2);
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length);
  el._t = 6.1; p.tick();
  assert.equal(p.state().index, 1); assert.equal(p.state().pendingIndex, 2);
  assert.deepEqual(await pr, [false, true]);
  await settled(p, el);
  assert.equal(p.state().index, 2); assert.equal(p.state().status, 'playing');
  assert.deepEqual(ev.filter((e) => e.type === 'trackchange'), [{ type: 'trackchange', index: 1, pending: 2 }, { type: 'trackchange', index: 2, pending: null }]);
});

/* ---------------- round 3 (review of 9ec9bf1) ---------------- */

test('skip: playing into the pending target whose source already failed (422 after its head) is not "done": the jump still commits', async () => {
  /* File 2: the prefetch's first segment arrives, its second answers 422 (failure recorded on track 1 while appending);
     the jump's own info for file 2 is slow. The playhead enters the buffered head of track 1 before that info returns. */
  const { p, el, reqs } = await makeList(3, { lens: { 1: 6 }, extra: (id, nth) => (id === 2 && nth === 2 ? 400 : 0), segFail: (id, nth) => id === 2 && nth === 2 });
  await startPlaying(p, el);
  el._t = 2.5; p.tick();
  const pr = p.next();
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.state().error === 'pcm_unsupported' && p.appendedEnd > 6.2 * SR && !p.queue.length);
  el._t = 6.1; p.tick();
  assert.equal(p.state().index, 1);
  assert.equal(p.state().pendingIndex, 1, 'a failed arrival does not complete the pending change');
  assert.equal(await pr, true);
  await settled(p, el);
  assert.equal(p.state().index, 1); assert.equal(p.state().error, null, 'error cleared by the committed jump');
  assert.ok(p.state().currentTime < 0.05, 'switched to the start: ' + p.state().currentTime);
  assert.deepEqual(reqs.filter((r) => r.id === 2 && r.kind === 'info').map((r) => r.end), [200, 200]);
});

test('skip: trackchange says why: playlist, jump, auto', async () => {
  const { p, el, causes } = await makeList(3, { lens: { 2: 6 } });
  assert.deepEqual(causes, [], 'listeners added after the load');
  await p.setPlaylist([{ pcm: '/api/v1/files/1/pcm' }, { pcm: '/api/v1/files/2/pcm' }, { pcm: '/api/v1/files/3/pcm' }]);
  await p.next();                                            // jump to track 1 (6 s)
  await settled(p, el);
  await startPlaying(p, el);
  el._t = p.base + 2.5; p.tick();                            // prefetch track 2
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.appendedEnd > (p.base + 6.2) * SR && !p.queue.length);
  el._t = p.base + 6.1; p.tick();                            // played into track 2
  assert.deepEqual(causes, ['0:playlist', '1:jump', '2:auto']);
});

test('skip: two next() presses, the playhead entering the middle track, then the target committing: auto, then jump', async () => {
  const { p, el, causes } = await makeList(4, { lens: { 1: 6 }, extra: (id) => (id === 3 ? 400 : 0) });
  await startPlaying(p, el);
  el._t = 2.5; p.tick();
  const pr = Promise.all(press(p, 'nn'));
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length);
  el._t = 6.1; p.tick();
  await pr; await settled(p, el);
  assert.deepEqual(causes, ['1:auto', '2:jump']);
});

test('skip: playing into the pending target (completed by arrival) is an auto trackchange', async () => {
  const { p, el, causes } = await makeList(3, { lens: { 1: 6 }, extra: (id, nth) => (id === 2 && nth === 2 ? 3000 : 0) });
  await startPlaying(p, el);
  el._t = 2.5; p.tick();
  const pr = p.next();
  await wait(p, () => p.nextTrack && p.nextTrack.state === 'appending' && p.appendedEnd > 7 * SR && !p.queue.length);
  el._t = 6.1; p.tick();
  assert.equal(await pr, true);
  assert.deepEqual(causes, ['1:auto']);
});
