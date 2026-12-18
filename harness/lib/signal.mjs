// Timecode test tone (RTT v1).
//
// The tone is defined in continuous time, so it can be rendered exactly at any sample rate and the
// analyzer can render the same reference at the recording rate. Every component sits on a 25 Hz
// grid, so each one has a whole number of cycles in every 40 ms block and returns to its start phase
// at every block boundary. That gives three things:
//
//  * sync: 81 steady tones (3600–5600 Hz, Schroeder phases). Their phases in any 40 ms window give
//    the window's offset inside the block grid to a fraction of a sample (fine position, mod 40 ms).
//  * data: 24 FSK pairs (1000–3350 Hz). In each 40 ms block, pair i plays f0 or f1 (50 Hz apart) for
//    bit i of [block index (18 bits) | CRC-6]. Both tones of a pair share a phase, and every tone is
//    at that phase at a block boundary, so switching never steps the waveform. Comparing the two
//    tones of a pair is insensitive to PEQ gain, which is almost equal 50 Hz apart.
//  * pilots: 4 steady tones (125, 700, 3450, 6250 Hz). Their levels identify the active PEQ profile.
//
// Nothing is above 6.3 kHz, so energy above ~12 kHz in a recording means a click or discontinuity.
// Position = block index * 40 ms + offset inside the block; good for ~2.9 hours.
import { biquad } from './dsp.mjs';

export const VERSION = 'rtt-1';
export const BLOCK = 0.04;
export const GRID = 25;
export const SYNC_BINS = Array.from({ length: 81 }, (_, i) => 144 + i);            // 3600..5600 Hz
export const DATA_PAIRS = Array.from({ length: 24 }, (_, i) => [40 + 4 * i, 42 + 4 * i]); // 1000..3350 Hz
export const PILOT_BINS = [5, 28, 138, 250];                                          // 125, 700, 3450, 6250 Hz
export const INDEX_BITS = 18;
export const AMP = { sync: 0.006, data: 0.008, pilot: 0.02 };
export const SYNC_PHASE = SYNC_BINS.map((_, i) => Math.PI * i * i / SYNC_BINS.length);
export const DATA_PHASE = DATA_PAIRS.map((_, i) => Math.PI * i * i / DATA_PAIRS.length + 0.3);
export const PILOT_PHASE = [0.4, 1.3, 2.2, 3.1];

// levelDb scales the whole tone (e.g. -20 for a first check on a real device); the analyzer shifts its
// absolute thresholds by the same amount.
export const DEFAULTS = { duration: 150, fadeIn: 0.02, fadeOut: 0.02, loud: { start: 120, end: 124, gainDb: 12, ramp: 0.05 }, levelDb: 0 };
export const withLevel = (levelDb, spec = DEFAULTS) => ({ ...spec, levelDb });

export function crc6(v) {
  // CRC-6 (polynomial x^6 + x + 1) over the 18 index bits, MSB first.
  let crc = 0;
  for (let i = INDEX_BITS - 1; i >= 0; i--) {
    const bit = ((v >> i) & 1) ^ ((crc >> 5) & 1);
    crc = (crc << 1) & 0x3F;
    if (bit) crc ^= 0x03;
  }
  return crc;
}
export const blockWord = (n) => (n & ((1 << INDEX_BITS) - 1)) | (crc6(n) << INDEX_BITS);
export const checkWord = (w) => crc6(w & ((1 << INDEX_BITS) - 1)) === (w >>> INDEX_BITS);

