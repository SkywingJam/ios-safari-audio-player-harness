import test from 'node:test';
import assert from 'node:assert/strict';
import { initAac, aacSegment, ascFor, ascFromDescription } from '../src/fmp4.js';
import { parseSegment } from './fakes.mjs';

test('AudioSpecificConfig for AAC-LC 48 kHz stereo is 11 90', () => {
  assert.deepEqual([...ascFor(48000, 2)], [0x11, 0x90]);
  assert.deepEqual([...ascFor(44100, 2)], [0x12, 0x10]);
  assert.throws(() => ascFor(47000, 2));
});

test('ASC is extracted from a Safari-style ES_Descriptor and passed through when bare', () => {
  const es = new Uint8Array([0x03, 0x19, 0x00, 0x00, 0x00, 0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 3, 0xe8, 0, 0, 0, 3, 0xe8, 0x05, 0x02, 0x11, 0x90, 0x06, 0x01, 0x02]);
  assert.deepEqual([...ascFromDescription(es)], [0x11, 0x90]);
  assert.deepEqual([...ascFromDescription(new Uint8Array([0x11, 0x90]))], [0x11, 0x90]);
});

test('init segment carries mp4a/esds with the ASC and the timescale', () => {
  const u8 = initAac({ sampleRate: 48000, channels: 2 });
  const s = Buffer.from(u8).toString('latin1');
  for (const t of ['ftyp', 'moov', 'mvex', 'trex', 'mp4a', 'esds']) assert.ok(s.includes(t), t);
  const i = s.indexOf('\x05\x02');
  assert.deepEqual([u8[i + 2], u8[i + 3]], [0x11, 0x90]);
  assert.equal(parseSegment(u8).init, true);
});

test('media segment: tfdt, sample count, sizes and data offset round-trip', () => {
  const frames = [new Uint8Array([1, 2, 3]), new Uint8Array(300).fill(7), new Uint8Array([9])];
  const base = 2 ** 33 + 1024 * 5;                 // > 32 bits: tfdt v1 must carry it
  const seg = parseSegment(aacSegment({ seq: 4, baseFrame: base, frames }));
  assert.equal(seg.base, base);
  assert.equal(seg.frames.length, 3);
  frames.forEach((f, i) => assert.deepEqual(seg.frames[i], f));
});
