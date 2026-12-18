// Output check for real devices: before trusting (or continuing) a run on a path that can reach a
// speaker or headphones, confirm from the captured audio that the level is what the test tone at
// --level should give, nothing clips, and there is no broadband noise (the test tone has nothing
// above 6.3 kHz (pilot at 6.25 kHz), so energy above 9 kHz while sound is playing means noise or garbage, e.g. undecoded data).
// Also used live during device runs as a guard: the run is stopped if the guard trips.
import { butterHighpass, runSections } from './dsp.mjs';

/** The tone's peak at --level 0 is about -14 dBFS (sync + data + pilots); measured on iPhone: -34 dBFS at -20 dB. */
export const expectedPeakDbfs = (levelDb) => -14 + levelDb;

/**
 * channels: Float32Array[] (or one interleaved Float32Array with nch), fs.
 * Returns peak / audible RMS, the high band (>= 9 kHz) level relative to the audible RMS (median and
 * worst 10 ms frame), the count of 10 ms frames whose high band is within 30 dB of the signal, clipping.
 */
export function measureOutput(channels, fs) {
  const win = Math.round(fs * 0.01), n = Math.floor(channels[0].length / win);
  const hp = butterHighpass(fs, 9000, 8);
  const hf = channels.map((ch) => runSections(hp.sections, ch));
  let peak = 0, clip = 0;
  const frames = [];
  for (let j = 0; j < n; j++) {
    let s = 0, h = 0;
    for (let c = 0; c < channels.length; c++) {
      const x = channels[c], y = hf[c];
      for (let i = j * win; i < (j + 1) * win; i++) { const v = x[i]; s += v * v; h += y[i] * y[i]; const a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.999) clip++; }
    }
    const rms = 10 * Math.log10(s / (win * channels.length) + 1e-20), hfDb = 10 * Math.log10(h / (win * channels.length) + 1e-20);
    let pk = 0; for (const x of channels) for (let i = j * win; i < (j + 1) * win; i++) { const a = Math.abs(x[i]); if (a > pk) pk = a; }
    frames.push({ rms, rel: hfDb - rms, hfDb, pk });
  }
  const aud = frames.filter((f) => f.rms > -60);
  const sorted = aud.map((f) => f.rel).sort((a, b) => a - b);
  const med = sorted.length ? sorted[sorted.length >> 1] : null;
  const p99 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] : null;
  const rmsSorted = aud.map((f) => f.rms).sort((a, b) => a - b);
  // normal-level peak: frames within 6 dB of the median audible RMS (the +12 dB loud section is excluded)
  const medRms = rmsSorted.length ? rmsSorted[rmsSorted.length >> 1] : null;
  // 99th percentile of the per-frame peaks, so isolated boundary clicks (judged by the pop checks) do not count
  const npk = aud.filter((f) => Math.abs(f.rms - medRms) < 6).map((f) => f.pk).sort((a, b) => a - b);
  const normPk = npk.length ? npk[Math.min(npk.length - 1, Math.floor(npk.length * 0.99))] : 0;
  return {
    normalPeakDbfs: +(20 * Math.log10(normPk + 1e-12)).toFixed(1), normalPeakMaxDbfs: npk.length ? +(20 * Math.log10(npk[npk.length - 1] + 1e-12)).toFixed(1) : null,
    seconds: +(channels[0].length / fs).toFixed(2), audibleSeconds: +(aud.length * 0.01).toFixed(2),
    peakDbfs: +(20 * Math.log10(peak + 1e-12)).toFixed(1), audibleRmsDbfs: rmsSorted.length ? +rmsSorted[rmsSorted.length >> 1].toFixed(1) : null,
    highBandRelDb: { median: med === null ? null : +med.toFixed(1), p99: p99 === null ? null : +p99.toFixed(1), max: sorted.length ? +sorted[sorted.length - 1].toFixed(1) : null },
    broadbandFrames: aud.filter((f) => f.rel > -30).length, broadbandLongestMs: longestRun(frames, (f) => f.rms > -60 && f.rel > -30) * 10, clippedSamples: clip
  };
}

function longestRun(a, pred) { let best = 0, cur = 0; for (const x of a) { cur = pred(x) ? cur + 1 : 0; if (cur > best) best = cur; } return best; }

/** Verdict for one measurement against the expected level. */
export function judgeOutput(m, levelDb, { peakTolDb = 4 } = {}) {
  const exp = expectedPeakDbfs(levelDb), problems = [];
  if (!m.audibleSeconds) problems.push('no sound captured');
  if (m.normalPeakDbfs > exp + peakTolDb) problems.push(`normal-section peak ${m.normalPeakDbfs} dBFS is above the expected ${exp} dBFS (+${peakTolDb} dB allowed)`);
  if (m.peakDbfs > exp + 12 + peakTolDb) problems.push(`peak ${m.peakDbfs} dBFS is above the loud section's expected ${exp + 12} dBFS (+${peakTolDb} dB allowed)`);
  if (m.audibleSeconds && m.normalPeakDbfs < exp - 12) problems.push(`peak ${m.normalPeakDbfs} dBFS is far below the expected ${exp} dBFS`);
  if (m.clippedSamples) problems.push(m.clippedSamples + ' clipped samples');
  // isolated 10 ms frames are boundary clicks (counted by the pop checks); noise is sustained
  if (m.broadbandLongestMs >= 50 || (m.audibleSeconds && m.broadbandFrames * 0.01 > 0.02 * m.audibleSeconds) || (m.highBandRelDb.median !== null && m.highBandRelDb.median > -30))
    problems.push(`broadband energy above 9 kHz: median ${m.highBandRelDb.median} dB re signal, ${m.broadbandFrames} frames within 30 dB, longest ${m.broadbandLongestMs} ms`);
  return { ok: problems.length === 0, expectedPeakDbfs: exp, problems };
}

/** Deinterleave raw float32 bytes (the growing iosaudio file after its 44-byte placeholder header). */
export function fromInterleaved(buf, nch) {
  const f = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4 / nch) * nch);
  const n = f.length / nch, out = Array.from({ length: nch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < nch; c++) out[c][i] = f[i * nch + c];
  return out;
}
