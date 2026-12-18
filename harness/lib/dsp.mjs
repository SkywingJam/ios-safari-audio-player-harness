// Small DSP toolbox shared by the generator, the analyzer and the self-test.
// PEQ parsing and coefficients mirror harness/pages/prototypes/peq-core.js (Equalizer APO / RBJ),
// so a profile measured here has the same response as the one the prototypes apply.

const TYPES = { PK: 'peaking', PEQ: 'peaking', LSC: 'lowshelf', LS: 'lowshelf', HSC: 'highshelf', HS: 'highshelf' };

export function parsePeq(text) {
  const out = { preampDb: 0, filters: [], errors: [] };
  if (text == null) return null;
  String(text).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    let m = line.match(/^Preamp\s*:\s*(-?\d+(?:\.\d+)?)\s*dB$/i);
    if (m) { out.preampDb = Number(m[1]); return; }
    m = line.match(/^Filter\s*\d*\s*:\s*(ON|OFF)\s+([A-Z]+)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz\s+Gain\s+(-?\d+(?:\.\d+)?)\s*dB(?:\s+Q\s+(\d+(?:\.\d+)?))?\s*$/i);
    if (!m) { out.errors.push({ line: i + 1, raw }); return; }
    const type = m[2].toUpperCase();
    if (!TYPES[type]) { out.errors.push({ line: i + 1, raw }); return; }
    const q = m[5] != null ? Number(m[5]) : (TYPES[type] === 'peaking' ? NaN : Math.SQRT1_2);
    out.filters.push({ on: m[1].toUpperCase() === 'ON', kind: TYPES[type], fc: Number(m[3]), gainDb: Number(m[4]), q });
  });
  if (out.errors.length) throw new Error('PEQ profile has unparsable lines: ' + JSON.stringify(out.errors));
  return out;
}

export function biquad(sampleRate, kind, fc, gainDb, q) {
  const A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * fc / sampleRate;
  const sn = Math.sin(w), cs = Math.cos(w), alpha = sn / (2 * q), beta = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'peaking') {
    b0 = 1 + alpha * A; b1 = -2 * cs; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cs; a2 = 1 - alpha / A;
  } else if (kind === 'lowshelf') {
    b0 = A * ((A + 1) - (A - 1) * cs + beta); b1 = 2 * A * ((A - 1) - (A + 1) * cs); b2 = A * ((A + 1) - (A - 1) * cs - beta);
    a0 = (A + 1) + (A - 1) * cs + beta; a1 = -2 * ((A - 1) + (A + 1) * cs); a2 = (A + 1) + (A - 1) * cs - beta;
  } else if (kind === 'highshelf') {
    b0 = A * ((A + 1) + (A - 1) * cs + beta); b1 = -2 * A * ((A - 1) + (A + 1) * cs); b2 = A * ((A + 1) + (A - 1) * cs - beta);
    a0 = (A + 1) - (A - 1) * cs + beta; a1 = 2 * ((A - 1) - (A + 1) * cs); a2 = (A + 1) - (A - 1) * cs - beta;
  } else if (kind === 'highpass') {
    b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = (1 + cs) / 2; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
  } else throw new Error('unsupported filter ' + kind);
  return { b: [b0 / a0, b1 / a0, b2 / a0], a: [1, a1 / a0, a2 / a0] };
}

/** Complex response of a profile (preamp + enabled filters) at f. Returns {re, im, db}. */
export function profileResponse(profile, sampleRate, f) {
  if (!profile) return { re: 1, im: 0, db: 0 };
  let re = Math.pow(10, profile.preampDb / 20), im = 0;
  const w = 2 * Math.PI * f / sampleRate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  for (const flt of profile.filters) {
    if (!flt.on) continue;
    const { b, a } = biquad(sampleRate, flt.kind, flt.fc, flt.gainDb, flt.q);
    const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
    const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
    const d = dr * dr + di * di, hr = (nr * dr + ni * di) / d, hi = (ni * dr - nr * di) / d;
    const r2 = re * hr - im * hi; im = re * hi + im * hr; re = r2;
  }
  return { re, im, db: 10 * Math.log10(re * re + im * im) };
}

/** Stateful biquad cascade (transposed direct form II, float64 state), one per channel. */
export class Cascade {
  constructor(profile, sampleRate) {
    this.g = profile ? Math.pow(10, profile.preampDb / 20) : 1;
    this.k = profile ? profile.filters.filter((f) => f.on).map((f) => biquad(sampleRate, f.kind, f.fc, f.gainDb, f.q)) : [];
    this.s = this.k.map(() => new Float64Array(2));
  }
  /** Process x[from..to) into y (may alias x). */
  run(x, y, from = 0, to = x.length) {
    for (let i = from; i < to; i++) y[i] = x[i] * this.g;
    for (let j = 0; j < this.k.length; j++) {
      const { b, a } = this.k[j], st = this.s[j];
      const b0 = b[0], b1 = b[1], b2 = b[2], a1 = a[1], a2 = a[2];
      let z1 = st[0], z2 = st[1];
      for (let i = from; i < to; i++) { const xi = y[i], yi = b0 * xi + z1; z1 = b1 * xi - a1 * yi + z2; z2 = b2 * xi - a2 * yi; y[i] = yi; }
      st[0] = z1; st[1] = z2;
    }
  }
}

/** Butterworth high-pass of even order as a cascade of biquads. */
export function butterHighpass(sampleRate, fc, order) {
  const sections = [];
  for (let k = 0; k < order / 2; k++) {
    const q = 1 / (2 * Math.cos(Math.PI * (2 * k + 1) / (2 * order)));
    sections.push(biquad(sampleRate, 'highpass', fc, 0, q));
  }
  return { preampDb: 0, sections };
}
export function runSections(sections, x) {
  const y = Float64Array.from(x);
  for (const { b, a } of sections) {
    let z1 = 0, z2 = 0;
    const b0 = b[0], b1 = b[1], b2 = b[2], a1 = a[1], a2 = a[2];
    for (let i = 0; i < y.length; i++) { const xi = y[i], yi = b0 * xi + z1; z1 = b1 * xi - a1 * yi + z2; z2 = b2 * xi - a2 * yi; y[i] = yi; }
  }
  return y;
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const db = (x) => 20 * Math.log10(Math.max(x, 1e-12));
export const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]; };
