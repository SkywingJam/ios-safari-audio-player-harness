// Layer 2: drive a page in Mac Safari (safaridriver) while recording the system output through the
// BlackHole loopback, then analyze and score the recording.
//
// Volume safety: for the duration of a run the default output device is switched to BlackHole (a
// virtual device: nothing reaches the speakers) and restored afterwards, also on Ctrl-C or error.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebDriver } from './webdriver.mjs';
import { startServer, PAGES as PAGES_DIR } from './server.mjs';
import { ensureTones, FORMATS } from './tones.mjs';
import { makeScenario, makeSoakScenario, makeLongScenario, makeNightScenario, makeFarSeekScenario, makeEndingScenario, makePeqRaceScenario, makeStartSeekScenario, makePauseSeekScenario, makeReview3Scenario } from './scenario.mjs';
import { ensureSoakTracks, ensureLongTrack } from './tones.mjs';
import { DEFAULTS } from './signal.mjs';
import { analyzeSoak, soakVerdict, expectedSoakVerdicts, soakCommandErrors, endingRecordingProblems } from './soak.mjs';
import { startBackend } from './backend.mjs';
import { machine, routeAllowed, assertSilentSafe, screenState, keepDisplayAwake } from './machine.mjs';
import { TARGETS } from './targets.mjs';
import { PROFILES } from './profiles.mjs';
import { readWav } from './wav.mjs';
import { analyze } from './analyze.mjs';
import { score, computeBaseline } from './score.mjs';
import { judgePeqRace } from './peqrace.mjs';
import { judgeStartSeek } from './startseek.mjs';
import { peqCommandArgs, deferredPeqApplies } from './peqdefer.mjs';
import { judgeReview3 } from './review3.mjs';
import { gridCheck } from './gridcheck.mjs';
import { median } from './dsp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
const BUILD = path.join(ROOT, '.build');
export const RUNS = path.join(ROOT, '.runs');
const ROUTE_STATE = path.join(RUNS, 'route-state.json');
const hr = () => process.hrtime.bigint();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Blocked extends Error { constructor(msg, action) { super(msg); this.blocked = true; this.action = action; } }

export function buildTool(name) {
  const src = path.join(ROOT, 'tools', name + '.swift'), bin = path.join(BUILD, name);
  if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(src).mtimeMs) return bin;
  fs.mkdirSync(BUILD, { recursive: true });
  execFileSync('/usr/bin/swiftc', ['-O', src, '-o', bin], { stdio: ['ignore', 'ignore', 'pipe'] });
  return bin;
}

export function restoreAudio() {
  if (!fs.existsSync(ROUTE_STATE)) return null;
  // silent machine: never restore onto anything but the loopback device (the state file is then dropped)
  if (machine().silentOnly) {
    let prev = null; try { prev = JSON.parse(fs.readFileSync(ROUTE_STATE, 'utf8')).previousDefaultOutputName; } catch (e) {}
    if (!routeAllowed(prev)) { fs.unlinkSync(ROUTE_STATE); return { restored: false, reason: `silent machine: previous output "${prev}" is not ${machine().loopback}; output left on ${machine().loopback}` }; }
  }
  const out = execFileSync(buildTool('recorder'), ['restore', '--state', ROUTE_STATE]).toString();
  return JSON.parse(out.trim().split('\n').pop());
}

export function routeAudio(device) {
  if (!routeAllowed(device)) throw new Error(`silent machine: refusing to route the output to "${device}"`);
  if (machine().silentOnly) assertSilentSafe('an audio run');
  fs.mkdirSync(RUNS, { recursive: true });
  restoreAudio();
  const out = execFileSync(buildTool('recorder'), ['route', '--device', device, '--state', ROUTE_STATE]).toString();
  return JSON.parse(out.trim().split('\n').pop());
}

export function startRecorder(wav, meta, device, maxSeconds = 600) {
  const p = spawn(buildTool('recorder'), ['record', '--device', device, '--out', wav, '--meta', meta, '--max-seconds', String(maxSeconds)], { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const lines = [];
  const waiters = [];
  p.stdout.on('data', (d) => { for (const l of d.toString().split('\n').filter(Boolean)) { lines.push(l); waiters.splice(0).forEach((w) => w()); } });
  const waitFor = (re, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('recorder: timeout waiting for ' + re + ' ' + err)), ms);
    const check = () => { const l = lines.find((x) => re.test(x)); if (l) { clearTimeout(t); resolve(JSON.parse(l)); } else waiters.push(check); };
    check();
  });
  const exited = new Promise((r) => p.on('exit', (code) => r(code)));
  return { p, waitFor, exited, stop: async () => { try { p.stdin.write('stop\n'); p.stdin.end(); } catch (e) {} const c = await Promise.race([exited, sleep(8000).then(() => 'timeout')]); if (c === 'timeout') p.kill(); return c; }, stderr: () => err };
}

export async function startDriver(engine, port) {
  let proc;
  // its own process group: a SIGINT to the runner's group (Ctrl-C, a group kill) must not stop safaridriver before the
  // runner's cleanup has ended the session; a driver that died first left Safari paired to a dead session and the
  // output on the loopback (engine-X-mbp, MacBook, 2026-11-17 17:50). The cleanup kills it after closing the session.
  if (engine === 'safari') proc = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: 'ignore', detached: true });
  else proc = spawn(buildTool('wkdriver'), ['--port', String(port)], { stdio: 'ignore' });
  const wd = new WebDriver('http://127.0.0.1:' + port);
  for (let i = 0; i < 50; i++) { try { await wd.status(); return { wd, proc }; } catch (e) { await sleep(100); } }
  proc.kill();
  throw new Error(engine + ' driver did not start');
}

/**
 * Page clock (ms since epoch, performance.timeOrigin + now) -> host ns, from bracketed samples.
 * The page clock drifts against the host's continuous clock by tens of ppm (measured in WebKit), so
 * the offset is modelled as theta(t) = a + b * (t - t0): weighted least squares on the midpoints of
 * the shortest round trips, then every bracket is checked against the line. The uncertainty is the
 * worst residual of the fitted samples plus any bracket violation plus the page timer resolution.
 */
