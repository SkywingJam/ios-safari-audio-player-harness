// PcmSource.open(): the info read's retry limit (infoRetryMaxMs), a 409 retried once, and the normal paths unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PcmSource } from '../src/sources.js';

const SR = 48000;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/* Info answers in order (the last one repeats): 200, 'hang' (never answers; rejects when aborted), or { status, code,
   retryAfter, delay } (delay: ms before the answer, on the clock). Records { t, status } per request. */
function scriptedInfo(answers, now) {
  const log = [];
  let i = 0;
  const fetch = async (url, init = {}) => {
    const a = answers[Math.min(i++, answers.length - 1)];
    const aborted = () => new DOMException('aborted', 'AbortError');
    if (a === 'hang') {
      log.push({ t: now(), status: 'hang' });
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(aborted()), { once: true }));
    }
    const status = a === 200 ? 200 : a.status;
    log.push({ t: now(), status });
    if (a.delay) await new Promise((resolve, reject) => { const t = setTimeout(resolve, a.delay); init.signal.addEventListener('abort', () => { clearTimeout(t); reject(aborted()); }, { once: true }); });
    if (status === 200) return new Response(JSON.stringify({ version: 'v1', rate: SR, channels: 2, total_frames: SR * 10 }), { status });
    return new Response(JSON.stringify({ code: a.code, error: a.code }), { status, headers: a.retryAfter ? { 'Retry-After': String(a.retryAfter) } : {} });
  };
  return { fetch, log };
}

function fakeClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  return async (ms) => { for (let i = 0; i < 3; i++) await nextTurn(); t.mock.timers.tick(ms); for (let i = 0; i < 3; i++) await nextTurn(); };
}

/* Runs open() on the fake clock in 1 ms steps (request times exact to the millisecond) for at most `maxMs`; returns its
   outcome and the request log. */
async function openOnClock(t, answers, opts = {}, maxMs = 120000) {
  const advance = fakeClock(t);
  const s = scriptedInfo(answers, () => Date.now());
  const src = new PcmSource('/api/v1/files/1/pcm', Object.assign({ fetch: s.fetch }, opts));
  let outcome = null, at = null;
  src.open().then((info) => { outcome = { ok: true, frames: info.total_frames }; at = Date.now(); }, (e) => { outcome = { ok: false, code: e.code, status: e.status, name: e.name }; at = Date.now(); });
  for (let ms = 0; ms <= maxMs && !outcome; ms += 1) await advance(1);
  src.close();
  return { outcome, log: s.log, at };
}

const P503 = { status: 503, code: 'pcm_preparing', retryAfter: 1 };

test('info: the normal paths keep their requests and timing (first answer 200; one or two 503 with Retry-After 1)', async (t) => {
  for (const [answers, times] of [[[200], [0]], [[P503, 200], [0, 1000]], [[P503, P503, 200], [0, 1000, 2000]]]) {
    await t.test(`${answers.length - 1} x 503`, async (tt) => {
      const r = await openOnClock(tt, answers);
      assert.deepEqual(r.outcome, { ok: true, frames: SR * 10 });
      assert.deepEqual(r.log.map((e) => e.t), times);
      assert.deepEqual(r.log.map((e) => e.status), answers.map((a) => (a === 200 ? 200 : 503)));
    });
  }
});

test('info: 503 for good (a file the backend can never prepare) ends within infoRetryMaxMs (default 30 s) with pcm_info_timeout', async (t) => {
  const r = await openOnClock(t, [P503], {}, 35000);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_info_timeout', status: 503, name: 'PcmError' });
  assert.deepEqual(r.log.map((e) => e.t), Array.from({ length: 30 }, (_, k) => k * 1000), 'requests at 0, 1, ..., 29 s, as without the limit');
  assert.equal(r.at, 29000, 'the wait after the 29 s answer would end at the deadline: given up at once');
});

test('info: network failures for good also end after infoRetryMaxMs', async (t) => {
  const advance = fakeClock(t);
  let n = 0;
  const src = new PcmSource('/api/v1/files/1/pcm', { infoRetryMaxMs: 5000, fetch: async () => { n++; throw new TypeError('network (fake)'); } });
  let outcome = null;
  src.open().then(() => { outcome = { ok: true }; }, (e) => { outcome = { ok: false, code: e.code, status: e.status }; });
  for (let ms = 0; ms <= 60000 && !outcome; ms += 1) await advance(1);
  assert.deepEqual(outcome, { ok: false, code: 'pcm_info_timeout', status: 0 });
  assert.ok(Date.now() <= 5000, 'ended within the limit: ' + Date.now());
  assert.equal(n, 4, 'requests at 0, 0.5, 1.5, 3.5 s; the next wait (4 s) would end past 5 s');
});

test('info: a first 409 is retried once at once; the answer after it counts', async (t) => {
  const r = await openOnClock(t, [{ status: 409, code: 'pcm_source_changed' }, 200]);
  assert.deepEqual(r.outcome, { ok: true, frames: SR * 10 });
  assert.deepEqual(r.log.map((e) => [e.t, e.status]), [[0, 409], [0, 200]]);
});

