// Request timing in the pcm.seg / pcm.info trace records: hdrMs (fetch resolved, headers) and st (parsed
// backend and proxy Server-Timing metrics).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PcmSource, serverTiming } from '../src/sources.js';
import { makeFakePcm } from './pcm-fake.mjs';

const SR = 48000;
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
const SEG_ST = 'pcm-total;dur=45.678, pcm-info;dur=0.012, pcm-decode;dur=30.149, pcm-publish;dur=1.250, pcm-cache;desc="miss", proxy-total;dur=54.62, proxy-conn;desc=reuse';
const INFO_ST = 'pcm-total;dur=2.345, pcm-info;dur=1.999, proxy-total;dur=3.52, proxy-conn;desc=new';
const hdr = (v) => ({ headers: { get: (k) => (k.toLowerCase() === 'server-timing' ? v : null) } });

async function run(fakeOpts) {
  const fake = makeFakePcm({ 1: SR * 60 }, fakeOpts);
  const recs = [];
  const src = new PcmSource('/api/v1/files/1/pcm', { fetch: fake.fetch, format: 'f32le', log: (type, d) => recs.push(Object.assign({ type }, d)) });
  await src.open();
  src.need(0);
  await until(() => recs.filter((r) => r.type === 'pcm.seg').length >= 2);
  src.close();
  return { info: recs.find((r) => r.type === 'pcm.info'), segs: recs.filter((r) => r.type === 'pcm.seg') };
}

test('pcm.seg and pcm.info carry hdrMs <= ms and the parsed Server-Timing', async () => {
  const { info, segs } = await run({ delayMs: 15, bodyDelayMs: 40, serverTiming: (url) => (url.includes('/info') ? INFO_ST : SEG_ST) });
  for (const s of segs) {
    assert.equal(typeof s.hdrMs, 'number'); assert.ok(s.hdrMs <= s.ms, JSON.stringify(s));
    assert.ok(s.ms - s.hdrMs >= 30, 'body time shows in ms only: ' + JSON.stringify(s));
    assert.deepEqual(s.st, { total: 45.7, info: 0, decode: 30.1, publish: 1.3, cache: 'miss', proxy: 54.6, conn: 'reuse' });
  }
  assert.equal(typeof info.hdrMs, 'number'); assert.ok(info.hdrMs <= info.ms);
  assert.deepEqual(info.st, { total: 2.3, info: 2, proxy: 3.5, conn: 'new' });
});

test('serverTiming(): Fetch combines the backend and proxy header lines', () => {
  const res = new Response(null, { headers: [
    ['Server-Timing', 'pcm-total;dur=50, pcm-cache;desc="hit"'],
    ['Server-Timing', 'proxy-total;dur="53.64";dur=80, proxy-conn;desc="new";desc=reuse, proxy-conn;desc=reuse'],
  ] });
  assert.deepEqual(serverTiming(res), { total: 50, cache: 'hit', proxy: 53.6, conn: 'new' });
});

test('serverTiming(): invalid proxy durations and connection labels are omitted', () => {
  for (const dur of ['-1', '1e3', 'Infinity', '9'.repeat(400), '"bad"', '']) {
    assert.deepEqual(serverTiming(hdr(`proxy-total;dur=${dur};dur=3, proxy-conn;desc=reuse`)), { conn: 'reuse' }, dur);
  }
  for (const desc of ['other', 'NEW', 'constructor', '"new,reuse"', '""', '']) {
    assert.deepEqual(serverTiming(hdr(`proxy-conn;desc=${desc};desc=new, proxy-total;dur=0`)), { proxy: 0 }, desc);
  }
  assert.equal(serverTiming(hdr('proxy-total;desc=new, proxy-conn;dur=1')), undefined);
});

test('no Server-Timing header: no st field, hdrMs still there', async () => {
  const { info, segs } = await run({});
  for (const r of [info, ...segs]) { assert.equal(r.st, undefined); assert.ok(r.hdrMs <= r.ms); }
  assert.ok(!JSON.stringify(segs).includes('"st"'));
});

