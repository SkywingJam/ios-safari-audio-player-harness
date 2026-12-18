// Recording analyzer. Reads only the recorded waveform, the recorder's clock metadata and the
// runner's command log (what was asked and when). It never reads player state; the optional
// `polls` (currentTime the page claimed) are only compared against what was actually heard.
import { BLOCK, GRID, SYNC_BINS, DATA_PAIRS, PILOT_BINS, AMP, syncRefPhase, checkWord, render, envelope, DEFAULTS } from './signal.mjs';
import { butterHighpass, runSections, profileResponse, parsePeq, median, quantile } from './dsp.mjs';

export const ANALYZER_VERSION = 'analyzer-1';

// Detection constants. Changing any of these changes what the ruler measures: rerun the self-test.
export const P = {
  audibleDbfs: -55,        // 2 ms RMS at or above this is "sound" (~30 dB under the tone's nominal -25 dBFS)
  envWindowMs: 1, envHopMs: 0.5,
  dropoutDropDb: 20,       // during playback: below silence or 20 dB under the local median level
  dropoutMinMs: 4.5,       // gaps of >= 5 ms are reported; 0.5 ms below that absorbs the envelope hop quantization
  popHighpassHz: 12000, popWindowMs: 0.5, popOverFloorDb: 20, popMinDbfs: -72, popMergeMs: 15,
  clipLevel: 0.999,
  rhoTrack: 0.85, rhoPure: 0.8,
  blockMinMarginDb: 6,
  labelWindowMs: 5, labelHopMs: 2.5, labelMinCorr: 0.6, labelMinLead: 0.2,
  trajTolMs: 1.0,
  settleSearchS: 4.0, settleTailS: 0.3, onsetRunMs: 40,
  peqMaxDistDb: 1.5, peqMinLeadDb: 0.75,
  jumpMinRunMs: 20, garbledMinMs: 10,
  zonePreS: 0.2, zonePostS: 2.5, zoneEdgeS: 0.3,
  chainTolS: 0.05, replayGapMs: 5,
  expectBeforeS: 0.25, expectAfterS: 1.5,
  // seek landing: when the first new stream after the command starts within landExactMs of the target and
  // runs for landExactMinS, it is the landing even when a later, longer stream follows (a PEQ transaction
  // re-renders 0.3-0.5 s after the landing; the "half as long as the longest" rule alone picks the stream
  // after it). 30 ms = the seek.pos_error_ms goal; 200 ms = the 200 ms run a settled stream needs anyway
  landExactMs: 30, landExactMinS: 0.2,
  peqStepLookbackS: 0.3,   // a PEQ switch's steps are measured against up to 300 ms of audio before the switch time
  // a click counts as a transport command's (start, resume, seek, pause) only near that command's edges: the
  // command time (-20 ms .. +popCmdS) and its audio edges (old audio's last recognized label, the new stream's
  // onset) +-popEdgeS. Edges come from trajectory labels, which a click cannot produce, so a click cannot widen
  // its own exemption (a measured stopMs could: the click itself is audible).
  popCmdS: 0.05, popEdgeS: 0.02,
  foreignMinDbfs: -60, foreignBelowSignalDb: 30,
  weakBlockMaxDb: 20, weakBlockDropDb: 15   // clean PEQ cross-fades stay >= ~26 dB; a 5-10 ms foreign insert drops to 8-15 dB
};

const NOMINAL = { sync: AMP.sync, pilot: AMP.pilot };

// ---------------------------------------------------------------------------------------------
// Clock mapping

/** Least-squares fit hostNs = h0 + i * k over recorder stamps. */
function fitClock(meta, fs) {
  const st = meta.stamps || [];
  if (st.length < 2) return { h0: Number(meta.startNs || 0), k: 1e9 / fs, residualUs: null, n: st.length };
  const n = st.length, x0 = st[0].frame, y0 = Number(st[0].hostNs);
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const s of st) { const x = s.frame - x0, y = Number(s.hostNs) - y0; sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const k = (n * sxy - sx * sy) / (n * sxx - sx * sx), b = (sy - k * sx) / n;
  let res = 0;
  for (const s of st) res = Math.max(res, Math.abs(Number(s.hostNs) - y0 - b - k * (s.frame - x0)));
  return { h0: y0 + b - k * x0, k, residualUs: res / 1000, n, ppmVsNominal: (k / (1e9 / fs) - 1) * 1e6 };
}

function markerWave(meta, fs) {
  const len = meta.markerLength || Math.round(fs * 0.02);
  const w = new Float64Array(len);
  let seed = (meta.markerSeed ?? 0x5EED1234) >>> 0;
  const peak = meta.markerPeak ?? 0.03;
  for (let i = 0; i < len; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const u = (seed >>> 8) / (1 << 24) * 2 - 1;
    w[i] = peak * u * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (len - 1)));
  }
  return w;
}

/** Find recorder markers; loop offset = captured host time - presented host time. */
function measureLoop(mono, fs, meta, clock) {
  const markers = meta.markers || [];
  if (!markers.length) return { found: 0, expected: 0, offsetsMs: [], offsetMs: null, spreadMs: null };
  const w = markerWave(meta, fs), L = w.length;
  let we = 0; for (const v of w) we += v * v;
  const st0 = meta.stamps && meta.stamps[0];
  const out = [];
  for (const m of markers) {
    // Predict the input frame from device sample time (same device clock for in and out).
    const guess = st0 ? Math.round(m.outSampleTime - st0.sampleTime + st0.frame) : Math.round((Number(m.presentHostNs) - clock.h0) / clock.k);
    // Markers are 250 ms apart and identical: search +-100 ms, prefer the peak nearest the guess.
    const lo = Math.max(0, guess - Math.round(0.1 * fs)), hi = Math.min(mono.length - L, guess + Math.round(0.1 * fs));
    let best = -1, bi = -1, bestN = 0;
    for (let i = lo; i <= hi; i++) {
      let c = 0, e = 0;
      for (let j = 0; j < L; j++) { c += mono[i + j] * w[j]; e += mono[i + j] * mono[i + j]; }
      const ncc = c / Math.sqrt(we * (e + 1e-30));
      if (ncc > best + 1e-6 || (Math.abs(ncc - best) <= 1e-6 && Math.abs(i - guess) < Math.abs(bi - guess))) { best = ncc; bi = i; bestN = c / we; }
    }
    if (bi < 0 || best < 0.7) { out.push({ ok: false, ncc: +best.toFixed(3) }); continue; }
    const capturedNs = clock.h0 + bi * clock.k;
    out.push({ ok: true, frame: bi, ncc: +best.toFixed(3), gain: +bestN.toFixed(3), offsetMs: (capturedNs - Number(m.presentHostNs)) / 1e6, sampleOffset: st0 ? bi - (m.outSampleTime - st0.sampleTime + st0.frame) : null });
  }
  const offs = out.filter((o) => o.ok).map((o) => o.offsetMs);
  const med = median(offs);
  return { found: offs.length, expected: markers.length, markers: out, offsetMs: med, spreadMs: offs.length ? Math.max(...offs.map((o) => Math.abs(o - med))) : null };
}

// ---------------------------------------------------------------------------------------------
// Envelope, pops, clipping

function envelopeDb(mono, fs) {
  const hop = Math.round(fs * P.envHopMs / 1000), win = Math.round(fs * P.envWindowMs / 1000);
  const n = Math.floor(mono.length / hop), out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j * hop + (hop >> 1) - (win >> 1)), b = Math.min(mono.length, a + win);
    let s = 0; for (let i = a; i < b; i++) s += mono[i] * mono[i];
    out[j] = 10 * Math.log10(s / Math.max(1, b - a) + 1e-20);
  }
  return { hop, db: out, t: (j) => (j * hop + hop / 2) / fs };
}

function detectPops(channels, fs, env, mask = []) {
  const hp = butterHighpass(fs, Math.min(P.popHighpassHz, fs * 0.4), 8);
  const win = Math.max(8, Math.round(fs * P.popWindowMs / 1000));
  const n = Math.floor(channels[0].length / win);
  const hf = new Float32Array(n).fill(-200);
  for (const ch of channels) {
    const y = runSections(hp.sections, ch);
    for (let j = 0; j < n; j++) {
      let s = 0; for (let i = j * win; i < (j + 1) * win; i++) s += y[i] * y[i];
      const d = 10 * Math.log10(s / win + 1e-20);
      if (d > hf[j]) hf[j] = d;
    }
  }
  // Floor: median HF level while sound is present (or overall if never).
  const vals = [];
  for (let j = 0; j < n; j++) { const e = env.db[Math.min(env.db.length - 1, Math.floor(j * win / env.hop))]; if (e >= P.audibleDbfs) vals.push(hf[j]); }
  const floor = vals.length ? median(vals) : median(Array.from(hf));
  const thr = Math.max(floor + P.popOverFloorDb, P.popMinDbfs);
  const events = [];
  for (let j = 0; j < n; j++) {
    if (hf[j] < thr) continue;
    const t = (j + 0.5) * win / fs;
    if (mask.some(([a, b]) => t >= a && t <= b)) continue;
    const last = events[events.length - 1];
    if (last && t - last.end <= P.popMergeMs / 1000) { last.end = t; last.peakDb = Math.max(last.peakDb, hf[j]); }
    else events.push({ t, end: t, peakDb: hf[j] });
  }
  return { floorDbfs: +floor.toFixed(1), thresholdDbfs: +thr.toFixed(1), events: events.map((e) => ({ t: +e.t.toFixed(4), durMs: +((e.end - e.t) * 1000 + P.popWindowMs).toFixed(1), peakDbfs: +e.peakDb.toFixed(1), overFloorDb: +(e.peakDb - floor).toFixed(1) })) };
}

function detectClipping(channels, fs) {
  let samples = 0, runs = 0, maxAbs = 0;
  const where = [];
  for (const ch of channels) {
    let run = 0;
    for (let i = 0; i < ch.length; i++) {
      const v = Math.abs(ch[i]);
      if (v > maxAbs) maxAbs = v;
      if (v >= P.clipLevel) { samples++; if (!run) { runs++; if (where.length < 20) where.push(+(i / fs).toFixed(4)); } run++; } else run = 0;
    }
  }
  return { samples, runs, maxAbs: +maxAbs.toFixed(4), firstAt: where };
}

// ---------------------------------------------------------------------------------------------
// Frame analysis: sliding DFT over the sync + pilot bins (40 ms windows, 10 ms hop)

