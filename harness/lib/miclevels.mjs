// A microphone recording of the phone's speaker reduced to what the paused-seek experiment needs: per 0.25 s
// the level of the test tone's four pilot tones (125, 700, 3450, 6250 Hz; Goertzel over the frame) and the
// broadband level. "Sound after the play" = the pilots stand out of the room noise. The raw recording holds
// room audio, so the caller deletes it once this is written (privacy); nothing here keeps any samples.
import fs from 'node:fs';

const PILOTS = [125, 700, 3450, 6250];

function header(fd) {
  const h = Buffer.alloc(4096); fs.readSync(fd, h, 0, 4096, 0);
  let off = 12, fmt = null;
  while (off < 4088) {
    const id = h.toString('ascii', off, off + 4), sz = h.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { tag: h.readUInt16LE(off + 8), ch: h.readUInt16LE(off + 10), sr: h.readUInt32LE(off + 12), bits: h.readUInt16LE(off + 22) };
    if (id === 'data') return { ...fmt, data: off + 8 };
    off += 8 + sz + (sz & 1);
  }
  throw new Error('no data chunk');
}

const goertzel = (x, f, sr) => { const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w); let s1 = 0, s2 = 0; for (let i = 0; i < x.length; i++) { const s0 = x[i] + c * s1 - s2; s2 = s1; s1 = s0; } const p = s1 * s1 + s2 * s2 - c * s1 * s2; return 10 * Math.log10(p / (x.length * x.length) * 4 + 1e-20); };

/** wavPath: float32 or int16 WAV; meta: recorder.json (stamps kept as they are, for the host-time axis). */
export function micLevels(wavPath, meta = null, frameSec = 0.25) {
  const fd = fs.openSync(wavPath, 'r');
  try {
    const f = header(fd), bps = f.bits / 8, n = Math.round(frameSec * f.sr), buf = Buffer.alloc(n * bps * f.ch), x = new Float64Array(n);
    const total = Math.floor((fs.fstatSync(fd).size - f.data) / (bps * f.ch));
    const frames = [];
    for (let a = 0; a + n <= total; a += n) {
      fs.readSync(fd, buf, 0, buf.length, f.data + a * bps * f.ch);
      let ss = 0;
      for (let i = 0; i < n; i++) { const o = i * bps * f.ch; const v = f.bits === 32 ? buf.readFloatLE(o) : buf.readInt16LE(o) / 32768; x[i] = v; ss += v * v; }
      frames.push({ t: +(a / f.sr).toFixed(2), rmsDb: +(10 * Math.log10(ss / n + 1e-20)).toFixed(1), pilotsDb: PILOTS.map((p) => +goertzel(x, p, f.sr).toFixed(1)) });
    }
    return { frameSec, pilotsHz: PILOTS, sampleRate: f.sr, channels: f.ch, stamps: meta && meta.stamps ? meta.stamps : null, frames };
  } finally { fs.closeSync(fd); }
}
