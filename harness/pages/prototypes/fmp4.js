/* Minimal fragmented-MP4 muxer for PCM audio (ISO/IEC 23003-5 'fpcm' / 'ipcm').
   One ISO sample = one PCM frame; tfhd carries default size/duration so each trun is just a count.
   Timescale = sample rate, so tfdt is the absolute frame index. */
(function () {
  'use strict';
  const enc = new TextEncoder();
  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const u8 = (...v) => new Uint8Array(v);
  const u16 = (n) => u8((n >>> 8) & 255, n & 255);
  const u32 = (n) => u8((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  const u64 = (n) => concat([u32(Math.floor(n / 4294967296)), u32(n >>> 0)]);
  const zeros = (n) => new Uint8Array(n);
  function box(type, ...parts) {
    const body = concat(parts);
    return concat([u32(8 + body.length), enc.encode(type), body]);
  }
  const full = (type, version, flags, ...parts) => box(type, u8(version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255), ...parts);
  const MATRIX = concat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);

  /* format: 'fpcm' (float32 LE) or 'ipcm' (int16 LE) */
  function bytesPerSample(format) { return format === 'fpcm' ? 4 : 2; }

  function init({ format, sampleRate, channels }) {
    const bits = bytesPerSample(format) * 8;
    const pcmC = full('pcmC', 0, 0, u8(1, bits));            // format_flags bit0 = little-endian
    const entry = box(format,
      zeros(6), u16(1),                                       // reserved, data_reference_index
      zeros(8), u16(channels), u16(bits), u16(0), u16(0),     // AudioSampleEntry (v0)
      u32(sampleRate * 65536 >>> 0), pcmC);
    const stbl = box('stbl', full('stsd', 0, 0, u32(1), entry), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0), u32(0)), full('stco', 0, 0, u32(0)));
    const minf = box('minf', full('smhd', 0, 0, u16(0), u16(0)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl);
    const mdia = box('mdia',
      full('mdhd', 0, 0, u32(0), u32(0), u32(sampleRate), u32(0), u16(0x55c4), u16(0)),
      full('hdlr', 0, 0, u32(0), enc.encode('soun'), zeros(12), enc.encode('SoundHandler\0')),
      minf);
    const trak = box('trak', full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0)), mdia);
    const mvex = box('mvex', full('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
    const moov = box('moov', full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2)), trak, mvex);
    return concat([box('ftyp', enc.encode('iso6'), u32(0), enc.encode('iso6'), enc.encode('isom'), enc.encode('mp41')), moov]);
  }

  /* channels: array of Float32Array (same length). baseFrame: absolute frame index of the first frame. */
  function segment({ format, seq, baseFrame, channels }) {
    const n = channels[0].length, ch = channels.length, bps = bytesPerSample(format), frameBytes = bps * ch;
    const data = new Uint8Array(n * frameBytes);
    const dv = new DataView(data.buffer);
    let o = 0;
    if (format === 'fpcm') {
      for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { dv.setFloat32(o, channels[c][i], true); o += 4; }
    } else {
      for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
        const v = Math.max(-1, Math.min(1, channels[c][i]));
        dv.setInt16(o, v < 0 ? v * 32768 : v * 32767, true); o += 2;
      }
    }
    const build = (dataOffset) => box('moof',
      full('mfhd', 0, 0, u32(seq)),
      box('traf',
        full('tfhd', 0, 0x020000 | 0x08 | 0x10, u32(1), u32(1), u32(frameBytes)),
        full('tfdt', 1, 0, u64(baseFrame)),
        full('trun', 0, 0x01, u32(n), u32(dataOffset))));
    const probe = build(0);
    const moof = build(probe.length + 8);
    return concat([moof, box('mdat', data)]);
  }

  /* ---------- AAC-LC ('mp4a' + esds). One ISO sample = one AAC frame of 1024 PCM frames. ---------- */
  function desc(tag, ...parts) {
    const body = concat(parts);
    if (body.length > 127) throw new Error('descriptor too long');
    return concat([u8(tag, body.length), body]);
  }
  /* AudioSpecificConfig for AAC-LC when the encoder does not hand one over. */
  function ascFor(sampleRate, channels) {
    const idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(sampleRate);
    return u8((2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3));
  }
  function initAac({ sampleRate, channels, asc, bitrate }) {
    const esds = full('esds', 0, 0, desc(0x03, u16(1), u8(0),
      desc(0x04, u8(0x40, 0x15), u8(0, 0, 0), u32(bitrate || 256000), u32(bitrate || 256000), desc(0x05, asc || ascFor(sampleRate, channels))),
      desc(0x06, u8(0x02))));
    const entry = box('mp4a', zeros(6), u16(1), zeros(8), u16(channels), u16(16), u16(0), u16(0), u32(sampleRate * 65536 >>> 0), esds);
    const stbl = box('stbl', full('stsd', 0, 0, u32(1), entry), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0), u32(0)), full('stco', 0, 0, u32(0)));
    const minf = box('minf', full('smhd', 0, 0, u16(0), u16(0)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl);
    const mdia = box('mdia',
      full('mdhd', 0, 0, u32(0), u32(0), u32(sampleRate), u32(0), u16(0x55c4), u16(0)),
      full('hdlr', 0, 0, u32(0), enc.encode('soun'), zeros(12), enc.encode('SoundHandler\0')),
      minf);
    const trak = box('trak', full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0)), mdia);
    const mvex = box('mvex', full('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
    const moov = box('moov', full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2)), trak, mvex);
    return concat([box('ftyp', enc.encode('iso6'), u32(0), enc.encode('iso6'), enc.encode('isom'), enc.encode('mp41')), moov]);
  }
  /* frames: array of Uint8Array (raw AAC access units, 1024 PCM frames each). */
  function aacSegment({ seq, baseFrame, frames }) {
    const sizes = concat(frames.map((f) => u32(f.length)));
    const build = (dataOffset) => box('moof',
      full('mfhd', 0, 0, u32(seq)),
      box('traf',
        full('tfhd', 0, 0x020000 | 0x08, u32(1), u32(1024)),
        full('tfdt', 1, 0, u64(baseFrame)),
        full('trun', 0, 0x01 | 0x200, u32(frames.length), u32(dataOffset), sizes)));
    const probe = build(0);
    return concat([build(probe.length + 8), box('mdat', concat(frames))]);
  }

  /* Safari's AudioEncoder hands over an MPEG-4 ES_Descriptor (03 … 04 … 05 <ASC> …) as
     decoderConfig.description, not the bare AudioSpecificConfig. Return the ASC either way. */
  function ascFromDescription(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!b.length || (b[0] !== 0x03 && b[0] !== 0x04 && b[0] !== 0x05)) return b;
    const readLen = (p) => { let n = 0; for (let k = 0; k < 4; k++) { const c = b[p++]; n = (n << 7) | (c & 0x7f); if (!(c & 0x80)) break; } return [n, p]; };
    const walk = (p, end) => {
      while (p < end) {
        const tag = b[p++];
        const [len, q] = readLen(p);
        if (tag === 0x05) return b.slice(q, q + len);
        if (tag === 0x03) {
          const flags = b[q + 2];
          let r = q + 3;
          if (flags & 0x80) r += 2;
          if (flags & 0x40) r += 1 + b[r];
          if (flags & 0x20) r += 2;
          const found = walk(r, q + len); if (found) return found;
        } else if (tag === 0x04) {
          const found = walk(q + 13, q + len); if (found) return found;
        }
        p = q + len;
      }
      return null;
    };
    return walk(0, b.length) || b;
  }

  window.FMP4 = { init, segment, initAac, aacSegment, ascFor, ascFromDescription, codec: (format) => format === 'aac' ? 'audio/mp4; codecs="mp4a.40.2"' : 'audio/mp4; codecs="' + format + '"' };
})();
