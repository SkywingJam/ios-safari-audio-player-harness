// seekHeadLift and diagResumeWork (README「跳转后先出头段」S12). With seekHeadLift 'playing' the head of a resumed run stays in
// force until the promise of that resume's own el.play() is fulfilled (not when tryResume calls el.play()); diagResumeWork
// logs what the engine did between that el.play() and the start. One-shot delays on the fake element: playingDelayMs (the
// start, event and promise, comes later) and playPromiseDelayMs (the promise settles after the event, as WebKit main does
// with its play admission). Fakes only: no main-thread cost, nothing here measures latency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, FakeAudio, FakeMediaSource } from './fakes.mjs';

const SR = 48000, PR = 2112, SCALE = 2 ** 24, HEAD = 1.5, DELAY = 150;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');
const { makeFakePcm } = await import('./pcm-fake.mjs');

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (p, cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await sleep(3); }
};
const traceOf = (p, type) => p.traceLog.filter((e) => e.type === type);
const after = (p, rec, type) => p.traceLog.slice(p.traceLog.indexOf(rec) + 1).filter((e) => e.type === type);
const busy = (ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { /* main-thread work */ } };
const lastOf = (p, type) => traceOf(p, type).pop();

async function make(opts = {}) {
  const files = { 1: 60 * SR, 2: 60 * SR }, offsets = { 1: 0, 2: 60 * SR };
  const fake = makeFakePcm(files, { offsets, delayMs: (u) => (/\/info/.test(u) ? 5 : 2) });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, seekHead: true, pcm: { fetch: fake.fetch, format: 'f32le' } }, opts));
  live.add(p);
  await p.setPlaylist(Object.keys(files).map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'F' + id })));
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  p.play(); await wait(p, () => !el.paused && !p.resumePending && p.el.readyState >= 3);
  el._t = 2.5; p.tick();
  await wait(p, () => p.bufferedAhead() >= 20 && p.pcmPool.active === 0 && !p.opening.size && !p.upcoming.some((t) => t.state === 'loading'));
  return { p, el };
}

function rampOk(fromSec, toSec) {
  const f = FakeMediaSource.last.sb.frames;
  const a = Math.ceil(fromSec * SR / 1024) * 1024, b = Math.floor(toSec * SR / 1024) * 1024;
  let n = 0;
  for (let k = a; k < b; k += 1024) { const e = f.get(k); assert.ok(e, 'missing frame at ' + k); assert.equal(e.v, k / SCALE, 'timeline frame ' + k); n++; }
  return n;
}

/* Seek 5 s ahead (audio already fetched), the element's start delayed by DELAY ms after the resume's play(). Fills run
   until the resume, then for about DELAY * 2/3 ms more: returns the run, its target frame and the highest frame fed
   between the resume and the element's 'playing'. */
async function seekWithLateStart(p, el) {
  const t = el.currentTime + 5, f0 = Math.floor(t * SR);
  assert.ok(p.cur.src.ready(f0, 4 * SR), 'target and 4 s after it fetched already');
  el.playingDelayMs = DELAY;   // consumed by the resume's play() (the seek pauses the element, it does not play it)
  p.seek(t);
  await wait(p, () => !p.resumePending);
  const run = p.run, playings = traceOf(p, 'el.playing').length;
  let maxF = run.f;
  const t0 = Date.now();
  while (Date.now() - t0 < DELAY * 2 / 3 && traceOf(p, 'el.playing').length === playings) { p.fill(); maxF = Math.max(maxF, run.f); await sleep(3); }
  assert.equal(traceOf(p, 'el.playing').length, playings, 'the element has not started yet');
  return { t, f0, run, maxF };
}

