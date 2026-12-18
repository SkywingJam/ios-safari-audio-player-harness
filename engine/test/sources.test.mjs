// PcmSource against a fake of the backend PCM segment API (pcm-fake.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PcmSource, PcmPool, MemorySource } from '../src/sources.js';
import { makeFakePcm } from './pcm-fake.mjs';

const SR = 48000, SCALE = 2 ** 24;
const fast = { retryAfterCapMs: 30, retryMaxMs: 40, format: 'f32le' };
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
const mk = (fake, id, o = {}) => new PcmSource('/api/v1/files/' + id + '/pcm', Object.assign({ fetch: fake.fetch }, fast, o));

test('open waits through 503 pcm_preparing; reads are exact, short first segment, then longer ones', async () => {
  const fake = makeFakePcm({ 7: SR * 600 }, { preparing: 2 });
  const waits = [];
  const src = mk(fake, 7, { onWait: (c) => waits.push(c) });
  await src.open();
  assert.equal(src.frames, SR * 600); assert.deepEqual(waits, ['pcm_preparing', 'pcm_preparing']);
  const at = SR * 300 + 137;
  src.need(at);
  assert.equal(src.ready(at, SR), false);
  await until(() => src.ready(at, SR * 20));
  const segs = fake.log.filter((e) => e.kind === 'pcm' && e.status === 200);
  assert.equal(segs[0].start, at); assert.equal(segs[0].frames, 2 * SR, 'first segment is short');
  assert.ok(segs[1].frames >= 8 * SR, 'then normal segments');
  const [L, R] = src.read(at - 5, 100);
  for (let i = 0; i < 100; i++) { const f = at - 5 + i, want = f < at ? 0 : f / SCALE; assert.equal(L[i], Math.fround(want)); assert.equal(R[i], L[i]); }
  src.close();
});

test('at most two segment requests in flight across sources; the next track leaves a slot to the current one', async () => {
  const fake = makeFakePcm({ 1: SR * 600, 2: SR * 600 }, { delayMs: 20 });
  const pool = new PcmPool(2);
  const a = mk(fake, 1, { pool }), b = mk(fake, 2, { pool });
  await a.open(); await b.open();
  a.priority = 0; b.priority = 1;
  b.need(0); a.need(0);
  assert.ok(pool.active <= 2);
  assert.ok(b.flights.length <= 1, 'next track uses at most one slot');
  await until(() => a.ready(0, SR * 15) && b.ready(0, SR * 10));
  assert.ok(fake.maxInFlight <= 2, 'max in flight ' + fake.maxInFlight);
  a.close(); b.close();
});

test('retain drops audio behind; memory stays bounded while reading through a long file', async () => {
  const fake = makeFakePcm({ 1: SR * 3 * 3600 + 11 });
  const src = mk(fake, 1, { format: 's16le' });
  await src.open();
  let peak = 0;
  for (let f = 0; f < SR * 600; f += SR * 5) {
    src.need(f); src.retain(f - SR * 10);
    await until(() => src.ready(f, SR * 5));
    peak = Math.max(peak, src.bytes());
  }
  /* 20 s ahead + 10 s behind + one segment, s16 stereo: about 30 s × 192 kB. */
  assert.ok(peak < 45 * SR * 4, 'peak ' + peak);
  src.need(SR * 3 * 3600 - SR);    // the very end of a 3 h file
  await until(() => src.ready(SR * 3 * 3600 - SR, SR + 11));
  src.close();
});

test('network failure and 503 busy: wait and retry, never skip', async () => {
  const fake = makeFakePcm({ 1: SR * 60 });
  const src = mk(fake, 1);
  await src.open();
  fake.faults.failNext = 3;
  src.need(SR * 10);
  await until(() => src.ready(SR * 10, SR * 2));
  assert.ok(src.stats.retries >= 3);
  fake.faults.next = { status: 503, code: 'pcm_busy' };
  src.need(SR * 40);
  await until(() => src.ready(SR * 40, SR * 2));
  const first = fake.log.filter((e) => e.kind === 'pcm' && e.status === 200).map((e) => e.start);
  assert.ok(first.includes(SR * 10) && first.includes(SR * 40), 'the waited-for ranges themselves were fetched');
  src.close();
});

