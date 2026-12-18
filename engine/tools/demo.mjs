// Stand-alone demo: renders the harness's timecode test tone (harness/lib/signal.mjs, pure JS, no ffmpeg)
// into 48 kHz WAV files once, then serves the demo page with tools/serve.mjs. The page can play the tone
// two ways: whole-file decode (default) and through the PCM segment API served next to it (?pcm=0,1,2).
//
//   node tools/demo.mjs [--tracks 3] [--track-seconds 60] [--port 8093]
//
// The tracks are cut from one continuous timeline (track k covers [k*S, (k+1)*S) seconds), so a gapless
// track switch is uninterrupted timecode, the same material the harness uses for its playlist checks.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { render, DEFAULTS } from '../../harness/lib/signal.mjs';
import { writeWav } from '../../harness/lib/wav.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const tracks = Math.max(1, +arg('tracks', 3)), seconds = Math.max(5, +arg('track-seconds', 60)), port = arg('port', '8093');
const RATE = 48000;
const dir = path.join(ROOT, '.cache', `demo-${tracks}x${seconds}`);
// The loudness step of the default spec (+12 dB at 120-124 s) stays wherever it falls on the timeline.
const spec = { ...DEFAULTS, duration: tracks * seconds };
const files = Array.from({ length: tracks }, (_, k) => path.join(dir, `track${k + 1}.wav`));
if (!files.every((f) => fs.existsSync(f))) {
  fs.mkdirSync(dir, { recursive: true });
  for (let k = 0; k < tracks; k++) {
    console.error(`rendering track ${k + 1}/${tracks} (${seconds} s at ${RATE} Hz)`);
    const x = Float32Array.from(render(k * seconds, Math.round(seconds * RATE), RATE, spec));
    writeWav(files[k] + '.tmp', RATE, [x, x], 'pcm16');
    fs.renameSync(files[k] + '.tmp', files[k]);
  }
}
const ids = files.map((_, i) => i).join(',');
console.error(`\nOpen one of:\n  http://127.0.0.1:${port}/demo/index.html?list=${files.map((_, i) => '/media/' + i).join(',')}   (whole-file decode)\n  http://127.0.0.1:${port}/demo/index.html?pcm=${ids}   (PCM segment API)\n`);
const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve.mjs'), '--media', files.join(','), '--port', port], { stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