export function fitPageClock(samples, timerResolutionMs = 1) {
  const res = Number.isFinite(timerResolutionMs) ? timerResolutionMs : 1;
  const rows = samples.map((s) => ({ t: Number(s.sendNs), lo: s.pageMs * 1e6 - Number(s.recvNs), hi: s.pageMs * 1e6 - Number(s.sendNs), rtt: Number(s.recvNs - s.sendNs) / 1e6 }));
  const t0 = rows[0].t;
  const rtts = rows.map((r) => r.rtt);
  // The fitted samples must cover the whole run, or the slope is extrapolated from a few seconds: on a
  // busy machine the first calibration burst can be much faster (≈1 ms round trips) than everything
  // later (4–6 ms), and a global "2 × fastest" cut then keeps only that burst (seen on the Mac mini:
  // a 1 s span, a fitted drift of ±3 %, 1–2 s command errors). So the run is cut into time slices and
  // each slice contributes its own fastest round trips.
  const cut = Math.max(2, 2 * Math.min(...rtts));
  const byT = [...rows].sort((x, y) => x.t - y.t), span = byT[byT.length - 1].t - byT[0].t;
  const K = span > 0 ? Math.max(1, Math.min(10, Math.floor(rows.length / 6))) : 1;
  let good = [];
  for (let k = 0; k < K; k++) {
    const lo = byT[0].t + span * k / K, hi = k === K - 1 ? Infinity : byT[0].t + span * (k + 1) / K;
    const sl = byT.filter((r) => r.t >= lo && r.t < hi); if (!sl.length) continue;
    const m = Math.min(...sl.map((r) => r.rtt));
    good.push(...sl.filter((r) => r.rtt <= Math.max(cut, 1.5 * m, m + 1)).sort((x, y) => x.rtt - y.rtt).slice(0, 6));
  }
  if (good.length < 8) good = [...rows].sort((x, y) => x.rtt - y.rtt).slice(0, Math.min(rows.length, 20));
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const r of good) { const w = 1 / (r.rtt + 0.1), x = (r.t - t0) / 1e9, y = (r.lo + r.hi) / 2; sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y; }
  const den = sw * sxx - sx * sx;
  const b = den > 0 ? (sw * sxy - sx * sy) / den : 0, a0 = (sy - b * sx) / sw;
  const theta = (tNs) => a0 + b * (Number(tNs) - t0) / 1e9;
  let resid = 0, viol = 0, nViol = 0;
  for (const r of good) resid = Math.max(resid, Math.abs((r.lo + r.hi) / 2 - theta(r.t)));
  for (const r of rows) { const th = theta(r.t); const v = Math.max(0, r.lo - th - res * 1e6, th - r.hi - res * 1e6); if (v > 0) { nViol++; viol = Math.max(viol, v); } }
  return {
    theta, uncMs: +((resid + viol) / 1e6 + res).toFixed(3), driftPpm: +(b / 1e3).toFixed(2),
    consistent: nViol === 0, bracketViolations: nViol, maxViolationMs: +(viol / 1e6).toFixed(3), fitResidualMs: +(resid / 1e6).toFixed(3),
    rttMedianMs: median(rtts), rttMinMs: Math.min(...rtts), fitted: good.length, n: rows.length
  };
}

export function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT }).toString().trim().length > 0;
    return { commit, dirty };
  } catch (e) { return { commit: null, dirty: null }; }
}

/** Default output device name (SwitchAudioSource if installed, else our recorder tool). */
export function currentOutput() {
  try { return execFileSync(process.env.SWITCH_AUDIO_SOURCE || 'SwitchAudioSource', ['-c', '-t', 'output'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (e) {}
  try { return JSON.parse(execFileSync(buildTool('recorder'), ['devices']).toString()).devices.find((d) => d.defaultOutput).name; } catch (e) { return null; }
}

const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('timeout'); })]);

/**
 * Run one scenario against a target and score it.
 * @param target  a key of TARGETS, or a spec from externalTarget()
 */
