// Extreme PEQ values: nothing non-finite may reach the encoder, the clip status may not read 'ok' when the output is
// broken, and every profile inside the accepted ranges is filtered exactly as before (sample for sample).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeMediaSource } from './fakes.mjs';

const SR = 48000, PR = 2112;
installFakes({ sr: SR, priming: PR });
const { parseProfile, biquadCoeffs, responseDb, responsePeak, Cascade, PEQ_LIMITS } = await import('../src/peq.js');
/* Every buffer handed to the encoder, both channels, every sample: count the non-finite ones. */
let encNonFinite = 0, encSamples = 0;
const BaseEncoder = globalThis.AudioEncoder;
globalThis.AudioEncoder = class extends BaseEncoder {
  encode(ad) { const d = ad.data; for (let i = 0; i < d.length; i++) if (!Number.isFinite(d[i])) encNonFinite++; encSamples += d.length; super.encode(ad); }
};
const { RouteDPlayer } = await import('../src/engine.js');
const { MemorySource } = await import('../src/sources.js');

/* The cascade as it was before the limits (peq.js at 3c9cb15): the reference for in-range profiles. */
class OldCascade {
  constructor(profile, sampleRate, channels = 2) {
    this.gain = profile ? Math.pow(10, profile.preampDb / 20) : 1;
    this.coeffs = profile ? profile.filters.filter((f) => f.on).map((f) => biquadCoeffs(sampleRate, f.kind, f.fc, f.gainDb, f.q)) : [];
    this.state = this.coeffs.map(() => Array.from({ length: channels }, () => new Float64Array(2)));
    this.channels = channels;
  }
  process(input, from, n, output) {
    for (let c = 0; c < this.channels; c++) {
      const x = input[c], y = output[c], g = this.gain;
      for (let i = 0; i < n; i++) y[i] = x[from + i] * g;
      for (let j = 0; j < this.coeffs.length; j++) {
        const { b, a } = this.coeffs[j], st = this.state[j][c];
        const b0 = b[0], b1 = b[1], b2 = b[2], a1 = a[1], a2 = a[2];
        let z1 = st[0], z2 = st[1];
        for (let i = 0; i < n; i++) { const xi = y[i], yi = b0 * xi + z1; z1 = b1 * xi - a1 * yi + z2; z2 = b2 * xi - a2 * yi; y[i] = yi; }
        st[0] = z1; st[1] = z2;
      }
    }
  }
}

function noise(n, seed = 1, amp = 0.9) {
  const x = new Float32Array(n); let s = seed;
  for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; x[i] = (s / 2147483647 * 2 - 1) * amp; }
  return x;
}
function run(Impl, profile, x, blocks = [4096]) {
  const n = x.length, c = new Impl(profile, SR), out = [new Float32Array(n), new Float32Array(n)];
  for (let a = 0, k = 0; a < n; k++) {
    const m = Math.min(blocks[k % blocks.length], n - a), o = [new Float32Array(m), new Float32Array(m)];
    c.process([x, x], a, m, o); out[0].set(o[0], a); out[1].set(o[1], a); a += m;
  }
  return out;
}
const allFinite = (ys) => ys.every((y) => y.every(Number.isFinite));