/** Source envelope (fade at both ends, loud region). */
export function envelope(t, spec = DEFAULTS) {
  if (t < 0 || t >= spec.duration) return 0;
  let g = spec.levelDb ? Math.pow(10, spec.levelDb / 20) : 1;
  if (t < spec.fadeIn) g *= 0.5 - 0.5 * Math.cos(Math.PI * t / spec.fadeIn);
  const tail = spec.duration - t;
  if (tail < spec.fadeOut) g *= 0.5 - 0.5 * Math.cos(Math.PI * tail / spec.fadeOut);
  const L = spec.loud;
  if (L) {
    const k = Math.pow(10, L.gainDb / 20) - 1;
    let w = 0;
    if (t >= L.start && t < L.end) {
      w = 1;
      if (t - L.start < L.ramp) w = 0.5 - 0.5 * Math.cos(Math.PI * (t - L.start) / L.ramp);
      if (L.end - t < L.ramp) w = Math.min(w, 0.5 - 0.5 * Math.cos(Math.PI * (L.end - t) / L.ramp));
    }
    g *= 1 + k * w;
  }
  return g;
}

/**
 * Render n samples of the mono tone at rate fs starting at source time t0 (seconds; may be negative
 * or past the end: those samples are 0). Exact per block: oscillators restart at every boundary.
 */
export function render(t0, n, fs, spec = DEFAULTS, parts = { sync: true, data: true, pilot: true, envelope: true }) {
  const out = new Float64Array(n);
  let i = 0;
  while (i < n) {
    const t = t0 + i / fs;
    const blk = Math.floor(t / BLOCK + 1e-9);
    const tBlk = blk * BLOCK;
    // samples until the next block boundary
    const tNext = (blk + 1) * BLOCK;
    let m = Math.ceil((tNext - t0) * fs - 1e-9) - i;
    if (m <= 0) m = 1;
    m = Math.min(m, n - i);
    if (blk >= 0 && tBlk < spec.duration) {
      const tones = [];
      if (parts.sync) SYNC_BINS.forEach((k, j) => tones.push([k * GRID, AMP.sync, SYNC_PHASE[j]]));
      if (parts.data) {
        const w = blockWord(blk);
        DATA_PAIRS.forEach(([k0, k1], j) => tones.push([((w >> j) & 1 ? k1 : k0) * GRID, AMP.data, DATA_PHASE[j]]));
      }
      if (parts.pilot) PILOT_BINS.forEach((k, j) => tones.push([k * GRID, AMP.pilot, PILOT_PHASE[j]]));
      const dt = t - tBlk;  // offset of sample i inside the block (phases are block-periodic)
      for (const [f, a, ph] of tones) {
        const w = 2 * Math.PI * f / fs;
        // recursive sine: s[k] = 2cos(w) s[k-1] - s[k-2]
        const c2 = 2 * Math.cos(w);
        let s1 = a * Math.sin(2 * Math.PI * f * dt + ph - w), s0 = a * Math.sin(2 * Math.PI * f * dt + ph);
        for (let k = 0; k < m; k++) { out[i + k] += s0; const s = c2 * s0 - s1; s1 = s0; s0 = s; }
      }
      if (parts.envelope) for (let k = 0; k < m; k++) out[i + k] *= envelope(t0 + (i + k) / fs, spec);
    }
    i += m;
  }
  return out;
}

/** Expected DFT magnitude (N-point window, rectangular) of a component of amplitude a: a*N/2. */
export const dftAmp = (a, N) => a * N / 2;

/** Reference phases at block start for sync bins (sin -> DFT phase is ph - pi/2). */
export const syncRefPhase = SYNC_PHASE.map((p) => p - Math.PI / 2);

export function describe(spec = DEFAULTS) {
  return {
    version: VERSION, blockSeconds: BLOCK, gridHz: GRID, spec,
    syncHz: [SYNC_BINS[0] * GRID, SYNC_BINS[SYNC_BINS.length - 1] * GRID], syncTones: SYNC_BINS.length,
    dataPairsHz: DATA_PAIRS.map(([a, b]) => [a * GRID, b * GRID]), pilotsHz: PILOT_BINS.map((k) => k * GRID),
    amplitudes: AMP, indexBits: INDEX_BITS, check: 'CRC-6 x^6+x+1', maxSeconds: (1 << INDEX_BITS) * BLOCK,
    emptyAboveHz: 6300
  };
}

export { biquad };