test('S12 seekHeadLift playing: nothing past the head between the resume and the element\'s playing; playing lifts it (started), the rest follows, the audio is continuous', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing' });
  const { t, f0, run, maxF } = await seekWithLateStart(p, el);
  assert.ok(run.head, 'head still in force after the resume');
  assert.ok(run.head.attempt, 'bound to the resume attempt');
  assert.ok(maxF <= f0 + HEAD * SR, 'fed ' + ((maxF - f0) / SR).toFixed(2) + ' s past the target before playing (head ' + HEAD + ' s)');
  assert.equal(after(p, lastOf(p, 'restart'), 'head.lift').length, 0, 'no lift before playing');
  await wait(p, () => !p.run.head);
  const lift = lastOf(p, 'head.lift'), playing = lastOf(p, 'el.playing');
  assert.equal(lift.why, 'started');
  assert.equal(lift.held, true);
  assert.ok(p.traceLog.indexOf(lift) > p.traceLog.indexOf(playing), 'lifted at the element\'s playing');
  assert.ok(lift.ms >= DELAY - 5, 'lifted ' + lift.ms + ' ms after the restart');
  await wait(p, () => p.bufferedAhead() >= 8);
  assert.ok(rampOk(t + 0.05, t + 7.5) > 300);
  assert.equal(p.state().paused, false);
});

test('S12 contrast, seekHeadLift resume (default): the same seek feeds past the head before the element plays', async () => {
  const { p, el } = await make();
  const { f0, maxF } = await seekWithLateStart(p, el);
  assert.equal(lastOf(p, 'head.lift').why, 'resume');
  assert.ok(maxF > f0 + (HEAD + 0.5) * SR, 'fed ' + ((maxF - f0) / SR).toFixed(2) + ' s past the target before playing');
});

test('S12 the element never starts: seekHeadMaxMs still lifts the head (timeout)', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', seekHeadMaxMs: 120 });
  const t = el.currentTime + 5;
  el.playingDelayMs = 3000;
  p.seek(t);
  await wait(p, () => !p.resumePending);
  assert.ok(p.run.head && p.run.head.attempt);
  await wait(p, () => !p.run.head, 2000);
  assert.equal(lastOf(p, 'head.lift').why, 'timeout');
});

test('S12 paused between the resume and playing: lifted as paused at the next fill, no started lift afterwards', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing' });
  el.playingDelayMs = 60;
  p.seek(el.currentTime + 5);
  await wait(p, () => !p.resumePending);
  const run = p.run, rs = lastOf(p, 'restart');
  assert.ok(run.head && run.head.attempt);
  p.pause();
  await sleep(100);
  for (let i = 0; i < 3; i++) p.fill();
  const lifts = after(p, rs, 'head.lift');
  assert.ok(!lifts.some((e) => e.why === 'started'), 'no started lift: ' + JSON.stringify(lifts.map((e) => e.why)));
});

test('S12 a head.lift listener that destroys the player at the started lift: nothing more runs, no throw', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing' });
  let hit = 0;
  p.addEventListener('trace', (e) => { const r = e.detail || e; if (r.type === 'head.lift' && r.why === 'started') { hit++; p.destroy(); } });
  el.playingDelayMs = 30;
  p.seek(el.currentTime + 5);
  await wait(p, () => hit > 0 || p.destroyed, 2000);
  await sleep(20);
  assert.equal(hit, 1);
  assert.equal(p.destroyed, true);
});

test('S12 diagResumeWork: one resume.work per resume at its start; feeds in the window with lift at resume, none with lift at playing', async () => {
  const res = {};
  for (const mode of ['resume', 'playing']) {
    const { p, el } = await make({ seekHeadLift: mode, diagResumeWork: true });
    const n0 = traceOf(p, 'resume.work').length;
    el.playingDelayMs = DELAY;
    p.seek(el.currentTime + 5);
    await wait(p, () => traceOf(p, 'resume.work').length > n0);
    await sleep(10);
    const rws = traceOf(p, 'resume.work').slice(n0);
    assert.equal(rws.length, 1, mode + ': one record');
    const rw = rws[0];
    assert.deepEqual(Object.keys(rw).sort(), ['feedMs', 'feeds', 'fillMs', 'fills', 'maxGapMs', 'ms', 'sec', 'startMs', 't', 'type']);
    assert.ok(rw.ms >= DELAY - 5 && rw.startMs >= rw.ms, mode + ': ' + rw.ms + ' / ' + rw.startMs + ' ms');
    assert.ok(rw.fills > 0 && rw.maxGapMs >= 0 && rw.maxGapMs <= rw.ms + 1);
    assert.ok(p.traceLog.indexOf(rw) > p.traceLog.indexOf(lastOf(p, 'el.playing')));
    res[mode] = rw;
    p.destroy(); live.delete(p);
  }
  console.log('# resume.work ' + JSON.stringify(res));
  assert.ok(res.resume.feeds > 0 && res.resume.sec >= 0.5, 'lift at resume: the backlog is fed before playing (' + res.resume.sec + ' s)');
  assert.equal(res.playing.feeds, 0, 'lift at playing: nothing fed before playing');
});

