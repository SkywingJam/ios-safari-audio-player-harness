// Synthetic "recordings" with known ground truth for the analyzer self-test.
// A recording is described by pieces of program audio (what a player would output), injected
// defects, an optional codec/resampling chain, recorder markers and a command log whose host
// times map back to known recording times.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { render, DEFAULTS } from './signal.mjs';
import { Cascade, parsePeq, rng } from './dsp.mjs';
import { readWav, writeWav } from './wav.mjs';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';

/**
 * piece: {at (rec s), pos (source s), dur (s), profile (text|null), gain=1, fadeIn ms, fadeOut ms, rate=1}
 * Pieces are summed, so overlapping pieces with fades model cross-fades.
 */
export function renderProgram(pieces, seconds, fs, spec = DEFAULTS) {
  const out = new Float64Array(Math.ceil(seconds * fs));
  for (const p of pieces) {
    const n = Math.round(p.dur * fs), warm = Math.round(0.2 * fs), rate = p.rate || 1;
    if (n <= 0 || p.at >= seconds) continue;
    let x;
    if (rate === 1) x = render(p.pos - warm / fs, n + warm, fs, spec);
    else {
      // playback at a slightly wrong rate: render at fs/rate and treat as fs
      x = render(p.pos - warm * rate / fs, n + warm, fs / rate, spec);
    }
    const prof = p.profile == null ? null : (typeof p.profile === 'string' ? parsePeq(p.profile) : p.profile);
    new Cascade(prof, fs).run(x, x);
    const g = p.gain ?? 1, fi = Math.round((p.fadeIn || 0) * fs / 1000), fo = Math.round((p.fadeOut || 0) * fs / 1000);
    const i0 = Math.round(p.at * fs);
    for (let k = 0; k < n; k++) {
      let w = g;
      if (k < fi) w *= k / fi;
      if (n - k <= fo) w *= (n - k - 1) / fo;
      const idx = i0 + k;
      if (idx >= 0 && idx < out.length) out[idx] += x[warm + k] * w;
    }
  }
  return out;
}

function tmp(name) { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rph-')), name); }

export function resample(x, fsIn, fsOut) {
  const a = tmp('in.wav'), b = path.join(path.dirname(a), 'out.wav');
  writeWav(a, fsIn, [Float32Array.from(x)], 'float32');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', a, '-af', `aresample=${fsOut}:filter_size=64:phase_shift=10:cutoff=0.97`, '-c:a', 'pcm_f32le', b]);
  const r = readWav(b);
  fs.rmSync(path.dirname(a), { recursive: true, force: true });
  return Float64Array.from(r.channels[0]);
}

/** AAC-LC round trip. tool: 'afconvert' (Apple AudioToolbox, like Safari's AudioEncoder) or 'ffmpeg'. */
export function aacRoundTrip(x, rate, tool = 'afconvert', bitrate = 256000) {
  const a = tmp('in.wav'), d = path.dirname(a), m = path.join(d, 'enc.m4a'), b = path.join(d, 'dec.wav');
  writeWav(a, rate, [Float32Array.from(x), Float32Array.from(x)], 'float32');
  if (tool === 'afconvert') {
    execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', String(bitrate), a, m]);
    execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEF32', m, b]);
  } else {
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', a, '-c:a', 'aac', '-b:a', String(bitrate), m]);
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', m, '-c:a', 'pcm_f32le', b]);
  }
  const r = readWav(b);
  fs.rmSync(d, { recursive: true, force: true });
  const y = new Float64Array(x.length);
  for (let i = 0; i < Math.min(x.length, r.frames); i++) y[i] = (r.channels[0][i] + r.channels[1][i]) / 2;
  return y;
}

/**
 * Build a synthetic recording.
 * @returns {rec:{sampleRate, channels}, meta, log, truth}
 */
export function synth({ seconds, pieces, commands, polls = [], profiles = {}, initialPeq = null, fs = 48000, sourceFs = 48000,
  codec = null, gain = 1, defects = [], loopMs = 1.7, hostJitterMs = 2, seed = 1, markers = true, spec = DEFAULTS, peqMode, loopUncalibrated = false }) {
  let x = renderProgram(pieces, seconds, sourceFs, spec);
  if (sourceFs !== fs) x = resample(x, sourceFs, fs).subarray(0, Math.ceil(seconds * fs));
  if (codec) x = aacRoundTrip(x, fs, codec);
  for (let i = 0; i < x.length; i++) x[i] *= gain;
  const r = rng(seed);
  for (const d of defects) {
    const i0 = Math.round(d.at * fs);
    if (d.type === 'zero') { const n = Math.round(d.ms * fs / 1000), f = Math.round((d.fadeMs || 0) * fs / 1000); for (let k = -f; k < n + f; k++) { const i = i0 + k; if (i < 0 || i >= x.length) continue; let w = 0; if (k < 0) w = -k / f; else if (k >= n) w = (k - n + 1) / f; x[i] *= w; } }
    if (d.type === 'impulse') x[i0] += d.amp;
    if (d.type === 'noise') { const n = Math.round(d.ms * fs / 1000); for (let k = 0; k < n; k++) x[i0 + k] = (r() * 2 - 1) * d.amp; }
  }
  // Recorder clock: host ns = H0 + frame * 1e9/fs. Loop: presented at H appears at frame (H + loop - H0)/k.
  const H0 = 5e15, k = 1e9 / fs;
  const meta = { sampleRate: fs, channels: 2, frames: x.length, startNs: H0, stamps: [], markers: [], markerLength: Math.round(fs * 0.02), markerSeed: 0x5EED1234, markerPeak: 0.03 };
  for (let f = 0; f < x.length; f += 4800) meta.stamps.push({ frame: f, sampleTime: f + 1000, hostNs: H0 + f * k });
  if (markers) {
    const mw = markerWaveLocal(meta.markerLength, meta.markerSeed, meta.markerPeak);
    for (const t of [0.2, 0.45, 0.7, seconds - 0.9, seconds - 0.65, seconds - 0.4]) {
      const frame = Math.round(t * fs);
      const present = H0 + frame * k - loopMs * 1e6;
      meta.markers.push({ outSampleTime: frame + 1000, presentHostNs: present });
      for (let j = 0; j < mw.length; j++) x[frame + j] += mw[j];
    }
  }
  const toHost = (t, unc) => H0 + t * 1e9 - loopMs * 1e6 + (r() * 2 - 1) * unc * 1e6;
  const log = {
    // args.applyAt (recording s): a deferred PEQ change applied by the page at that time (-> args.applyHostNs)
    commands: commands.map((c) => { const { applyAt, ...args } = c.args || {}; return { type: c.type, args: applyAt != null ? { ...args, applyHostNs: toHost(applyAt, 1) } : args, hostNs: toHost(c.t, c.unc ?? hostJitterMs), uncMs: c.unc ?? hostJitterMs }; }),
    polls: polls.map((p) => ({ hostNs: toHost(p.t, 1), currentTime: p.currentTime, uncMs: 1 })),
    profiles, initialPeq, startAt: 0, spec, peqMode, loopUncalibrated
  };
  const ch = Float32Array.from(x);
  return { rec: { sampleRate: fs, channels: [ch, Float32Array.from(ch)] }, meta, log };
}

function markerWaveLocal(len, seed0, peak) {
  const w = new Float64Array(len);
  let seed = seed0 >>> 0;
  for (let i = 0; i < len; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const u = (seed >>> 8) / (1 << 24) * 2 - 1;
    w[i] = peak * u * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (len - 1)));
  }
  return w;
}