function frames(mono, fs) {
  const N = Math.round(BLOCK * fs), H = N / 4;
  if (!Number.isInteger(N) || !Number.isInteger(H)) throw new Error('recording rate must make 40 ms / 4 an integer number of samples: ' + fs);
  const bins = [...SYNC_BINS, ...PILOT_BINS], K = bins.length, S = SYNC_BINS.length;
  const F = Math.max(0, Math.floor((mono.length - N) / H) + 1);
  const X = new Float64Array(F * K * 2);
  const cosT = new Float64Array(N), sinT = new Float64Array(N);
  for (let m = 0; m < N; m++) { cosT[m] = Math.cos(2 * Math.PI * m / N); sinT[m] = Math.sin(2 * Math.PI * m / N); }
  const direct = (r, f) => {
    for (let b = 0; b < K; b++) {
      const k = bins[b]; let re = 0, im = 0;
      for (let n = 0; n < N; n++) { const v = mono[r + n], idx = (k * n) % N; re += v * cosT[idx]; im -= v * sinT[idx]; }
      X[(f * K + b) * 2] = re; X[(f * K + b) * 2 + 1] = im;
    }
  };
  for (let f = 0; f < F; f++) {
    const r = f * H;
    if (f % 64 === 0) { direct(r, f); continue; }
    const rp = r - H;
    for (let b = 0; b < K; b++) {
      const k = bins[b];
      let re = X[((f - 1) * K + b) * 2], im = X[((f - 1) * K + b) * 2 + 1];
      for (let m = 0; m < H; m++) {
        const d = mono[rp + N + m] - mono[rp + m], idx = (k * m) % N;
        re += d * cosT[idx]; im -= d * sinT[idx];
      }
      // multiply by w^{-kH} = e^{+j 2pi k H / N}
      const idx = (k * H) % N, c = cosT[idx], s = sinT[idx];
      X[(f * K + b) * 2] = re * c - im * s; X[(f * K + b) * 2 + 1] = re * s + im * c;
    }
  }
  // Per frame: sync level, block phase tau (samples), purity rho, pilots.
  const out = [];
  const nomSync = NOMINAL.sync * N / 2;
  const Yr = new Float64Array(S), Yi = new Float64Array(S), Ya = new Float64Array(S);
  const cRef = syncRefPhase.map((p) => Math.cos(p)), sRef = syncRefPhase.map((p) => Math.sin(p));
  const corrAt = (tau) => {
    let re = 0, im = 0;
    for (let b = 0; b < S; b++) {
      const idx = ((SYNC_BINS[b] * tau) % N + N) % N, c = cosT[idx], s = -sinT[idx];
      re += Yr[b] * c - Yi[b] * s; im += Yr[b] * s + Yi[b] * c;
    }
    return Math.hypot(re, im);
  };
  let prevTau = null;
  for (let f = 0; f < F; f++) {
    let p = 0, asum = 0;
    for (let b = 0; b < S; b++) {
      const re = X[(f * K + b) * 2], im = X[(f * K + b) * 2 + 1];
      Yr[b] = re * cRef[b] + im * sRef[b]; Yi[b] = im * cRef[b] - re * sRef[b];
      Ya[b] = Math.hypot(re, im); p += re * re + im * im; asum += Ya[b];
    }
    const syncDb = 10 * Math.log10(p / S / (nomSync * nomSync) + 1e-20);
    const fr = { f, r: f * H, syncDb, tau: null, rho: 0, pilots: [] };
    for (let j = 0; j < PILOT_BINS.length; j++) {
      const re = X[(f * K + S + j) * 2], im = X[(f * K + S + j) * 2 + 1];
      fr.pilots.push(Math.hypot(re, im) / (NOMINAL.pilot * N / 2));
    }
    if (syncDb > -40) {
      let t0 = null, best = 0;
      if (prevTau !== null) {
        const pred = Math.round(prevTau + H) % N;
        for (let d = -2; d <= 2; d++) { const tt = (pred + d + N) % N, c = corrAt(tt); if (c > best) { best = c; t0 = tt; } }
        if (best / asum < P.rhoTrack) t0 = null;
      }
      if (t0 === null) {
        best = 0;
        for (let tt = 0; tt < N; tt += 3) { const c = corrAt(tt); if (c > best) { best = c; t0 = tt; } }
        for (let d = -3; d <= 3; d++) { const tt = (t0 + d + N) % N, c = corrAt(tt); if (c > best) { best = c; t0 = tt; } }
        // fine: maximize over integers around
        let improved = true;
        while (improved) {
          improved = false;
          for (const d of [-1, 1]) { const tt = (t0 + d + N) % N, c = corrAt(tt); if (c > best) { best = c; t0 = tt; improved = true; } }
        }
      }
      // sub-sample: weighted regression of residual phase on bin index
      let sw = 0, sk = 0, sp = 0, skk = 0, skp = 0;
      for (let b = 0; b < S; b++) {
        const k = SYNC_BINS[b], idx = ((k * t0) % N + N) % N, c = cosT[idx], s = -sinT[idx];
        const re = Yr[b] * c - Yi[b] * s, im = Yr[b] * s + Yi[b] * c, ph = Math.atan2(im, re), w = Ya[b];
        const kk = k - SYNC_BINS[0];
        sw += w; sk += w * kk; sp += w * ph; skk += w * kk * kk; skp += w * kk * ph;
      }
      const slope = (sw * skp - sk * sp) / (sw * skk - sk * sk);
      let delta = slope * N / (2 * Math.PI);
      if (!Number.isFinite(delta) || Math.abs(delta) > 1.5) delta = 0;
      fr.tau = t0 + delta; fr.rho = best / asum;
      prevTau = fr.rho >= P.rhoTrack ? fr.tau : null;
    } else prevTau = null;
    out.push(fr);
  }
  return { N, H, list: out };
}

// ---------------------------------------------------------------------------------------------
// Block decoding -> segments (runs of one trajectory) -> trajectories
//
// A segment models offset(t) = source time - recording time as o + slope * (t - tMid). The slope
// is the playback-rate error (clock drift between player and recorder); short segments borrow the
// recording-wide slope, since drift is a property of the clocks, not of a segment.

function decodeBlocks(mono, fs, fr) {
  const { N } = fr;
  const tables = DATA_PAIRS.map((pair) => pair.map((k) => {
    const c = new Float64Array(N), s = new Float64Array(N);
    for (let n = 0; n < N; n++) { c[n] = Math.cos(2 * Math.PI * k * n / N); s[n] = Math.sin(2 * Math.PI * k * n / N); }
    return [c, s];
  }));
  const tried = [], blocks = [];
  for (const f of fr.list) {
    if (f.tau === null || f.rho < P.rhoPure) continue;
    const s = f.r - f.tau, si = Math.round(s);
    if (si < 0 || si + N > mono.length) continue;
    if (tried.some((x) => Math.abs(x - si) <= 3)) continue;
    tried.push(si); if (tried.length > 64) tried.shift();
    let word = 0, margin = Infinity;
    for (let i = 0; i < DATA_PAIRS.length; i++) {
      const e = tables[i].map(([c, sn]) => { let re = 0, im = 0; for (let n = 0; n < N; n++) { const v = mono[si + n]; re += v * c[n]; im -= v * sn[n]; } return re * re + im * im; });
      if (e[1] > e[0]) word |= 1 << i;
      margin = Math.min(margin, Math.abs(10 * Math.log10((e[1] + 1e-30) / (e[0] + 1e-30))));
    }
    word >>>= 0;
    if (!checkWord(word) || margin < P.blockMinMarginDb) continue;
    const n = word & ((1 << 18) - 1);
    blocks.push({ s, t: s / fs, n, margin: +margin.toFixed(1), offset: n * BLOCK - s / fs });
  }
  blocks.sort((a, b) => a.s - b.s);
  const tol = P.trajTolMs / 1000;
  const raw = [];
  for (const b of blocks) {
    const last = raw[raw.length - 1];
    if (last && Math.abs(b.offset - last.lastOffset) < tol && b.s - last.lastS < 4 * N + 4) { last.blocks.push(b); last.lastOffset = b.offset; last.lastS = b.s; }
    else raw.push({ blocks: [b], lastOffset: b.offset, lastS: b.s });
  }
  const fitLine = (bl) => {
    const xs = bl.map((b) => b.t), ys = bl.map((b) => b.offset);
    const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
    let num = 0, den = 0; xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
    return { tMid: mx, o: my, slope: den > 0 ? num / den : 0 };
  };
  const long = raw.filter((r) => r.blocks.length >= 50).map((r) => ({ ...fitLine(r.blocks), w: r.blocks.length }));
  let globalSlope = 0;
  if (long.length) { const sl = long.flatMap((l) => Array(Math.ceil(l.w / 50)).fill(l.slope)); globalSlope = median(sl); }
  const segments = raw.map((r) => {
    const recStart = r.blocks[0].t, recEnd = r.blocks[r.blocks.length - 1].t + BLOCK;
    let m;
    if (r.blocks.length >= 50) m = fitLine(r.blocks);
    else {
      const tMid = r.blocks.reduce((a, b) => a + b.t, 0) / r.blocks.length;
      m = { tMid, o: r.blocks.reduce((a, b) => a + b.offset - globalSlope * (b.t - tMid), 0) / r.blocks.length, slope: globalSlope };
    }
    return { recStart, recEnd, ...m, blocks: r.blocks.length, ownSlope: r.blocks.length >= 50, _blocks: r.blocks };
  });
  const offAt = (sg, t) => sg.o + sg.slope * (t - sg.tMid);
  const trajs = [];
  for (const sg of segments) {
    let tr = trajs.find((x) => Math.abs(offAt(x.ref, sg.tMid) - sg.o) < 2 * tol);
    if (!tr) { tr = { id: trajs.length, ref: sg, segs: [] }; trajs.push(tr); }
    sg.traj = tr.id; tr.segs.push(sg);
    for (const b of sg._blocks) b.traj = tr.id;
    delete sg._blocks;
  }
  /** Offset of trajectory `id` at recording time t, from its nearest segment. */
  const trajOffsetAt = (id, t) => {
    let best = null, bd = Infinity;
    for (const sg of trajs[id].segs) { const d = t < sg.recStart ? sg.recStart - t : t > sg.recEnd ? t - sg.recEnd : 0; if (d < bd) { bd = d; best = sg; } }
    return { offset: offAt(best, t), slope: best.slope, seg: best };
  };
  return { blocks, segments, trajs, globalSlope, trajOffsetAt, offAt };
}

// ---------------------------------------------------------------------------------------------
// Fine labels (2.5 ms): silence / trajectory id / unknown

const SIL = -1, UNK = -2;