test('parseProfile: values outside the accepted ranges are rejected lines; the limits themselves are accepted', () => {
  const big = '9'.repeat(400);                       // Number() of this is Infinity
  const bad = [
    'Preamp: 30.1 dB', 'Preamp: -120.1 dB', `Preamp: ${big} dB`, `Preamp: -${big} dB`,
    'Filter 1: ON PK Fc 1000 Hz Gain 20000 dB Q 1', 'Filter 2: ON PK Fc 1000 Hz Gain 30.01 dB Q 1', 'Filter 3: ON PK Fc 1000 Hz Gain -60.01 dB Q 1',
    `Filter 4: ON PK Fc 1000 Hz Gain ${big} dB Q 1`, `Filter 5: ON PK Fc 1000 Hz Gain -${big} dB Q 1`,
    'Filter 6: ON PK Fc 0 Hz Gain 3 dB Q 1', 'Filter 7: ON PK Fc 0.5 Hz Gain 3 dB Q 1', 'Filter 8: ON PK Fc 23520.01 Hz Gain 3 dB Q 1',
    'Filter 9: ON HSC Fc 30000 Hz Gain 3 dB', `Filter 10: ON LSC Fc ${big} Hz Gain 3 dB`,
    'Filter 11: ON PK Fc 1000 Hz Gain 3 dB Q 0.009', 'Filter 12: ON PK Fc 1000 Hz Gain 3 dB Q 100.1', `Filter 13: ON PK Fc 1000 Hz Gain 3 dB Q ${big}`,
    'Filter 14: OFF PK Fc 1000 Hz Gain 20000 dB Q 1'   // also when off: it could be switched on later
  ];
  const p = parseProfile(bad.join('\n'));
  assert.equal(p.filters.length, 0, JSON.stringify(p.filters));
  assert.equal(p.preampDb, 0);
  assert.deepEqual(p.errors.map((e) => e.line), bad.map((_, i) => i + 1));
  for (const e of p.errors) assert.match(e.reason, /out of range/, e.raw);
  const ok = parseProfile([
    'Preamp: -120 dB', 'Preamp: 30 dB',
    'Filter 1: ON PK Fc 1 Hz Gain 30 dB Q 0.01', 'Filter 2: ON PK Fc 23520 Hz Gain -60 dB Q 100',
    'Filter 3: ON LSC Fc 1 Hz Gain 30 dB', 'Filter 4: ON HSC Fc 23520 Hz Gain -60 dB Q 0.01'
  ].join('\n'));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.preampDb, 30);
  assert.equal(ok.filters.length, 4);
  /* Another sample rate moves the Fc limit (Nyquist). */
  assert.equal(parseProfile('Filter: ON PK Fc 21700 Hz Gain 3 dB Q 1', { sampleRate: 44100 }).errors.length, 1);   // > 0.49 × 44100
  assert.equal(parseProfile('Filter: ON PK Fc 21600 Hz Gain 3 dB Q 1', { sampleRate: 44100 }).errors.length, 0);
  /* A rejected Preamp line leaves the preamp as the lines before set it. */
  assert.equal(parseProfile('Preamp: -6 dB\nPreamp: 99 dB').preampDb, -6);
});

test('Cascade: any profile object gives finite output and a finite (or NaN-flagged) response; bad entries are left out', () => {
  const x = noise(SR / 2);
  const weird = [
    { on: true, kind: 'peaking', fc: 1000, gainDb: 20000, q: 1 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: Infinity, q: 1 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: -Infinity, q: 1 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: NaN, q: 1 },
    { on: true, kind: 'peaking', fc: 0, gainDb: 6, q: 1 },
    { on: true, kind: 'peaking', fc: -1000, gainDb: 6, q: 1 },
    { on: true, kind: 'peaking', fc: 30000, gainDb: 6, q: 1 },
    { on: true, kind: 'peaking', fc: 24000, gainDb: 6, q: 1 },
    { on: true, kind: 'lowshelf', fc: NaN, gainDb: 6, q: 0.7 },
    { on: true, kind: 'highshelf', fc: Infinity, gainDb: 6, q: 0.7 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 0 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: -1 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 1e-300 },
    { on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: NaN },
    { on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: Infinity },
    { on: true, kind: 'bandpass', fc: 1000, gainDb: 6, q: 1 },
    { on: true, kind: 'peaking', fc: '1000', gainDb: 6, q: 1 },
    null
  ];
  for (const f of weird) {
    for (const preampDb of [0, NaN, Infinity, -Infinity, 1e6]) {
      const prof = { preampDb, filters: [f] };
      const y = run(Cascade, prof, x);
      assert.ok(allFinite(y), JSON.stringify(prof));
      const db = responseDb(prof, SR, 1000);
      assert.ok(Number.isFinite(db), 'response ' + JSON.stringify(prof) + ': ' + db);
      assert.ok(Number.isFinite(responsePeak(prof, SR).db));
    }
  }
  for (const prof of [{}, { preampDb: 3 }, { filters: 'x' }, { preampDb: -3, filters: [{}] }]) {
    assert.ok(allFinite(run(Cascade, prof, x)), JSON.stringify(prof));
  }
});

