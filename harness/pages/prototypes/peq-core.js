/* PEQ core: Equalizer APO text subset (Preamp, PK, LSC, HSC), biquad coefficients and response.
   Coefficients are the RBJ Audio EQ Cookbook formulas (shelves with explicit Q), the same formulas
   Equalizer APO uses, so a profile sounds the same here. */
(function () {
  'use strict';
  const TYPES = { PK: 'peaking', PEQ: 'peaking', LSC: 'lowshelf', LS: 'lowshelf', HSC: 'highshelf', HS: 'highshelf' };

  function parse(text) {
    const out = { preampDb: 0, filters: [], errors: [] };
    String(text || '').split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      let m = line.match(/^Preamp\s*:\s*(-?\d+(?:\.\d+)?)\s*dB$/i);
      if (m) { out.preampDb = Number(m[1]); return; }
      m = line.match(/^Filter\s*\d*\s*:\s*(ON|OFF)\s+([A-Z]+)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz\s+Gain\s+(-?\d+(?:\.\d+)?)\s*dB(?:\s+Q\s+(\d+(?:\.\d+)?))?\s*$/i);
      if (!m) { out.errors.push({ line: i + 1, raw, reason: '无法识别' }); return; }
      const type = m[2].toUpperCase();
      if (!TYPES[type]) { out.errors.push({ line: i + 1, raw, reason: '不支持的类型 ' + type }); return; }
      const q = m[5] != null ? Number(m[5]) : (TYPES[type] === 'peaking' ? NaN : Math.SQRT1_2);
      if (!(q > 0)) { out.errors.push({ line: i + 1, raw, reason: '缺少 Q' }); return; }
      out.filters.push({ on: m[1].toUpperCase() === 'ON', type, kind: TYPES[type], fc: Number(m[3]), gainDb: Number(m[4]), q });
    });
    return out;
  }

  function coeffs(sampleRate, kind, fc, gainDb, q) {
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
    } else throw new Error('unsupported ' + kind);
    return { b: [b0 / a0, b1 / a0, b2 / a0], a: [1, a1 / a0, a2 / a0] };
  }

  /* Magnitude in dB of the whole profile (preamp + enabled filters) at frequency f. */
  function responseDb(profile, sampleRate, f) {
    let db = profile.preampDb;
    const w = 2 * Math.PI * f / sampleRate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    for (const flt of profile.filters) {
      if (!flt.on) continue;
      const { b, a } = coeffs(sampleRate, flt.kind, flt.fc, flt.gainDb, flt.q);
      const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
      const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
      db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
    }
    return db;
  }

  /* Peak of the response over 20 Hz–20 kHz: > 0 dB means full-scale input can clip. */
  function peak(profile, sampleRate) {
    let best = { db: -Infinity, f: 0 };
    for (let i = 0; i <= 600; i++) {
      const f = 20 * Math.pow(1000, i / 600);
      if (f >= sampleRate / 2) break;
      const db = responseDb(profile, sampleRate, f);
      if (db > best.db) best = { db, f };
    }
    return best;
  }

  window.PEQ = { parse, coeffs, responseDb, peak };
})();
