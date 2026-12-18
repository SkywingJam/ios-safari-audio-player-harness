// Minimal WAV reader/writer (PCM 16/24/32, float 32/64). Returns planar Float32Array channels.
import fs from 'node:fs';

export function readWav(path) {
  const buf = fs.readFileSync(path);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file: ' + path);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
      if (fmt.format === 0xFFFE && size >= 40) fmt.format = buf.readUInt16LE(off + 8 + 24);   // extensible: SubFormat GUID
    }
    if (id === 'data') { data = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size)); break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV without fmt/data: ' + path);
  const format = fmt.format;
  const bytes = fmt.bits / 8, frames = Math.floor(data.length / (bytes * fmt.channels));
  const ch = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.channels; c++) {
      const p = (i * fmt.channels + c) * bytes;
      let v;
      if (format === 3) v = bytes === 4 ? data.readFloatLE(p) : data.readDoubleLE(p);
      else if (bytes === 2) v = data.readInt16LE(p) / 32768;
      else if (bytes === 3) v = data.readIntLE(p, 3) / 8388608;
      else if (bytes === 4) v = data.readInt32LE(p) / 2147483648;
      else throw new Error('unsupported WAV sample size ' + fmt.bits);
      ch[c][i] = v;
    }
  }
  return { sampleRate: fmt.rate, channels: ch, frames };
}

/** Write planar channels. kind: 'pcm16' or 'float32'. pcm16 uses TPDF dither from a fixed seed. */
export function writeWav(path, sampleRate, channels, kind = 'float32') {
  const n = channels[0].length, C = channels.length, bytes = kind === 'pcm16' ? 2 : 4;
  const buf = Buffer.alloc(44 + n * C * bytes);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(36 + n * C * bytes, 4); buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(kind === 'pcm16' ? 1 : 3, 20);
  buf.writeUInt16LE(C, 22); buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * C * bytes, 28);
  buf.writeUInt16LE(C * bytes, 32); buf.writeUInt16LE(bytes * 8, 34);
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(n * C * bytes, 40);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < n; i++) for (let c = 0; c < C; c++) {
    const p = 44 + (i * C + c) * bytes, v = channels[c][i];
    if (kind === 'pcm16') buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767 + rnd() - rnd()))), p);
    else buf.writeFloatLE(v, p);
  }
  fs.writeFileSync(path, buf);
}