test('S12 options off: no resume.work record, no started lift, no extra playing listener', async () => {
  const { p, el } = await make();
  el.playingDelayMs = 30;
  p.seek(el.currentTime + 5);
  await wait(p, () => traceOf(p, 'el.playing').length && !p.run.head);
  await sleep(40);
  assert.equal(traceOf(p, 'resume.work').length, 0);
  assert.ok(!traceOf(p, 'head.lift').some((e) => e.why === 'started'));
  assert.ok(p.resumeWork == null, 'nothing measured');
});

/* ---------------- review round 1 (2026-11-29) ---------------- */

test('S12 review 1: a playing still queued from an earlier resume does not lift the later run nor close its record; the later one lifts at its own start', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true });
  const t1 = el.currentTime + 5, t2 = el.currentTime + 8;
  el.playingDelayMs = 80;   // the first resume's start (event and promise) is queued for 80 ms
  p.seek(t1);
  await wait(p, () => !p.resumePending);
  const t0 = Date.now();
  p.seek(t2);               // pauses the element (the first promise is rejected; its queued playing stays queued)
  el.playingDelayMs = 300;  // consumed by the second resume's play()
  const rs2 = lastOf(p, 'restart'), run2 = p.run, f2 = Math.floor(t2 * SR);
  await wait(p, () => !p.resumePending);
  assert.ok(Date.now() - t0 < 70, 'second resume before the first playing: ' + (Date.now() - t0) + ' ms');
  let maxF = run2.f;
  while (Date.now() - t0 < 160) { p.fill(); maxF = Math.max(maxF, run2.f); await sleep(3); }
  assert.equal(after(p, rs2, 'el.playing').length, 1, 'the first resume\'s playing came after the second play()');
  assert.equal(after(p, rs2, 'head.lift').length, 0, 'no lift from the earlier playing');
  assert.equal(after(p, rs2, 'resume.work').length, 0, 'no record from the earlier playing');
  assert.ok(run2.head && run2.head.attempt);
  assert.ok(maxF <= f2 + HEAD * SR, 'fed ' + ((maxF - f2) / SR).toFixed(2) + ' s past the second target');
  await wait(p, () => !run2.head);
  const lift = after(p, rs2, 'head.lift'), rws = after(p, rs2, 'resume.work');
  assert.deepEqual(lift.map((e) => e.why), ['started']);
  assert.equal(rws.length, 1, 'one record, for the second resume');
  assert.ok(rws[0].ms >= 290 && rws[0].startMs >= 290, 'its own start: ' + rws[0].ms + ' / ' + rws[0].startMs + ' ms');
  assert.equal(after(p, rs2, 'el.playing').length, 2);
});

test('S12 review 1: a refused resume drops its record; the user\'s retry is not counted as that resume', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true, pauseKeepAlive: false });
  el.rejectNextPlay = new DOMException('refused', 'NotAllowedError');   // the transaction's resume is refused
  p.seek(el.currentTime + 5);
  const rs = lastOf(p, 'restart');
  await wait(p, () => after(p, rs, 'play.error').length > 0);
  assert.equal(p.state().paused, true);
  await sleep(150);
  p.play();                 // the user's retry (a direct el.play(), not a resume)
  await wait(p, () => after(p, rs, 'el.playing').length > 0);
  await sleep(20);
  assert.equal(after(p, rs, 'resume.work').length, 0, JSON.stringify(after(p, rs, 'resume.work')));
  assert.ok(!after(p, rs, 'head.lift').some((e) => e.why === 'started'));
});