function fineLabels(mono, fs, env, dec, zones, spec) {
  const W = Math.round(fs * P.labelWindowMs / 1000), Hh = Math.round(fs * P.labelHopMs / 1000);
  const n = Math.floor((mono.length - W) / Hh) + 1;
  const lab = new Int16Array(n).fill(UNK), corr = new Float32Array(n), aliasedLab = new Uint8Array(n);
  const tAt = (j) => (j * Hh + W / 2) / fs;
  const rmsDb = new Float32Array(n);
  for (let j = 0; j < n; j++) { let s = 0; for (let i = j * Hh; i < j * Hh + W; i++) s += mono[i] * mono[i]; rmsDb[j] = 10 * Math.log10(s / W + 1e-20); }
  // Coarse: from decoded segments.
  const segs = dec.segments;
  let si = 0;
  for (let j = 0; j < n; j++) {
    if (rmsDb[j] < P.audibleDbfs) { lab[j] = SIL; continue; }
    const t = tAt(j);
    while (si < segs.length && segs[si].recEnd <= t) si++;
    if (si < segs.length && segs[si].recStart <= t) lab[j] = segs[si].traj;
  }
  // Fine: in zones, correlate (above 900 Hz, where the sub-block phase dominates) with the reference
  // of each trajectory sounding nearby, allowing +-3 samples of residual lag. Trajectories whose
  // offsets differ by a multiple of 40 ms (+-1.5 ms) look alike in short windows except for their
  // data bits; those windows take the trajectory of the decoded 40 ms block they fall in (coarser,
  // counted in aliasedLab).
  const hp = butterHighpass(fs, 900, 8).sections;
  const recHp = runSections(hp, mono);
  const blockTrajAt = (t, ids) => {
    let best = null, bd = Infinity;
    for (const b of dec.blocks) {
      if (b.t > t + 0.1) break;
      const e = b.t + BLOCK, d = t < b.t ? b.t - t : t > e ? t - e : 0;
      if (d < bd && ids.includes(b.traj)) { bd = d; best = b.traj; }
    }
    return bd <= 0.025 ? best : null;
  };
  const aliased = (o1, o2) => { const d = ((o1 - o2) % BLOCK + BLOCK) % BLOCK; return Math.min(d, BLOCK - d) < 0.0015; };
  const LAG = 3;
  for (const z of zones) {
    const j0 = Math.max(0, Math.floor((z[0] * fs - W / 2) / Hh)), j1 = Math.min(n - 1, Math.ceil((z[1] * fs - W / 2) / Hh));
    if (j1 <= j0) continue;
    const a = j0 * Hh, b = j1 * Hh + W, warm = Math.round(0.05 * fs) + LAG;
    // One reference per decoded SEGMENT, rendered with that segment's own offset and drift: a
    // trajectory can carry sub-millisecond steps (e.g. a PEQ splice that resumes 0.8 ms early), and a
    // single offset per trajectory would only fit one side of the step (seen with a real engine).
    const near = segs.filter((sg) => sg.recEnd > z[0] - 0.6 && sg.recStart < z[1] + 0.6);
    const refs = near.map((sg) => {
      const t0 = (a - warm) / fs;
      const src0 = t0 + dec.offAt(sg, t0);
      const r = render(src0, b - a + warm + LAG + 1, fs / (1 + sg.slope), spec);
      return { sg, id: sg.traj, arr: runSections(hp, r), base: a - warm, offset: dec.offAt(sg, (a + b) / 2 / fs) };
    });
    for (let j = j0; j <= j1; j++) {
      if (rmsDb[j] < P.audibleDbfs) { lab[j] = SIL; continue; }
      const t = tAt(j);
      const cand = refs.filter((rf) => t >= rf.sg.recStart - 0.6 && t <= rf.sg.recEnd + 0.6);
      const i0 = j * Hh;
      let ex = 0; for (let i = i0; i < i0 + W; i++) ex += recHp[i] * recHp[i];
      // best score per trajectory (over its segments); the lead is measured between trajectories
      const byTraj = new Map();
      for (const rf of cand) {
        let mx = -1;
        for (let L = -LAG; L <= LAG; L++) {
          let c = 0, er = 0;
          const o = i0 - rf.base + L;
          for (let i = 0; i < W; i++) { const r = rf.arr[o + i]; c += recHp[i0 + i] * r; er += r * r; }
          const nc = er > 0 ? c / Math.sqrt(ex * er) : 0;
          if (nc > mx) mx = nc;
        }
        const prev = byTraj.get(rf.id);
        if (!prev || mx > prev.score) byTraj.set(rf.id, { score: mx, offset: rf.offset });
      }
      let best = -1, second = -1, bid = UNK;
      for (const [id, v] of byTraj) { if (v.score > best) { second = best; best = v.score; bid = id; } else if (v.score > second) second = v.score; }
      corr[j] = best;
      if (best < P.labelMinCorr) { lab[j] = UNK; continue; }
      const ob = byTraj.get(bid).offset;
      const group = [...byTraj.keys()].filter((id) => id === bid || (aliased(byTraj.get(id).offset, ob) && byTraj.get(id).score > best - P.labelMinLead));
      if (group.length > 1) { const r = blockTrajAt(t, group); lab[j] = r === null ? UNK : r; aliasedLab[j] = 1; }
      else lab[j] = best - Math.max(second, 0) >= P.labelMinLead ? bid : UNK;
    }
  }
  return { lab, corr, aliasedLab, rmsDb, n, Hh, W, tAt, idx: (t) => Math.max(0, Math.min(n - 1, Math.round((t * fs - W / 2) / Hh))) };
}

// ---------------------------------------------------------------------------------------------
// PEQ identification per frame (40 ms windows, 10 ms hop)

const pilotHz = PILOT_BINS.map((k) => k * GRID);
const expectedDb = (prof) => pilotHz.map((f) => profileResponse(prof, 48000, f).db);

function peqTrack(fr, fs, dec, profiles, { mode = 'absolute', initialPeq, firstPeqT = Infinity, spec }) {
  const ids = Object.keys(profiles);
  const expect = Object.fromEntries(ids.map((id) => [id, expectedDb(profiles[id])]));
  const rows = [];
  for (const f of fr.list) {
    const tc = (f.r + fr.N / 2) / fs;
    if (f.tau === null || f.rho < P.rhoPure) { rows.push({ t: tc }); continue; }
    const sg = dec.segments.find((s) => s.recStart <= tc && tc < s.recEnd);
    if (!sg) { rows.push({ t: tc }); continue; }
    const pos = tc + dec.offAt(sg, tc);
    // whole window inside the steady part of the source envelope
    const g0 = envelope(pos - 0.02, spec), g1 = envelope(pos + 0.02, spec), g = envelope(pos, spec);
    if (g < 0.5 * Math.pow(10, (spec.levelDb || 0) / 20) || Math.abs(20 * Math.log10(g0 / g1)) > 0.5) { rows.push({ t: tc }); continue; }
    rows.push({ t: tc, d: f.pilots.map((v) => 20 * Math.log10(v / g + 1e-12)) });
  }
  // Gain calibration: frames before the first PEQ command, where the initial profile is known.
  let calib = null;
  if (initialPeq in expect) {
    const e = expect[initialPeq];
    const sh = rows.filter((r) => r.d && r.t < firstPeqT - 0.05).map((r) => r.d.reduce((s, x, j) => s + x - e[j], 0) / e.length);
    if (sh.length >= 10) calib = median(sh);
  }
  const shift = mode === 'calibrated' ? (calib ?? 0) : 0;
  for (const r of rows) {
    if (!r.d) { r.id = null; continue; }
    r.d = r.d.map((x) => x - shift);
    const dist = ids.map((id) => [id, Math.sqrt(r.d.reduce((s, x, j) => s + (x - expect[id][j]) ** 2, 0) / r.d.length)]).sort((a, b) => a[1] - b[1]);
    const ok = dist[0][1] <= P.peqMaxDistDb && (dist.length < 2 || dist[1][1] - dist[0][1] >= P.peqMinLeadDb);
    r.id = ok ? dist[0][0] : null; r.dist = +dist[0][1].toFixed(2);
  }
  return { frames: rows, expect, mode, calibrationDb: calib === null ? null : +calib.toFixed(2), appliedShiftDb: +shift.toFixed(2) };
}

function profileSeparation(profiles) {
  const ids = Object.keys(profiles);
  const e = Object.fromEntries(ids.map((id) => [id, expectedDb(profiles[id])]));
  let min = Infinity, pair = null;
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = e[ids[i]], b = e[ids[j]];
    const d = Math.sqrt(a.reduce((s, x, k) => s + (x - b[k]) ** 2, 0) / a.length);
    if (d < min) { min = d; pair = [ids[i], ids[j]]; }
  }
  return { minRmsDb: ids.length > 1 ? +min.toFixed(2) : null, pair, pilotsHz: pilotHz, expectedDb: Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v.map((x) => +x.toFixed(2))])) };
}

// ---------------------------------------------------------------------------------------------
// Main

/**
 * @param rec {sampleRate, channels:[Float32Array...]}
 * @param meta recorder metadata (stamps, markers) — see tools/recorder.swift
 * @param log {commands:[{type, args, hostNs, uncMs}], polls:[{hostNs, currentTime, uncMs}],
 *             profiles:{id: text|null}, initialPeq, startAt, spec?, peqMode?: 'absolute'|'calibrated'}
 */
export function analyze(rec, meta, log) {
  const spec = log.spec || DEFAULTS;
  // Absolute levels follow the tone's level (P is restored afterwards).
  const saved = { ...P };
  P.audibleDbfs += spec.levelDb || 0; P.popMinDbfs += spec.levelDb || 0;
  try { return analyzeInner(rec, meta, log, spec); } finally { Object.assign(P, saved); }
}

