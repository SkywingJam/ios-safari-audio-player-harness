// Local implementation of the PCM segment API (docs/pcm-segment-api.md, v1) over 48 kHz WAV
// files, for developing and testing the engine without the backend. Same paths, parameters, headers,
// caching and error codes; sources are read by range from disk, so memory does not grow with length.
//
//   GET /api/v1/files/{id}/pcm/info?rate=48000
//   GET /api/v1/files/{id}/pcm?start=&frames=&rate=48000&channels=2&format=s16le|f32le[&version=]
//
// Limits of this stand-in (not of the protocol): sources must be 48 kHz WAV (PCM 16/24-bit or float32,
// mono or stereo); others answer 422 pcm_unsupported. Simulation switches (for engine tests):
//   delayMs           extra latency per PCM request
//   preparing         the first N info / PCM requests per file answer 503 pcm_preparing (Retry-After: 1)
//   failAtFrame       a request covering this frame answers 422 pcm_unsupported (a broken stretch)
import fs from 'node:fs';
import crypto from 'node:crypto';

const RATE = 48000, MAX_FRAMES = 60 * RATE;

export function readWavHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
    let pos = 12, fmt = null;
    const size = fs.fstatSync(fd).size, ch = Buffer.alloc(8);
    while (pos + 8 <= size) {
      fs.readSync(fd, ch, 0, 8, pos);
      const id = ch.toString('latin1', 0, 4), len = ch.readUInt32LE(4);
      if (id === 'fmt ') {
        const b = Buffer.alloc(Math.min(len, 40)); fs.readSync(fd, b, 0, b.length, pos + 8);
        let tag = b.readUInt16LE(0);
        if (tag === 0xfffe && len >= 26) tag = b.readUInt16LE(24);       // WAVE_FORMAT_EXTENSIBLE sub-format
        fmt = { tag, channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
      } else if (id === 'data') {
        if (!fmt) throw new Error('data before fmt');
        const bytesPerFrame = fmt.channels * fmt.bits / 8;
        return Object.assign(fmt, { dataOffset: pos + 8, frames: Math.floor(Math.min(len, size - pos - 8) / bytesPerFrame), bytesPerFrame });
      }
      pos += 8 + len + (len & 1);
    }
    throw new Error('no data chunk');
  } finally { fs.closeSync(fd); }
}

/** Read frames [start, start+n) as [L, R] Float32Arrays (mono duplicated). */
export function readWavFrames(file, h, start, n) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n * h.bytesPerFrame);
    fs.readSync(fd, buf, 0, buf.length, h.dataOffset + start * h.bytesPerFrame);
    const L = new Float32Array(n), R = new Float32Array(n), c = h.channels, bps = h.bits / 8;
    const sample = h.tag === 3 && h.bits === 32 ? (o) => buf.readFloatLE(o)
      : h.bits === 16 ? (o) => buf.readInt16LE(o) / 32768
      : h.bits === 24 ? (o) => buf.readIntLE(o, 3) / 8388608
      : null;
    if (!sample) throw new Error('unsupported sample format');
    for (let i = 0; i < n; i++) {
      const o = i * h.bytesPerFrame;
      L[i] = sample(o); R[i] = c > 1 ? sample(o + bps) : L[i];
    }
    return [L, R];
  } finally { fs.closeSync(fd); }
}

function encodePcm([L, R], format) {
  const n = L.length;
  if (format === 'f32le') {
    const b = Buffer.alloc(n * 8);
    for (let i = 0; i < n; i++) { b.writeFloatLE(L[i], i * 8); b.writeFloatLE(R[i], i * 8 + 4); }
    return { body: b, clipped: 0 };
  }
  const b = Buffer.alloc(n * 4);
  let clipped = 0;
  const q = (v) => { const x = Math.round(v * 32768); if (x > 32767) { clipped++; return 32767; } if (x < -32768) { clipped++; return -32768; } return x; };
  for (let i = 0; i < n; i++) { b.writeInt16LE(q(L[i]), i * 4); b.writeInt16LE(q(R[i]), i * 4 + 2); }
  return { body: b, clipped };
}

/**
 * Returns a handler (req, res) => boolean: true when it answered a /api/v1/files/... request.
 * files: array of WAV paths (file id = index).
 */