test('S12 review 1: the window ends at the entry of the playing event (a slow playing listener is not counted); startMs is the promise', async () => {
  const { p, el } = await make({ diagResumeWork: true });
  let slow = 0;
  p.addEventListener('playing', () => { if (slow === 0) { slow = 1; busy(40); } });   // the page's listener, after the engine's
  el.playingDelayMs = 60;
  p.seek(el.currentTime + 5);
  const rs = lastOf(p, 'restart');
  await wait(p, () => after(p, rs, 'resume.work').length > 0);
  const rw = after(p, rs, 'resume.work')[0];
  assert.equal(slow, 1);
  assert.ok(rw.ms >= 55 && rw.ms < 60 + 25, 'window ' + rw.ms + ' ms');
  assert.ok(rw.startMs >= rw.ms + 35, 'promise ' + rw.startMs + ' ms (after the 40 ms listener)');
  assert.ok(rw.maxGapMs <= rw.ms + 1, 'maxGapMs ' + rw.maxGapMs + ' within the window');
});

test('S12 review 1: playing before the play() promise (WebKit main: the admission after the event): the head waits for the promise', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true });
  const t = el.currentTime + 5, f0 = Math.floor(t * SR);
  el.playPromiseDelayMs = 120;
  p.seek(t);
  const rs = lastOf(p, 'restart'), run = p.run;
  await wait(p, () => after(p, rs, 'el.playing').length > 0);
  const t0 = Date.now();
  let maxF = run.f;
  while (Date.now() - t0 < 70) { p.fill(); maxF = Math.max(maxF, run.f); await sleep(3); }
  assert.ok(run.head && run.head.attempt, 'still held after the playing event');
  assert.equal(after(p, rs, 'head.lift').length, 0);
  assert.ok(maxF <= f0 + HEAD * SR, 'fed ' + ((maxF - f0) / SR).toFixed(2) + ' s past the target');
  await wait(p, () => !run.head);
  assert.equal(lastOf(p, 'head.lift').why, 'started');
  const rw = after(p, rs, 'resume.work')[0];
  assert.ok(rw.startMs - rw.ms >= 110, 'event at ' + rw.ms + ' ms, promise at ' + rw.startMs + ' ms');
  assert.equal(rw.feeds, 0, 'nothing fed up to the event');
});

/* ---------------- review round 2 (2026-11-29): every engine pause of the element ends a pending resume ---------------- */

const PROF = { preampDb: -3, filters: [{ on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 1 }] };

/* Seek 5 s ahead. The resume's el.play() promise is already taken for resolution (playCommitted: HTML queues it with the
   start; WebKit main once the admission is back), its start 60 ms later; right after the call `act` runs in a microtask
   (allowed by the listener contract) and pauses the element, which no longer rejects that promise. Returns the restart
   record, the run and the resume record of that seek. */
async function resumeThen(p, el, act) {
  let resumeRec = null;
  const onTrace = (e) => { if (e.detail.type === 'resume' && !resumeRec) { resumeRec = e.detail; queueMicrotask(() => act(p)); } };
  p.addEventListener('trace', onTrace);
  el.playCommitted = true;   // consumed by the resume's play() (the seek only pauses the element)
  p.seek(el.currentTime + 5);
  const rs = lastOf(p, 'restart'), run = p.run;
  await wait(p, () => resumeRec);
  p.removeEventListener('trace', onTrace);
  return { rs, run, resumeRec };
}

