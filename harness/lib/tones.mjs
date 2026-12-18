// Generate the test-tone files once (cached by spec hash) in several source formats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { render, DEFAULTS, describe } from './signal.mjs';
import { writeWav } from './wav.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE = path.join(HERE, '..', '.cache', 'tones');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

export const FORMATS = {
  'wav48': { file: 'rtt-48k.wav', mime: 'audio/wav' },
  'wav44': { file: 'rtt-44k.wav', mime: 'audio/wav' },
  'mp3': { file: 'rtt-44k-320k.mp3', mime: 'audio/mpeg' },
  'm4a': { file: 'rtt-48k-aac256.m4a', mime: 'audio/mp4' },
  'flac': { file: 'rtt-44k.flac', mime: 'audio/flac' }
};

export function ensureTones(spec = DEFAULTS, log = () => {}) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(describe(spec))).digest('hex').slice(0, 12);
  const dir = path.join(CACHE, hash);
  const done = path.join(dir, 'manifest.json');
  if (fs.existsSync(done)) return { dir, manifest: JSON.parse(fs.readFileSync(done, 'utf8')) };
  fs.mkdirSync(dir, { recursive: true });
  for (const fsr of [48000, 44100]) {
    log('rendering test tone at ' + fsr + ' Hz');
    const x = Float32Array.from(render(0, Math.round(spec.duration * fsr), fsr, spec));
    writeWav(path.join(dir, fsr === 48000 ? FORMATS.wav48.file : FORMATS.wav44.file), fsr, [x, x], 'pcm16');
  }
  const w44 = path.join(dir, FORMATS.wav44.file), w48 = path.join(dir, FORMATS.wav48.file);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', w44, '-c:a', 'libmp3lame', '-b:a', '320k', path.join(dir, FORMATS.mp3.file)]);
  execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '256000', w48, path.join(dir, FORMATS.m4a.file)]);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', w44, '-c:a', 'flac', path.join(dir, FORMATS.flac.file)]);
  const files = Object.fromEntries(Object.entries(FORMATS).map(([k, v]) => {
    const p = path.join(dir, v.file);
    return [k, { file: v.file, bytes: fs.statSync(p).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') }];
  }));
  const manifest = { signal: describe(spec), hash, files };
  fs.writeFileSync(done, JSON.stringify(manifest, null, 2));
  return { dir, manifest };
}


/**
 * Soak playlist: `tracks` WAV files (48 kHz, 16-bit stereo) cut from ONE continuous timecode
 * timeline, track k covering source seconds [k * trackSeconds, (k + 1) * trackSeconds). A seamless
 * track switch then reads as uninterrupted playback, so any gap, overlap or jump at a switch is a
 * defect the analyzer sees directly. The spec duration is the whole timeline.
 */
export function ensureSoakTracks({ tracks = 6, trackSeconds = 330, levelDb = 0, totalSeconds = null } = {}, log = () => {}) {
  // totalSeconds: the whole timeline when more material follows these tracks (no end fade inside it)
  const spec = { ...DEFAULTS, levelDb, duration: totalSeconds || tracks * trackSeconds };
  const hash = crypto.createHash('sha256').update(JSON.stringify({ soak: 1, tracks, trackSeconds, signal: describe(spec) })).digest('hex').slice(0, 12);
  const dir = path.join(CACHE, 'soak-' + hash);
  const files = Array.from({ length: tracks }, (_, k) => path.join(dir, `track${k + 1}.wav`));
  if (!files.every((f) => fs.existsSync(f))) {
    fs.mkdirSync(dir, { recursive: true });
    for (let k = 0; k < tracks; k++) {
      log(`rendering soak track ${k + 1}/${tracks}`);
      const x = Float32Array.from(render(k * trackSeconds, Math.round(trackSeconds * 48000), 48000, spec));
      writeWav(files[k], 48000, [x, x], 'pcm16');
    }
  }
  return { dir, files, spec, trackSeconds, tracks };
}


/**
 * A long AAC track on the soak timeline (starts at source second t0), rendered in chunks and streamed to
 * ffmpeg; cached. Used after the soak tracks so the timeline stays continuous into a long file.
 */
export async function ensureLongTrack({ t0 = 660, seconds = 10800, totalSeconds = null, levelDb = 0 } = {}, log = () => {}) {
  const spec = { ...DEFAULTS, levelDb, duration: totalSeconds || t0 + seconds };
  // The AAC encoder needs a run-up: a file that starts at full level is poor for its first ~50 ms (one
  // timecode block undecodable at a switch into it, Mac mini 2026-11-17). So the encoder gets 24 AAC
  // frames (0.512 s) of lead-in from the same timeline, cut off afterwards by a stream copy; what is left
  // of the transient (about 20 ms, the first frame lacks its overlap) is measured here and stored as
  // headTransientMs, so a switch into this file can tell the test file's start from the player's work.
  const LEAD = 24 * 1024;
  const hash = crypto.createHash('sha256').update(JSON.stringify({ long: 2, lead: LEAD, t0, seconds, signal: describe(spec) })).digest('hex').slice(0, 12);
  const dir = path.join(CACHE, 'long-' + hash), file = path.join(dir, 'long.m4a'), side = path.join(dir, 'long.json');
  if (fs.existsSync(file) && fs.existsSync(side)) return { file, spec, t0, seconds, ...JSON.parse(fs.readFileSync(side, 'utf8')) };
  fs.mkdirSync(dir, { recursive: true });
  const { spawn } = await import('node:child_process');
  const full = file + '.lead.m4a', tmp = file + '.part.m4a';
  const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-c:a', 'aac', '-aac_pns', '0', '-b:a', '128k', full], { stdio: ['pipe', 'ignore', 'inherit'] });
  const done = new Promise((r, j) => p.on('exit', (c) => (c === 0 ? r() : j(new Error('ffmpeg ' + c)))));
  const n = Math.round(seconds * 48000) + LEAD, CH = 48000 * 30, start = t0 - LEAD / 48000;
  for (let at = 0; at < n; at += CH) {
    const m = Math.min(CH, n - at), x = render(start + at / 48000, m, 48000, spec), buf = Buffer.alloc(m * 8);
    for (let i = 0; i < m; i++) { buf.writeFloatLE(x[i], i * 8); buf.writeFloatLE(x[i], i * 8 + 4); }
    if (!p.stdin.write(buf)) await new Promise((r) => p.stdin.once('drain', r));
    if (at % (48000 * 1800) < CH) log('long track: rendered', Math.round(at / 48000), 's');
  }
  p.stdin.end(); await done;
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(LEAD / 48000), '-i', full, '-c', 'copy', tmp]);
  fs.unlinkSync(full);
  // the file's own start: SNR against the reference per 10 ms; the transient lasts until it stays >= 25 dB
  const head = execFileSync(FFMPEG, ['-v', 'error', '-i', tmp, '-t', '0.2', '-f', 'f32le', '-ac', '2', '-ar', '48000', '-']);
  const hn = head.length / 8, ref = render(t0, hn, 48000, spec), snr = [];
  for (let w = 0; (w + 1) * 480 <= hn; w++) { let e = 0, sg = 0; for (let i = w * 480; i < (w + 1) * 480; i++) { const d = head.readFloatLE(i * 8) - ref[i]; e += d * d; sg += ref[i] * ref[i]; } snr.push(+(10 * Math.log10(sg / (e + 1e-20))).toFixed(1)); }
  let last = -1; snr.forEach((v, w) => { if (v < 25) last = w; });
  const meta = { headTransientMs: (last + 1) * 10, headSnrDb: snr, leadSamples: LEAD };
  fs.writeFileSync(side, JSON.stringify(meta));
  fs.renameSync(tmp, file);
  log('long track: start transient ' + meta.headTransientMs + ' ms (SNR per 10 ms: ' + snr.slice(0, 6).join(' ') + ' dB)');
  return { file, spec, t0, seconds, ...meta };
}
