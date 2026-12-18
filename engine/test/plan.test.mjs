import test from 'node:test';
import assert from 'node:assert/strict';
import { planRun, chunkFrame, switchFrame, pickAppends, FRAME } from '../src/plan.js';

const PR = 2112;

test('fresh run: first kept frame is on the grid, a little before the target, and priming is dropped', () => {
  for (const f0 of [0, 1, 1023, 4096, 48000 * 7 + 333, 48000 * 3600]) {
    const p = planRun({ f0, prime: PR, pre: 4096 });
    assert.equal(p.W % FRAME, 0);
    assert.ok(p.W >= 0);
    assert.ok(p.W <= f0 || f0 < 4096, `W ${p.W} f0 ${f0}`);
    if (f0 >= 8192) assert.ok(f0 - p.W <= 4096 + PR, 'not too far before the target');
    assert.equal(chunkFrame(p.s0, PR, p.drop), p.W, 'first kept chunk starts at W');
    assert.ok(p.drop * FRAME >= PR, 'drops at least the priming');
  }
});

test('splice run starts exactly at the splice point with extra warm-up frames', () => {
  const p = planRun({ f0: 0, prime: PR, spliceAt: 1024 * 300 });
  assert.equal(p.W, 1024 * 300);
  assert.equal(p.drop, 6);
  assert.equal(chunkFrame(p.s0, PR, p.drop), p.W);
  assert.throws(() => planRun({ f0: 0, prime: PR, spliceAt: 1000 }));
});

test('switch frame is grid-aligned after the lead and never past the appended end', () => {
  assert.equal(switchFrame(48000, 21600, 10 ** 9), Math.ceil(69600 / 1024) * 1024);
  assert.equal(switchFrame(48000, 21600, 50176), 50176);
});

test('pickAppends appends in order, skips superseded segments, honours target and queue limit', () => {
  const held = [{ start: 0, end: 1024 }, { start: 1024, end: 4096 }, { start: 4096, end: 8192 }, { start: 8192, end: 9216 }];
  let r = pickAppends(held, 2048, 0, 100000, 0, 3);
  assert.deepEqual(r.take.map((s) => s.start), [1024, 4096, 8192]);
  assert.equal(r.appendedEnd, 9216);
  r = pickAppends(held, 0, 0, 3000, 0, 3);
  assert.deepEqual(r.take.map((s) => s.start), [0, 1024]);
  assert.equal(r.rest.length, 2);
  r = pickAppends(held, 0, 0, 1e9, 2, 3);
  assert.equal(r.take.length, 1);
});