function analyzeInner(rec, meta, log, spec) {
  const fs = rec.sampleRate;
  const C = rec.channels;
  const mono = new Float64Array(C[0].length);
  for (const ch of C) for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / C.length;

  const clock = fitClock(meta, fs);
  const loop = measureLoop(mono, fs, meta, clock);
  const L = loop.offsetMs ?? 0;
  let pathShiftS = 0;   // uncalibrated long paths (AirPlay): estimated from the page's own position reports, below
  const hostToRec = (H) => ((Number(H) + L * 1e6) - clock.h0) / clock.k / fs + pathShiftS;

  // The recorder writes its markers only while the page is silent; blank them out for everything else.
  const mlen = meta.markerLength || Math.round(fs * 0.02);
  const markerMask = [];
  for (const m of loop.markers || []) if (m.ok) {
    markerMask.push([(m.frame - 48) / fs, (m.frame + mlen + 48) / fs]);
    for (let i = Math.max(0, m.frame - 48); i < Math.min(mono.length, m.frame + mlen + 48); i++) mono[i] = 0;
  }
  const env = envelopeDb(mono, fs);
  const pops = detectPops(C, fs, env, markerMask.map(([a, b]) => [a - 0.005, b + 0.03]));
  const clipping = detectClipping(C, fs);
  const fr = frames(mono, fs);
  const dec = decodeBlocks(mono, fs, fr);

  // Path latency (log.pathLatency === 'auto', e.g. AirPlay: seconds, not calibrated): for each poll of the
  // page's currentTime c at host time t, find when position c was actually heard (decoded segments,
  // slope 1); the median of (heard time - t) shifts every command and poll so events line up with the
  // sound. Content measures (positions, repeats, skips) do not depend on it; latencies stay unscored.
  let pathLatency = null;
  if (log.pathLatency === 'auto') {
    const lats = [];
    for (const p of log.polls || []) {
      const tp = hostToRec(p.hostNs), c = p.currentTime;
      const segs = dec.segments.map((sg) => ({ p0: sg.recStart + dec.offAt(sg, sg.recStart), p1: sg.recEnd + dec.offAt(sg, sg.recEnd), sg }))
        .filter((x) => c >= x.p0 + 0.05 && c <= x.p1 - 0.05).map((x) => x.sg.recStart + (c - x.p0)).filter((th) => th >= tp - 0.2 && th <= tp + 6);
      if (segs.length !== 1) continue;
      lats.push(segs[0] - tp);
    }
    if (lats.length >= 5) {
      const srt = [...lats].sort((a, b) => a - b), q = (f) => srt[Math.min(srt.length - 1, Math.floor(f * srt.length))];
      pathShiftS = median(lats);
      pathLatency = { ms: +(pathShiftS * 1000).toFixed(1), p10Ms: +(q(0.1) * 1000).toFixed(1), p90Ms: +(q(0.9) * 1000).toFixed(1), n: lats.length };
    } else pathLatency = { ms: null, n: lats.length, note: 'too few polls matched a decoded segment' };
  }
  const profiles = Object.fromEntries(Object.entries(log.profiles || {}).map(([k, v]) => [k, v == null ? null : (typeof v === 'string' ? parsePeq(v) : v)]));
  const cmds = (log.commands || []).map((c, i) => ({ ...c, i, t: hostToRec(c.hostNs), uncMs: c.uncMs ?? null })).sort((a, b) => a.t - b.t);

  let zones = [];
  for (const c of cmds) zones.push([c.t - P.zonePreS, c.t + P.zonePostS]);
  for (const s of dec.segments) { zones.push([s.recStart - P.zoneEdgeS, s.recStart + P.zoneEdgeS]); zones.push([s.recEnd - P.zoneEdgeS, s.recEnd + P.zoneEdgeS]); }
  zones.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const z of zones) { const l = merged[merged.length - 1]; if (l && z[0] <= l[1]) l[1] = Math.max(l[1], z[1]); else merged.push([...z]); }
  zones = merged;
  const lab = fineLabels(mono, fs, env, dec, zones, spec);
  // Chains: trajectories that continue each other in position (directly, or after a short gap with
  // the position either held or still advancing) are one stream for event logic; e.g. old audio that
  // resumes for a moment after a seek belongs to the pre-seek chain. Jumps inside a chain are still
  // reported as playback jumps.
  const parent = dec.trajs.map((t) => t.id);
  const find = (x) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
  const segsByTime = [...dec.segments].sort((a, b) => a.recStart - b.recStart);
  for (let i = 0; i < segsByTime.length; i++) {
    const sg = segsByTime[i], ps = sg.recStart + dec.offAt(sg, sg.recStart);
    for (let k = i - 1; k >= 0; k--) {
      const p = segsByTime[k];
      const gap = sg.recStart - p.recEnd;
      if (gap > 0.3 || gap < -0.02) continue;
      const pe = p.recEnd + dec.offAt(p, p.recEnd);
      if (Math.abs(ps - pe) < P.chainTolS || Math.abs(ps - (pe + Math.max(0, gap))) < P.chainTolS) { parent[find(sg.traj)] = find(p.traj); break; }
    }
  }
  const chainOf = (v) => v >= 0 ? find(v) : v;
  if (process.env.RPH_DEBUG_T) { const T = +process.env.RPH_DEBUG_T; for (let j = lab.idx(T - 0.03); j <= lab.idx(T + 0.04); j++) console.error('lab', lab.tAt(j).toFixed(4), lab.lab[j], lab.corr[j].toFixed(3), lab.rmsDb[j].toFixed(1)); }
  const firstPeq = cmds.find((c) => c.type === 'peq');
  const peq = Object.keys(profiles).length ? peqTrack(fr, fs, dec, profiles, { mode: log.peqMode || 'absolute', initialPeq: log.initialPeq, firstPeqT: firstPeq ? firstPeq.t : Infinity, spec }) : null;

  const hopS = lab.Hh / fs;
  const posOf = (id, t) => t + dec.trajOffsetAt(id, t).offset;
  const posAt = (j) => { const id = lab.lab[j]; return id >= 0 ? posOf(id, lab.tAt(j)) : null; };
  const runsIn = (t0, t1) => {
    const out = [];
    const j0 = lab.idx(t0), j1 = lab.idx(t1);
    for (let j = j0; j <= j1; j++) {
      const v = lab.lab[j], l = out[out.length - 1];
      if (l && l.v === v) l.j1 = j; else out.push({ v, j0: j, j1: j });
    }
    return out.map((r) => ({ ...r, t0: lab.tAt(r.j0) - hopS / 2, t1: lab.tAt(r.j1) + hopS / 2, ms: (r.j1 - r.j0 + 1) * hopS * 1000 }));
  };
  /**
   * Is the change from label run `ra` to run `rb` (different trajectories) a position jump? Any
   * change is, except across a genuinely silent gap where the position was either held (offset change
   * cancels the silence length) or kept advancing (same offset): then the silence (reported as a
   * dropout) is the defect. "Silent" = the gap is silence apart from unrecognized windows within 15 ms
   * of either edge (fades); offsets come from the trajectories, not from 2.5 ms label edges.
   */
  const isJump = (ra, rb) => {
    if (chainOf(ra.v) === chainOf(rb.v) && Math.abs(dec.trajOffsetAt(rb.v, rb.t0).offset - dec.trajOffsetAt(ra.v, ra.t1).offset) < 2 * P.trajTolMs / 1000) return false;
    const between = runsIn(ra.t1 + hopS / 2, rb.t0 - hopS / 2);
    const silMs = between.filter((r) => r.v === SIL).reduce((x, r) => x + r.ms, 0);
    const edgeOnly = between.every((r) => r.v === SIL || (r.v === UNK && (r.t1 <= ra.t1 + 0.015 || r.t0 >= rb.t0 - 0.015)));
    if (!(silMs >= P.dropoutMinMs && edgeOnly)) return true;
    const o0 = dec.trajOffsetAt(ra.v, ra.t1).offset, o1 = dec.trajOffsetAt(rb.v, rb.t0).offset;
    let ja = Math.floor(ra.t1 * fs / env.hop), jb = Math.ceil(rb.t0 * fs / env.hop);
    while (ja > 0 && env.db[ja] < P.audibleDbfs) ja--;
    while (ja < env.db.length - 1 && env.db[ja + 1] >= P.audibleDbfs) ja++;
    while (jb < env.db.length - 1 && env.db[jb] < P.audibleDbfs) jb++;
    while (jb > 0 && env.db[jb - 1] >= P.audibleDbfs) jb--;
    const silence = Math.max(0, (jb - ja) * env.hop / fs);
    return !(Math.abs(o1 - o0) < 2 * P.trajTolMs / 1000 || Math.abs(o1 - o0 + silence) < 0.005);
  };
  /**
   * Position step between two label runs, by content: delta = (source position where the new run
   * becomes audible) - (source position last heard before it). delta < 0: repeated audio; > 0:
   * skipped audio. Across a real silence the audible edges come from the 1 ms envelope and the step
   * is marked acrossSilence (with the silence length and the step relative to a timeline that kept
   * advancing); without a gap the trajectories' offsets give it directly. Reporting only.
   */
  // Where a fade-out ends (dir -1, j = last audible envelope sample) or a fade-in starts (dir +1, j = first
  // audible sample): the amplitude is extrapolated to zero from the points 10 dB and 20 dB under the steady
  // level next to the edge (exact for a linear ramp; a hard cut gives the threshold crossing itself). The
  // threshold crossing alone would drop about a tenth of every fade from the content heard.
  const fadeEdge = (j, dir) => {
    const thr = dir < 0 ? (j + 1) * env.hop / fs : j * env.hop / fs;
    const ref = [];
    for (let k = j + dir * Math.round(35 / P.envHopMs); k !== j + dir * Math.round(60 / P.envHopMs); k += dir) if (k >= 0 && k < env.db.length) ref.push(env.db[k]);
    if (ref.length < 10) return thr;
    const L = median(ref), cross = (lev) => {   // time where the envelope, walked from the edge inwards, first reaches lev
      for (let k = j; k >= 0 && k < env.db.length && Math.abs(k - j) < 40 / P.envHopMs; k += dir) {
        if (env.db[k] >= lev) { const kk = k - dir, f = kk >= 0 && kk < env.db.length && env.db[kk] < lev ? (env.db[k] - lev) / (env.db[k] - env.db[kk]) : 0; return env.t(k) - dir * f * env.hop / fs; }
      }
      return null;
    };
    const t10 = cross(L - 10), t20 = cross(L - 20);
    if (t10 === null || t20 === null) return thr;
    const z = t20 + (t20 - t10) * 0.1 / (0.316 - 0.1);
    return dir < 0 ? Math.min(Math.max(z, thr - 0.001), thr + 0.015) : Math.max(Math.min(z, thr + 0.001), thr - 0.015);
  };
  const measureStep = (ra, rb) => {
    const between = runsIn(ra.t1 + hopS / 2, rb.t0 - hopS / 2);
    const silMs = between.filter((r) => r.v === SIL).reduce((x, r) => x + r.ms, 0);
    const edgeOnly = between.every((r) => r.v === SIL || (r.v === UNK && (r.t1 <= ra.t1 + 0.015 || r.t0 >= rb.t0 - 0.015)));
    const acrossSilence = silMs >= P.dropoutMinMs && edgeOnly;
    let tA, tB;
    if (acrossSilence) {
      let ja = Math.floor(ra.t1 * fs / env.hop), jb = Math.ceil(rb.t0 * fs / env.hop);
      while (ja > 0 && env.db[ja] < P.audibleDbfs) ja--;
      while (ja < env.db.length - 1 && env.db[ja + 1] >= P.audibleDbfs) ja++;
      while (jb < env.db.length - 1 && env.db[jb] < P.audibleDbfs) jb++;
      while (jb > 0 && env.db[jb - 1] >= P.audibleDbfs) jb--;
      tA = fadeEdge(ja, -1); tB = fadeEdge(jb, +1);
    } else if (rb.t0 - ra.t1 <= 2 * hopS) { tA = tB = (ra.t1 + rb.t0) / 2; }
    else { tA = ra.t1; tB = rb.t0; }
    const oA = dec.trajOffsetAt(ra.v, tA).offset, oB = dec.trajOffsetAt(rb.v, tB).offset;
    const delta = (tB + oB) - (tA + oA);
    return { t: +tB.toFixed(4), fromPos: +(tA + oA).toFixed(4), toPos: +(tB + oB).toFixed(4), deltaMs: +(delta * 1000).toFixed(1),
      repeatMs: +Math.max(0, -delta * 1000).toFixed(1), skipMs: +Math.max(0, delta * 1000).toFixed(1), acrossSilence,
      silenceMs: acrossSilence ? +((tB - tA) * 1000).toFixed(1) : 0, vsAdvancedMs: +((oB - oA) * 1000).toFixed(1), countedAsJump: isJump(ra, rb) };
  };
  const majorityTraj = (t0, t1) => {
    const tally = {};
    for (const r of runsIn(t0, t1)) if (r.v >= 0) tally[chainOf(r.v)] = (tally[chainOf(r.v)] || 0) + r.ms;
    const e = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
    return e ? +e[0] : null;
  };
  /** First chain (other than `exclude`) that, from its first label on, fills >= 80% of the next 200 ms. */
  const firstSettled = (t0, t1, exclude) => {
    const j0 = lab.idx(t0), j1 = lab.idx(t1), span = Math.round(0.2 / hopS);
    for (let j = j0; j <= j1; j++) {
      const v = lab.lab[j];
      if (v < 0) continue;
      const ch = chainOf(v);
      if (ch === exclude) continue;
      if (j > j0 && lab.lab[j - 1] >= 0 && chainOf(lab.lab[j - 1]) === ch) continue;
      let same = 0;
      for (let q = j; q < Math.min(lab.n, j + span); q++) if (lab.lab[q] >= 0 && chainOf(lab.lab[q]) === ch) same++;
      if (same >= 0.8 * span) return { traj: v, chain: ch, j };
    }
    return null;
  };

  /** Position where the contiguous run of the trajectory at label j started (what was heard of it). */
  const heardFromBefore = (j) => { const id = lab.lab[j]; let q = j; while (q > 0 && (lab.lab[q - 1] === id || (lab.lab[q - 1] === UNK && lab.lab[Math.max(0, q - 2)] === id))) q--; return posOf(id, lab.tAt(q)); };
  const events = [], boundaryWindows = [];
  const isCancelledPeq = (q) => q.type === 'peq' && q.args && q.args.applyCancelled && q.args.applyHostNs == null;
  // Where a play / seek's new audio started ({t: settled onset, chain}), and the play state after each
  // command: for a PEQ switch issued while a seek is still pending, the seek's silence (up to its onset) and
  // its own step into the landed stream are the seek's (judged by its latency / position gates); everything
  // else in the switch window stays the switch's. A deferred switch is judged by the play state at the time
  // the page applied it.
  const transportOnsets = [], playState = [], deferredPeq = [];
  const playingAt = (t) => { let p = false; for (const x of playState) { if (x.t > t) break; p = x.playing; } return p; };
  /** Measure a PEQ switch to `to` (from `from`) heard after tRef, before tLim. Sets ev fields and ev._switch;
   *  returns the effect time (recording s) or null. */
  const measurePeq = (ev, tRef, tLim, from, to) => {
    const fl = peq.frames.filter((x) => x.t >= tRef - 0.05 && x.t < tLim);
    let lastNot = -1;
    fl.forEach((x, i) => { if (x.id !== null && x.id !== to) lastNot = i; });
    const firstTo = fl.findIndex((x, i) => i > lastNot && x.id === to);
    if (firstTo < 0) { ev.effective = false; ev.reason = 'new profile never identified before the next command'; return null; }
    let tEff = fl[firstTo].t;
    if (from in peq.expect && lastNot >= 0) {
      const eo = peq.expect[from], en = peq.expect[to];
      const dn = en.map((x, j) => x - eo[j]), dd = dn.reduce((s, x) => s + x * x, 0);
      const alpha = (x) => x.d ? x.d.reduce((s, v, j) => s + (v - eo[j]) * dn[j], 0) / dd : null;
      // the last upward crossing before the new profile is stably identified (an early,
      // transient crossing at the edge of a flush silence is not the switch taking effect)
      for (let i = firstTo; i >= Math.max(1, lastNot); i--) {
        const a0 = alpha(fl[i - 1]), a1 = alpha(fl[i]);
        if (a0 !== null && a1 !== null && a0 < 0.5 && a1 >= 0.5) { tEff = fl[i - 1].t + (0.5 - a0) / (a1 - a0) * (fl[i].t - fl[i - 1].t); break; }
      }
    }
    ev.effective = true;
    ev.latencyMs = +((tEff - tRef) * 1000).toFixed(1);
    ev.transitionMs = lastNot >= 0 ? +((fl[firstTo].t - fl[lastNot].t) * 1000).toFixed(1) : 0;
    const tEnd = Math.min(tLim, Math.max(tEff, fl[firstTo].t) + 0.3);
    ev._switch = [tRef, tEnd];   // measured by peq.silence_ms / position_jumps; also the attribution window
    // One reference for "after the switch": a label run (or an onset) counts when it starts at or after
    // tFrom = tRef - half a label hop (the label grid is 2.5 ms; an edge estimated just before tRef is still
    // after it).
    const tFrom = tRef - hopS / 2;
    // silence: everything silent in the window counts, including a pending seek's wait for its stream (as
    // before this branch: no soak verdict scores a seek's latency, so the wait is not excused here)
    ev.silenceMs = +runsIn(tRef, tEnd).filter((r) => r.v === SIL).reduce((s, r) => s + r.ms, 0).toFixed(1);
    // steps: every change of trajectory (or silence gap) whose new run starts at or after tFrom; the run before
    // it may start before tRef (P.peqStepLookbackS), so a step a few ms after the switch is measured against
    // the audio before it.
    const trajRuns = runsIn(tRef - P.peqStepLookbackS, tEnd).filter((r) => r.v >= 0 && r.ms >= P.jumpMinRunMs);
    // the landing step: the run that enters a landed stream at its first label run (any play / seek, whichever
    // side of tRef it falls on), on the label time base
    const seekStep = (ra, rb) => transportOnsets.some((o) => chainOf(rb.v) === o.chain && chainOf(ra.v) !== o.chain && Math.abs(rb.t0 - o.tLab) <= hopS);
    const pairs = [];
    for (let i = 1; i < trajRuns.length; i++) {
      const ra = trajRuns[i - 1], rb = trajRuns[i];
      if (rb.t0 < tFrom) continue;
      if (!(rb.v !== ra.v || rb.t0 - ra.t1 >= P.dropoutMinMs / 1000)) continue;
      if (seekStep(ra, rb)) { ev.seekStepExcludedAt = +rb.t0.toFixed(4); continue; }
      pairs.push([ra, rb]);
    }
    ev.positionJumps = pairs.filter(([ra, rb]) => rb.v !== ra.v && isJump(ra, rb)).length;
    // report: repeat / skip across the switch (consecutive runs that change trajectory or have a silence between them)
    ev.steps = pairs.map(([ra, rb]) => measureStep(ra, rb));
    ev.stepRepeatMs = +ev.steps.reduce((x, st) => x + st.repeatMs, 0).toFixed(1);
    ev.stepSkipMs = +ev.steps.reduce((x, st) => x + st.skipMs, 0).toFixed(1);
    return tEff;
  };
  let playing = false, expectPos = log.startAt ?? 0, pausedAfterSeek = false, curPeq = log.initialPeq ?? null, hadPlay = false;
  let heardRange = null;   // [from, to] source positions heard contiguously right before the last pause
  let lastHeard = null;    // {pos, t}: source position at the last audible sample before the last pause
  const playIntervals = [];
  const tEndRec = mono.length / fs;
  for (let k = 0; k < cmds.length; k++) {
    const c = cmds[k];
    // a deferred PEQ change the page never applied is no command for the timeline (it cuts no window)
    let nextT = tEndRec;
    for (let m = k + 1; m < cmds.length; m++) if (!isCancelledPeq(cmds[m])) { nextT = cmds[m].t; break; }
    let nextTransport = tEndRec;
    for (let m = k + 1; m < cmds.length; m++) if (['play', 'pause', 'seek', 'load'].includes(cmds[m].type)) { nextTransport = cmds[m].t; break; }
    const ev = { i: c.i, type: c.type, t: +c.t.toFixed(4), uncMs: c.uncMs, args: c.args };
    // Seek bursts: a seek followed by another seek within 1 s is superseded; the last one is measured
    // and anything heard from earlier targets counts as stale for it.
    let burstStart = c.t;
    for (let m = k - 1; m >= 0 && cmds[m].type === 'seek' && c.type === 'seek' && cmds[m + 1].t - cmds[m].t < 1.0; m--) burstStart = cmds[m].t;
    const settle = (expected, resume) => {
      const preTraj = majorityTraj(burstStart - 0.3, burstStart - 0.01);
      // Non-transport commands (PEQ) do not cut the settling window short.
      const tLook = Math.min(nextTransport - 0.05, c.t + P.settleSearchS);
      // The settled stream is the earliest new chain that both runs 200 ms continuously and lasts at
      // least half as long as the longest chain in the window (so a brief burst of old audio after
      // the command cannot be mistaken for the result, and a later glitch cannot either).
      const dur = {};
      for (const r of runsIn(c.t, tLook)) if (r.v >= 0) { const ch = chainOf(r.v); if (ch !== preTraj) dur[ch] = (dur[ch] || 0) + r.ms; }
      const longest = Math.max(0, ...Object.values(dur));
      // Prefer the first qualifying stream that starts near the expected position; old audio can
      // come back for over a second (Safari 27, A+ direct seek), so duration alone is not enough.
      // Without such a stream, take the earliest long-lasting one and let posErrorMs report it.
      const cands = [];
      for (let from = c.t; from < tLook;) {
        const cand = firstSettled(from, tLook, preTraj);
        if (!cand) break;
        cands.push(cand);
        let q = cand.j; while (q < lab.n - 1 && lab.lab[q] >= 0 && chainOf(lab.lab[q]) === cand.chain) q++;
        from = lab.tAt(q);
      }
      const nearExpected = (cd) => expected !== null && expected !== undefined && (() => { const p = posOf(cd.traj, lab.tAt(cd.j)); return p >= expected - P.expectBeforeS && p <= expected + P.expectAfterS; })();
      // Near-expected streams must still be substantial: a short replay that happens to start near
      // the target (e.g. 100 ms before it) is not the result.
      const substantial = (cd) => dur[cd.chain] >= 0.5 * longest;
      // ...except when the first new stream after the command starts exactly at the target and runs for a
      // while (P.landExactMs, P.landExactMinS): that is the landing even if a longer stream follows (a PEQ
      // transaction re-rendering 0.3-0.5 s after it). Only the first: a long wrong stream heard before the
      // target is still reported as the landing (posErrorMs).
      const exactLanding = (cd) => expected !== null && expected !== undefined && Math.abs(posOf(cd.traj, lab.tAt(cd.j)) - expected) <= P.landExactMs / 1000 && dur[cd.chain] >= P.landExactMinS * 1000;
      let st = (cands.length && exactLanding(cands[0]) ? cands[0] : null) || cands.find((cd) => nearExpected(cd) && substantial(cd)) || cands.find(substantial) || null;
      if (!st && preTraj !== null && expected !== null) {
        // continuing the old stream is right only if it is where we were asked to be
        const s2 = firstSettled(c.t, tLook, null);
        if (s2 && Math.abs(posOf(s2.traj, lab.tAt(s2.j)) - expected) < 0.05) st = s2;
      }
      if (!st) { ev.settled = false; ev.reason = 'no new position ran for 200 ms within ' + (tLook - c.t).toFixed(2) + ' s of the command'; return; }
      const settled = st.chain;
      let onset = lab.tAt(st.j) - hopS / 2;
      const ej = Math.floor(onset * fs / env.hop);
      // refine to the 1 ms envelope, but never back into the previous label (another stream may end there)
      for (let j = ej; j >= Math.max(0, ej - Math.round(2 / P.envHopMs)); j--) { if (env.db[j] >= P.audibleDbfs) onset = env.t(j) - env.hop / fs / 2; else break; }
      onset = Math.max(onset, c.t);
      // The settled trajectory's decoded 40 ms blocks may start before the fine (2.5 ms) labels pick it
      // up: a few samples of misalignment (seen after a 5 min idle AirPlay stream resumed) leave those
      // windows unknown. When only unknown/silent windows of that span precede the onset, the stream
      // started at the decoded segment; the span is reported as unaligned, not as replay.
      let unalignedTo = null;
      { const sgOn = dec.segments.find((sg) => sg.traj === st.traj && sg.recStart >= c.t && sg.recStart < onset - 0.05 && onset - sg.recStart <= 2 && sg.recEnd > onset);
        if (sgOn && runsIn(sgOn.recStart, onset).every((r) => r.v === UNK || r.v === SIL || (r.v >= 0 && chainOf(r.v) === settled))) {
          unalignedTo = onset; ev.unalignedMs = +((onset - sgOn.recStart) * 1000).toFixed(1); onset = sgOn.recStart;
        } }
      ev.settled = true;
      ev._onset = onset;
      // the landed stream's first label run starts at tLab (the same time base as the PEQ step runs)
      transportOnsets.push({ t: onset, tLab: lab.tAt(st.j) - hopS / 2, chain: settled });
      // old audio's last recognized label before the onset: an audio edge of this command (click spans)
      for (let j = lab.idx(onset) - 1; j >= lab.idx(c.t); j--) if (lab.lab[j] >= 0 && chainOf(lab.lab[j]) !== settled) { ev._stopEdge = lab.tAt(j) + hopS / 2; break; }
      ev.latencyMs = +((onset - c.t) * 1000).toFixed(1);
      const pos = posOf(st.traj, onset);
      ev.position = +pos.toFixed(4);
      if (expected !== null && expected !== undefined) { ev.expected = +expected.toFixed(4); ev.posErrorMs = +((pos - expected) * 1000).toFixed(1); }
      // Audio after the command that is not the settled stream:
      //  continuation = contiguous with the command (the old pipeline still draining, up to the first gap);
      //  replay = after a gap of >= replayGapMs or after the new position started (old buffers coming
      //           back: the WebKit 294248 signature). After the onset only streams heard before the
      //           command (or unrecognizable audio) count; a new position appearing later is a jump.
      const heardBefore = new Set(runsIn(Math.max(0, burstStart - 5), burstStart - 0.005).filter((r) => r.v >= 0).map((r) => chainOf(r.v)));
      // Continuation reference: the trajectory sounding right before this command (for the last seek
      // of a burst that is whatever the previous seek left playing); before the burst as a fallback.
      let preOffset = null;
      for (const tRef of [c.t, burstStart]) {
        let jj = lab.idx(tRef - 0.005); while (jj > lab.idx(tRef - 0.3) && lab.lab[jj] < 0) jj--;
        if (lab.lab[jj] >= 0) { preOffset = dec.trajOffsetAt(lab.lab[jj], lab.tAt(jj)).offset; break; }
      }
      let cont = 0, replay = 0, unknown = 0, gapSeen = false;
      const foreign = [];
      for (const r of runsIn(c.t, Math.min(nextTransport, onset + 0.5))) {
        const ch = chainOf(r.v);
        if (r.v === SIL) { if (r.ms >= P.replayGapMs) gapSeen = true; continue; }
        if (unalignedTo !== null && r.v === UNK && r.t0 >= onset - 0.05 && r.t0 < unalignedTo) continue;   // the settled stream, not yet aligned
        if (ch === settled) { if (r.t0 >= onset - hopS) gapSeen = true; continue; }
        if (r.t0 > onset + hopS && r.v >= 0 && !heardBefore.has(ch)) continue;
        if (r.v === UNK) { unknown += r.ms; if (r.ms <= P.labelHopMs + 1e-6) continue; }   // single edge window
        // continuation = the exact pre-command trajectory (offset within 2 ms) carrying on without a
        // break; anything else (a gap, a jump back, another position) is replay
        const sameAsPre = preOffset !== null && r.v >= 0 && Math.abs(dec.trajOffsetAt(r.v, r.t0).offset - preOffset) < 0.002;
        const isReplay = gapSeen || r.t0 > onset + hopS || !sameAsPre;
        if (isReplay) replay += r.ms; else cont += r.ms;
        if (foreign.length < 8) foreign.push({ t: +(r.t0 - c.t).toFixed(4), ms: +r.ms.toFixed(1), pos: r.v >= 0 ? +posOf(r.v, r.t0).toFixed(3) : null, replay: isReplay });
      }
      // Resuming earlier than where sound stopped replays audio already heard.
      // Counted only when the resumed position lies inside what was just heard before the pause;
      // landing anywhere else is a position error, not a repeat.
      // Counted as the overlap between what is played after resuming (until the next transport
      // command) and what was heard contiguously before the pause; resuming elsewhere is a position error.
      if (resume && lastHeard) {   // report: content step at the resume (onset position vs last heard position)
        let jOn = Math.round(onset * fs / env.hop); while (jOn < env.db.length - 1 && env.db[jOn] < P.audibleDbfs) jOn++;
        const tOn = fadeEdge(jOn, +1), d = posOf(st.traj, tOn) - lastHeard.pos;   // both edges extrapolated to zero amplitude
        ev.stepRepeatMs = +Math.max(0, -d * 1000).toFixed(1); ev.stepSkipMs = +Math.max(0, d * 1000).toFixed(1); ev.stepAcrossPauseMs = +((onset - lastHeard.t) * 1000).toFixed(1);
      }
      ev.repeatMs = 0;
      if (resume && heardRange && pos < heardRange[1] - 0.02) {
        let jEnd = lab.idx(Math.min(nextTransport, tLook + 30) - 0.005);
        while (jEnd > st.j && !(lab.lab[jEnd] >= 0 && chainOf(lab.lab[jEnd]) === settled)) jEnd--;
        const posEnd = posOf(lab.lab[jEnd] >= 0 ? lab.lab[jEnd] : st.traj, lab.tAt(jEnd));
        const ov = Math.min(heardRange[1], Math.max(pos, posEnd)) - Math.max(heardRange[0], pos);
        if (ov > 0.02) ev.repeatMs = +(ov * 1000).toFixed(1);
      }
      ev.continuationMs = +cont.toFixed(1);
      ev.replayMs = +(replay + ev.repeatMs).toFixed(1);
      ev.staleMs = +(cont + replay + ev.repeatMs).toFixed(1);
      ev.unknownMs = +unknown.toFixed(1);
      ev.foreign = foreign;
      ev.traj = st.traj;
      let aliasedMs = 0; for (let j = lab.idx(c.t); j <= lab.idx(Math.min(nextTransport, onset + 1.0)); j++) if (lab.aliasedLab[j]) aliasedMs += hopS * 1000;
      if (aliasedMs) ev.aliasedMs = +aliasedMs.toFixed(1);
      playIntervals.push({ from: onset, to: nextTransport, chain: settled, event: c.i });
    };
    if (c.type === 'load') { playing = false; expectPos = c.args?.startAt ?? 0; ev.kind = 'load'; }
    else if (c.type === 'play') {
      ev.kind = !hadPlay ? 'start' : (pausedAfterSeek ? 'resume_after_seek' : 'resume');
      settle(expectPos, ev.kind === 'resume');
      playing = true; pausedAfterSeek = false; hadPlay = true;
    } else if (c.type === 'pause') {
      ev.kind = 'pause';
      let jl = -1;
      for (let j = lab.idx(nextT - 0.01); j >= lab.idx(c.t); j--) if (lab.lab[j] !== SIL) { jl = j; break; }
      if (jl >= 0) {
        ev.stopMs = +((lab.tAt(jl) + hopS / 2 - c.t) * 1000).toFixed(1);
        let pj = jl; while (pj > lab.idx(c.t) - 40 && lab.lab[pj] < 0) pj--;
        const ps = lab.lab[pj] >= 0 ? posAt(pj) : null;
        if (ps !== null) { expectPos = ps; heardRange = [heardFromBefore(pj), ps]; }
        ev.stoppedAt = ps !== null ? +ps.toFixed(4) : null;
      } else {
        ev.stopMs = 0;
        const jb = lab.idx(c.t);
        let pj = jb; while (pj > jb - 40 && lab.lab[pj] < 0) pj--;
        if (lab.lab[pj] >= 0) { expectPos = posAt(pj); ev.stoppedAt = +expectPos.toFixed(4); heardRange = [heardFromBefore(pj), expectPos]; }
      }
      if (nextT - c.t > 0.5 && runsIn(nextT - 0.2, nextT - 0.01).some((r) => r.v !== SIL)) { ev.stopMs = null; ev.reason = 'still audible when the next command came'; }
      // report: last heard source position (end of the fade-out, from the 1 ms envelope)
      lastHeard = null;
      { let je = Math.floor(nextT * fs / env.hop) - 1; const jMin = Math.floor((c.t - 0.5) * fs / env.hop);
        while (je > jMin && env.db[je] < P.audibleDbfs) je--;
        const te = (je + 1) * env.hop / fs; let q = lab.idx(te); while (q > lab.idx(te - 0.1) && lab.lab[q] < 0) q--;
        if (je > jMin && lab.lab[q] >= 0) { const tz = fadeEdge(je, -1); lastHeard = { pos: posOf(lab.lab[q], tz), t: tz }; ev.lastHeardPos = +lastHeard.pos.toFixed(5); ev.lastHeardT = +tz.toFixed(5); } }
      playing = false;
    } else if (c.type === 'seek') {
      const T = c.args.to;
      ev.target = T;
      const superseded = k + 1 < cmds.length && cmds[k + 1].type === 'seek' && cmds[k + 1].t - c.t < 1.0;
      if (superseded) ev.kind = playing ? 'seek_superseded' : 'seek_paused';
      if (playing && !superseded) { ev.kind = 'seek_playing'; ev.burst = burstStart < c.t; settle(T, false); expectPos = T; heardRange = null; }
      else if (!playing) {
        ev.kind = 'seek_paused';
        ev.audibleWhilePausedMs = +runsIn(c.t, nextT).filter((r) => r.v !== SIL).reduce((s, r) => s + r.ms, 0).toFixed(1);
        expectPos = T; pausedAfterSeek = true; lastHeard = null;   // a resume after a paused seek is judged against the target, not the last heard position
      }
    } else if (c.type === 'peq') {
      ev.kind = 'peq';
      const to = c.args.profile, from = curPeq;
      ev.from = from; ev.to = to;
      curPeq = to;
      // Deferred switch (page hidden while playing: the engine applies it when the page is visible again,
      // possibly after later commands): measured from the page's apply time (args.applyHostNs, from the
      // engine trace), up to the first command after that; see the pass after this loop.
      const tApply = c.args.applyHostNs != null ? hostToRec(c.args.applyHostNs) : null;
      if (c.args.deferred || tApply !== null) ev.deferred = true;
      // a deferred change the page never applied (superseded by a later change, or dropped: lib/peqdefer.mjs) is
      // no switch: not measured, no switch window, nothing attributed to it, the profile stays as it was
      if (c.args.applyCancelled && tApply === null) { ev.cancelled = c.args.applyCancelled; ev.note = 'deferred, never applied (' + c.args.applyCancelled + '): no switch'; curPeq = from; }
      else if (tApply !== null && tApply > c.t + 0.001) { ev._deferred = true; deferredPeq.push({ ev, c, tApply, from, to }); }
      else if (playing && peq) { if (ev.deferred && tApply === null) ev.note = 'deferred, but the apply time is unknown: measured from the command'; measurePeq(ev, c.t, nextT, from, to); }
      else if (playing) { ev.effective = false; ev.reason = 'PEQ switched during playback but no profiles were declared, so it cannot be measured'; }
      else ev.note = 'switched while paused (not timed)';
    }
    // Boundary window of this command, for classifying clicks (steady vs at a command).
    const B = { load: 'load', start: 'start', resume: 'resume', resume_after_seek: 'resume', pause: 'pause', seek_playing: 'seek', seek_superseded: 'seek', seek_paused: 'seek', peq: 'peq' }[ev.kind];
    let wEnd, spans = null;
    if (B && B !== 'peq') {
      // transport: the command time and its audio edges (labels, not the measured stopMs: P.popCmdS / popEdgeS)
      const edges = [];
      if (ev._onset !== undefined) edges.push(ev._onset);
      if (ev._stopEdge !== undefined) edges.push(ev._stopEdge);
      if (ev.kind === 'pause') { for (let j = lab.idx(nextT - 0.01); j >= lab.idx(c.t); j--) if (lab.lab[j] >= 0) { edges.push(lab.tAt(j) + hopS / 2); break; } }
      spans = [[c.t - 0.02, c.t + P.popCmdS], ...edges.map((e) => [e - P.popEdgeS, e + P.popEdgeS])].map(([a, b]) => [a, Math.min(b, nextTransport + 0.02)]).filter(([a, b]) => b > a);
      wEnd = Math.max(...spans.map((x) => x[1]));
      // the window used before this branch (to the measured onset + 0.1 s / stop + 50 ms): only to keep a click
      // that is also inside a PEQ switch window counted at the transport command (scored there), see below
      const old = ev._onset !== undefined ? ev._onset + 0.1 : ev.kind === 'pause' ? (ev.stopMs != null ? c.t + ev.stopMs / 1000 + 0.05 : c.t + 0.3) : (ev.kind === 'seek_paused' || ev.kind === 'seek_superseded' || ev.kind === 'load') ? c.t + 0.3 : c.t + 1.0;
      ev._wide = [c.t - 0.02, Math.min(old, nextTransport + 0.02)];
    } else wEnd = ev._switch ? ev._switch[1] : c.t + 1.0;
    // transport windows end at the next transport command (a PEQ command does not cut them)
    if (B && !ev._deferred && !ev.cancelled) boundaryWindows.push({ kind: B, event: c.i, from: c.t - 0.02, to: Math.min(wEnd, (B === 'peq' ? nextT : nextTransport) + 0.02), spans, wide: ev._wide || null, switchWin: ev._switch || null });
    if (ev._switch) ev.switchWin = ev._switch.map((x) => +x.toFixed(4));
    delete ev._onset; delete ev._switch; delete ev._deferred; delete ev._stopEdge; delete ev._wide;
    events.push(ev);
    playState.push({ t: c.t, playing });
  }
  // Deferred PEQ switches, from the page's apply time: every onset is known now (the apply may come after a
  // later seek has landed). The switch's silence, jumps and steps are then judged by the PEQ gates and the
  // faults in its window are attributed to it, as for any switch.
  for (const { ev, c, tApply, from, to } of deferredPeq) {
    ev.applyT = +tApply.toFixed(4); ev.appliedAfterMs = +((tApply - c.t) * 1000).toFixed(1);
    const nx = cmds.find((q) => q.t > tApply + 1e-6 && !isCancelledPeq(q)), tLim = nx ? nx.t : tEndRec;
    if (playingAt(tApply) && peq) { const tEff = measurePeq(ev, tApply, tLim, from, to); if (tEff !== null) ev.commandToEffectMs = +((tEff - c.t) * 1000).toFixed(1); }
    else if (playingAt(tApply)) { ev.effective = false; ev.reason = 'PEQ switched during playback but no profiles were declared, so it cannot be measured'; }
    else ev.note = 'applied while paused (not timed)';
    boundaryWindows.push({ kind: 'peq', event: c.i, from: tApply - 0.02, to: Math.min(ev._switch ? ev._switch[1] : tApply + 1.0, tLim + 0.02), switchWin: ev._switch || null });
    if (ev._switch) ev.switchWin = ev._switch.map((x) => +x.toFixed(4));
    delete ev._switch;
  }

  // Clicks: at a command boundary (per kind) or in steady playback / silence.
  const popBoundary = { load: 0, start: 0, resume: 0, pause: 0, seek: 0, peq: 0 }, popSteady = [];
  const kindCount = { load: 0, start: 0, resume: 0, pause: 0, seek: 0, peq: 0 };
  for (const w of boundaryWindows) kindCount[w.kind]++;
  for (const pe of pops.events) {
    // 1. at a transport command's edge (narrow spans) -> that command; 2. in a PEQ switch window -> the switch,
    // except when it is also inside the transport command's former wide window: then the command, as before
    // this branch (pops.boundary.* are gates, pops.peq only a goal), marked `wide` (soak counts it steady: no
    // soak verdict scores either); 3. anywhere else (also inside a former wide window only) -> steady
    const inSpan = (x) => x.spans.some(([a, b]) => pe.t >= a && pe.t <= b);
    const edge = boundaryWindows.filter((x) => x.spans && inSpan(x)).sort((x, y) => y.from - x.from)[0];
    const peqW = boundaryWindows.filter((x) => !x.spans && pe.t >= x.from && pe.t <= x.to).sort((x, y) => y.from - x.from)[0];
    const wideW = peqW ? boundaryWindows.filter((x) => x.wide && pe.t >= x.wide[0] && pe.t <= x.wide[1]).sort((x, y) => y.from - x.from)[0] : null;
    const w = edge || wideW || peqW;
    if (w) { popBoundary[w.kind]++; pe.at = w.kind; pe.event = w.event; if (!edge && wideW) pe.wide = true; } else { pe.at = 'steady'; popSteady.push(pe); }
  }
  pops.steady = popSteady.length;
  pops.boundary = popBoundary;
  pops.boundaryEvents = kindCount;

  // PEQ switch windows: silences, jumps and broken blocks there belong to the switch (peq.silence_ms,
  // peq.position_jumps) and are listed on the PEQ event, not counted as steady-playback faults.
  // Only faults lying entirely inside the window that the PEQ gates measure are moved there, and the
  // PEQ gates then count them (silence, jumps); blocks/garbled audio are excused only next to an
  // attributed silence.
  const peqWins = boundaryWindows.filter((w) => w.kind === 'peq' && w.switchWin).map((w) => ({ event: w.event, from: w.switchWin[0], to: w.switchWin[1] }));
  const peqSide = (list, field, endOf, extraOk = () => true) => list.filter((x) => {
    const w = peqWins.find((q) => x.t >= q.from && endOf(x) <= q.to && extraOk(x, q));
    if (!w) return true;
    const e = events.find((q) => q.i === w.event);
    if (e) (e[field] ||= []).push(x);
    return false;
  });

  // Playback intervals: dropouts, unexplained position jumps, unrecognizable audio.
  const dropouts = [], jumps = [], garbled = [], blockErrors = [], steps = [];
  for (const iv of playIntervals) {
    const a = iv.from + 0.01, b = iv.to - 0.003;
    if (b <= a) continue;
    const ja = Math.floor(a * fs / env.hop), jb = Math.min(env.db.length - 1, Math.floor(b * fs / env.hop));
    let run = null;
    // A run of k low windows (window W, hop H) means the gap itself spans about k*H + (W - H).
    const runMs = (r) => (r.j1 - r.j0 + 1) * P.envHopMs + (P.envWindowMs - P.envHopMs);
    const push = () => { if (run && runMs(run) >= P.dropoutMinMs) dropouts.push({ t: +env.t(run.j0).toFixed(4), ms: +runMs(run).toFixed(1), minDbfs: +run.min.toFixed(1), silent: run.min < P.audibleDbfs, event: iv.event }); run = null; };
    for (let j = ja; j <= jb; j++) {
      const span = Math.round(250 / P.envHopMs), step = Math.round(10 / P.envHopMs);
      const lo = Math.max(ja, j - span), hi = Math.min(jb, j + span);
      const vals = []; for (let q = lo; q <= hi; q += step) if (env.db[q] >= P.audibleDbfs) vals.push(env.db[q]);
      const ref = vals.length ? median(vals) : P.audibleDbfs + P.dropoutDropDb;
      const low = env.db[j] < P.audibleDbfs || env.db[j] < ref - P.dropoutDropDb;
      if (low) { if (!run) run = { j0: j, j1: j, min: env.db[j] }; else { run.j1 = j; run.min = Math.min(run.min, env.db[j]); } }
      else push();
    }
    push();
    const runs = runsIn(a, b);
    const tr = runs.filter((r) => r.v >= 0 && r.ms >= P.jumpMinRunMs);
    for (let i = 1; i < tr.length; i++) if (tr[i].v !== tr[i - 1].v) {
      const p0 = posOf(tr[i - 1].v, tr[i - 1].t1), p1 = posOf(tr[i].v, tr[i].t0);
      steps.push({ ...measureStep(tr[i - 1], tr[i]), event: iv.event });   // report (jump or not)
      if (!isJump(tr[i - 1], tr[i])) continue;
      jumps.push({ t: +tr[i].t0.toFixed(4), fromPos: +p0.toFixed(4), toPos: +p1.toFixed(4), deltaMs: +((p1 - p0) * 1000).toFixed(1), event: iv.event });
    }
    for (const r of runs) if (r.v === UNK && r.ms >= P.garbledMinMs) garbled.push({ t: +r.t0.toFixed(4), ms: +r.ms.toFixed(1), event: iv.event });
    // Every 40 ms block of steady playback must decode. A block that does not (while its neighbours
    // do) means its data did not match one position: e.g. a replay shorter than a block whose offset
    // is a multiple of 40 ms, which short-window correlation cannot tell apart.
    const N = fr.N, ba = a + 0.06, bb = b - 0.06;
    if (bb - ba > 2 * BLOCK) {
      const inside = dec.blocks.filter((k) => k.t >= ba - BLOCK && k.t + BLOCK <= bb + BLOCK).map((k) => k.s);
      const edges = [ba * fs - N, ...inside, bb * fs];
      for (let k = 1; k < edges.length; k++) {
        const gap = edges[k] - edges[k - 1];
        const missing = Math.floor((gap + 3) / N) - 1;
        if (missing > 0) blockErrors.push({ t: +((edges[k - 1] + N) / fs).toFixed(4), missingBlocks: missing, event: iv.event });
      }
      // A block that still decodes but with a much weaker FSK decision than its neighbours carried a
      // few ms of other data (e.g. a 10 ms replay offset by a multiple of 40 ms). Relative to the
      // neighbours, because the baseline margin depends on the codec (~15 dB for route D's AAC,
      // 50-100 dB for PCM); such short replays are only detectable where the baseline is high.
      // Skip blocks where the source envelope itself changes (loud-section ramps, file fades): the gain
      // ramp spreads each tone into its pair's other bin and lowers the margin by design.
      const steadyEnv = (k) => { const p0 = k.n * BLOCK, e = [0, 0.25, 0.5, 0.75, 1].map((f) => envelope(p0 + f * BLOCK, spec)); return Math.max(...e) / Math.min(...e) < 1.02; };
      const inner = dec.blocks.filter((k) => k.t >= ba && k.t + BLOCK <= bb && steadyEnv(k));
      for (let k = 0; k < inner.length; k++) {
        const nb = inner.slice(Math.max(0, k - 8), k).concat(inner.slice(k + 1, k + 9)).map((x) => x.margin);
        if (nb.length < 6) continue;
        const ref = median(nb);
        if (inner[k].margin < P.weakBlockMaxDb && ref - inner[k].margin >= P.weakBlockDropDb) blockErrors.push({ t: +inner[k].t.toFixed(4), missingBlocks: 1, weak: true, marginDb: inner[k].margin, neighbourDb: +ref.toFixed(1), event: iv.event });
      }
    }
  }

  const dropoutsSteady = peqSide(dropouts, 'dropoutsInSwitch', (d) => d.t + d.ms / 1000);
  const jumpsSteady = peqSide(jumps, 'jumpsInSwitch', (j) => j.t);
  const stepsSteady = peqSide(steps, 'stepsInSwitchSteady', (x) => x.t);   // steps inside a switch window are reported on the PEQ event
  // excused only when it actually overlaps an attributed silence (a corrupted block elsewhere in the
  // window, e.g. a short replay, is not explained by a later or earlier silence)
  const nearSilence = (x, w) => { const e = events.find((q) => q.i === w.event); return !!(e && e.dropoutsInSwitch && e.dropoutsInSwitch.some((d) => x.t < d.t + d.ms / 1000 && x.end > d.t)); };
  const garbledSteady = peqSide(garbled.map((g) => ({ ...g, end: g.t + g.ms / 1000 })), 'garbledInSwitch', (g) => g.end, nearSilence).map(({ end, ...g }) => g);
  // judged block by block: a run of missing blocks is split so each block is excused (or not) on its own
  const blockUnits = blockErrors.flatMap((b) => Array.from({ length: b.missingBlocks || 1 }, (_, k) => ({ ...b, t: +(b.t + k * BLOCK).toFixed(4), missingBlocks: 1 })));
  const blockErrorsSteady = peqSide(blockUnits.map((b) => ({ ...b, end: b.t + BLOCK })), 'blockErrorsInSwitch', (b) => b.end, nearSilence).map(({ end, ...b }) => b);
  // the switch's own gates count what was attributed to it
  // (a step moved here from steady playback that the switch's own measurement missed is added to its
  // steps, so peq.step_repeat_ms / peq.step_skip_ms score it)
  for (const e of events) if (e.kind === 'peq' && e.effective) {
    const att = (e.dropoutsInSwitch || []).reduce((a, d) => a + d.ms, 0);
    if (att > (e.silenceMs || 0)) e.silenceMs = +att.toFixed(1);
    if ((e.jumpsInSwitch || []).length > (e.positionJumps || 0)) e.positionJumps = e.jumpsInSwitch.length;
    const missed = (e.stepsInSwitchSteady || []).filter((x) => !(e.steps || []).some((y) => Math.abs(y.t - x.t) < 0.01));
    if (missed.length) {
      e.steps = [...(e.steps || []), ...missed.map(({ event, ...x }) => ({ ...x, fromSteady: true }))].sort((x, y) => x.t - y.t);
      e.stepRepeatMs = +e.steps.reduce((x, st) => x + st.repeatMs, 0).toFixed(1);
      e.stepSkipMs = +e.steps.reduce((x, st) => x + st.skipMs, 0).toFixed(1);
    }
  }

  // Playback rate (drift) and the page's claimed position vs what was heard (subtitle sync).
  const longSegs = dec.segments.filter((s) => s.ownSlope && s.recEnd - s.recStart >= 5);
  const syncOffsets = [];
  for (const p of log.polls || []) {
    const t = hostToRec(p.hostNs), j = lab.idx(t);
    if (lab.lab[j] < 0) continue;
    if (!playIntervals.some((iv) => t > iv.from + 0.5 && t < iv.to - 0.05)) continue;
    const audible = posOf(lab.lab[j], t);
    syncOffsets.push({ t: +t.toFixed(3), audible: +audible.toFixed(4), claimed: p.currentTime, offsetMs: +((audible - p.currentTime) * 1000).toFixed(1), uncMs: p.uncMs ?? null });
  }

  const cmdUnc = cmds.map((c) => c.uncMs).filter((x) => x != null);
  const alignment = {
    loopOffsetMs: loop.offsetMs === null ? null : +loop.offsetMs.toFixed(3),
    loopSpreadMs: loop.spreadMs === null ? null : +loop.spreadMs.toFixed(3),
    markersFound: loop.found, markersExpected: loop.expected,
    clockResidualUs: clock.residualUs === null ? null : +clock.residualUs.toFixed(1),
    clockPpm: clock.ppmVsNominal === undefined ? null : +clock.ppmVsNominal.toFixed(2),
    commandUncMedianMs: cmdUnc.length ? +median(cmdUnc).toFixed(2) : null,
    commandUncMaxMs: cmdUnc.length ? +Math.max(...cmdUnc).toFixed(2) : null,
    labelResolutionMs: P.labelHopMs, peqResolutionMs: +(fr.H / fs * 1000).toFixed(1)
  };
  // Worst-case error of a command->sound interval: command placement + loop-offset spread + label hop.
  alignment.errorMs = alignment.commandUncMaxMs === null || (alignment.loopSpreadMs === null && !log.loopUncalibrated) ? null
    : +(alignment.commandUncMaxMs + (alignment.loopSpreadMs || 0) + P.labelHopMs).toFixed(2);

  // Foreign sound: the tone is identical in both channels through every player, so a left/right
  // difference means something else (a notification, another app) reached the recorded output.
  const foreignSound = [];
  if (C.length >= 2) {
    const w = Math.round(0.02 * fs);
    for (let i = 0; i + w <= C[0].length; i += w) {
      let d = 0, e = 0;
      for (let k = i; k < i + w; k++) { const a0 = C[0][k], b0 = C[1][k]; d += (a0 - b0) ** 2; e += a0 * a0 + b0 * b0; }
      const dDb = 10 * Math.log10(d / w + 1e-20), eDb = 10 * Math.log10(e / (2 * w) + 1e-20);
      if (dDb > P.foreignMinDbfs + (spec.levelDb || 0) && dDb > eDb - P.foreignBelowSignalDb) {
        const t = i / fs, l = foreignSound[foreignSound.length - 1];
        if (l && t - l.end < 0.1) { l.end = t + w / fs; l.peakDb = Math.max(l.peakDb, dDb); } else foreignSound.push({ t, end: t + w / fs, peakDb: dDb });
      }
    }
  }
  const invalid = [];
  if (foreignSound.length) invalid.push('foreign sound in the recording (left/right differ) at ' + foreignSound.slice(0, 5).map((f) => f.t.toFixed(2) + ' s (' + Math.round((f.end - f.t) * 1000) + ' ms)').join(', '));
  if (!loop.expected && log.loopUncalibrated) alignment.loopCalibrated = false;   // e.g. iPhone capture: no output/input loop to mark
  else if (!loop.expected || loop.found < Math.min(2, loop.expected)) invalid.push('calibration markers not found (' + loop.found + '/' + loop.expected + ')');
  if (!dec.blocks.length && cmds.some((c) => c.type === 'play')) invalid.push('no timecode blocks decoded: the recording does not contain the test tone');
  // the recorder's continuous-minus-absolute clock offset (time asleep since boot) can only be >= 0 and
  // no larger than the continuous clock itself; anything else means its host times cannot be trusted
  if (meta && meta.continuousOffsetNs !== undefined) {
    const off = Number(meta.continuousOffsetNs), start = Number(meta.startNs);
    if (!Number.isFinite(off) || off < 0 || (Number.isFinite(start) && start > 0 && off > start)) invalid.push('recorder clock offset implausible (' + meta.continuousOffsetNs + ' ns): host times not trustworthy');
  }
  const sep = Object.keys(profiles).length ? profileSeparation(profiles) : null;
  if (sep && sep.minRmsDb !== null && sep.minRmsDb < 2) invalid.push('PEQ profiles ' + sep.pair.join('/') + ' are too similar at the pilot tones (' + sep.minRmsDb + ' dB)');

  return {
    blockMargins: dec.blocks.map((b) => b.margin),
    analyzer: ANALYZER_VERSION, params: P, sampleRate: fs, seconds: +(mono.length / fs).toFixed(3),
    valid: invalid.length === 0, invalidReasons: invalid,
    alignment, loop, clock: { residualUs: clock.residualUs, stamps: clock.n },
    decode: {
      blocks: dec.blocks.length, trajectories: dec.trajs.length, globalDriftPpm: +(dec.globalSlope * 1e6).toFixed(1),
      segments: dec.segments.map((s) => ({ traj: s.traj, recStart: +s.recStart.toFixed(4), recEnd: +s.recEnd.toFixed(4), posStart: +(s.recStart + dec.offAt(s, s.recStart)).toFixed(4), posEnd: +(s.recEnd + dec.offAt(s, s.recEnd)).toFixed(4), blocks: s.blocks, driftPpm: s.ownSlope ? +(s.slope * 1e6).toFixed(1) : undefined }))
    },
    peq: peq ? { mode: peq.mode, calibrationDb: peq.calibrationDb, appliedShiftDb: peq.appliedShiftDb, separation: sep, ...(log.__debugPeq ? { frames: peq.frames, expect: peq.expect } : {}) } : null,
    events,
    dropouts: dropoutsSteady, jumps: jumpsSteady, steps: stepsSteady, garbled: garbledSteady, blockErrors: blockErrorsSteady, pops, clipping, foreignSound: foreignSound.map((f) => ({ t: +f.t.toFixed(3), ms: Math.round((f.end - f.t) * 1000), peakDb: +f.peakDb.toFixed(1) })),
    pathLatency,
    drift: { segmentsPpm: longSegs.map((s) => +(s.slope * 1e6).toFixed(1)), maxAbsPpm: longSegs.length ? +Math.max(...longSegs.map((s) => Math.abs(s.slope * 1e6))).toFixed(1) : null },
    syncOffsets: { n: syncOffsets.length, medianMs: syncOffsets.length ? median(syncOffsets.map((s) => s.offsetMs)) : null, maxAbsMs: syncOffsets.length ? Math.max(...syncOffsets.map((s) => Math.abs(s.offsetMs))) : null, p95AbsMs: syncOffsets.length ? quantile(syncOffsets.map((s) => Math.abs(s.offsetMs)), 0.95) : null, samples: syncOffsets.slice(0, 50) }
  };
}