export function makePcmHandler(files, { delayMs = 0, preparing = 0, failAtFrame = -1 } = {}) {
  const prepCount = new Map();
  const meta = (id) => {
    const file = files[id];
    const st = fs.statSync(file);
    const h = readWavHeader(file);
    const version = crypto.createHash('sha1').update(file + ':' + st.size + ':' + st.mtimeMs + ':pcm-local-1').digest('hex').slice(0, 16);
    return { file, h, version };
  };
  const json = (res, code, body, extra = {}) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache' }, extra)); res.end(JSON.stringify(body)); };
  const err = (res, code, c, msg, extra) => json(res, code, { error: msg, code: c }, extra);

  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = /^\/api\/v1\/files\/(\d+)\/pcm(\/info)?$/.exec(url.pathname);
    if (!m) return false;
    const id = +m[1], isInfo = !!m[2], q = url.searchParams;
    if (!(id >= 0 && id < files.length)) { err(res, 404, 'file_unavailable', 'no such file'); return true; }
    const rate = q.has('rate') ? Number(q.get('rate')) : RATE;
    if (rate !== RATE) { err(res, 400, 'invalid_pcm_parameters', 'v1 supports rate=48000 only'); return true; }
    const n0 = prepCount.get(id) || 0;
    if (n0 < preparing) { prepCount.set(id, n0 + 1); err(res, 503, 'pcm_preparing', 'building the seek index', { 'Retry-After': '1' }); return true; }
    let mt;
    try { mt = meta(id); } catch (e) { err(res, 422, 'pcm_unsupported', e.message); return true; }
    const { h, version } = mt;
    if (h.rate !== RATE || ![1, 2].includes(h.channels) || !((h.tag === 1 && (h.bits === 16 || h.bits === 24)) || (h.tag === 3 && h.bits === 32))) {
      err(res, 422, 'pcm_unsupported', 'local stand-in: 48 kHz PCM16/24/float32 WAV only'); return true;
    }
    if (isInfo) {
      json(res, 200, { version, rate: RATE, channels: 2, total_frames: h.frames,
        source: { codec: 'pcm', sample_rate: h.rate, channels: h.channels, duration: h.frames / h.rate },
        gapless: { applied: false, basis: 'uncompressed-wav' }, precision: 'validated-output-frame-grid', sample_equivalence: 'continuous-reference' });
      return true;
    }
    const intParam = (k) => { const v = q.get(k); return v !== null && /^\d+$/.test(v) ? Number(v) : NaN; };
    const start = intParam('start'), frames = intParam('frames');
    const channels = q.has('channels') ? Number(q.get('channels')) : 2, format = q.get('format') || 's16le';
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(frames) || frames <= 0 || frames > MAX_FRAMES || channels !== 2 || !['s16le', 'f32le'].includes(format)) {
      err(res, 400, 'invalid_pcm_parameters', 'bad start/frames/channels/format'); return true;
    }
    if (q.has('version') && q.get('version') !== version) { err(res, 409, 'pcm_source_changed', 'source changed; read info again'); return true; }
    if (start >= h.frames) { err(res, 416, 'pcm_range_unsatisfiable', 'start beyond the end', { 'X-PCM-Total-Frames': String(h.frames) }); return true; }
    const n = Math.min(frames, h.frames - start);
    if (failAtFrame >= start && failAtFrame < start + n) { err(res, 422, 'pcm_unsupported', 'undecodable stretch (simulated)'); return true; }
    const etag = '"' + crypto.createHash('sha1').update([version, start, n, format].join(':')).digest('hex').slice(0, 24) + '"';
    const cache = q.get('version') === version ? 'private, max-age=86400, immutable' : 'private, no-cache';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': cache }); res.end(); return true; }
    const send = () => {
      const { body, clipped } = encodePcm(readWavFrames(mt.file, h, start, n), format);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'Content-Encoding': 'identity',
        'X-PCM-Start-Frame': String(start), 'X-PCM-Frames': String(n), 'X-PCM-Total-Frames': String(h.frames),
        'X-PCM-Rate': String(RATE), 'X-PCM-Channels': '2', 'X-PCM-Format': format, 'X-PCM-Version': version,
        'X-PCM-Concealed-Frames': '0', 'X-PCM-Clipped-Samples': String(clipped), ETag: etag, 'Cache-Control': cache,
        'Access-Control-Expose-Headers': 'X-PCM-Start-Frame, X-PCM-Frames, X-PCM-Total-Frames, X-PCM-Rate, X-PCM-Channels, X-PCM-Format, X-PCM-Version, X-PCM-Concealed-Frames, X-PCM-Clipped-Samples, ETag'
      });
      res.end(body);
    };
    if (delayMs > 0) setTimeout(send, delayMs); else send();
    return true;
  };
}