test('malformed Server-Timing: segments still play, nothing usable is logged', async () => {
  const { segs } = await run({ serverTiming: 'pcm-total;dur=abc, pcm-decode;dur=, ;;;, pcm-cache;desc="<x>", pcm-publish;dur=-1' });
  assert.ok(segs.length >= 2);
  for (const s of segs) assert.equal(s.st, undefined);
});

test('serverTiming(): other entries ignored, odd input never throws', () => {
  assert.deepEqual(serverTiming(hdr('cdn-cache;desc=HIT, pcm-total;dur=12.34;desc="x", edge;dur=5, pcm-cache;desc=hit')), { total: 12.3, cache: 'hit' });
  assert.deepEqual(serverTiming(hdr('PCM-Total; dur = 7')), { total: 7 });
  for (const bad of [undefined, null, {}, { headers: null }, { headers: { get: () => { throw new Error('x'); } } }, hdr(''), hdr(42), hdr('pcm-total'), hdr('pcm-total;dur=Infinity'), hdr('x'.repeat(2000))]) {
    assert.equal(serverTiming(bad), undefined);
  }
});

test('pcm.seg ms ends when the body is read, before the segment is checked and stored', async () => {
  const fake = makeFakePcm({ 1: SR * 60 }, {});
  const recs = [];
  const src = new PcmSource('/api/v1/files/1/pcm', { fetch: fake.fetch, format: 'f32le', log: (type, d) => recs.push(Object.assign({ type }, d)) });
  await src.open();
  const insert = src.insert.bind(src);
  src.insert = (seg) => { const t = performance.now(); while (performance.now() - t < 30); insert(seg); };   // slow storing
  src.need(0);
  await until(() => recs.some((r) => r.type === 'pcm.seg'));
  src.close();
  const s = recs.find((r) => r.type === 'pcm.seg');
  assert.ok(s.ms < 20, 'storing time is not in ms: ' + JSON.stringify(s));
});

test('serverTiming(): quoted-strings do not split; quoted numbers; the first dur and the first metric of a name win', () => {
  assert.deepEqual(serverTiming(hdr('edge;desc="region, pcm-decode;dur=900, ok", pcm-total;dur=12')), { total: 12 });
  assert.deepEqual(serverTiming(hdr('edge;desc="a\\", pcm-decode;dur=5;x=", pcm-total;dur=1')), { total: 1 });   // \" stays inside
  assert.deepEqual(serverTiming(hdr('pcm-total;dur="12.5"')), { total: 12.5 });
  assert.deepEqual(serverTiming(hdr('pcm-total;dur=12;dur=50')), { total: 12 });
  assert.deepEqual(serverTiming(hdr('pcm-total;dur=x;dur=50')), undefined);   // the first dur is the one, even unusable
  assert.deepEqual(serverTiming(hdr('pcm-total;dur=7, pcm-total;dur=9')), { total: 7 });
  assert.deepEqual(serverTiming(hdr('pcm-cache;desc="bypass";desc=hit')), { cache: 'bypass' });
  assert.equal(serverTiming(hdr('pcm-total;dur="12')), undefined);
});

test('serverTiming(): only the declared metrics, decimal finite durations, the four cache values', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'total']) {
    assert.equal(serverTiming(hdr(name + ';dur=1')), undefined, name);
  }
  for (const d of ['0x10', '1e3', '1e308', '9'.repeat(400), '+5', '-0', ' ', 'Infinity', '1_0']) {
    assert.equal(serverTiming(hdr('pcm-decode;dur=' + d)), undefined, d);
  }
  assert.deepEqual(serverTiming(hdr('pcm-decode;dur=.5, pcm-publish;dur=3.')), { decode: 0.5, publish: 3 });
  for (const c of ['hit', 'miss', 'partial', 'bypass']) assert.deepEqual(serverTiming(hdr('pcm-cache;desc=' + c)), { cache: c });
  for (const c of ['stale', 'HIT', 'constructor', '']) assert.equal(serverTiming(hdr('pcm-cache;desc="' + c + '"')), undefined, c);
});