test('409: every segment of the file is dropped, info read again, onChanged called; 422: onError, no skipping', async () => {
  const fake = makeFakePcm({ 1: SR * 60 });
  let changed = 0, err = null;
  const src = mk(fake, 1, { onChanged: () => changed++, onError: (e) => { err = e; } });
  await src.open();
  src.need(0);
  await until(() => src.ready(0, SR * 10));
  fake.versions.set('1', 'v2');
  src.need(SR * 30);
  await until(() => changed >= 1); await new Promise((r) => setTimeout(r, 30)); assert.equal(changed, 1, "one invalidation");
  assert.equal(src.version, 'v2'); assert.equal(src.ready(0, SR), false, 'old segments dropped');
  src.need(0);
  await until(() => src.ready(0, SR * 2));
  fake.faults.next = { status: 422, code: 'pcm_unsupported' };
  src.need(SR * 50);
  await until(() => err);
  assert.equal(err.code, 'pcm_unsupported'); assert.equal(src.failed.code, 'pcm_unsupported');
  const before = fake.log.length;
  src.need(SR * 55);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fake.log.length, before, 'no further requests after a fatal error');
  src.close();
});

test('MemorySource reads with zero padding outside the track', () => {
  const L = Float32Array.from([1, 2, 3]), m = new MemorySource([L, L]);
  assert.deepEqual([...m.read(-1, 5)[0]], [0, 1, 2, 3, 0]);
  assert.equal(m.ready(-100, 1000), true);
});

test('hidden page: the source keeps more fetched ahead (timers and network callbacks come rarely there)', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const src = mk(fake, 1);
  await src.open();
  src.need(0, false);
  await until(() => src.ready(0, SR * 20) && !src.flights.length);
  assert.equal(src.ready(0, SR * 40), false, 'visible: about 20 s ahead');
  src.need(SR, true);
  await until(() => src.ready(SR, SR * 60) && !src.flights.length);
  src.close();
});

test('requests that never answer time out and are retried (a hung request must not hold a pool slot)', async () => {
  const fake = makeFakePcm({ 1: SR * 600 });
  const src = mk(fake, 1, { segTimeoutMs: 40 });
  await src.open();
  fake.faults.hang = 2;
  src.need(SR * 100);
  await until(() => src.ready(SR * 100, SR * 5), 3000);
  assert.equal(fake.log.filter((e) => e.status === 'hang').length, 2);
  assert.ok(src.stats.retries >= 2);
  assert.equal(src.pool.active, src.flights.length);
  src.close();
  assert.equal(src.pool.active, 0);
});

test('info: headers sent, body hanging — the time limit covers the body; it is retried', async () => {
  let calls = 0;
  const fetch = async (url, init) => {
    calls++;
    const hang = calls === 1;
    return { ok: true, status: 200, headers: { get: () => null },
      json: () => (hang ? new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))
        : Promise.resolve({ version: 'v', rate: 48000, channels: 2, total_frames: SR * 10 })) };
  };
  const src = new PcmSource('/api/v1/files/1/pcm', Object.assign({ fetch, infoTimeoutMs: 30 }, fast));
  const info = await src.open();
  assert.equal(info.total_frames, SR * 10); assert.equal(calls, 2);
  src.close();
});

test('open aborted by the caller while its info request fails late with a plain network error: no waiting state is published', async () => {
  /* The fetch ignores the abort and fails 20 ms later with a TypeError (a request already on the wire). */
  const fetch = () => new Promise((resolve, reject) => setTimeout(() => reject(new TypeError('network error (fake)')), 20));
  const waits = [], logs = [];
  const src = new PcmSource('/api/v1/files/1/pcm', Object.assign({ fetch }, fast, { onWait: (c) => waits.push(c), log: (type) => logs.push(type) }));
  const ctl = new AbortController();
  const opening = src.open(ctl.signal);
  ctl.abort();
  await assert.rejects(opening, (e) => e.name === 'AbortError');
  assert.deepEqual(waits, [], 'no preparing / waiting for a dropped target');
  assert.ok(!logs.includes('pcm.wait'), 'logs: ' + logs.join(','));
  src.close();
});