/**
 * Faults the analyzer moved from steady playback into PEQ switch windows (dropoutsInSwitch, jumpsInSwitch,
 * blockErrorsInSwitch, garbledInSwitch, stepsInSwitchSteady, clicks at a PEQ boundary) are excused only
 * because the PEQ gates count them. Where those gates will not score a switch (`judged(event)` false: e.g.
 * page hidden, so the PEQ checks are n/a; or a soak run without a PEQ verdict), they go back to the steady
 * lists, as before the switch was attributed. Clicks at a PEQ boundary follow `popsJudged` (default: the
 * same as `judged`): only pops.peq scores them, which the review-3 PEQ verdicts do not have.
 * Returns a new analysis object; the input is not changed.
 */
export function foldPeqFaults(a, judged = () => false, { popsJudged = judged } = {}) {
  const back = a.events.filter((e) => e.kind === 'peq' && !judged(e));
  const popsBack = new Set(a.events.filter((e) => e.kind === 'peq' && !popsJudged(e)).map((e) => e.i));
  if (!back.length && !popsBack.size) return a;
  const take = (field) => back.flatMap((e) => (e[field] || []).map(({ end, ...x }) => ({ ...x, peqEvent: e.i })));
  const byT = (x, y) => x.t - y.t;
  const ids = new Set(back.map((e) => e.i));
  const pops = a.pops ? { ...a.pops } : a.pops;
  if (pops && pops.events) {
    const moved = pops.events.filter((pe) => pe.at === 'peq' && popsBack.has(pe.event));
    if (moved.length) {
      pops.events = pops.events.map((pe) => (moved.includes(pe) ? { ...pe, at: 'steady', peqEvent: pe.event } : pe));
      pops.steady = (pops.steady || 0) + moved.length;
      pops.boundary = { ...pops.boundary, peq: pops.boundary.peq - moved.length };
    }
  }
  return {
    ...a, pops,
    events: a.events.map((e) => (ids.has(e.i) && ['dropoutsInSwitch', 'jumpsInSwitch', 'blockErrorsInSwitch', 'garbledInSwitch', 'stepsInSwitchSteady'].some((f) => (e[f] || []).length) ? { ...e, peqFaultsBackInSteady: true } : e)),
    dropouts: [...a.dropouts, ...take('dropoutsInSwitch')].sort(byT),
    jumps: [...a.jumps, ...take('jumpsInSwitch')].sort(byT),
    blockErrors: [...(a.blockErrors || []), ...take('blockErrorsInSwitch')].sort(byT),
    garbled: [...a.garbled, ...take('garbledInSwitch')].sort(byT),
    steps: [...(a.steps || []), ...take('stepsInSwitchSteady')].sort(byT)
  };
}
