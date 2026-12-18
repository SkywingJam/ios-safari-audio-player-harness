// The local PCM segment API stand-in (tools/pcm-local.mjs) against docs/pcm-segment-api.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePcmHandler } from '../tools/pcm-local.mjs';

function writeWav(file, { rate = 48000, channels = 2, frames, bits = 16, value }) {
  const bps = bits / 8, data = Buffer.alloc(frames * channels * bps);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
    const v = value(i, c), o = (i * channels + c) * bps;
    if (bits === 16) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), o); else data.writeFloatLE(v, o);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); h.writeUInt16LE(bits === 32 ? 3 : 1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * bps, 28); h.writeUInt16LE(channels * bps, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-local-'));
const stereo = path.join(dir, 's.wav'), mono = path.join(dir, 'm.wav'), r44 = path.join(dir, 'r44.wav'), hot = path.join(dir, 'hot.wav');
writeWav(stereo, { frames: 100000, value: (i, c) => ((i % 1000) - 500) / 1000 * (c ? -1 : 1) });
writeWav(mono, { channels: 1, frames: 5000, value: (i) => (i % 100) / 200 });
writeWav(r44, { rate: 44100, frames: 1000, value: () => 0 });
writeWav(hot, { bits: 32, frames: 1000, value: () => 1.5 });

async function withServer(opts, fn) {
  const handler = makePcmHandler([stereo, mono, r44, hot], opts);
  const srv = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try { await fn(base); } finally { srv.close(); }
}

test('info and exact ranges (s16le), short segment at the end, 416 beyond', () => withServer({}, async (base) => {
  const info = await (await fetch(base + '/api/v1/files/0/pcm/info?rate=48000')).json();
  assert.equal(info.total_frames, 100000); assert.equal(info.rate, 48000); assert.equal(info.channels, 2); assert.ok(info.version);
  assert.equal(info.sample_equivalence, 'continuous-reference');
  const r = await fetch(base + '/api/v1/files/0/pcm?start=1234&frames=500&rate=48000&channels=2&format=s16le&version=' + info.version);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-pcm-start-frame'), '1234'); assert.equal(r.headers.get('x-pcm-frames'), '500');
  assert.equal(r.headers.get('x-pcm-total-frames'), '100000'); assert.equal(r.headers.get('x-pcm-version'), info.version);
  assert.match(r.headers.get('cache-control'), /immutable/);
  const b = Buffer.from(await r.arrayBuffer());
  assert.equal(b.length, 500 * 4);
  for (const i of [0, 1, 250, 499]) {
    const src = Math.round((((1234 + i) % 1000) - 500) / 1000 * 32768);
    assert.equal(b.readInt16LE(i * 4), Math.max(-32768, Math.min(32767, src)));
    assert.equal(b.readInt16LE(i * 4 + 2), Math.max(-32768, Math.min(32767, Math.round(-((((1234 + i) % 1000) - 500) / 1000) * 32768))));
  }
  const tail = await fetch(base + '/api/v1/files/0/pcm?start=99900&frames=500');
  assert.equal(tail.headers.get('x-pcm-frames'), '100'); assert.equal((await tail.arrayBuffer()).byteLength, 400);
  assert.match(tail.headers.get('cache-control'), /no-cache/, 'without version: no-cache');
  const over = await fetch(base + '/api/v1/files/0/pcm?start=100000&frames=10');
  assert.equal(over.status, 416); assert.equal(over.headers.get('x-pcm-total-frames'), '100000');
  assert.equal((await over.json()).code, 'pcm_range_unsatisfiable');
}));

test('parameters, version, ETag, mono duplication, f32le, clipping count, unsupported rate', () => withServer({}, async (base) => {
  for (const q of ['start=-1&frames=10', 'start=0&frames=0', 'start=0&frames=2880001', 'start=0&frames=10&rate=44100', 'start=0&frames=10&channels=1', 'start=0&frames=10&format=opus']) {
    const r = await fetch(base + '/api/v1/files/0/pcm?' + q);
    assert.equal(r.status, 400, q); assert.equal((await r.json()).code, 'invalid_pcm_parameters');
  }
  assert.equal((await fetch(base + '/api/v1/files/9/pcm/info')).status, 404);
  assert.equal((await fetch(base + '/api/v1/files/0/pcm?start=0&frames=10&version=stale')).status, 409);
  const r1 = await fetch(base + '/api/v1/files/0/pcm?start=0&frames=10');
  const etag = r1.headers.get('etag');
  assert.equal((await fetch(base + '/api/v1/files/0/pcm?start=0&frames=10', { headers: { 'If-None-Match': etag } })).status, 304);
  const m = Buffer.from(await (await fetch(base + '/api/v1/files/1/pcm?start=10&frames=4&format=f32le')).arrayBuffer());
  for (let i = 0; i < 4; i++) assert.equal(m.readFloatLE(i * 8), m.readFloatLE(i * 8 + 4), 'mono duplicated');
  const h = await fetch(base + '/api/v1/files/3/pcm?start=0&frames=10');
  assert.equal(h.headers.get('x-pcm-clipped-samples'), '20');
  assert.equal((await fetch(base + '/api/v1/files/2/pcm/info')).status, 422, 'local stand-in: 48 kHz only');
}));

test('simulation switches: preparing 503 with Retry-After, broken stretch 422', () => withServer({ preparing: 2, failAtFrame: 5000 }, async (base) => {
  const a = await fetch(base + '/api/v1/files/0/pcm/info');
  assert.equal(a.status, 503); assert.equal(a.headers.get('retry-after'), '1'); assert.equal((await a.json()).code, 'pcm_preparing');
  assert.equal((await fetch(base + '/api/v1/files/0/pcm/info')).status, 503);
  assert.equal((await fetch(base + '/api/v1/files/0/pcm/info')).status, 200);
  assert.equal((await fetch(base + '/api/v1/files/0/pcm?start=4000&frames=2000')).status, 422);
  assert.equal((await fetch(base + '/api/v1/files/0/pcm?start=6000&frames=2000')).status, 200);
}));