test('in-range profiles (random and at the limits) are filtered exactly as before, sample for sample', () => {
  const x = noise(SR / 4, 7);
  let s = 12345; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const kinds = ['peaking', 'lowshelf', 'highshelf'];
  const profiles = [];
  for (let k = 0; k < 40; k++) {
    const filters = [];
    for (let j = 0, m = 1 + Math.floor(rnd() * 12); j < m; j++) {
      filters.push({ on: rnd() > 0.1, kind: kinds[Math.floor(rnd() * 3)], fc: 1 + rnd() * 23519, gainDb: -60 + rnd() * 90, q: 0.01 + rnd() * rnd() * 99.99 });
    }
    profiles.push({ preampDb: -120 + rnd() * 150, filters });
  }
  /* The limits exactly. */
  for (const kind of kinds) for (const fc of [1, 23520]) for (const gainDb of [-60, 30]) for (const q of [0.01, 100]) {
    profiles.push({ preampDb: -30, filters: [{ on: true, kind, fc, gainDb, q }] });
  }
  profiles.push({ preampDb: 30, filters: [] }, { preampDb: -120, filters: [] });
  profiles.push(parseProfile('Preamp: -4.2 dB\nFilter  1: ON  LSC  Fc 40 Hz  Gain -3 dB  Q 0.71\nFilter  2: ON  PK  Fc 130 Hz  Gain 2.5 dB  Q 0.5\nFilter 10: ON  PK  Fc 14148 Hz  Gain -10 dB  Q 8'));
  let compared = 0;
  for (const prof of profiles) {
    const a = run(Cascade, prof, x, [1, 333, 4096, 7]), b = run(OldCascade, prof, x, [1, 333, 4096, 7]);
    for (let c = 0; c < 2; c++) for (let i = 0; i < x.length; i++) { if (!Object.is(a[c][i], b[c][i])) assert.fail(`profile ${JSON.stringify(prof)} ch ${c} sample ${i}: ${a[c][i]} vs ${b[c][i]}`); compared++; }
    assert.equal(responseDb(prof, SR, 1234), oldResponseDb(prof, SR, 1234));
  }
  assert.equal(compared, profiles.length * 2 * x.length);
});

