import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProfile, biquadCoeffs, responseDb, responsePeak, Cascade } from '../src/peq.js';

const PROFILE_A = 'Preamp: -4.2 dB\nFilter  1: ON  LSC  Fc 40 Hz  Gain -3 dB  Q 0.71\nFilter  2: ON  PK  Fc 130 Hz  Gain 2.5 dB  Q 0.5\nFilter  3: ON  PK  Fc 1500 Hz  Gain -1 dB  Q 0.5\nFilter  4: ON  PK  Fc 3460 Hz  Gain 3.5 dB  Q 1.7\nFilter  5: ON  PK  Fc 6250 Hz  Gain -4.5 dB  Q 7\nFilter  6: ON  PK  Fc 8000 Hz  Gain -4 dB  Q 3\nFilter  7: ON  PK  Fc 10000 Hz  Gain 1 dB  Q 2\nFilter  8: ON  PK  Fc 10100 Hz  Gain 4 dB  Q 3\nFilter  9: ON  PK  Fc 12100 Hz  Gain -4 dB  Q 8\nFilter 10: ON  PK  Fc 14148 Hz  Gain -10 dB  Q 8';
const SR = 48000;

test('parses the test profile', () => {
  const p = parseProfile(PROFILE_A);
  assert.equal(p.preampDb, -4.2);
  assert.equal(p.filters.length, 10);
  assert.deepEqual(p.errors, []);
  assert.equal(p.filters[0].kind, 'lowshelf');
  assert.equal(p.filters[9].fc, 14148);
  const bad = parseProfile('Filter: ON HP Fc 30 Hz Gain 0 dB Q 1\nnonsense');
  assert.equal(bad.errors.length, 2);
});

test('cascade gain at a steady sine matches the analytic response', () => {
  const p = parseProfile(PROFILE_A);
  for (const f of [100, 1000, 3460, 6250, 10100, 14148]) {
    const n = SR, x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = 0.1 * Math.sin(2 * Math.PI * f * i / SR);
    const y = [new Float32Array(n), new Float32Array(n)];
    new Cascade(p, SR).process([x, x], 0, n, y);
    let e = 0, ex = 0;
    for (let i = n / 2; i < n; i++) { e += y[0][i] * y[0][i]; ex += x[i] * x[i]; }
    const measured = 10 * Math.log10(e / ex);
    assert.ok(Math.abs(measured - responseDb(p, SR, f)) < 0.05, `${f} Hz: ${measured.toFixed(3)} vs ${responseDb(p, SR, f).toFixed(3)}`);
  }
});

test('block-wise processing equals one continuous pass (state carries over)', () => {
  const p = parseProfile(PROFILE_A), n = 20000, x = new Float32Array(n);
  let s = 1; for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; x[i] = (s / 2147483647 - 0.5) * 0.5; }
  const whole = [new Float32Array(n), new Float32Array(n)];
  new Cascade(p, SR).process([x, x], 0, n, whole);
  const c = new Cascade(p, SR), parts = [new Float32Array(n), new Float32Array(n)];
  for (let a = 0, k = 0; a < n; k++) {
    const m = Math.min([1, 7, 1024, 333, 4096][k % 5], n - a), o = [new Float32Array(m), new Float32Array(m)];
    c.process([x, x], a, m, o); parts[0].set(o[0], a); parts[1].set(o[1], a); a += m;
  }
  for (let i = 0; i < n; i++) assert.equal(parts[0][i], whole[0][i]);
});

test('bypass cascade is the identity', () => {
  const x = Float32Array.from({ length: 100 }, (_, i) => Math.sin(i));
  const y = [new Float32Array(100), new Float32Array(100)];
  new Cascade(null, SR).process([x, x], 0, 100, y);
  assert.deepEqual(y[0], x);
});

test('profile A headroom matches the recorded 0.50 dB (48 kHz) / 0.37 dB (44.1 kHz)', () => {
  const p = parseProfile(PROFILE_A);
  assert.ok(Math.abs(-responsePeak(p, 48000).db - 0.50) < 0.02);
  assert.ok(Math.abs(-responsePeak(p, 44100).db - 0.37) < 0.02);
});

test('coefficients are normalised (a0 = 1) and unity at 0 dB gain', () => {
  const k = biquadCoeffs(SR, 'peaking', 1000, 0, 1);
  assert.deepEqual(k.a[0], 1);
  assert.ok(Math.abs(k.b[0] - 1) < 1e-12 && Math.abs(k.b[1] - k.a[1]) < 1e-12 && Math.abs(k.b[2] - k.a[2]) < 1e-12);
});
