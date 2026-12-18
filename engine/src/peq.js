/* PEQ profiles: Equalizer APO text subset (Preamp, PK, LSC, HSC), biquad coefficients and response.
   Coefficients are the RBJ Audio EQ Cookbook formulas (shelves with explicit Q), the same formulas
   Equalizer APO uses, so a profile sounds the same here; identical to harness/pages/prototypes/peq-core.js. */

const TYPES = { PK: 'peaking', PEQ: 'peaking', LSC: 'lowshelf', LS: 'lowshelf', HSC: 'highshelf', HS: 'highshelf' };
const KINDS = new Set(Object.values(TYPES));

/** Accepted values (both ends included). parseProfile rejects a line outside them (an error, the line is ignored);
    Cascade and responseDb leave such a filter or preamp out of profiles built in code (preamp then 0 dB). Inside them
    nothing changes. Boosts are bounded because they are what overflows the output; cuts, Q and Fc so that the
    coefficients stay finite and every filter stable with margin: Fc up to 0.49 × the sample rate (closer to Nyquist the
    poles approach the unit circle and rounding can push them onto or past it). The checks use their own copy; the
    exported object is frozen throughout. */
const LIM = { preampDb: [-120, 30], gainDb: [-60, 30], q: [0.01, 100], fcMin: 1, fcMaxRatio: 0.49 };
export const PEQ_LIMITS = Object.freeze({
  preampDb: Object.freeze(LIM.preampDb.slice()), gainDb: Object.freeze(LIM.gainDb.slice()), q: Object.freeze(LIM.q.slice()),
  fcMin: LIM.fcMin, fcMaxRatio: LIM.fcMaxRatio
});

const within = (v, [lo, hi]) => typeof v === 'number' && v >= lo && v <= hi;   // false for NaN, ±Infinity outside
/** Each value of filter `f` read once (a getter cannot pass the check and then return something else). */
const snapshot = (f) => ({ on: f.on, kind: f.kind, fc: f.fc, gainDb: f.gainDb, q: f.q });
function problemOf(v, sampleRate) {
  if (!KINDS.has(v.kind)) return 'unsupported kind';
  if (!within(v.gainDb, LIM.gainDb)) return 'gain out of range';
  if (!within(v.fc, [LIM.fcMin, LIM.fcMaxRatio * sampleRate])) return 'Fc out of range';
  if (!within(v.q, LIM.q)) return 'Q out of range';
  return null;
}
/** Why filter `f` cannot be used at `sampleRate` ('gain out of range' ...), or null. */
export function filterProblem(f, sampleRate) {
  if (!f || typeof f !== 'object') return 'not a filter';
  try { return problemOf(snapshot(f), sampleRate); } catch (e) { return 'not a filter'; }   // a throwing getter
}
/** The preamp a profile is played with: its own when within the limits, else 0 dB (left out). */
export function profilePreampDb(profile) {
  let v; try { v = profile ? profile.preampDb : undefined; } catch (e) {}
  return within(v, LIM.preampDb) ? v : 0;
}
/** The filters a profile is played with: enabled ones that can be used at `sampleRate`, in order, as plain copies of
    the values that were checked. */
export function activeFilters(profile, sampleRate) {
  const out = [];
  try {
    const fs = profile ? profile.filters : null;
    if (!Array.isArray(fs)) return out;
    for (const f of fs) {
      if (!f || typeof f !== 'object') continue;
      let v; try { v = snapshot(f); } catch (e) { continue; }   // a throwing getter: not a filter
      if (v.on && !problemOf(v, sampleRate)) out.push(v);
    }
  } catch (e) {}
  return out;
}

export function parseProfile(text, { sampleRate = 48000 } = {}) {
  const out = { preampDb: 0, filters: [], errors: [] };
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    let m = line.match(/^Preamp\s*:\s*(-?\d+(?:\.\d+)?)\s*dB$/i);
    if (m) {
      if (!within(Number(m[1]), LIM.preampDb)) { out.errors.push({ line: i + 1, raw, reason: 'preamp out of range' }); return; }
      out.preampDb = Number(m[1]); return;
    }
    m = line.match(/^Filter\s*\d*\s*:\s*(ON|OFF)\s+([A-Z]+)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz\s+Gain\s+(-?\d+(?:\.\d+)?)\s*dB(?:\s+Q\s+(\d+(?:\.\d+)?))?\s*$/i);
    if (!m) { out.errors.push({ line: i + 1, raw, reason: 'unrecognized' }); return; }
    const type = m[2].toUpperCase();
    if (!TYPES[type]) { out.errors.push({ line: i + 1, raw, reason: 'unsupported type ' + type }); return; }
    const q = m[5] != null ? Number(m[5]) : (TYPES[type] === 'peaking' ? NaN : Math.SQRT1_2);
    if (!(q > 0)) { out.errors.push({ line: i + 1, raw, reason: 'missing Q' }); return; }
    const f = { on: m[1].toUpperCase() === 'ON', type, kind: TYPES[type], fc: Number(m[3]), gainDb: Number(m[4]), q };
    const bad = filterProblem(f, sampleRate);   // also when OFF: it may be switched on later
    if (bad) { out.errors.push({ line: i + 1, raw, reason: bad }); return; }
    out.filters.push(f);
  });
  return out;
}

