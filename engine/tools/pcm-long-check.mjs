// Long-file check of the PCM source in Safari on the Mac: start, jump deep, play on, and sample memory.
// Uses the player harness's audio lock and WebDriver client (read-only imports) and, like the harness,
// routes the default output to BlackHole for the run and restores it afterwards.
//
//   node tools/pcm-long-check.mjs --page 'http://127.0.0.1:8094/demo/index.html?pcm=2' --out result.json
//        [--plan '0:60,10200:300,5400:60,END-40:50']   position:seconds-to-play pairs (END = duration)
//
// Samples every 5 s: player state, playerControl.memory() (engine-held PCM bytes, MSE buffered seconds)
// and the RSS of the Safari WebContent process(es) that appeared for this session.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { acquireLock } = await import(path.join(ROOT, 'harness/lib/lock.mjs'));
const { WebDriver } = await import(path.join(ROOT, 'harness/lib/webdriver.mjs'));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const page = arg('page'), out = arg('out', 'pcm-long-check.json'), planArg = arg('plan', '0:60,10200:300,5400:60,END-40:50');
const DEVICE = 'BlackHole 2ch', SAS = process.env.SWITCH_AUDIO_SOURCE || 'SwitchAudioSource';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

const webContent = () => {
  const m = new Map();
  for (const line of execFileSync('ps', ['-axo', 'pid=,rss=,command=']).toString().split('\n')) {
    const r = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (r && /com\.apple\.WebKit\.WebContent/.test(r[3])) m.set(+r[1], +r[2] * 1024);
  }
  return m;
};

const lock = await acquireLock({ log, purpose: 'pcm long check' });
const before = execFileSync(SAS, ['-c', '-t', 'output']).toString().trim();
let drv = null, wd = null;
const result = { page, plan: planArg, startedAt: new Date().toISOString(), samples: [], events: [] };
const restore = async () => {
  if (wd) { try { await wd.execute('try { window.playerControl.pause(); } catch (e) {} return true;'); } catch (e) {} try { await wd.close(); } catch (e) {} }
  if (drv) { try { drv.kill(); } catch (e) {} }
  try { execFileSync(SAS, ['-t', 'output', '-s', before]); } catch (e) { log('could not restore output to ' + before); }
  lock.release && lock.release();
};
process.once('SIGINT', async () => { await restore(); process.exit(130); });
try {
  execFileSync(SAS, ['-t', 'output', '-s', DEVICE]);
  if (execFileSync(SAS, ['-c', '-t', 'output']).toString().trim() !== DEVICE) throw new Error('output not on ' + DEVICE + '; refusing to play');
  const port = 4900 + Math.floor(Math.random() * 90);
  drv = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: 'ignore' });
  wd = new WebDriver('http://127.0.0.1:' + port);
  for (let i = 0; ; i++) { try { await wd.status(); break; } catch (e) { if (i > 50) throw e; await sleep(100); } }
  const pre = webContent();
  /* Safari may still be releasing the previous automation session (e.g. a harness run that just ended). */
  for (let i = 0; ; i++) {
    try { await wd.newSession({ browserName: 'safari', 'webkit:alwaysAllowAutoplay': true }); break; }
    catch (e) { if (i >= 4 || !/timed out|pair/i.test(e.message)) throw e; log('session not created, retrying: ' + e.message.slice(0, 120)); await sleep(5000); }
  }
  await wd.setTimeouts({ script: 120000, pageLoad: 60000 }).catch(() => {});
  await wd.navigate(page);
  await sleep(1500);
  const mine = [...webContent().keys()].filter((p) => !pre.has(p));
  result.webContentPids = mine;
  log('page processes', mine.join(',') || '(none new)');
  const st = () => wd.execute('return [window.playerControl.state(), window.playerControl.memory(), performance.now()];');
  const t0 = Date.now();
  await wd.execute('window.playerControl.load(); return true;');
  for (;;) { const [s] = await st(); if (s.ready) break; if (Date.now() - t0 > 120000) throw new Error('never ready'); await sleep(200); }
  result.readyMs = Date.now() - t0;
  const [s0] = await st();
  result.duration = s0.duration;
  log('ready after', result.readyMs, 'ms; duration', s0.duration.toFixed(1), 's');
  const sample = async (label) => {
    const [s, m] = await st();
    const rss = webContent();
    const row = { t: +((Date.now() - t0) / 1000).toFixed(1), label, pos: +s.currentTime.toFixed(2), paused: s.paused, waiting: s.waiting, preparing: s.preparing, error: s.error, ...m,
      rssBytes: mine.length ? mine.reduce((a, p) => a + (rss.get(p) || 0), 0) : null };
    result.samples.push(row);
    return row;
  };
  await wd.execute('window.playerControl.play(); return true;');
  for (const step of planArg.split(',')) {
    const [posS, durS] = step.split(':');
    const pos = posS.startsWith('END') ? result.duration + Number(posS.slice(3) || 0) : Number(posS);
    if (pos > 0) {
      const c = Date.now();
      await wd.execute('window.playerControl.seek(arguments[0]); return true;', [pos]);
      let landed = null;
      for (let i = 0; i < 100; i++) { const [s] = await st(); if (!s.paused && Math.abs(s.currentTime - pos) < 3 && !s.waiting) { landed = Date.now() - c; break; } await sleep(100); }
      result.events.push({ seekTo: +pos.toFixed(1), stateSettledMs: landed });
      log('seek', pos.toFixed(1), 'settled', landed, 'ms');
    }
    const end = Date.now() + Number(durS) * 1000;
    while (Date.now() < end) { const r = await sample('play@' + posS); log(JSON.stringify(r)); await sleep(5000); }
  }
  result.trace = (await wd.execute('return window.playerControl.trace().filter((e) => /^(src|pcm|restart|seek|waiting|el\\.waiting|el\\.stalled|el\\.ended|decoded|trackchange)/.test(e.type));')).slice(-400);
  result.ok = true;
} catch (e) {
  result.ok = false; result.error = e.message; log('error', e.message);
} finally {
  await restore();
  result.outputRestoredTo = before;
  fs.writeFileSync(out, JSON.stringify(result, null, 1));
  log('wrote', out);
}