test('info: a second 409 is final', async (t) => {
  const r = await openOnClock(t, [{ status: 409, code: 'pcm_source_changed' }]);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_source_changed', status: 409, name: 'PcmError' });
  assert.equal(r.log.length, 2);
});

test('info: other 4xx stay final at once', async (t) => {
  const r = await openOnClock(t, [{ status: 422, code: 'pcm_unsupported' }]);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_unsupported', status: 422, name: 'PcmError' });
  assert.equal(r.log.length, 1);
});

/* Review of ea61a09 (B4): the requests that are made keep their times; nothing runs past the deadline. */
test('info: a 503 answered at 29.5 s (Retry-After 1) is not followed by a request: given up then', async (t) => {
  const r = await openOnClock(t, [{ ...P503, delay: 29500 }, 200], {}, 35000);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_info_timeout', status: 503, name: 'PcmError' });
  assert.deepEqual(r.log.map((e) => e.t), [0]);
  assert.equal(r.at, 29500);
});

test('info: a request made before the deadline that hangs is cut at the deadline (pcm_info_timeout), not after infoTimeoutMs', async (t) => {
  const r = await openOnClock(t, [{ status: 503, code: 'pcm_preparing', retryAfter: 29 }, 'hang'], {}, 70000);
  assert.deepEqual(r.log.map((e) => [e.t, e.status]), [[0, 503], [29000, 'hang']]);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_info_timeout', status: 0, name: 'PcmError' });
  assert.equal(r.at, 30000);
});

test('info: a legal Retry-After 30 after a 500 ms answer would wait past the deadline: given up at once, no request at 30 s', async (t) => {
  const r = await openOnClock(t, [{ status: 503, code: 'pcm_preparing', retryAfter: 30, delay: 500 }, 200], {}, 35000);
  assert.deepEqual(r.log.map((e) => e.t), [0]);
  assert.deepEqual(r.outcome, { ok: false, code: 'pcm_info_timeout', status: 503, name: 'PcmError' });
  assert.equal(r.at, 500);
});

test('info: closing the source while a request cut by the deadline is in flight is an AbortError, not a timeout', async (t) => {
  const advance = fakeClock(t);
  const s = scriptedInfo([{ status: 503, code: 'pcm_preparing', retryAfter: 29 }, 'hang'], () => Date.now());
  const src = new PcmSource('/api/v1/files/1/pcm', { fetch: s.fetch });
  let outcome = null;
  src.open().then(() => { outcome = { ok: true }; }, (e) => { outcome = { ok: false, name: e.name, timeout: e.code === 'pcm_info_timeout' }; });
  for (let ms = 0; ms < 29500 && !outcome; ms += 1) await advance(1);
  assert.equal(s.log.length, 2);
  src.close();
  for (let i = 0; i < 5 && !outcome; i++) await advance(1);
  assert.deepEqual(outcome, { ok: false, name: 'AbortError', timeout: false });
});

/* ---- the caller's abort while the body of an error answer is being read (recheck of the fix rounds) ---- */

/* An answer whose body never finishes; reading it fails with AbortError once the request's signal aborts (as fetch does). */
function hangingBody(status, init) {
  const body = new ReadableStream({ start(c) { init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true }); } });
  return new Response(body, { status, headers: status === 503 ? { 'Retry-After': '30' } : {} });   // 30 s: as in the review's probe
}

for (const status of [503, 422]) {
  test(`info: the caller aborts while the body of a ${status} is being read: AbortError, not an HTTP error or a timeout`, async (t) => {
    const advance = fakeClock(t);
    const src = new PcmSource('/api/v1/files/1/pcm', { fetch: async (url, init) => hangingBody(status, init) });
    const ctl = new AbortController();
    let outcome = null;
    src.open(ctl.signal).then(() => { outcome = { ok: true }; }, (e) => { outcome = { name: e.name, code: e.code === 'pcm_info_timeout' || /^http_/.test(e.code || '') ? e.code : undefined, at: Date.now() }; });
    for (let ms = 0; ms < 100; ms += 1) await advance(1);
    ctl.abort();
    for (let i = 0; i < 20 && !outcome; i++) await advance(1);
    assert.deepEqual(outcome, { name: 'AbortError', code: undefined, at: 100 });
  });
}

test('info: a 422 whose body hangs until the request time limit is still http_422 (unchanged)', async (t) => {
  const advance = fakeClock(t);
  const src = new PcmSource('/api/v1/files/1/pcm', { fetch: async (url, init) => hangingBody(422, init) });
  let outcome = null;
  src.open().then(() => { outcome = { ok: true }; }, (e) => { outcome = { code: e.code, at: Date.now() }; });
  for (let ms = 0; ms <= 31000 && !outcome; ms += 50) await advance(50);
  assert.deepEqual(outcome, { code: 'http_422', at: 30000 });
});