export function biquadCoeffs(sampleRate, kind, fc, gainDb, q) {
  const A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * fc / sampleRate;
  const sn = Math.sin(w), cs = Math.cos(w), alpha = sn / (2 * q), beta = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'peaking') {
    b0 = 1 + alpha * A; b1 = -2 * cs; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cs; a2 = 1 - alpha / A;
  } else if (kind === 'lowshelf') {
    b0 = A * ((A + 1) - (A - 1) * cs + beta); b1 = 2 * A * ((A - 1) - (A + 1) * cs); b2 = A * ((A + 1) - (A - 1) * cs - beta);
    a0 = (A + 1) + (A - 1) * cs + beta; a1 = -2 * ((A - 1) + (A + 1) * cs); a2 = (A + 1) + (A - 1) * cs - beta;
  } else if (kind === 'highshelf') {
    b0 = A * ((A + 1) + (A - 1) * cs + beta); b1 = -2 * A * ((A - 1) + (A + 1) * cs); b2 = A * ((A + 1) + (A - 1) * cs - beta);
    a0 = (A + 1) - (A - 1) * cs + beta; a1 = 2 * ((A - 1) - (A + 1) * cs); a2 = (A + 1) - (A - 1) * cs - beta;
  } else throw new Error('unsupported filter kind ' + kind);
  return { b: [b0 / a0, b1 / a0, b2 / a0], a: [1, a1 / a0, a2 / a0] };
}

/** Magnitude in dB of the whole profile (preamp + enabled filters, as played: see PEQ_LIMITS) at frequency f. */
export function responseDb(profile, sampleRate, f) {
  let db = profilePreampDb(profile);
  const w = 2 * Math.PI * f / sampleRate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  for (const flt of activeFilters(profile, sampleRate)) {
    const { b, a } = biquadCoeffs(sampleRate, flt.kind, flt.fc, flt.gainDb, flt.q);
    const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
    const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}

/** Peak of the response over 20 Hz–20 kHz: > 0 dB means full-scale input can clip. */
export function responsePeak(profile, sampleRate) {
  let best = { db: -Infinity, f: 0 };
  for (let i = 0; i <= 600; i++) {
    const f = 20 * Math.pow(1000, i / 600);
    if (f >= sampleRate / 2) break;
    const db = responseDb(profile, sampleRate, f);
    if (Number.isNaN(db)) return { db: NaN, f };   // cannot be computed: callers treat it as clipping
    if (db > best.db) best = { db, f };
  }
  return best;
}

/** Stateful cascade: preamp gain, then enabled biquads in transposed direct form II with float64
    state per channel, so consecutive blocks are filtered exactly as one continuous signal.
    `profile` null = bypass (unity gain, no filters). A preamp or filter outside PEQ_LIMITS is left out (activeFilters),
    so the coefficients are finite and every filter stable; many stacked boosts can still overflow the output, which the
    engine checks per sample (meter). */
export class Cascade {
  constructor(profile, sampleRate, channels = 2) {
    this.profile = profile;
    this.gain = profile ? Math.pow(10, profilePreampDb(profile) / 20) : 1;
    this.coeffs = activeFilters(profile, sampleRate).map((f) => biquadCoeffs(sampleRate, f.kind, f.fc, f.gainDb, f.q));
    this.state = this.coeffs.map(() => Array.from({ length: channels }, () => new Float64Array(2)));
    this.channels = channels;
  }
  /** Filter `n` frames of `input[c]` starting at `from` into `output[c]` (from index 0). */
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
  /** Clear the filter state (after non-finite output: it would stay non-finite for good). */
  reset() { for (const s of this.state) for (const ch of s) ch.fill(0); }
  /** Run the filter over the `warm` frames before `f0` (output discarded) so it starts settled. */
  warm(pcm, f0, warm) {
    const from = Math.max(0, f0 - warm), n = f0 - from;
    if (n > 0) this.process(pcm, from, n, Array.from({ length: this.channels }, () => new Float32Array(n)));
  }
}