export async function runMac({ target = 'native', engine = 'safari', seed = 1, format = 'wav48', device = 'BlackHole 2ch', log = console.error, peqOverride, commandMode = 'execute', soak = null, backendBinary = null, scenario = null } = {}) {
  const T = typeof target === 'string' ? TARGETS[target] : target;
  // a refused first play needs a session without autoplay permission and real clicks for the retry
  if (soak && soak.scenario === 'refused') commandMode = 'click';
  if (!T) throw new Error('unknown target ' + target + ' (known: ' + Object.keys(TARGETS).join(', ') + ', or use --page)');
  const name = typeof target === 'string' ? target : T.name;
  const tones = ensureTones(undefined, log);
  // soak: a playlist cut from one continuous timeline (track k = source seconds k*T..(k+1)*T)
  // soak.long: one long synthetic file (e.g. 3 h 10 min AAC) instead of the generated playlist
  let soakTracks = null;
  if (soak && soak.night) {   // six 330 s tracks, then a 3 h file continuing the timeline at 1980 s
    const total = 1980 + 10800;
    const six = ensureSoakTracks({ tracks: 6, trackSeconds: 330, totalSeconds: total }, log);
    const long = await ensureLongTrack({ t0: 1980, seconds: 10800, totalSeconds: total }, log);
    soakTracks = { files: [...six.files, long.file], spec: { ...six.spec, duration: total }, trackSeconds: 330, tracks: 7, offsets: [0, 330, 660, 990, 1320, 1650, 1980], switchPositions: [330, 660, 990, 1320, 1650, 1980], fileStartTransientMs: { 1980: long.headTransientMs ?? null } };
  } else if (soak) soakTracks = soak.long ? { files: [soak.long.file], spec: { ...DEFAULTS, duration: soak.long.seconds }, trackSeconds: soak.long.seconds, tracks: 1 } : ensureSoakTracks(soak, log);
  // start-from-saved-position check: playback never crosses a track switch (no switch to judge)
  if (soak && soak.scenario === 'startseek') soakTracks = { ...soakTracks, switchPositions: [] };
  const trackOffset = (k) => (soakTracks && soakTracks.offsets ? soakTracks.offsets[k || 0] || 0 : (k || 0) * (soakTracks ? soakTracks.trackSeconds : 0));
  const media = soakTracks ? soakTracks.files[0] : path.join(tones.dir, FORMATS[format].file);
  const extraMedia = soakTracks ? Object.fromEntries(soakTracks.files.map((f, k) => [k + 1, f])) : {};
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(RUNS, `${stamp}-${name}-${engine}-${soak ? 'soak' : 's' + seed}`);
  fs.mkdirSync(dir, { recursive: true });
  // PCM source: a throwaway PCM segment server (lib/backend.mjs) with the soak tracks; the test server proxies /api/v1 to it
  let backend = null; const apiStats = { total: 0, byStatus: {}, firstAt: null, info: {}, first: [] };
  // the start-from-saved-position check leaves the preparation to the page (first request: 503 pcm_preparing)
  if (soak && soak.source === 'pcm') backend = await startBackend({ binary: soak.binary, work: path.join(dir, 'backend'), files: soakTracks.files.map((f) => ({ path: f })), log, prepare: soak.scenario !== 'startseek' });
  // standard scenario through the PCM segment API (a target variant with pcm: true): the test tone as one file
  else if (!soak && T.pcm) { backend = await startBackend({ binary: backendBinary, work: path.join(dir, 'backend'), files: [{ path: media }], log }); }
  const srv = await startServer({ media, mediaName: FORMATS[format].file, mediaType: FORMATS[format].mime, extRoot: T.extRoot || null, extraMedia,
    ...(backend ? { apiProxy: { base: backend.base, cookie: backend.cookie, onResponse: (x) => {
      if (apiStats.first.length < 12 && /\/pcm(\/info)?$/.test(x.path)) apiStats.first.push({ at: x.at, path: x.path.replace(/^.*\/files\//, ''), status: x.status });
      if (/\/pcm\/info$/.test(x.path)) { apiStats.info[x.status] = (apiStats.info[x.status] || 0) + 1; return; }
      if (!/\/pcm$/.test(x.path)) return; apiStats.total++; apiStats.byStatus[x.status] = (apiStats.byStatus[x.status] || 0) + 1; },
      ...(soak && soak.pcmDelayMs ? { delayMs: (p) => (/\/pcm$/.test(p) ? soak.pcmDelayMs : 0) } : {}) } } : {}) });
  let rec = null, drv = null, routed = false, aborting = false;
  // Silence guarantee: the output goes back to a real device only after the page is confirmed quiet
  // (session closed, which closes its window). If that cannot be confirmed, the output stays on the
  // loopback device and a warning says so.
  const silencePage = async () => {
    if (!drv) return true;
    try { await withTimeout(drv.wd.execute('try { window.playerControl && window.playerControl.pause(); } catch (e) {} document.querySelectorAll("audio,video").forEach((m) => { try { m.pause(); } catch (e) {} }); return true;'), 3000); } catch (e) {}
    let closed = false;
    try { closed = await withTimeout(drv.wd.close(), 8000); } catch (e) {}
    try { drv.proc.kill(); } catch (e) {}
    drv = null;
    if (process.env.RPH_TEST_UNCONFIRMED_CLOSE) return false;   // test hook: exercise the "stay on loopback" path
    return closed;
  };
  const cleanup = async () => {
    const quiet = await silencePage();
    log(quiet ? 'page session closed (silent)' : 'page session could not be confirmed closed: Safari may still be paired to this run\'s WebDriver session (stop it in Safari\'s automation window; do not kill or quit Safari); the output stays on the loopback until the page is known to be quiet (verify --restore-audio)');
    if (rec) { try { await rec.stop(); } catch (e) {} rec = null; }
    if (routed) {
      if (quiet) { try { const r = restoreAudio(); routed = false; log('output restored: ' + JSON.stringify(r)); } catch (e) { log('WARNING: could not restore audio output: ' + e.message); } }
      else log('WARNING: could not confirm the page stopped; the output is left on ' + device + '. Run `verify --restore-audio` once Safari is quiet.');
    }
    await srv.close();
    if (backend) backend.stop();
  };
  // On a signal the cleanup runs to completion before the process exits: the main flow (whose
  // pending WebDriver call fails once the page is closed) waits for it in `finally` instead of
  // propagating the error and exiting early.
  let cleanupPromise = null;
  const onSig = () => { if (aborting) return; aborting = true; log('interrupted: silencing the page before restoring the output'); cleanupPromise = cleanup().catch((e) => log('cleanup error: ' + e.message)).finally(() => { log('cleanup finished; exiting'); process.exit(130); }); };
  process.once('SIGINT', onSig); process.once('SIGTERM', onSig);
  const result = { target: name, engine, seed, format, dir, startedAt: new Date().toISOString(), machine: machine().name, safari: machine().safari, ...gitInfo(), ...(T.external ? { external: { page: T.page || T.absUrl, root: T.extRoot || null } } : {}) };
  let awake = null;
  try {
    awake = keepDisplayAwake(log);
    if (awake.active) await sleep(2500);               // let a sleeping display come back before the page opens
    drv = await startDriver(engine, 4500 + Math.floor(Math.random() * 400));
    const wd = drv.wd;
    // Commands: 'execute' (default) runs each command inside one WebDriver execute-script call, with
    // webkit:alwaysAllowAutoplay standing in for the user gesture; 'click' taps #rph-go so commands run
    // in a real gesture, but synthesized clicks are not delivered when the Safari window is not
    // frontmost (e.g. overnight with the screen locked).
    try { await wd.newSession(engine === 'safari' ? { browserName: 'safari', ...(commandMode === 'execute' ? { 'webkit:alwaysAllowAutoplay': true } : {}) } : {}); }
    catch (e) {
      if (/remote automation/i.test(e.message)) throw new Blocked('Safari refuses WebDriver sessions: "Allow remote automation" is off.', 'Safari > Settings > Advanced: tick "Show features for web developers"; then Safari > Settings > Developer: tick "Allow remote automation". (Or run `safaridriver --enable` once, which asks for an admin password.)');
      throw e;
    }
    result.browser = wd.caps;
    await wd.setTimeouts({ script: 120000, pageLoad: 60000 }).catch(() => {});
    routed = true; result.route = routeAudio(device);
    const out = currentOutput();
    if (out !== device) throw new Error(`default output is "${out}", not "${device}", after routing; refusing to play anything`);
    rec = startRecorder(path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json'), device, soak ? Math.round((soak.minutes || 29) * 60 + 240) : 600);
    await rec.waitFor(/"recording":true/, 10000);
    await sleep(1300);                                  // recorder writes its start markers into silence
    const base = 'http://127.0.0.1:' + srv.port;
    const titles = '&titles=' + encodeURIComponent(soakTracks ? soakTracks.files.map((_, k) => (soak && soak.night && k === 6 ? 'Long' : 'Soak ' + (k + 1))).join(',') : '');
    const soakQuery = !soakTracks || !T.external ? '' : (backend ? '?pcm=' + backend.ids.join(',') + titles + '&peq=A' : '?list=' + soakTracks.files.map((_, k) => '/media/' + (k + 1)).join(',') + titles + '&peq=A') + (T.query ? '&' + T.query : '');
    const variantQuery = !soak && T.external ? (T.pcm && backend ? '?pcm=' + backend.ids[0] + '&peq=A' : '') + (T.query ? (T.pcm ? '&' : '?') + T.query : '') : '';
    await wd.navigate(T.absUrl || base + T.url + soakQuery + variantQuery);
    // External pages served from elsewhere may not load the command channel: inject it.
    for (let i = 0; i < 50; i++) { if (await wd.execute('return document.readyState !== "loading";')) break; await sleep(100); }
    if (!(await wd.execute('return !!window.__rph;'))) await wd.execute(fs.readFileSync(path.join(PAGES_DIR, 'rph-common.js'), 'utf8'));
    let ready = false;
    for (let i = 0; i < 300; i++) { if (await wd.execute('return !!(window.__rph && document.getElementById("rph-go") && window.playerControl && (!window.playerControl.pageReady || window.playerControl.pageReady()));')) { ready = true; break; } await sleep(100); }
    if (!ready) throw new Error('page did not expose window.playerControl (see CONTROL_INTERFACE.md) within 30 s');
    const env = await wd.execute('return {ua: navigator.userAgent, res: window.__rph.timerResolutionMs, mms: !!window.ManagedMediaSource, ms: !!window.MediaSource, encoder: typeof AudioEncoder !== "undefined", decoder: typeof AudioDecoder !== "undefined", capabilities: window.playerControl.capabilities || null};');
    result.page = env;
    // visibility: a hidden page (display asleep, screen saver, locked screen, window covered) defers
    // visibility-dependent behaviour (PEQ while playing) and changes timings; recorded and scored as such
    const visAt = async () => { try { return await wd.execute('return document.visibilityState;'); } catch (e) { return null; } };
    const visStart = await visAt(), screenStart = screenState(buildTool);
    for (const need of T.needs || []) if (!env[need]) throw new Blocked(name + ' needs ' + need + ', which this browser does not offer', null);
    // PEQ capability: built-in targets declare it; external pages declare it in playerControl.capabilities
    // (--peq yes|no overrides).
    const peq = peqOverride ?? T.peqOverride ?? (T.peq !== undefined ? T.peq : !!(env.capabilities && env.capabilities.peq));
    result.peq = peq;
    // the profile texts the page actually uses (playerControl.capabilities.profileText, e.g. the demo's
    // ?peqB=shaped) take precedence over the harness copies; a non-default B is recorded with the run
    const pageText = (env.capabilities && env.capabilities.profileText) || {};
    const pageProfiles = { ...PROFILES, ...Object.fromEntries(Object.entries(pageText).filter(([, v]) => typeof v === 'string')) };
    if (pageText.B && pageText.B.trim() !== PROFILES.B.trim()) result.peqB = /Preamp:\s*-1 dB[\s\S]*125 Hz[\s\S]*700 Hz/.test(pageText.B) ? 'shaped' : 'custom';
    const notApplicable = peq ? (T.notApplicable || []) : [...new Set([...(T.notApplicable || []), 'peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps', 'pops.peq'])];
    const scen = soak ? (soak.scenario === 'ending' ? makeEndingScenario(soak) : soak.scenario === 'farseek' ? makeFarSeekScenario(soak) : soak.scenario === 'startseek' ? makeStartSeekScenario() : soak.scenario === 'pauseseek' ? makePauseSeekScenario() : ['peqseek', 'refused', 'prevsil'].includes(soak.scenario) ? makeReview3Scenario(soak.scenario, { capWait: !soak.short }) : soak.night ? makeNightScenario(soak) : soak.long ? makeLongScenario(soak.long) : makeSoakScenario(soak)) : scenario === 'peqrace' && peq ? makePeqRaceScenario() : makeScenario({ seed, peq });
    // click mode: synthesized clicks are only delivered to the frontmost window
    if (commandMode === 'click' && engine === 'safari') { try { execFileSync('osascript', ['-e', 'tell application "Safari" to activate']); } catch (e) { log('could not bring Safari to the front: ' + e.message); } await sleep(500); }
    const go = commandMode === 'click' ? await wd.find('#rph-go') : null;
    result.commandMode = commandMode;
    const clockSamples = [];
    const calibrate = async (n) => { for (let i = 0; i < n; i++) { const s = hr(); const pageMs = await wd.execute('return window.__rph.now();'); const r = hr(); clockSamples.push({ sendNs: s, recvNs: r, pageMs }); } };
    await calibrate(15);
    const sent = [], polls = [];
    let seq = 0;
    const command = async (type, args = [], via = null) => {
      const my = ++seq;
      let s, r;
      if (commandMode === 'click' && via !== 'execute') {
        await wd.execute('window.__rph.next = {seq: arguments[0], type: arguments[1], args: arguments[2]}; return true;', [my, type, args]);
        s = hr(); await wd.click(go); r = hr();
      } else { s = hr(); await wd.execute('return window.__rph.run({seq: arguments[0], type: arguments[1], args: arguments[2]});', [my, type, args]); r = hr(); }
      sent.push({ seq: my, type, args, sendNs: s, recvNs: r });
    };
    // the page's own trace (playerControl.trace(): what the engine did and when), collected incrementally
    // (the page may keep only a bounded trace) and stored as trace.json, so "did the engine do it" questions
    // can be answered next to the recording
    const pageTrace = []; let lastTraceGrab = 0;
    const grabTrace = async () => {
      lastTraceGrab = Date.now();
      try {
        const got = await wd.execute('const S = window.__rphTraceSeen || (window.__rphTraceSeen = new WeakSet()); const tr = window.playerControl && window.playerControl.trace ? window.playerControl.trace() : null; if (!Array.isArray(tr)) return null; const out = []; for (const e of tr) if (e && typeof e === "object" && !S.has(e)) { S.add(e); out.push(Object.assign({}, e, { tPage: e.t != null ? performance.timeOrigin + e.t : null })); } return out;');
        if (Array.isArray(got)) pageTrace.push(...got);
      } catch (e) {}
    };
    const waitPolling = async (sec) => {
      const end = Date.now() + sec * 1000;
      while (Date.now() < end - 30) {
        const s = hr(); const v = await wd.execute('const e = window.__player && window.__player.el; return [window.__rph.now(), window.playerControl.state(), document.visibilityState, e && typeof e.webkitAudioDecodedByteCount === "number" ? e.webkitAudioDecodedByteCount : null, e ? e.currentTime : null];'); const r = hr();
        polls.push({ sendNs: s, recvNs: r, pageMs: v[0], state: v[1], vis: v[2], ...(v[3] != null ? { adb: v[3], elCt: v[4] } : {}) });
        if (Date.now() - lastTraceGrab > 3000) await grabTrace();
        if (soak && (!memSamples.length || Date.now() - memSamples[memSamples.length - 1].at > 30000)) memSamples.push(await sampleMemory(wd, v[1]));
        await sleep(Math.min(250, Math.max(0, end - Date.now() - 20)));
      }
    };
    const mediaArg = soakTracks ? '/media/1' : T.absUrl ? base + '/media/0' : '/media/0';
    const windowEvents = [], memSamples = [], endInfo = {};
    let startInfo = null;
    log(`running ${name} on ${engine}, seed ${seed}${T.external ? ' (external page, PEQ ' + (peq ? 'on' : 'off') + ')' : ''}: ${scen.steps.length} steps`);
    for (const st of scen.steps) {
      if (aborting) throw new Error('interrupted');
      if (st.wait !== undefined) { await waitPolling(st.wait); continue; }
      if (st.do === 'load') {
        await command('load', [mediaArg]);
        const t0 = Date.now();
        for (;;) { const s = await wd.execute('return window.playerControl.state();'); if (s && s.ready) break; if (Date.now() - t0 > 90000) throw new Error('page never became ready'); await sleep(100); }
        continue;
      }
      if (st.do === 'loadPlay') {   // load at a saved position and play the moment load() resolves (lib/startseek.mjs)
        const opts = { startIndex: st.startIndex, startAt: st.startAt };
        await command('loadPlay', [mediaArg, opts], st.via || null);
        const me = sent[sent.length - 1];
        startInfo = { loadSeq: me.seq, playSeq: me.seq + ':play', globalPos: +(trackOffset(st.startIndex) + st.startAt).toFixed(3), opts };
        const t0 = Date.now();
        for (;;) {
          const got = await wd.execute('const l = window.__rph.log; for (let i = l.length - 1; i >= 0; i--) if (l[i].seq === arguments[0]) return l[i]; for (let i = l.length - 1; i >= 0; i--) if (l[i].seq === arguments[1] && l[i].err) return { loadErr: l[i].err }; return null;', [startInfo.playSeq, me.seq]);
          if (got && got.loadErr) throw new Error('load failed in the page: ' + got.loadErr);
          // the play runs in the page when load() resolves: its bracket is from the load command to now
          if (got) { sent.push({ seq: startInfo.playSeq, type: 'play', args: [], sendNs: me.sendNs, recvNs: hr(), synthetic: true }); break; }
          if (Date.now() - t0 > 90000) throw new Error('load() did not resolve within 90 s');
          await sleep(50);
        }
        continue;
      }
      if (st.do === 'waitPlaying') {   // until the page reports a moving clock (or the timeout)
        const t0 = Date.now(); let prev = null, moving = false;
        for (;;) {
          await waitPolling(0.3);
          const s = polls.length ? polls[polls.length - 1].state : null;
          if (s && !s.paused && prev !== null && s.currentTime > prev + 0.1) { moving = true; break; }
          prev = s && !s.paused ? s.currentTime : null;
          if (Date.now() - t0 > (st.timeout || 10) * 1000) { log('waitPlaying: the page clock did not move within ' + (st.timeout || 10) + ' s'); break; }
        }
        if (startInfo) startInfo.pageClock = { moving, afterMs: Date.now() - t0, at: polls.length ? polls[polls.length - 1].state.currentTime : null };
        continue;
      }
      if (st.do === 'endState') {   // the page 4 s after the natural end of the playlist
        await grabTrace();
        const v = await wd.execute('return [window.__rph.now(), window.playerControl.state(), document.visibilityState];');
        (endInfo.states ||= {})[st.label || 'atEnd'] = { state: v[1], pageMs: v[0], vis: v[2] };
        if (!endInfo.state) { endInfo.state = v[1]; endInfo.pageMs = v[0]; endInfo.vis = v[2]; endInfo.hostNs = String(hr()); }
        continue;
      }
      if (st.do === 'minimize') { const t = hr(); try { await wd.minimize(); windowEvents.push({ hostNs: String(t), what: 'minimize' }); } catch (e) { windowEvents.push({ hostNs: String(t), what: 'minimize failed: ' + e.message }); log('could not minimize: ' + e.message); } continue; }
      if (st.do === 'restore') { const t = hr(); try { await wd.setRect({ width: 1200, height: 900 }); windowEvents.push({ hostNs: String(t), what: 'restore' }); } catch (e) { windowEvents.push({ hostNs: String(t), what: 'restore failed: ' + e.message }); } continue; }
      if (st.do === 'seekGlobal') {   // a timeline position inside the current track
        const v = await wd.execute('return window.playerControl.state();');
        const local = st.to - trackOffset(v.index);
        if (local < 0 || local > (v.duration || 1e9) - 5) { log(`seekGlobal ${st.to}: not inside the current track (index ${v.index}); skipped`); continue; }
        await command('seek', [+local.toFixed(3)]); sent[sent.length - 1].globalTo = st.to; continue;
      }
      if (st.do === 'seekLocal') {
        // a track-local target in whatever track is playing, possibly far past the buffered audio, near the
        // end (fromEnd) or past it (pastEnd). The engine clamps to duration - 0.3 s (CONTROL_INTERFACE §3a,
        // M11), so that is where the sound must land; past the end it then switches on by itself.
        const v = await wd.execute('return window.playerControl.state();');
        const dur = v.duration || 1e9;
        const to = st.fromEnd !== undefined ? dur - st.fromEnd : st.pastEnd !== undefined ? dur + st.pastEnd : st.to;
        const lands = Math.max(0, Math.min(dur - 0.3, to));
        await command('seek', [+to.toFixed(3)]);
        Object.assign(sent[sent.length - 1], { globalTo: trackOffset(v.index) + lands, local: { index: v.index, to: +to.toFixed(3), lands: +lands.toFixed(3), duration: dur, label: st.label || null } });
        if (st.startSeek !== undefined) sent[sent.length - 1].startSeek = st.startSeek;
        if (st.check) sent[sent.length - 1].check = st.check;
        if (st.endSeek) Object.assign(endInfo, { lastIndex: v.index, lastTrackStart: trackOffset(v.index), endPos: trackOffset(v.index) + dur, endSeekSeq: sent[sent.length - 1].seq });
        continue;
      }
      if (st.do === 'seekAbs') {   // absolute position in the (single, long) track
        await command('seek', [st.to]); sent[sent.length - 1].globalTo = st.to; continue;
      }
      if (st.do === 'seekRel') {   // track-local seek; the global source position is recorded for the analysis
        const v = await wd.execute('return window.playerControl.state();');
        const local = Math.max(0, Math.min((v.duration || 1e9) - 5, v.currentTime + st.delta));
        await command('seek', [+local.toFixed(3)]);
        sent[sent.length - 1].globalTo = trackOffset(v.index) + local;
        continue;
      }
      await command(st.do === 'peq' ? 'setPeq' : st.do, st.args || []);
      if (st.replay) endInfo.replaySeq = sent[sent.length - 1].seq;
      if (st.trial) sent[sent.length - 1].trial = st.trial;
      if (st.check) sent[sent.length - 1].check = st.check;
      if (st.afterPausedSeek !== undefined) { const ps = [...sent].reverse().find((x) => x.type === 'seek'); Object.assign(sent[sent.length - 1], { afterPausedSeek: st.afterPausedSeek, target: ps ? ps.globalTo : null, cmdPageMs: null }); try { const v = await wd.execute('return [document.visibilityState, window.__rph.now()];'); sent[sent.length - 1].vis = v[0]; } catch (e) {} }
      if (st.do === 'peq') {   // was the change deferred (engine 3fa9ae0+: state().peqDeferred), and was the page visible?
        try { const v = await wd.execute('const s = window.playerControl.state(); return [s.peqDeferred === undefined ? null : s.peqDeferred, document.visibilityState, window.__rph.now()];'); Object.assign(sent[sent.length - 1], { peqDeferred: v[0], vis: v[1], checkedPageMs: v[2] }); } catch (e) {}
      }
    }
    await calibrate(15);
    await grabTrace();
    try { fs.writeFileSync(path.join(dir, 'trace.json'), JSON.stringify(pageTrace, null, 0)); } catch (e) {}
    result.pageTrace = { entries: pageTrace.length, file: pageTrace.length ? 'trace.json' : null };
    const visEnd = await visAt(), screenEnd = screenState(buildTool);
    const visCounts = polls.reduce((m, p) => { m[p.vis || 'unknown'] = (m[p.vis || 'unknown'] || 0) + 1; return m; }, {});
    result.pageVisibility = { start: visStart, end: visEnd, polls: visCounts, hidden: visStart === 'hidden' || visEnd === 'hidden' || (visCounts.hidden || 0) > 0, keptAwake: !!(awake && awake.active), screen: { start: screenStart, end: screenEnd } };
    if (result.pageVisibility.hidden) log('page was hidden during the run (' + JSON.stringify({ start: visStart, end: visEnd, polls: visCounts, locked: screenEnd.screenLocked, displayAwake: screenEnd.anyAwake, screenSaver: screenEnd.screenSaver }) + '): visibility-dependent checks are not applicable');
    const pageLog = await wd.execute('return window.__rph.log;');
    const pageErrors = await wd.execute('return window.__rph.errors;');
    await sleep(500);
    result.recorderExit = await rec.stop(); rec = null;
    const quiet = await silencePage();
    // Clock fit from calibration and poll brackets (polls also carry page time).
    const samples = clockSamples.concat(polls.map((p) => ({ sendNs: p.sendNs, recvNs: p.recvNs, pageMs: p.pageMs })));
    const fit = fitPageClock(samples, env.res);
    result.pageClock = { ...fit, theta: undefined };
    const commands = [], cmdErrors = [], cmdOfSeq = new Map();
    const peqApplies = deferredPeqApplies(sent, pageLog, pageTrace);
    for (const c of sent) {
      const pl = pageLog.find((x) => x.seq === c.seq);
      // the play issued when load() resolves (loadPlay) still counts when its promise is rejected: an engine
      // restart pauses the element (AbortError) and the play goes ahead; the rejection is kept as a note
      if (pl && pl.err && c.synthetic && startInfo && c.seq === startInfo.playSeq) startInfo.playRejected = pl.err;
      else if (!pl || pl.err) { cmdErrors.push({ seq: c.seq, type: c.type, err: pl ? pl.err : 'command never ran in the page' }); continue; }
      if (c.type === 'previous') continue;   // a track change the analysis does not model: judged by the play after it (lib/review3.mjs)
      const hostNs = pl.t * 1e6 - fit.theta(c.sendNs);
      const bracket = Number(c.recvNs - c.sendNs) / 1e6;
      const type = c.type === 'setPeq' ? 'peq' : c.type === 'loadPlay' ? 'load' : c.type;
      const args = type === 'seek' ? { to: c.globalTo ?? c.args[0] } : type === 'peq' ? peqCommandArgs(c, peqApplies, (ms) => ms * 1e6 - fit.theta(c.sendNs)) : type === 'load' ? { startAt: c.type === 'loadPlay' && startInfo ? startInfo.globalPos : 0 } : {};
      // sanity: the page time must fall inside the click bracket (within the fit uncertainty)
      const inside = hostNs >= Number(c.sendNs) - fit.uncMs * 1e6 && hostNs <= Number(c.recvNs) + fit.uncMs * 1e6;
      if (c.seq === endInfo.replaySeq) endInfo.replayHostNs = hostNs;
      if (c.seq === endInfo.endSeekSeq) endInfo.endSeekPageMs = pl.t;
      cmdOfSeq.set(c.seq, commands.length);
      commands.push({ type, args, hostNs, uncMs: +fit.uncMs.toFixed(3), clickBracketMs: +bracket.toFixed(2), insideBracket: inside, ...(pl.done && pl.done - pl.t > 5 ? { tookMs: +(pl.done - pl.t).toFixed(1) } : {}) });
    }
    const runLog = {
      // soak: the page reports the track-local position; the timeline is global (track k starts at k*T)
      commands, polls: polls.filter((p) => p.state && p.state.currentTime != null && !p.state.paused).map((p) => ({ hostNs: p.pageMs * 1e6 - fit.theta(p.sendNs), currentTime: p.state.currentTime + (soakTracks ? trackOffset(p.state.index) : 0), uncMs: fit.uncMs })),
      profiles: peq ? pageProfiles : {}, initialPeq: scen.initialPeq, startAt: 0, peqMode: 'absolute',
      ...(soakTracks ? { spec: soakTracks.spec, soak: { tracks: soakTracks.tracks, trackSeconds: soakTracks.trackSeconds, ...(soakTracks.switchPositions ? { switchPositions: soakTracks.switchPositions, fileStartTransientMs: soakTracks.fileStartTransientMs || null } : {}), ...(endInfo.endPos != null && endInfo.replayHostNs != null ? { endCheck: { endPos: endInfo.endPos, lastTrackStart: endInfo.lastTrackStart, replayHostNs: endInfo.replayHostNs } } : {}) }, windowEvents, visibility: polls.map((p) => ({ hostNs: p.pageMs * 1e6 - fit.theta(p.sendNs), vis: p.vis, index: p.state && p.state.index })) } : {})
    };
    fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify({ target: { name, external: !!T.external, peq, notApplicable, url: T.absUrl || T.url, page: T.page || null }, clockSamples: samples.map((x) => ({ sendNs: String(x.sendNs), recvNs: String(x.recvNs), pageMs: x.pageMs })), scenario: scen, sent: sent.map((x) => ({ ...x, sendNs: String(x.sendNs), recvNs: String(x.recvNs) })), pageLog, pageErrors, pageClock: { ...fit, theta: undefined }, runLog, ...(startInfo ? { startInfo } : {}), decodedBytes: polls.filter((p) => p.adb != null).map((p) => ({ pageMs: p.pageMs, adb: p.adb, elCt: p.elCt, paused: p.state ? p.state.paused : null })), decodedBytesAvailable: polls.some((p) => p.adb != null) }, null, 1));
    if (quiet) { restoreAudio(); routed = false; }
    else log('WARNING: could not confirm the page stopped; the output is left on ' + device);
    log('analyzing ' + path.join(dir, 'recording.wav'));
    if (soakTracks) {   // too long for one pass: windowed analysis
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8'));
      // PEQ changes with a review-3 verdict (judged by the PEQ gates there); faults attributed to other switches stay steady
      const peqJudged = new Set(scen.review3 ? sent.filter((x) => x.check && x.check.kind === 'peq' && cmdOfSeq.has(x.seq)).map((x) => cmdOfSeq.get(x.seq)) : []);
      const sk = analyzeSoak(path.join(dir, 'recording.wav'), meta, runLog, { log, peqJudged });
      fs.writeFileSync(path.join(dir, 'soak.json'), JSON.stringify(sk, null, 1));
      // a long recording (10 min or more: 115 MB per 10 min, 3.2 GB overnight) is deleted once analysed,
      // unless --keep-recording; the analysis (soak.json), commands, trace and recorder stamps stay
      const recMin = sk.summary.recordedS / 60;
      if (recMin >= 10 && !soak.keepRecording) {
        try { const wavPath = path.join(dir, 'recording.wav'), bytes = fs.statSync(wavPath).size; fs.unlinkSync(wavPath); result.recordingDeleted = { bytes, minutes: +recMin.toFixed(1), why: 'long recording, analysed (soak.json); --keep-recording keeps it' }; log(`recording deleted after the analysis (${(bytes / 1e9).toFixed(2)} GB, ${recMin.toFixed(0)} min; --keep-recording keeps it)`); } catch (e) { log('could not delete the recording: ' + e.message); }
      }
      if (scen.review3) {
        // PEQ checks: the profile identified frame by frame over the whole (short) recording, since the soak
        // analysis judges a PEQ change only up to the next command (a deferred change runs later)
        let peqFrames = null;
        if (scen.review3 === 'peqseek') { try { const a2 = analyze(readWav(path.join(dir, 'recording.wav')), meta, { ...runLog, __debugPeq: true }); peqFrames = (a2.peq && a2.peq.frames) || null; } catch (e) { log('PEQ frame analysis failed: ' + e.message); } }
        const v = judgeReview3({ sk, cmdOfSeq, sent, trace: pageTrace, pageLog, startInfo, kind: scen.review3, peqFrames });
        if (result.pageVisibility.hidden && scen.review3 !== 'peqseek') { v.ok = false; v.problems.unshift('page was hidden during the run'); }
        fs.writeFileSync(path.join(dir, 'review3.json'), JSON.stringify(v, null, 1));
        result.review3 = v;
        log(`review3 ${scen.review3}: ` + (v.ok ? 'ok' : 'PROBLEMS: ' + v.problems.join('; ')) + ' ' + JSON.stringify(v.checks.map((c) => [c.kind, c.errorMs ?? c.latencyMs ?? null, c.ok])));
      }
      if (scen.pauseSeek) {   // every play after a seek while paused: heard at the target, and for how long
        const cyc = [];
        const traj = sk.trajectories.slice().sort((a, b) => a.recStart - b.recStart);
        for (const x of sent.filter((y) => y.afterPausedSeek !== undefined)) {
          const i = cmdOfSeq.get(x.seq); if (i === undefined) { cyc.push({ n: x.afterPausedSeek, note: 'command did not run' }); continue; }
          const t = sk.commandRecS[i], tNext = sk.commandRecS.filter((v) => v > t + 0.01).sort((a, b) => a - b)[0] ?? Infinity;
          const g = traj.find((q) => q.recStart >= t - 0.2 && q.recStart < Math.min(tNext, t + 5));
          const heardS = g ? Math.min(g.recEnd, tNext) - g.recStart : 0;
          const ev = (sk.events || []).find((e) => e.ci === i);
          const pl = pageLog.find((y) => y.seq === x.seq), nxt = sent[sent.indexOf(x) + 1], pl2 = nxt ? pageLog.find((y) => y.seq === nxt.seq) : null;
          const inPlay = polls.filter((p) => p.adb != null && pl && p.pageMs > pl.t + 1500 && (!pl2 || p.pageMs < pl2.t - 200));
          const adbRate = inPlay.length > 1 ? Math.round((inPlay[inPlay.length - 1].adb - inPlay[0].adb) / ((inPlay[inPlay.length - 1].pageMs - inPlay[0].pageMs) / 1000)) : null;
          cyc.push({ n: x.afterPausedSeek, vis: x.vis || null, target: x.target, heard: !!g, decodedBytesPerS: adbRate, startedAt: g ? +g.posStart.toFixed(3) : null, errorMs: g && x.target != null ? +((g.posStart - x.target) * 1000).toFixed(1) : null, latencyMs: g ? +((g.recStart - t) * 1000).toFixed(0) : null, heardS: +heardS.toFixed(1), playedForS: Number.isFinite(tNext) ? +(tNext - t).toFixed(1) : null, analyzer: ev ? { kind: ev.kind, posErrorMs: ev.posErrorMs, latencyMs: ev.latencyMs } : null });
        }
        const bad = cyc.filter((c) => !c.heard || c.latencyMs > 1000 || (c.playedForS && c.heardS < c.playedForS - 1) || (c.errorMs != null && Math.abs(c.errorMs) > 60));
        result.pauseSeek = { ok: bad.length === 0 && cyc.length > 0, cycles: cyc, problems: bad.map((c) => `cycle ${c.n} (${c.vis}): ` + (!c.heard ? 'no sound after the play' + (c.decodedBytesPerS != null ? ` (decoded ${c.decodedBytesPerS} B/s)` : '') : c.latencyMs > 1000 ? `sound only ${c.latencyMs} ms after the play` : c.heardS < (c.playedForS || 0) - 1 ? `sound for ${c.heardS} s of ${c.playedForS} s` : `started ${c.errorMs} ms from the target`)) };
        log('seek while paused, then play: ' + (result.pauseSeek.ok ? 'ok' : 'PROBLEMS: ' + result.pauseSeek.problems.join('; ')) + ' ' + JSON.stringify(cyc.map((c) => [c.n, c.vis, c.errorMs, c.latencyMs, c.heardS, c.decodedBytesPerS])));
      }
      if (scen.startSeek && startInfo) {
        const v = judgeStartSeek({ sk, runLog, cmdOfSeq, sent, pageLog, trace: pageTrace, start: startInfo, pageErrors, pcm: backend ? { info: apiStats.info, segments: apiStats.byStatus, first: apiStats.first } : null });
        if (result.pageVisibility.hidden) { v.ok = false; v.problems.unshift('page was hidden during the run (not a valid run of this check)'); }
        fs.writeFileSync(path.join(dir, 'startseek.json'), JSON.stringify(v, null, 1));
        result.startSeek = v;
        log('start from a saved position + seeks while playing: ' + (v.ok ? 'ok' : 'PROBLEMS: ' + v.problems.join('; ')));
      }
      if (endInfo.state) {
        // page side of the end: state 4 s after the end, and what the engine traced from the end seek to the replay
        const from = endInfo.endSeekPageMs ?? -Infinity, to = endInfo.pageMs ?? Infinity;
        const after = pageTrace.filter((e) => e.tPage != null && e.tPage >= from && e.tPage <= to);
        const st = endInfo.state, rec = sk.summary.ending || {};
        const page = { ended: st.ended ?? null, paused: st.paused ?? null, status: st.status ?? null, currentTime: st.currentTime, index: st.index, vis: endInfo.vis,
          stuck: after.filter((e) => e.type === 'stuck').length, buffering: after.filter((e) => e.type === 'status' && e.status === 'buffering').length,
          endedTrace: after.filter((e) => e.type === 'ended' || e.type === 'eos.again').map((e) => e.type) };
        const problems = [];
        if (page.ended !== true) problems.push('state().ended is ' + page.ended + ' after the end');
        if (page.paused !== true) problems.push('state().paused is ' + page.paused + ' after the end');
        if (page.stuck) problems.push(page.stuck + ' stuck entr' + (page.stuck > 1 ? 'ies' : 'y') + ' in the trace after the end');
        if (page.buffering) problems.push('status buffering after the end');
        // after the pause at the end, a trip to the background and back: still ended and paused, at the end,
        // and no restart / stuck / buffering in between (cc09bc3)
        const pb = endInfo.states && endInfo.states.afterPauseBackground;
        if (pb) {
          const between = pageTrace.filter((e) => e.tPage != null && e.tPage > endInfo.pageMs && e.tPage <= pb.pageMs);
          const durLast = st.duration || null;
          page.afterPauseBackground = { ended: pb.state.ended ?? null, paused: pb.state.paused ?? null, status: pb.state.status ?? null, currentTime: pb.state.currentTime, vis: pb.vis,
            restart: between.filter((e) => e.type === 'restart').length, stuck: between.filter((e) => e.type === 'stuck').length, buffering: between.filter((e) => e.type === 'status' && e.status === 'buffering').length, traceTypes: [...new Set(between.map((e) => e.type))] };
          const q = page.afterPauseBackground;
          if (q.ended !== true) problems.push('after pause + background: state().ended is ' + q.ended);
          if (q.paused !== true) problems.push('after pause + background: state().paused is ' + q.paused);
          if (durLast && !(q.currentTime >= durLast - 0.5)) problems.push('after pause + background: position ' + q.currentTime + ', not at the end (' + durLast + ')');
          if (q.restart) problems.push('after pause + background: ' + q.restart + ' restart(s) in the trace');
          if (q.stuck) problems.push('after pause + background: stuck in the trace');
          if (q.buffering) problems.push('after pause + background: status buffering');
        }
        problems.push(...endingRecordingProblems(sk.summary.ending));
        result.ending = { ok: problems.length === 0, problems, page, recording: rec };
        log('end of playlist: ' + (problems.length ? 'PROBLEMS: ' + problems.join('; ') : 'ok (ended, paused, no buffering/stuck, end intact, replay at the last track start)'));
      }
      result.soakVerdict = soakVerdict(sk, { review3: result.review3, ending: result.ending, startSeek: result.startSeek, pauseSeek: result.pauseSeek },
        { expected: expectedSoakVerdicts(scen, runLog), commandErrors: soakCommandErrors(sent, pageLog, { startInfo, review3: scen.review3 || null }) });
      Object.assign(result, { finishedAt: new Date().toISOString(), commandErrors: cmdErrors, pageErrors, soakVerdict: result.soakVerdict, ...(result.ending ? { ending: result.ending } : {}), ...(result.startSeek ? { startSeek: result.startSeek } : {}), ...(result.pauseSeek ? { pauseSeek: result.pauseSeek } : {}), ...(result.review3 ? { review3: result.review3 } : {}), soak: { ...sk.summary, pageVisibility: result.pageVisibility, source: backend ? 'backend PCM' : 'whole-file decode', pcmRequests: backend ? apiStats : null, backendPrepared: backend ? backend.prepared : null, memory: memSamples } });
      return result;
    }
    const recording = readWav(path.join(dir, 'recording.wav'));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8'));
    const a = analyze(recording, meta, scen.peqRace ? { ...runLog, __debugPeq: true } : runLog);
    a.pageVisibility = result.pageVisibility;
    if (scen.peqRace) {
      const cmdIndexOfSeq = new Map(); let ci = 0;
      for (const c of sent) { const pl = pageLog.find((x) => x.seq === c.seq); if (!pl || pl.err) continue; cmdIndexOfSeq.set(c.seq, ci++); }
      const pr = judgePeqRace({ a, sent, cmdIndexOfSeq, pageLog, trace: pageTrace });
      fs.writeFileSync(path.join(dir, 'peqrace.json'), JSON.stringify(pr, null, 1));
      result.peqRace = pr.summary;
      log('PEQ race: ' + JSON.stringify(pr.summary));
      if (a.peq) { delete a.peq.frames; delete a.peq.expect; }
    }
    if (cmdErrors.length) { a.valid = false; a.invalidReasons.push('commands failed in the page: ' + JSON.stringify(cmdErrors.slice(0, 5))); }
    if (!fit.consistent) (a.notes ||= []).push(`page clock: ${fit.bracketViolations} bracket(s) disagree with the fitted line by up to ${fit.maxViolationMs} ms (folded into the uncertainty)`);
    const outside = commands.filter((c) => !c.insideBracket).length;
    if (outside) { a.valid = false; a.invalidReasons.push(outside + ' command page time(s) fall outside their WebDriver call bracket'); }
    const scoring = { notApplicable, requiredChecks: peq ? ['peq.latency_ms'] : [], platform: 'mac' };
    const sc = score(a, scoring);
    fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(a, null, 1));
    fs.writeFileSync(path.join(dir, 'score.json'), JSON.stringify(sc, null, 1));
    // M15 grid model per run (recording + trace): L interval, residuals, and the engine's anchor.grid decisions
    // when the page has the grid anchor on (capabilities.grid); scored configuration recorded with the run
    const gridCap = env.capabilities && env.capabilities.grid;
    result.anchorConfig = gridCap && gridCap.on ? 'grid' : 'drain';
    try { result.gridCheck = gridCheck({ a, trace: pageTrace, configuredL: gridCap && gridCap.L ? gridCap.L : 112.5 }); if (result.gridCheck.warning) log('grid check: ' + result.gridCheck.warning); } catch (e) { log('grid check failed: ' + e.message); }
    Object.assign(result, { finishedAt: new Date().toISOString(), commandErrors: cmdErrors, pageErrors, scoring, score: sc, analysisSummary: summarize(a) });
    return result;
  } finally {
    if (awake) awake.stop();
    if (aborting) await cleanupPromise;      // exits the process when done
    else await cleanup();
    process.removeListener('SIGINT', onSig); process.removeListener('SIGTERM', onSig);
  }
}

/** Safari web content processes' RSS (MB) and the page's own memory report if it has one. */
async function sampleMemory(wd, state) {
  let rss = [];
  try { for (const line of execFileSync('/bin/ps', ['-axo', 'rss=,command=']).toString().split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(line); if (m && /com\.apple\.WebKit\.WebContent/.test(m[2])) rss.push(Math.round(+m[1] / 1024)); } } catch (e) {}
  let own = null; try { own = await wd.execute('try { return window.playerControl.memory ? window.playerControl.memory() : null; } catch (e) { return null; }'); } catch (e) {}
  return { at: Date.now(), webContentRssMb: rss.sort((a, b) => b - a).slice(0, 3), page: own, pos: state ? state.currentTime : null, index: state ? state.index : null };
}

export function summarize(a) {
  const ev = (k) => a.events.filter((e) => e.kind === k || (k === 'resume' && (e.kind === 'resume' || e.kind === 'resume_after_seek')));
  const stats = (arr) => { const v = arr.filter((x) => typeof x === 'number'); return v.length ? { n: v.length, min: Math.min(...v), median: median(v), max: Math.max(...v) } : null; };
  return {
    valid: a.valid, alignment: a.alignment,
    start: stats(ev('start').map((e) => e.latencyMs)),
    resumeLatency: stats(ev('resume').map((e) => e.latencyMs)), resumeStale: stats(ev('resume').map((e) => e.staleMs)),
    seekLatency: stats(ev('seek_playing').map((e) => e.latencyMs)), seekStale: stats(ev('seek_playing').map((e) => e.staleMs)),
    seekPosError: stats(ev('seek_playing').map((e) => e.posErrorMs)),
    pauseStop: stats(ev('pause').map((e) => e.stopMs)),
    peqLatency: stats(ev('peq').map((e) => e.latencyMs)), peqSilence: stats(ev('peq').map((e) => e.silenceMs)),
    dropouts: a.dropouts.length, dropoutMs: a.dropouts.reduce((s, d) => s + d.ms, 0), jumps: a.jumps.length, garbled: a.garbled.length,
    pops: a.pops.events.length, clipping: a.clipping.samples, drift: a.drift.maxAbsPpm, syncOffset: { median: a.syncOffsets.medianMs, maxAbs: a.syncOffsets.maxAbsMs }
  };
}

/**
 * Re-run analysis and scoring on a stored run directory (after analyzer changes). Relative gates need
 * a native baseline: pass the stored native run directories of the same invocation (baselineDirs);
 * they are re-analyzed with the current analyzer too.
 */
export function reanalyze(dir, { baselineDirs = [] } = {}) {
  const load = (d) => {
    const c = JSON.parse(fs.readFileSync(path.join(d, 'commands.json'), 'utf8'));
    const a = analyze(readWav(path.join(d, 'recording.wav')), JSON.parse(fs.readFileSync(path.join(d, 'recorder.json'), 'utf8')), c.runLog);
    const errs = (c.pageLog || []).filter((x) => x.err);
    if (errs.length) { a.valid = false; a.invalidReasons.push('commands failed in the page'); }
    return { c, a };
  };
  const { c, a } = load(dir);
  const name = c.target ? c.target.name : path.basename(dir).replace(/^.*?Z-/, '').replace(/-(safari|wkwebview)-s\d+$/, '');
  const T = TARGETS[name] || {};
  const peq = c.target ? c.target.peq : !!T.peq;
  const notApplicable = c.target ? c.target.notApplicable : (T.notApplicable || []);
  const baseline = baselineDirs.length ? computeBaseline(baselineDirs.map((d) => load(d).a), baselineDirs) : null;
  const sc = score(a, { notApplicable, requiredChecks: peq ? ['peq.latency_ms'] : [], baseline: baseline && baseline.runs ? baseline : null, platform: 'mac' });
  fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(a, null, 1));
  fs.writeFileSync(path.join(dir, 'score.json'), JSON.stringify(sc, null, 1));
  return { dir, score: sc, analysisSummary: summarize(a), analysis: a };
}