test('S12 review 2: a new playlist right after the resume\'s play(): the old resume gets no resume.work and no started lift', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true });
  const files = ['/api/v1/files/1/pcm', '/api/v1/files/2/pcm'];
  let listSet = null;
  const { resumeRec, run } = await resumeThen(p, el, (p) => { listSet = p.setPlaylist(files.map((u, i) => ({ pcm: u, title: 'N' + i })), { startIndex: 1 }); });
  assert.ok(listSet, 'the new playlist was set in the microtask');
  await listSet.catch(() => {});
  await sleep(150);
  /* Records after the old resume and before the new list's own resume (if it resumed at all). */
  const tail = p.traceLog.slice(p.traceLog.indexOf(resumeRec) + 1);
  const next = tail.findIndex((e) => e.type === 'resume');
  const before = next < 0 ? tail : tail.slice(0, next);
  assert.equal(before.filter((e) => e.type === 'resume.work').length, 0, JSON.stringify(before.filter((e) => e.type === 'resume.work')));
  assert.ok(!before.some((e) => e.type === 'head.lift' && e.why === 'started'), 'no started lift of the old run');
  assert.ok(!(run.head && run.head.attempt), 'the old run is not bound to the dropped attempt');
});

test('S12 review 2: a PEQ switch (drain) right after the resume\'s play(): the old resume gets no resume.work, its run no started lift and nothing past its head', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true });
  let drainSeen = false;
  const { rs, run, resumeRec } = await resumeThen(p, el, (p) => { p.setProfile(PROF); drainSeen = !!p.drain || traceOf(p, 'peq.switch').length > 0; });
  assert.ok(drainSeen, 'the PEQ switch ran');
  const f0 = Math.floor(rs.at * SR);
  let maxF = run.f;
  await wait(p, () => { maxF = Math.max(maxF, run.dead ? 0 : run.f); return !p.drain && p.run !== run; });
  /* Up to the PEQ re-render (the old run is replaced there): nothing of the old resume. */
  const tail = p.traceLog.slice(p.traceLog.indexOf(resumeRec) + 1);
  const upTo = tail.slice(0, tail.findIndex((e) => e.type === 'restart'));
  assert.equal(upTo.filter((e) => e.type === 'resume.work').length, 0, JSON.stringify(upTo.filter((e) => e.type === 'resume.work')));
  assert.ok(!upTo.some((e) => e.type === 'head.lift' && e.why === 'started'), 'no started lift during the drain: ' + JSON.stringify(upTo.filter((e) => e.type === 'head.lift')));
  assert.ok(maxF <= f0 + HEAD * SR + 1, 'old run fed ' + ((maxF - f0) / SR).toFixed(2) + ' s past its target');
  await wait(p, () => !p.resumePending && !p.drain && traceOf(p, 'resume.work').length > 0);
  await wait(p, () => after(p, lastOf(p, 'restart'), 'resume.work').length === 1);   // the PEQ re-render's own resume: one record
});

test('S12 review 3: the system pauses the element right after the resume\'s play(): no resume.work, no started lift for that resume', async () => {
  const { p, el } = await make({ seekHeadLift: 'playing', diagResumeWork: true });
  const { resumeRec, run } = await resumeThen(p, el, () => { el.pause(); });   // not an engine pause: the 'external' path
  await sleep(150);
  const tail = p.traceLog.slice(p.traceLog.indexOf(resumeRec) + 1);
  const next = tail.findIndex((e) => e.type === 'resume');
  const before = next < 0 ? tail : tail.slice(0, next);
  assert.equal(before.filter((e) => e.type === 'resume.work').length, 0, JSON.stringify(before.filter((e) => e.type === 'resume.work')));
  assert.ok(!before.some((e) => e.type === 'head.lift' && e.why === 'started'), 'no started lift: ' + JSON.stringify(before.filter((e) => e.type === 'head.lift')));
  assert.ok(!(run.head && run.head.attempt), 'the run is not bound to the dropped attempt');
});

test('S12 review 3, diagnostic only (production options): a system pause right after the resume\'s play() leaves no resume.work', async () => {
  const { p, el } = await make({ diagResumeWork: true });
  const { resumeRec } = await resumeThen(p, el, () => { el.pause(); });
  await sleep(150);
  const tail = p.traceLog.slice(p.traceLog.indexOf(resumeRec) + 1);
  const next = tail.findIndex((e) => e.type === 'resume');
  const before = next < 0 ? tail : tail.slice(0, next);
  assert.equal(before.filter((e) => e.type === 'resume.work').length, 0, JSON.stringify(before.filter((e) => e.type === 'resume.work')));
});