function oldResponseDb(profile, sampleRate, f) {
  let db = profile.preampDb;
  const w = 2 * Math.PI * f / sampleRate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  for (const flt of profile.filters) {
    if (!flt.on) continue;
    const { b, a } = biquadCoeffs(sampleRate, flt.kind, flt.fc, flt.gainDb, flt.q);
    const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
    const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}

/* ---------------- end to end through the engine (fake encoder records each frame's first sample) ---------------- */

const live = new Set();
test.afterEach(() => { for (const p of live) p.destroy(); live.clear(); });
async function playerWith(profile, seconds = 6) {
  const p = new RouteDPlayer({ tickMs: 1e7, priming: PR });
  live.add(p);
  const n = SR * seconds, L = noise(n, 3, 0.5);
  p.tracks = [{ url: 'test' }]; p.index = 0;
  p.cur = { index: 0, src: new MemorySource([L, L], n), frames: n, baseF: 0 };
  p.setProfile(profile);
  await p.attach(0);
  for (let i = 0; i < 400 && !(p.eos && !p.queue.length && !FakeMediaSource.last.sb.updating); i++) { p.fill(); await settle(4); }
  assert.ok(p.eos, 'whole track encoded');
  return p;
}

test('engine: a 20000 dB gain given straight to setProfile never puts NaN into the encoder', async () => {
  encNonFinite = 0; encSamples = 0;
  const p = await playerWith({ preampDb: 0, filters: [{ on: true, kind: 'peaking', fc: 1000, gainDb: 20000, q: 1 }] });
  assert.ok(encSamples >= 2 * 6 * SR, 'both channels of the whole track checked: ' + encSamples);
  assert.equal(encNonFinite, 0, 'non-finite samples into the encoder');
  const frames = [...FakeMediaSource.last.sb.frames.values()];
  assert.ok(frames.length > 200);
  assert.ok(frames.every((e) => Number.isFinite(e.v)), 'non-finite frames: ' + frames.filter((e) => !Number.isFinite(e.v)).length);
});

test('engine: output that overflows anyway (many stacked in-range boosts) is replaced by zeros and the clip status is red', async () => {
  const filters = Array.from({ length: 60 }, () => ({ on: true, kind: 'peaking', fc: 1000, gainDb: 30, q: 0.5 }));
  encNonFinite = 0; encSamples = 0;
  const p = await playerWith({ preampDb: 30, filters });
  assert.ok(encSamples >= 2 * 6 * SR, 'both channels of the whole track checked: ' + encSamples);
  assert.equal(encNonFinite, 0, 'non-finite samples into the encoder');
  const frames = [...FakeMediaSource.last.sb.frames.values()];
  assert.ok(frames.every((e) => Number.isFinite(e.v)), 'non-finite frames: ' + frames.filter((e) => !Number.isFinite(e.v)).length);
  const st = p.clipStatus();
  assert.equal(st.level, 'r');
  assert.ok(st.over > 0);
  assert.ok(p.traceLog.some((e) => e.type === 'peq.nonfinite'), 'recorded');
});

test('engine: a preamp outside the limits is left out (0 dB) in the clip status as in the output', () => {
  const p = new RouteDPlayer({ tickMs: 1e7 });
  live.add(p);
  p.setProfile({ preampDb: NaN, filters: [{ on: true, kind: 'peaking', fc: 1000, gainDb: 6, q: 1 }] });
  assert.equal(p.clipStatus().level, 'r');   // 0 dB + a 6 dB boost
  assert.ok(Math.abs(p.clipStatus().peakDb - 6) < 0.05);
});

test('engine: a response peak that is NaN shows as red, not ok', () => {
  const p = new RouteDPlayer({ tickMs: 1e7 });
  live.add(p);
  const prof = { preampDb: -12, filters: [] };
  p.peakCache.set(prof, { db: NaN, f: 1000 });          // (responsePeak cannot return NaN for any profile any more: see README)
  p.setProfile(prof);
  assert.equal(p.clipStatus().level, 'r');
});

test('PEQ_LIMITS cannot be changed from outside (inner arrays too)', () => {
  const before = PEQ_LIMITS.gainDb[1];
  try { PEQ_LIMITS.gainDb[1] = 20000; } catch (e) { /* frozen: TypeError in strict mode */ }
  try { PEQ_LIMITS.preampDb.push(1); } catch (e) {}
  const changed = PEQ_LIMITS.gainDb[1];
  if (changed !== before) { try { PEQ_LIMITS.gainDb[1] = before; } catch (e) {} }
  assert.equal(changed, before, 'the exported limit was changed');
  assert.equal(parseProfile('Filter: ON PK Fc 1000 Hz Gain 20000 dB Q 1').errors.length, 1);
  assert.ok(Object.isFrozen(PEQ_LIMITS.gainDb) && Object.isFrozen(PEQ_LIMITS.preampDb) && Object.isFrozen(PEQ_LIMITS.q));
});

test('values are read once: a filter object whose getters change between reads cannot slip non-finite values through', () => {
  const flip = (good, bad) => { let n = 0; return () => (n++ ? bad : good); };
  const mk = () => {
    const f = { on: true, kind: 'peaking' };
    Object.defineProperty(f, 'fc', { get: flip(1000, NaN), enumerable: true });
    Object.defineProperty(f, 'gainDb', { get: flip(6, 20000), enumerable: true });
    Object.defineProperty(f, 'q', { get: flip(1, 1e-300), enumerable: true });
    return f;
  };
  const x = noise(SR / 8);
  const prof = { filters: [mk()] }; Object.defineProperty(prof, 'preampDb', { get: flip(-3, Infinity) });
  assert.ok(allFinite(run(Cascade, prof, x)), 'cascade output');
  const prof2 = { filters: [mk()] }; Object.defineProperty(prof2, 'preampDb', { get: flip(-3, Infinity) });
  assert.ok(Number.isFinite(responsePeak(prof2, SR).db), 'response peak');
  /* Getters that throw: left out, no exception. */
  const thrower = { on: true, kind: 'peaking', get fc() { throw new Error('x'); }, gainDb: 3, q: 1 };
  const prof3 = { preampDb: -3, filters: [thrower, { on: true, kind: 'peaking', fc: 1000, gainDb: 3, q: 1 }] };
  assert.ok(allFinite(run(Cascade, prof3, x)));
  assert.equal(new Cascade(prof3, SR).coeffs.length, 1);
  const prof4 = { get preampDb() { throw new Error('x'); }, get filters() { throw new Error('y'); } };
  assert.ok(allFinite(run(Cascade, prof4, x)));
  assert.ok(Number.isFinite(responsePeak(prof4, SR).db));
});

test('every filter inside the limits is stable with margin (poles well inside the unit circle, float64)', () => {
  const radius = (a1, a2) => { const d = a1 * a1 - 4 * a2; if (d < 0) return Math.sqrt(a2); return Math.max(Math.abs((-a1 + Math.sqrt(d)) / 2), Math.abs((-a1 - Math.sqrt(d)) / 2)); };
  const fcs = [1, 2, 10, 100, 1000, 10000, 20000, 23000, 23500, 23520], gains = [-60, -30, -1, 0, 1, 12, 30], qs = [0.01, 0.1, 0.71, 1, 10, 100];
  let worst = 0, n = 0;
  for (const kind of ['peaking', 'lowshelf', 'highshelf']) for (const fc of fcs) for (const g of gains) for (const q of qs) {
    const { b, a } = biquadCoeffs(SR, kind, fc, g, q);
    assert.ok([...b, ...a].every(Number.isFinite));
    worst = Math.max(worst, radius(a[1], a[2])); n++;
  }
  assert.equal(n, 3 * fcs.length * gains.length * qs.length);
  assert.ok(worst < 1 - 1e-8, 'largest pole radius ' + worst);
});
