// Layer 3: iPhone Safari. Two probes, then (if both work) the same scenario as on the Mac:
//  1. safaridriver can open a session on a USB-paired iPhone (platformName iOS);
//  2. tools/iosaudio.swift can capture the iPhone's audio output over USB (CoreMediaIO).
// The page is served on the Mac's LAN address so the phone can reach it. The tone is played at
// --level dB (default -20) because this path can reach a real speaker or AirPods; nothing at full
// level is played before a low-level run has come back clean.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { WebDriver } from './webdriver.mjs';
import { startServer } from './server.mjs';
import { ensureTones, FORMATS } from './tones.mjs';
import { withLevel } from './signal.mjs';
import { makeScenario } from './scenario.mjs';
import { TARGETS } from './targets.mjs';
import { PROFILES } from './profiles.mjs';
import { readWav } from './wav.mjs';
import { analyze } from './analyze.mjs';
import { score, computeBaseline } from './score.mjs';
import { measureOutput, judgeOutput, fromInterleaved, expectedPeakDbfs } from './outputcheck.mjs';
import { compactChecks, targetRows, markdown } from './report.mjs';
import { buildTool, fitPageClock, gitInfo, RUNS, summarize, routeAudio, startRecorder, restoreAudio, currentOutput, startDriver as startMacDriver } from './mac.mjs';
import { micLevels } from './miclevels.mjs';
import { ensureSoakTracks, ensureLongTrack } from './tones.mjs';
import { startBackend } from './backend.mjs';
import { analyzeSoak } from './soak.mjs';

const hr = () => process.hrtime.bigint();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lanAddress() {
  for (const ifc of ['en0', 'en1', 'en2', 'en3', 'en4', 'en5', 'en6', 'en7', 'en8']) {
    try { const a = execFileSync('/usr/sbin/ipconfig', ['getifaddr', ifc]).toString().trim(); if (a) return a; } catch (e) {}
  }
  return null;
}

// Every safaridriver this process starts is killed if the process is told to stop, so an interrupted
// run never leaves a session holding the phone (2026-11-16: an orphaned driver blocked the user).
const DRIVERS = new Set();
let sigHooked = false;
function hookSignals() {
  if (sigHooked) return; sigHooked = true;
  const bye = (sig) => { for (const p of DRIVERS) { try { p.kill(); } catch (e) {} } process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGTERM', () => bye('SIGTERM')); process.once('SIGINT', () => bye('SIGINT'));
  process.once('exit', () => { for (const p of DRIVERS) { try { p.kill(); } catch (e) {} } });
}
async function startDriver(port) {
  hookSignals();
  const proc = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: 'ignore' });
  DRIVERS.add(proc); proc.on('exit', () => DRIVERS.delete(proc));
  const wd = new WebDriver('http://127.0.0.1:' + port);
  for (let i = 0; i < 50; i++) { try { await wd.status(); return { wd, proc }; } catch (e) { await sleep(100); } }
  proc.kill(); throw new Error('safaridriver did not start');
}

export async function probeDevice({ log = console.error, run = true, seed = 1, level = -20, targets = ['native'], repeat = 1, audio = 'usb' } = {}) {
  const probes = {};
  const blocked = [];
  // Probe 2: can the iPhone's output be captured over USB? Start a real capture (a separate `list`
  // process would switch screen-capture mode off again on exit and hide the device for a while).
  // Capture also has to be running before the WebDriver session: enabling it makes the iPhone
  // re-enumerate on USB, which drops a session made earlier.
  probes.audioCapture = { ok: false };
  let cap = null;
  if (audio === 'airplay') probes.audioCapture = { ok: true, note: 'AirPlay to this Mac: no USB capture' };
  else try { cap = await startCapture(null, path.join(RUNS, 'probe-capture.wav'), path.join(RUNS, 'probe-capture.json')); probes.audioCapture.ok = true; }
  catch (e) { probes.audioCapture.error = e.message.trim(); blocked.push('no iPhone audio capture: ' + e.message.trim() + ' (connect by USB, unlock, trust this Mac; allow camera access for the terminal app on first use)'); }
  let drv = null;
  try {
    drv = await startDriver(4900 + Math.floor(Math.random() * 90));
    try {
      const v = await drv.wd.newSession({ platformName: 'iOS', 'safari:deviceType': 'iPhone', 'safari:useSimulator': false });
      await drv.wd.navigate('about:blank');
      const ua = await drv.wd.execute('return navigator.userAgent;');
      probes.webdriver = { ok: true, browserVersion: v.capabilities.browserVersion, platformVersion: v.capabilities['safari:platformVersion'], userAgent: ua, withCaptureActive: !!cap };
    } catch (e) {
      probes.webdriver = { ok: false, error: e.message.replace(/\(0000[0-9A-F-]+\)/g, '(UDID)') };
      blocked.push('safaridriver cannot use the iPhone: ' + probes.webdriver.error.replace(/^WebDriver POST \/session: /, '') + ' — on the iPhone: Settings > Apps > Safari > Advanced > Web Inspector and Remote Automation on; connect by USB, unlock, trust this Mac');
    }
  } catch (e) { probes.webdriver = { ok: false, error: e.message }; blocked.push(e.message); }
  if (drv) { await drv.wd.close(); drv.proc.kill(); }
  if (cap) { const m = await cap.stop(); probes.audioCapture.recorded = m; probes.audioCapture.ok = !!(m && m.frames > 0); }
  if (blocked.length || !run) return { mode: 'device', ok: false, blocked: blocked.length ? blocked : null, probes, note: 'Xcode is not required for a physical device (man safaridriver: only simulators need it).' };
  return { mode: 'device', probes, audio, ...(await runDeviceTargets({ targets, seed, level, log, repeat, audio, checkFirstExternal: audio !== 'airplay' })) };
}

/**
 * Wait until safaridriver can open a session on the iPhone and the page is visible (the phone is
 * unlocked). Polls every `everyS` seconds for at most `maxMin` minutes. No capture is started here.
 */
export async function waitForDevice({ log = console.error, everyS = 20, maxMin = 30 } = {}) {
  const t0 = Date.now();
  for (let k = 1; ; k++) {
    let drv = null, why = null;
    try {
      drv = await startDriver(4900 + Math.floor(Math.random() * 90));
      const ok = await Promise.race([(async () => {
        await drv.wd.newSession({ platformName: 'iOS', 'safari:deviceType': 'iPhone', 'safari:useSimulator': false });
        await drv.wd.navigate('about:blank');
        return await drv.wd.execute('return document.visibilityState;');
      })(), sleep(45000).then(() => 'timeout')]);
      if (ok === 'visible') { log(`iPhone available after ${Math.round((Date.now() - t0) / 1000)} s (probe ${k})`); return { ok: true, waitedS: Math.round((Date.now() - t0) / 1000) }; }
      why = 'page ' + ok;
    } catch (e) { why = e.message.replace(/\(0000[0-9A-F-]+\)/g, '(UDID)').slice(0, 200); }
    finally { if (drv) { try { await drv.wd.close(); } catch (e) {} drv.proc.kill(); } }
    if (k === 1 || k % 5 === 0) log(`iPhone not available yet (${why}); retrying every ${everyS} s`);
    if (Date.now() - t0 > maxMin * 60000) return { ok: false, waitedS: Math.round((Date.now() - t0) / 1000), why };
    await sleep(everyS * 1000);
  }
}

/**
 * Wait until an iPhone has connected to this Mac's AirPlay receiver (an established inbound TCP
 * connection to the receiver port 7000), i.e. the user picked this Mac as the audio output. Read-only
 * (netstat); nothing is sent to the phone.
 */
export function airplayConnected() {
  try { return execFileSync('/usr/sbin/netstat', ['-an', '-p', 'tcp']).toString().split('\n').some((l) => /ESTABLISHED/.test(l) && /^\S+\s+\d+\s+\d+\s+\S+\.7000\s/.test(l)); } catch (e) { return false; }
}

export async function waitForAirplay({ log = console.error, maxMin = 30, everyS = 5 } = {}) {
  const t0 = Date.now(); let said = false;
  for (;;) {
    let conn = null;
    try { conn = execFileSync('/usr/sbin/netstat', ['-an', '-p', 'tcp']).toString().split('\n').find((l) => /ESTABLISHED/.test(l) && /^\S+\s+\d+\s+\d+\s+\S+\.7000\s/.test(l)); } catch (e) {}
    if (conn) { log('AirPlay receiver: an iPhone is connected (' + conn.trim().split(/\s+/)[4].replace(/\.\d+$/, '') + ')'); return { ok: true, waitedS: Math.round((Date.now() - t0) / 1000) }; }
    if (!said) { log('waiting for the iPhone to pick this Mac as its AirPlay output...'); said = true; }
    if (Date.now() - t0 > maxMin * 60000) return { ok: false };
    await sleep(everyS * 1000);
  }
}

/** Run targets x repeat on the iPhone, native baseline from the same invocation, compact summary. */
export async function runDeviceTargets({ targets, seed = 1, level = -20, log = console.error, repeat = 1, checkFirstExternal = true, audio = 'usb' }) {
  const results = [], outputChecks = [];
  let stopExternal = null;
  for (let k = 0; k < repeat; k++) for (const t of targets) {
    const T = typeof t === 'string' ? { name: t, ...TARGETS[t] } : t;
    if (T.external && stopExternal) { results.push({ target: T.name, run: k + 1, skipped: stopExternal }); continue; }
    let r;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { r = await runOnDevice({ T, seed, level, log, audio }); break; }
      catch (e) {
        log(`${T.name} run ${k + 1} attempt ${attempt} failed: ${e.message}`);
        if (e.guard) { r = { target: T.name, guardTripped: e.message, dir: e.dir }; stopExternal = T.external ? 'output guard tripped on ' + T.name : stopExternal; break; }
        if (attempt === 2) { r = { target: T.name, error: e.message }; break; }
        const w = await waitForDevice({ log, maxMin: 10 }); if (!w.ok) { r = { target: T.name, error: e.message + '; device did not come back' }; break; }
      }
    }
    r.run = k + 1; results.push(r);
    if (r.output) outputChecks.push({ target: T.name, run: k + 1, ...r.output });
    // Output check: the first run of an external page is checked before anything is scored or run again.
    if (checkFirstExternal && T.external && k === 0 && r.output && !r.output.verdict.ok) { stopExternal = 'output check failed on the first run: ' + r.output.verdict.problems.join('; '); log('STOP: ' + stopExternal); }
  }
  const natives = results.filter((r) => r.target === 'native' && r.analysis);
  const baseline = natives.length ? computeBaseline(natives.map((r) => r.analysis), natives.map((r) => path.relative(RUNS, r.dir))) : null;
  for (const r of results) {
    if (!r.analysis) continue;
    r.score = score(r.analysis, { ...r.scoring, baseline: baseline && baseline.runs ? baseline : null, platform: 'iphone' });
    fs.writeFileSync(path.join(r.dir, 'score.json'), JSON.stringify(r.score, null, 1));
    r.checks = compactChecks(r.score);
  }
  const by = {};
  for (const r of results) if (r.score) (by[r.target] ||= []).push(r.score);
  const compact = {};
  for (const [name, scs] of Object.entries(by)) compact[name] = { runs: scs.length, okRuns: scs.filter((x) => x.ok).length, invalidRuns: scs.filter((x) => !x.valid).length, rows: targetRows(scs.filter((x) => x.valid)).map((row) => ({ ...row, delta: null })) };
  const md = markdown(compact, { at: new Date().toISOString() + ' (iPhone, level ' + level + ' dB, execute + webkit:alwaysAllowAutoplay: gesture rules not exercised; latencies uncalibrated, reported only)', ...gitInfo(), engine: 'iphone-safari', seed, repeat, baseline });
  return { ok: results.every((r) => r.score && r.score.ok), baseline, compact, markdown: md, outputChecks, stopped: stopExternal, results: results.map((r) => { const o = { ...r }; delete o.analysis; return o; }) };
}

/** Start iosaudio recording; resolves once capture runs and the USB re-enumeration has settled. */
async function startCapture(deviceId, wav, meta) {
  const rec = spawn(buildTool('iosaudio'), ['record', '--out', wav, '--meta', meta], { stdio: ['pipe', 'pipe', 'pipe'] });
  const capLog = []; const T0 = Date.now(); rec.stderr.on('data', (d) => { for (const l of String(d).split('\n')) if (l.startsWith('{')) capLog.push(((Date.now() - T0) / 1000).toFixed(1) + ' ' + l.slice(0, 300)); });
  rec.stdout.on('data', () => {});
  const exited = new Promise((r) => rec.on('exit', r));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('iosaudio did not start')), 60000);
    rec.stdout.on('data', (d) => { if (/"recording":true/.test(d)) { clearTimeout(t); resolve(); } if (/"error"/.test(d)) { clearTimeout(t); reject(new Error(String(d))); } });
    exited.then(() => { clearTimeout(t); reject(new Error('iosaudio exited')); });
  });
  // Wait until frames have flowed for 4 s with no disconnect (the iPhone re-enumerates after capture
  // mode is enabled; a WebDriver session made before that would be dropped).
  const t0 = Date.now();
  for (;;) {
    await sleep(500);
    const recent = capLog.filter((l) => /disconnected|reconnected|runtimeError/.test(l)).pop();
    const lastEventAge = recent ? (Date.now() - T0) / 1000 - parseFloat(recent) : (Date.now() - T0) / 1000;
    const fr = capLog.filter((l) => /"frames":\d+,"running"/.test(l)).map((l) => +/"frames":(\d+)/.exec(l)[1]);
    const flowing = fr.length >= 3 && fr[fr.length - 1] > fr[fr.length - 3];
    if (flowing && lastEventAge >= 4) break;
    if (Date.now() - t0 > 60000) throw new Error('iPhone capture did not stabilise within 60 s: ' + capLog.slice(-4).join(' | '));
  }
  return {
    rec, capLog, mark: (what) => capLog.push(((Date.now() - T0) / 1000).toFixed(1) + ' MARK ' + what),
    stop: async () => {
      try { rec.stdin.write('stop\n'); rec.stdin.end(); } catch (e) {}
      await Promise.race([exited, sleep(8000)]);
      try { const m = JSON.parse(fs.readFileSync(meta, 'utf8')); return { frames: m.frames, sampleRate: m.sampleRate, channels: m.channels }; } catch (e) { return null; }
    }
  };
}


/**
 * AirPlay audio path: the iPhone sends its audio to this Mac (AirPlay receiver, chosen once by the
 * user in Control Center); the Mac plays it on its default output, which is routed to BlackHole and
 * recorded. Independent of screen capture, so it keeps working with the phone locked. Latency is
 * seconds and not calibrated: analysis aligns by the page's own position reports (pathLatency).
 * The default output is restored only once the page is known to be paused or closed.
 */
async function startMacAudio(dir, maxSeconds = 600) {
  const device = 'BlackHole 2ch';
  // already on BlackHole (kept for the whole AirPlay round): do not touch it; routeAudio() would first
  // restore the previous device for a moment, and the phone's sound must never reach the speakers
  const route = currentOutput() === device ? { kept: true } : routeAudio(device);
  const out = currentOutput();
  if (out !== device) throw new Error(`default output is "${out}", not "${device}", after routing; refusing to record AirPlay audio`);
  const rec = startRecorder(path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json'), device, maxSeconds);
  await rec.waitFor(/"recording":true/, 10000);
  await sleep(1300);   // start markers into silence
  return { kind: 'airplay', route, capLog: [], mark: () => {}, rec, stop: async () => { await rec.stop(); return null; } };
}
const NO_GUARD = { tripped: null, stop: () => {}, transients: [], worst: () => null };

class GuardError extends Error { constructor(m, dir) { super(m); this.guard = true; this.dir = dir; } }

/**
 * Live output guard: every second, look at the newest audio in the growing capture file and stop the
 * run if the level is far above what --level should give or broadband noise appears.
 */
function startGuard(wav, level, log) {
  const exp = expectedPeakDbfs(level);
  let off = 44, tripped = null, worst = { peakDbfs: -200 };
  const transients = [];
  const iv = setInterval(() => {
    try {
      const size = fs.statSync(wav).size;
      if (size - off < 48000 * 8 * 0.25) return;
      const fd = fs.openSync(wav, 'r'); const len = Math.min(size - off, 48000 * 8) & ~7; const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd); off = size;
      const ch = fromInterleaved(buf, 2);
      const m = measureOutput(ch, 48000);
      if (m.peakDbfs > worst.peakDbfs) worst = m;
      // sustained loudness only: a short transient (e.g. the iPhone lock click when the side button is
      // pressed, which differs between L and R while the test tone is identical in both) is logged
      const lim = Math.pow(10, (exp + 12 + 8) / 20), win = 480;
      let loudMs = 0; for (let j = 0; (j + 1) * win <= ch[0].length; j++) { let pk = 0; for (let i = j * win; i < (j + 1) * win; i++) { const a = Math.abs(ch[0][i]); if (a > pk) pk = a; } if (pk > lim) loudMs += 10; }
      if (m.peakDbfs > exp + 12 + 8 && loudMs < 250) { transients.push({ at: new Date().toISOString(), peakDbfs: m.peakDbfs, loudMs }); log(`guard: short loud transient ${m.peakDbfs} dBFS for ${loudMs} ms (not stopping; e.g. a system click)`); }
      if (loudMs >= 250 || m.clippedSamples > 200) tripped = `guard: peak ${m.peakDbfs} dBFS for ${loudMs} ms (expected at most ${exp + 12} dBFS in the loud section)`;
      else if (m.audibleSeconds > 0.2 && (m.broadbandLongestMs >= 100 || (m.highBandRelDb.median !== null && m.highBandRelDb.median > -25))) tripped = `guard: broadband noise (high band median ${m.highBandRelDb.median} dB re signal, longest ${m.broadbandLongestMs} ms)`;
      if (tripped) { clearInterval(iv); log('OUTPUT GUARD TRIPPED: ' + tripped); }
    } catch (e) {}
  }, 1000);
  return { get tripped() { return tripped; }, worst: () => worst, transients, stop: () => clearInterval(iv) };
}

async function openPage(wd, base, T, log) {
  await wd.navigate(base + T.url);
  for (let i = 0; i < 50; i++) { if (await wd.execute('return document.readyState !== "loading";')) break; await sleep(100); }
  if (!(await wd.execute('return !!window.__rph;'))) await wd.execute(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'pages', 'rph-common.js'), 'utf8'));
  for (let i = 0; i < 300; i++) { if (await wd.execute('return !!(window.__rph && window.playerControl && (!window.playerControl.pageReady || window.playerControl.pageReady()));')) return; await sleep(100); }
  throw new Error('page did not expose window.playerControl within 30 s');
}

async function runOnDevice({ T, seed, level, log, audio = 'usb' }) {
  const name = T.name;
  const spec = withLevel(level);
  const tones = ensureTones(spec, log);
  const host = lanAddress();
  if (!host) throw new Error('no LAN address for the iPhone to reach');
  const dir = path.join(RUNS, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}-iphone${audio === 'airplay' ? '-airplay' : ''}-s${seed}`);
  fs.mkdirSync(dir, { recursive: true });
  const srv = await startServer({ media: path.join(tones.dir, FORMATS.wav48.file), mediaName: FORMATS.wav48.file, mediaType: 'audio/wav', host, extRoot: T.extRoot || null, onRequest: (r) => fs.appendFileSync(path.join(dir, 'server-requests.jsonl'), JSON.stringify(r) + '\n') });
  let cap = null, drv = null, guard = null, wd = null, closedOk = false;
  try {
    if (audio === 'airplay') { cap = await startMacAudio(dir); guard = NO_GUARD; }
    else { cap = await startCapture(null, path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json')); guard = startGuard(path.join(dir, 'recording.wav'), level, log); }
    cap.mark('driver start');
    drv = await startDriver(4900 + Math.floor(Math.random() * 90));
    wd = drv.wd;
    // iOS automation taps never complete (only pointerdown/touchstart arrive), so commands go through
    // execute script; alwaysAllowAutoplay stands in for the user gesture. Gesture requirements
    // (e.g. an engine calling el.play() outside a gesture after a seek or PEQ change) are therefore
    // not exercised on the iPhone path.
    await wd.newSession({ platformName: 'iOS', 'safari:deviceType': 'iPhone', 'safari:useSimulator': false, 'webkit:alwaysAllowAutoplay': true });
    await wd.setTimeouts({ script: 120000, pageLoad: 60000 }).catch(() => {});
    cap.mark('session'); log(`running ${name} on iPhone at ${level} dB, seed ${seed}`);
    await openPage(wd, `http://${host}:${srv.port}`, T, log);
    const env = await wd.execute('return {ua: navigator.userAgent, res: window.__rph.timerResolutionMs, mms: !!window.ManagedMediaSource, encoder: typeof AudioEncoder !== "undefined", capabilities: window.playerControl.capabilities || null};');
    const peq = T.peqOverride ?? (T.peq !== undefined ? T.peq : !!(env.capabilities && env.capabilities.peq));
    const notApplicable = peq ? (T.notApplicable || []) : [...new Set([...(T.notApplicable || []), 'peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps', 'pops.peq'])];
    const scen = makeScenario({ seed, peq });
    const clock = [], sent = [], polls = [];
    const calibrate = async (n) => { for (let i = 0; i < n; i++) { const s = hr(); const pageMs = await wd.execute('return window.__rph.now();'); clock.push({ sendNs: s, recvNs: hr(), pageMs }); } };
    await calibrate(20);
    let seq = 0;
    const check = () => { if (guard.tripped) throw new GuardError(guard.tripped, dir); };
    for (const st of scen.steps) {
      check();
      if (st.wait !== undefined) {
        const end = Date.now() + st.wait * 1000;
        while (Date.now() < end - 30) { check(); const s = hr(); const v = await wd.execute('return [window.__rph.now(), window.playerControl.state()];'); polls.push({ sendNs: s, recvNs: hr(), pageMs: v[0], state: v[1] }); await sleep(Math.min(250, Math.max(0, end - Date.now() - 20))); }
        continue;
      }
      const type = st.do === 'peq' ? 'setPeq' : st.do, a = st.do === 'load' ? ['/media/0'] : (st.args || []);
      const s = hr(); await wd.execute('return window.__rph.run({seq: arguments[0], type: arguments[1], args: arguments[2]});', [++seq, type, a]); sent.push({ seq, type, args: a, sendNs: s, recvNs: hr() });
      cap.mark(st.do);
      if (st.do === 'load') { const t0 = Date.now(); for (;;) { const v = await wd.execute('return window.playerControl.state();'); if (v && v.ready) break; if (Date.now() - t0 > 90000) throw new Error('page never became ready'); await sleep(150); } }
    }
    await calibrate(20);
    const pageLog = await wd.execute('return window.__rph.log;');
    await wd.close(); wd = null; closedOk = true;
    guard.stop();
    cap.mark('stop'); fs.writeFileSync(path.join(dir, 'capture-log.txt'), cap.capLog.join('\n'));
    await cap.stop(); cap = null;
    const samples = clock.concat(polls.map((p) => ({ sendNs: p.sendNs, recvNs: p.recvNs, pageMs: p.pageMs })));
    const fit = fitPageClock(samples, env.res);
    const cmdErrors = sent.map((c) => ({ c, pl: pageLog.find((x) => x.seq === c.seq) })).filter(({ pl }) => !pl || pl.err).map(({ c, pl }) => ({ seq: c.seq, type: c.type, err: pl ? pl.err : 'never ran' }));
    const commands = sent.map((c) => { const pl = pageLog.find((x) => x.seq === c.seq); const t = c.type === 'setPeq' ? 'peq' : c.type; return pl && !pl.err ? { type: t, args: t === 'seek' ? { to: c.args[0] } : t === 'peq' ? { profile: c.args[0] } : {}, hostNs: pl.t * 1e6 - fit.theta(c.sendNs), uncMs: fit.uncMs } : null; }).filter(Boolean);
    const runLog = { commands, polls: polls.filter((p) => p.state && !p.state.paused && p.state.currentTime != null).map((p) => ({ hostNs: p.pageMs * 1e6 - fit.theta(p.sendNs), currentTime: p.state.currentTime, uncMs: fit.uncMs })), profiles: peq ? PROFILES : {}, initialPeq: scen.initialPeq, startAt: 0, spec, peqMode: 'calibrated', loopUncalibrated: true, ...(audio === 'airplay' ? { pathLatency: 'auto' } : {}) };
    fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify({ target: { name, peq, notApplicable, external: !!T.external, url: T.url }, levelDb: level, audioPath: audio, clockSamples: samples.map((x) => ({ sendNs: String(x.sendNs), recvNs: String(x.recvNs), pageMs: x.pageMs })), scenario: scen, pageLog, pageClock: { ...fit, theta: undefined }, runLog, sent: sent.map((x) => ({ ...x, sendNs: String(x.sendNs), recvNs: String(x.recvNs) })) }, null, 1));
    const wav = readWav(path.join(dir, 'recording.wav'));
    const om = measureOutput(wav.channels, wav.sampleRate);
    const a = analyze(wav, JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8')), runLog);
    om.garbled = a.playback ? a.playback.garbled ?? null : null;
    const output = { ...om, garbledSegments: (a.garbled || []).length, verdict: judgeOutput(om, level) };
    if ((a.garbled || []).length) output.verdict = { ...output.verdict, ok: false, problems: [...output.verdict.problems, (a.garbled || []).length + ' garbled segments'] };
    fs.writeFileSync(path.join(dir, 'output-check.json'), JSON.stringify(output, null, 1));
    if (cmdErrors.length) { a.valid = false; a.invalidReasons.push('commands failed in the page: ' + JSON.stringify(cmdErrors.slice(0, 5))); }
    const scoring = { notApplicable, requiredChecks: peq ? ['peq.latency_ms'] : [] };
    fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(a, null, 1));
    return { target: name, dir, levelDb: level, page: env, pageClock: { ...fit, theta: undefined }, scoring, analysis: a, analysisSummary: summarize(a), output, external: T.external ? { url: T.url, root: T.extRoot } : undefined, ...gitInfo() };
  } finally {
    if (guard) guard.stop();
    if (wd) { try { await wd.execute('try { window.playerControl.pause(); } catch (e) {} return true;'); } catch (e) {} }
    if (cap) try { fs.writeFileSync(path.join(dir, 'capture-log.txt'), cap.capLog.join('\n')); } catch (e) {}
    if (drv) { try { await drv.wd.close(); closedOk = true; } catch (e) {} drv.proc.kill(); }
    if (cap) { try { await cap.stop(); } catch (e) {} try { if (cap.kind !== 'airplay') cap.rec.kill(); } catch (e) {} }
    if (audio === 'airplay') log(closedOk ? 'AirPlay round: Mac output stays on BlackHole (restore with verify --restore-audio once the phone has stopped)' : 'WARNING: page not confirmed closed; Mac output stays on BlackHole');
    await srv.close();
  }
}

// ------------------------------------------------------------------------------------------------
// Lock-screen scenario. Playback starts with the phone unlocked; the runner then waits (up to
// `waitLockMin`) for document.visibilityState to become "hidden" (the user locks the phone, or
// auto-lock does). The commands under lock are scheduled inside the page before locking and run on
// the page's own timers (setTimeout plus a 1 s interval as a fallback), because WebDriver may not get
// through to a locked phone; each command records its page time, the visibility state and the
// player's state. HTMLMediaElement.play() is wrapped to record every call and whether its promise
// was rejected (and why). The page pushes its log to the harness server every 2 s, so nothing
// depends on reading it back over WebDriver afterwards. Times are relative to the "hidden" moment.
export const LOCK_SCHEDULE = [
  { at: 30, type: 'seek', rel: 'near', label: '跳转（近）' },
  { at: 40, type: 'seek', rel: 'far', label: '跳转（远）' },
  { at: 50, type: 'setPeq', label: 'PEQ 切换', peqOnly: true },
  { at: 60, type: 'pause', label: '暂停' },
  { at: 62, type: 'play', label: '2 s 后恢复' },
  { at: 72, type: 'pause', label: '暂停' },
  { at: 102, type: 'play', label: '30 s 后恢复' },
  { at: 112, type: 'seek', rel: 'start', label: '跳到 10 s（5 分钟连续播放开始）' },
  { at: 412, type: 'pause', label: '结束' }
];
export const LOCK_TONE_SECONDS = 330;

const LOCK_AGENT_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'pages', 'rph-lock.js');
const LOCK_AGENT = `(function (schedule, pushUrl, lsKey) { ${fs.readFileSync(LOCK_AGENT_FILE, 'utf8')}; return window.__rphLockAgent(schedule, pushUrl, lsKey, { mode: 'automation session' }); })`;

export async function runLockOnDevice({ T, seed = 1, level = -20, log = console.error, waitLockMin = 10, readbackMin = 25, status = () => {}, dry = false, audio = 'none', tapStart = true }) {
  const name = T.name;
  const spec = { ...withLevel(level), duration: LOCK_TONE_SECONDS };
  const tones = ensureTones(spec, log);
  const host = lanAddress();
  if (!host) throw new Error('no LAN address for the iPhone to reach');
  let last = null; const posts = [];
  const dir = path.join(RUNS, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}-iphone-lock${audio === 'airplay' ? '-airplay' : audio === 'none' ? '-pageonly' : ''}-s${seed}`);
  fs.mkdirSync(dir, { recursive: true });
  const reqLog = path.join(dir, 'server-requests.jsonl');
  const srv = await startServer({ media: path.join(tones.dir, FORMATS.wav48.file), mediaName: FORMATS.wav48.file, mediaType: 'audio/wav', host, extRoot: T.extRoot || null, onRequest: (r) => fs.appendFileSync(reqLog, JSON.stringify(r) + '\n'), onPost: (b, recvNs) => { last = b; posts.push({ pageMs: b.t, recvNs: String(recvNs), vis: b.lock && b.lock.vis && b.lock.vis.length ? b.lock.vis[b.lock.vis.length - 1].s : null }); } });
  const base = `http://${host}:${srv.port}`;
  const lsKey = 'rph-lock-' + path.basename(dir);
  let cap = null, drv = null, guard = NO_GUARD, wd = null, pausedOrClosed = false;
  const wdTry = async (fn, ms = 5000) => { try { return await Promise.race([fn(), sleep(ms).then(() => { throw new Error('webdriver timeout'); })]); } catch (e) { return { wdError: e.message }; } };
  const newSession = async () => {
    if (drv) { try { await Promise.race([drv.wd.close(), sleep(5000)]); } catch (e) {} drv.proc.kill(); }
    drv = await startDriver(4900 + Math.floor(Math.random() * 90)); wd = drv.wd;
    // tapStart: no webkit:alwaysAllowAutoplay, so playback starts from a real tap on the page and
    // everything after it (including play() under lock) is subject to the normal autoplay rules
    // "device is not paired" shows up for a few seconds now and then (e.g. right after another session
    // or an unlock); wait and try again rather than giving up the round
    for (let k = 1; ; k++) {
      try { await wd.newSession({ platformName: 'iOS', 'safari:deviceType': 'iPhone', 'safari:useSimulator': false, ...(tapStart ? {} : { 'webkit:alwaysAllowAutoplay': true }) }); break; }
      catch (e) { if (k >= 6 || !/not paired|already paired/.test(e.message)) throw e; log('session not created (' + (/already paired/.test(e.message) ? 'already paired' : 'not paired') + '); retrying in 10 s'); await sleep(10000); }
    }
    await wd.setTimeouts({ script: 30000, pageLoad: 60000 }).catch(() => {});
  };
  try {
    if (audio === 'usb') { cap = await startCapture(null, path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json')); guard = startGuard(path.join(dir, 'recording.wav'), level, log); }
    await newSession();
    log(`lock scenario: ${name} on iPhone at ${level} dB, audio ${audio}, ${tapStart ? 'started by a real tap (no autoplay capability)' : 'started by execute script with alwaysAllowAutoplay'}`);
    await openPage(wd, base, T, log);
    const env = await wd.execute('return {ua: navigator.userAgent, res: window.__rph.timerResolutionMs, capabilities: window.playerControl.capabilities || null, vis: document.visibilityState};');
    const peq = T.peqOverride ?? (T.peq !== undefined ? T.peq : !!(env.capabilities && env.capabilities.peq));
    // dry run (phone unlocked): the schedule at a tenth of the times, started by hand
    const schedule = LOCK_SCHEDULE.filter((c) => peq || !c.peqOnly).map((c, i) => ({ ...c, i, at: dry ? Math.max(3, c.at / 10) + i * 0.01 : c.at }));
    const clock = [], polls = [], sent = [], probes = [];
    const sample = async () => { const s = hr(); const v = await wd.execute('return [window.__rph.now(), window.playerControl.state(), document.visibilityState];'); const r = hr(); clock.push({ sendNs: s, recvNs: r, pageMs: v[0] }); polls.push({ sendNs: s, recvNs: r, pageMs: v[0], state: v[1], vis: v[2] }); return v; };
    for (let i = 0; i < 20; i++) await sample();
    await wd.execute(`return ${LOCK_AGENT.trim()}(arguments[0], arguments[1], arguments[2]);`, [schedule, base + '/rph-log', lsKey]);
    let seq = 0;
    const cmd = async (type, args = []) => { const s = hr(); await wd.execute('return window.__rph.run({seq: arguments[0], type: arguments[1], args: arguments[2]});', [++seq, type, args]); sent.push({ seq, type, args, sendNs: String(s) }); };
    await cmd('load', ['/media/0']);
    for (const t0 = Date.now(); ;) { const v = await wd.execute('return window.playerControl.state();'); if (v && v.ready) break; if (Date.now() - t0 > 120000) throw new Error('page never became ready'); await sleep(200); }
    // AirPlay: never let the page make a sound unless the phone is connected to this Mac (otherwise it
    // plays on the phone's own speaker, at whatever volume the phone is set to)
    const airLog = [];
    if (audio === 'airplay') {
      if (!airplayConnected()) { status({ phase: 'waiting-airplay', target: name, since: new Date().toISOString() }); const w = await waitForAirplay({ log, maxMin: 20 }); if (!w.ok) throw new Error('AirPlay to this Mac not connected; not starting playback'); }
      cap = await startMacAudio(dir, 1500);
    }
    let airIv = null;
    if (audio === 'airplay') { let lastState = null; const chk = () => { const c = airplayConnected(); if (c !== lastState) { airLog.push({ at: new Date().toISOString(), hostNs: String(hr()), connected: c }); if (lastState !== null) log('AirPlay ' + (c ? 'reconnected' : 'DISCONNECTED')); lastState = c; } }; chk(); airIv = setInterval(chk, 1000); }
    await sleep(800);
    if (audio === 'airplay' && !airplayConnected()) throw new Error('AirPlay dropped before playback; not starting');
    if (tapStart && !dry) {
      await wd.execute('window.__rph.next = {seq: arguments[0], type: "play", args: []}; window.__rph.tapQueued = window.__rph.now(); return true;', [++seq]);
      sent.push({ seq, type: 'play', args: [], tap: true });
      status({ phase: 'waiting-tap-lock', target: name, since: new Date().toISOString() });
      log('waiting for the tap on the red bar (real gesture) and the lock');
    } else { await cmd('play'); status({ phase: 'waiting-lock', target: name, since: new Date().toISOString() }); }
    const tWait = Date.now();
    let hidden = false, startedAt = null, wdFails = 0, assumed = false;
    if (dry) { await sleep(3000); await wd.execute('window.__rph.lock.arm(); return true;'); hidden = true; }
    while (!hidden && Date.now() - tWait < waitLockMin * 60000) {
      if (guard.tripped) throw new GuardError(guard.tripped, dir);
      const v = await wdTry(sample, 4000);
      if (v.wdError) {
        if (last && last.lock && last.lock.hiddenAt) { hidden = true; break; }
        // a locked phone neither answers WebDriver nor (so far) gets its pushes out. A busy page also
        // stops answering for a while (seen 2026-11-16: the engine page right after starting), so only
        // 45 s of continuous failure after playback started counts as locked; the page's own hidden
        // time is read back later
        if (startedAt) { if (!wdFails) wdFails = Date.now(); if (Date.now() - wdFails >= 45000) { hidden = true; assumed = true; log('WebDriver has not got through for 45 s: assuming the phone is locked'); break; } }
        await sleep(1000); continue;
      }
      wdFails = 0;
      if (v[1] && v[1].paused === false && !startedAt) { startedAt = Date.now(); log('playing (started ' + (tapStart ? 'by the tap' : 'by script') + ')'); }
      if (v[2] === 'hidden') { hidden = true; break; }
      if (v[1] && v[1].currentTime > 200 && !tapStart) await cmd('seek', [5]);
      await sleep(1000);
    }
    if (!hidden) throw new Error('the page never became hidden within ' + waitLockMin + ' min (phone not locked)');
    const runS = schedule[schedule.length - 1].at + 6 + (assumed ? 50 : 0);
    log('page hidden: schedule running for ' + runS + ' s');
    status({ phase: 'locked-running', target: name, since: new Date().toISOString(), seconds: runS });
    const tHidden = Date.now();
    while (Date.now() - tHidden < runS * 1000) {
      if (guard.tripped) throw new GuardError(guard.tripped, dir);
      if (!dry && (probes.length === 0 || Date.now() - probes[probes.length - 1].at > 60000)) {
        const s0 = Date.now(); const v = await wdTry(sample, 4000);
        probes.push({ at: Date.now(), sinceHiddenS: Math.round((Date.now() - tHidden) / 1000), ok: !v.wdError, ms: Date.now() - s0, vis: v.wdError ? null : v[2], error: v.wdError });
      }
      await sleep(1000);
    }
    await sleep(3000);
    if (airIv) clearInterval(airIv);
    if (cap && audio === 'airplay') { await cap.stop(); }
    if (cap && audio === 'usb') { guard.stop(); fs.writeFileSync(path.join(dir, 'capture-log.txt'), cap.capLog.join('\n')); await cap.stop(); }
    // Read the page log back. Never a second session (a new automation session gets its own website
    // data, so it cannot see the page's localStorage, and every session blocks the phone for the user):
    // either the page's own push after it resumes (unlock), or the same session if it still answers.
    // Hard limit readbackMin; the session is ended right after, whatever happened.
    status({ phase: 'waiting-unlock-readback', target: name, since: new Date().toISOString() });
    log('schedule done; waiting for the unlock to read the page log back (at most ' + readbackMin + ' min, no new sessions)');
    let pageData = null, readVia = null;
    const READ = 'const L = window.__rph && window.__rph.lock; return L ? { t: window.__rph.now(), log: window.__rph.log, errors: window.__rph.errors, lock: L, vis: document.visibilityState } : null;';
    const resumedPush = () => last && last.lock && last.lock.hiddenAt && last.lock.vis.some((v) => v.t > last.lock.hiddenAt && v.s === 'visible') && last.lock.cmds.length >= schedule.length;
    let sessionDead = false;
    for (const t0 = Date.now(); Date.now() - t0 < readbackMin * 60000;) {
      if (resumedPush()) { pageData = last; readVia = 'page push after unlock'; break; }
      if (!sessionDead) {
        const b = await wdTry(() => wd.execute(READ), 5000);
        if (b && !b.wdError && b.lock && b.vis === 'visible') { pageData = b; readVia = 'same session'; break; }
        if (b && b.wdError && !/timeout/.test(b.wdError)) { sessionDead = true; log('the WebDriver session is gone (' + b.wdError.slice(0, 120) + '); waiting for the page push only'); }
      }
      await sleep(3000);
    }
    if (drv) { try { await Promise.race([drv.wd.close(), sleep(5000)]); } catch (e) {} drv.proc.kill(); drv = null; wd = null; pausedOrClosed = true; }
    if (!pageData && last && last.lock) { pageData = last; readVia = 'last push'; }
    if (!pageData) throw new Error('page log not read back (phone not unlocked within ' + readbackMin + ' min?)');
    const fit = fitPageClock(clock, env.res);
    const L = pageData.lock;
    const toHost = (pageMs) => pageMs * 1e6 - fit.theta(BigInt(Math.round(pageMs * 1e6 - fit.theta(clock[0].sendNs))));
    const pre = sent.map((c) => { const pl = pageData.log.find((x) => x.seq === c.seq); return pl && !pl.err ? { type: c.type, args: c.type === 'seek' ? { to: c.args[0] } : {}, hostNs: toHost(pl.t), uncMs: fit.uncMs, seq: c.seq } : null; }).filter(Boolean);
    const locked = L.cmds.map((c) => { const pl = pageData.log.find((x) => x.seq === c.seq); const t = c.type === 'setPeq' ? 'peq' : c.type; return pl && !pl.err ? { type: t, args: t === 'seek' ? { to: c.args[0] } : t === 'peq' ? { profile: c.args[0] } : {}, hostNs: toHost(pl.t), uncMs: fit.uncMs + 2, seq: c.seq } : null; }).filter(Boolean);
    const commands = [...pre, ...locked].sort((x, y) => x.hostNs - y.hostNs);
    const pollRows = [...polls.filter((p) => p.state && !p.state.paused && p.state.currentTime != null).map((p) => ({ hostNs: p.pageMs * 1e6 - fit.theta(p.sendNs), currentTime: p.state.currentTime, uncMs: fit.uncMs })),
      ...L.ticks.filter((k) => k.ct != null && k.paused === false).map((k) => ({ hostNs: toHost(k.t), currentTime: k.ct, uncMs: fit.uncMs + 2 }))].sort((x, y) => x.hostNs - y.hostNs);
    const runLog = { commands, polls: pollRows, profiles: peq ? PROFILES : {}, initialPeq: 'A', startAt: 0, spec, peqMode: 'calibrated', loopUncalibrated: true, ...(audio === 'airplay' ? { pathLatency: 'auto' } : {}) };
    const throttling = timerStats(L);
    const tap = L.plays.length ? L.plays[0] : null;
    fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify({ target: { name, peq, external: !!T.external, url: T.url }, levelDb: level, audioPath: audio, tapStart, readVia, lockScenario: { schedule, waitLockMin }, env, clockSamples: clock.map((x) => ({ sendNs: String(x.sendNs), recvNs: String(x.recvNs), pageMs: x.pageMs })), posts, pageClock: { ...fit, theta: undefined }, pageData, webdriverWhileLocked: probes, throttling, runLog, sent }, null, 1));
    let a = null, output = null;
    if (audio !== 'none' && fs.existsSync(path.join(dir, 'recording.wav'))) {
      const wav = readWav(path.join(dir, 'recording.wav'));
      output = measureOutput(wav.channels, wav.sampleRate);
      a = analyze(wav, JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8')), runLog);
      fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(a, null, 1));
    }
    const summary = lockSummary({ a, L, pageData, cmdIndex: (c) => commands.findIndex((x) => x.seq === c.seq), schedule, throttling, probes, output });
    Object.assign(summary, { airplay: airLog.map((x) => ({ ...x, sinceHiddenS: L.hiddenAt ? +((Number(BigInt(x.hostNs)) - toHost(L.hiddenAt)) / 1e9).toFixed(1) : null })), audioPath: audio, tapStart, readVia, firstPlay: tap, guardTransients: guard.transients, foreignSound: a ? a.foreignSound : null, pathLatency: a ? a.pathLatency : null });
    fs.writeFileSync(path.join(dir, 'lock-summary.json'), JSON.stringify(summary, null, 1));
    return { target: name, dir, levelDb: level, summary, pageClock: { ...fit, theta: undefined } };
  } finally {
    guard.stop();
    if (wd) { const p = await wdTry(() => wd.execute('try { window.playerControl.pause(); } catch (e) {} return true;'), 5000); if (p === true) pausedOrClosed = true; }
    if (drv) { try { await Promise.race([drv.wd.close(), sleep(8000)]); pausedOrClosed = true; } catch (e) {} drv.proc.kill(); }
    if (cap) { try { await cap.stop(); } catch (e) {} try { if (cap.kind !== 'airplay') cap.rec.kill(); } catch (e) {} }
    if (audio === 'airplay') log(pausedOrClosed ? 'AirPlay round: Mac output stays on BlackHole (restore with verify --restore-audio once the phone has stopped)' : 'WARNING: page not confirmed paused or closed; Mac output stays on BlackHole');
    await srv.close();
  }
}

/** Page timers before / under lock: 1 s interval gaps (page clock and Date.now), command lateness. */
export function timerStats(L) {
  const gaps = []; for (let i = 1; i < L.ticks.length; i++) gaps.push({ t: L.ticks[i].t, gap: L.ticks[i].t - L.ticks[i - 1].t, dgap: L.ticks[i].dn && L.ticks[i - 1].dn ? L.ticks[i].dn - L.ticks[i - 1].dn : null, vis: L.ticks[i].vis });
  const stats = (vis, f) => { const g = gaps.filter((x) => x.vis === vis && x[f] != null).map((x) => x[f]).sort((a, b) => a - b); return g.length ? { n: g.length, median: +g[g.length >> 1].toFixed(1), p95: +g[Math.floor(g.length * 0.95)].toFixed(1), max: +g[g.length - 1].toFixed(1) } : null; };
  const hiddenSpan = L.hiddenAt ? (L.ticks.length ? L.ticks[L.ticks.length - 1].t - L.hiddenAt : 0) : 0;
  return { visible: stats('visible', 'gap'), hidden: stats('hidden', 'gap'), hiddenDateNow: stats('hidden', 'dgap'), ticksWhileHidden: L.ticks.filter((k) => k.vis === 'hidden').length, hiddenSpanS: +(hiddenSpan / 1000).toFixed(1), longGaps: gaps.filter((x) => x.gap > 3000).map((x) => ({ atS: L.hiddenAt ? Math.round((x.t - L.hiddenAt) / 1000) : null, gapMs: Math.round(x.gap), dateGapMs: x.dgap })), commandLateMs: L.cmds.map((c) => c.lateMs) };
}

/**
 * Per command under lock. Page side (always): did it run and how late, play() calls in the next 3 s
 * and whether they were rejected, currentTime before / after 1 s / after 5 s, the media events until
 * the next command, and a page-side verdict ("page shows playing" = currentTime advancing and not
 * paused in the ticks after the command). Sound side (only with a recording): did sound come back,
 * how soon, where, repeats or skips. Plus the 5 min continuous window.
 */
export function lockSummary({ a, L, pageData, cmdIndex, schedule, throttling, probes, output }) {
  const evOf = (c) => { if (!a) return undefined; const i = cmdIndex(c); return i >= 0 ? a.events.find((e) => e.i === i) : undefined; };
  const cmdT = L.cmds.map((c) => { const e = evOf(c); return e ? e.t : null; });
  const pageVerdict = (c, until) => {
    const ticks = L.ticks.filter((k) => k.t > c.t + 1500 && k.t < until);
    if (!ticks.length) return { verdict: 'no page ticks after the command', ticks: 0 };
    let adv = 0, span = 0;
    for (let i = 1; i < ticks.length; i++) { span += ticks[i].t - ticks[i - 1].t; if (ticks[i].paused === false && ticks[i - 1].paused === false && ticks[i].ct != null && ticks[i - 1].ct != null) adv += Math.max(0, ticks[i].ct - ticks[i - 1].ct) * 1000; }
    const last = ticks[ticks.length - 1];
    const rate = span > 0 ? adv / span : null;
    return { verdict: last.paused ? 'page shows paused' : rate !== null && rate > 0.8 ? 'page shows playing' : 'page shows not advancing', rate: rate === null ? null : +rate.toFixed(3), ticks: ticks.length, lastRs: last.rs };
  };
  const rows = L.cmds.map((c, k) => {
    const e = evOf(c) || {};
    const next = k + 1 < L.cmds.length ? L.cmds[k + 1].t : c.t + 30000;
    const plays = L.plays.filter((p) => p.t >= c.t - 5 && p.t < c.t + 3000).map((p) => ({ dtMs: Math.round(p.t - c.t), vis: p.vis, rejected: p.err || null, resolvedMs: p.resolved ? Math.round(p.resolved - p.t) : null }));
    const media = L.media.filter((m) => m.t >= c.t - 5 && m.t < next).map((m) => `${m.ev}@${Math.round(m.t - c.t)}${m.rs != null ? '/rs' + m.rs : ''}`);
    const row = { label: c.label, type: c.type, args: c.args, atS: Math.round((c.t - L.hiddenAt) / 1000), lateMs: c.lateMs, vis: c.vis, ctBefore: c.before && c.before.ct, ctAfter1s: c.after1s && c.after1s.ct, ctAfter5s: c.after5s && c.after5s.ct, pausedAfter5s: c.after5s && c.after5s.paused, plays, media: media.slice(0, 30), page: c.type === 'pause' ? undefined : pageVerdict(c, next) };
    if (!a) return row;
    row.kind = e.kind;
    if (c.type === 'pause') Object.assign(row, { stopMs: e.stopMs ?? null });
    else if (c.type === 'setPeq') Object.assign(row, { effective: e.effective ?? null, latencyMs: e.latencyMs ?? null, silenceMs: e.silenceMs ?? null, stepRepeatMs: e.stepRepeatMs ?? null, stepSkipMs: e.stepSkipMs ?? null, positionJumps: e.positionJumps ?? null });
    else Object.assign(row, { soundBack: e.settled === true, reason: e.settled === false ? e.reason : undefined, latencyMs: e.latencyMs ?? null, posErrorMs: e.posErrorMs ?? null, replayMs: e.replayMs ?? null, stepRepeatMs: e.stepRepeatMs ?? null, stepSkipMs: e.stepSkipMs ?? null });
    return row;
  });
  const k0 = L.cmds.findIndex((c) => c.type === 'seek' && c.args[0] === 10), kEnd = L.cmds.length - 1;
  let long = null;
  if (k0 >= 0) {
    const pv = pageVerdict(L.cmds[k0], L.cmds[kEnd].t);
    long = { page: pv, longTickGaps: (throttling.longGaps || []).filter((g) => g.atS !== null && g.atS > schedule.find((x) => x.rel === 'start')?.at) };
    if (a && cmdT[k0] !== null && cmdT[kEnd] !== null) {
      const w0 = cmdT[k0] + 2, w1 = cmdT[kEnd] - 0.5;
      const inW = (x) => { const tt = x.t ?? x.t0; return tt >= w0 && tt <= w1; };
      Object.assign(long, { seconds: +(w1 - w0).toFixed(1), dropouts: (a.dropouts || []).filter(inW).map((d) => ({ t: +(d.t - w0).toFixed(2), ms: d.ms })), jumps: (a.jumps || []).filter(inW).length, garbled: (a.garbled || []).filter(inW).length, blockErrors: (a.blockErrors || []).filter(inW).length, driftPpm: a.drift ? a.drift.maxAbsPpm ?? null : null });
    }
  }
  return { hiddenAtPageMs: L.hiddenAt, visibility: L.vis, commands: rows, long, throttling, webdriverWhileLocked: probes, pushes: L.pushes, pushErrors: L.pushErrors, saved: L.saved, saveErr: L.saveErr, pageErrors: (pageData.errors || []).slice(0, 20), mediaEvents: L.media.slice(-300), output, valid: a ? a.valid : null, invalidReasons: a ? a.invalidReasons : null };
}


// ------------------------------------------------------------------------------------------------
// Lock-screen test in ordinary Safari tabs (no automation): an automated session does not survive
// the lock (2026-11-16: "invalid session id", the page gone, nothing pushed after the unlock), and its
// overlay blocks the user's taps. The user opens the landing page once; each test page loads the tone,
// the user taps start (a real gesture) and locks; the page runs the schedule on its own timers and
// pushes its log when it can (after the unlock at the latest). Page clock -> host clock from the pushes
// (page time <= arrival time; the upper envelope of page - arrival, fitted over windows). Audio is
// recorded too if the phone is connected by AirPlay; otherwise the result is page side only.
/**
 * Several lock-tab pages share one recording, so a foreign sound (left/right differ) is held against
 * the page whose commands surround it (from 15 s before its first command to 60 s after its last), not
 * against every page; outside that span it becomes a note.
 */
export function scopeForeign(a, nPages) {
  if (!a || nPages < 2 || !(a.foreignSound || []).length) return;
  const ts = (a.events || []).map((e) => e.t).filter(Number.isFinite);
  if (!ts.length) return;
  const lo = Math.min(...ts) - 15, hi = Math.max(...ts) + 60;
  const mine = a.foreignSound.filter((f) => f.t >= lo && f.t <= hi);
  if (mine.length === a.foreignSound.length) return;
  const others = a.foreignSound.filter((f) => !(f.t >= lo && f.t <= hi));
  a.invalidReasons = (a.invalidReasons || []).filter((r) => !/^foreign sound/.test(r));
  if (mine.length) a.invalidReasons.push('foreign sound in the recording (left/right differ) at ' + mine.slice(0, 5).map((f) => f.t.toFixed(2) + ' s (' + f.ms + ' ms)').join(', '));
  a.valid = a.invalidReasons.length === 0;
  (a.notes ||= []).push('foreign sound outside this page\'s span (another page of the shared recording): ' + others.map((f) => f.t.toFixed(2) + ' s, ' + f.ms + ' ms, ' + f.peakDb + ' dB').join('; '));
}

export async function runLockTabs({ targets, level = -20, log = console.error, audio = 'airplay', status = () => {}, recordFromPage = false, startBy = null, totalMin = 75, plan = 'v2', track1Seconds = 325, pageQuery = '', optionalLast = false, optionalWaitMin = 10, backendBinary = null, dryLocal = false, keepRecording = false }) {
  const spec = { ...withLevel(level), duration: LOCK_TONE_SECONDS };
  const tones = ensureTones(spec, log);
  // v2 plays a two-track list: /media/1 (track1Seconds; long enough that the automatic switch comes
  // after the 5 min of continuous play, about 20 s later) then /media/2 (the full tone)
  const tones1 = plan === 'v2' ? ensureTones({ ...spec, duration: track1Seconds }, log) : null;
  // v3: four tracks for the engine's own playlist (?list=...): 180 s and 240 s, so both automatic
  // switches fall within the first 10 min of the lock, then two full tones for the user's controls
  const v3 = plan === 'v3' ? { t1: ensureTones({ ...spec, duration: 180 }, log), t2: ensureTones({ ...spec, duration: 240 }, log), durations: [180, 240, LOCK_TONE_SECONDS, LOCK_TONE_SECONDS] } : null;
  const V3_PROMPTS = [[600, '暂停'], [660, '播放（暂停约 1 分钟后）'], [680, '拖进度条'], [700, '下一首'], [720, '暂停'], [1020, '播放（暂停约 5 分钟后）'], [1050, '解锁']];
  // v4: the engine's keep-alive while paused; all steps are the user's lock-screen controls
  const v4 = plan === 'v4' ? { durations: [LOCK_TONE_SECONDS, LOCK_TONE_SECONDS, LOCK_TONE_SECONDS, LOCK_TONE_SECONDS] } : null;
  // v6 (engine: silence on the same element while paused): a 150 s first track, so the natural switch
  // comes soon after the 5 min pause; then full tones
  // lsoak (unattended lock-screen soak): the Mac soak's playlist, cut from one continuous timeline
  const lsoak = plan === 'lsoak' ? ensureSoakTracks({ tracks: 6, trackSeconds: 330, levelDb: level }, log) : null;
  // lsoakpcm: the same timeline through a throwaway PCM segment server: two 330 s tracks, then a 3 h AAC
  // continuing the timeline at 660 s (the long file); the page plays ?pcm=ids via the proxied /api/v1
  let lpcm = null;
  // lday (daytime, variant C): two 480 s tracks, then a 50 min AAC continuing the timeline at 960 s; the
  // first page starts at track 2, 23.4 s with seeks while visible (start-from-saved-position check), then
  // the timer schedule under the lock ends the playlist naturally; other pages (e.g. a v4 page for the
  // keepctxfail fallback, label@v4 in --variants) play the same PCM list
  if (plan === 'lday' || plan === 'lps') {   // lps: the same files (minimal repro of the paused-seek silence)
    const total = 960 + 3000;
    const two = ensureSoakTracks({ tracks: 2, trackSeconds: 480, levelDb: level, totalSeconds: total }, log);
    const long = await ensureLongTrack({ t0: 960, seconds: 3000, totalSeconds: total, levelDb: level }, log);
    lpcm = { files: [...two.files, long.file], offsets: [0, 480, 960], spec: { ...two.spec, duration: total }, switchPositions: [480, 960], fileStartTransientMs: { 960: long.headTransientMs ?? null } };
  }
  if (plan === 'lsoakpcm') {
    const total = 660 + 10800;
    const two = ensureSoakTracks({ tracks: 2, trackSeconds: 330, levelDb: level, totalSeconds: total }, log);
    const long = await ensureLongTrack({ t0: 660, seconds: 10800, totalSeconds: total, levelDb: level }, log);
    lpcm = { files: [...two.files, long.file], offsets: [0, 330, 660], spec: { ...two.spec, duration: total }, switchPositions: [330, 660], fileStartTransientMs: { 660: long.headTransientMs ?? null } };
  }
  const apiStats = { total: 0, byStatus: {}, slowest: [] };
  let backend = null;
  const v6 = plan === 'v6' ? { t1: ensureTones({ ...spec, duration: 150 }, log), durations: [150, LOCK_TONE_SECONDS, LOCK_TONE_SECONDS, LOCK_TONE_SECONDS] } : null;
  const V5_PROMPTS = [[30, 'P1 暂停，等 1 分钟'], [95, 'P2 播放 + 报告有没有声音'], [125, 'P3 暂停，等 3 分钟'], [310, 'P4 播放 + 报告'], [340, '解锁']];
  const V4_PROMPTS = [[35, 'P1 暂停 + 看界面'], [100, 'P2 播放（暂停约 1 分钟后）'], [130, 'P3 暂停→拖进度→播放'], [165, 'P4 下一首（播放中）'], [195, 'P5 暂停→下一首→播放'], [225, 'P6 暂停，等 5 分钟'], [525, 'P7 播放（暂停约 5 分钟后）'], [555, '解锁']];
  const host = lanAddress();
  if (!host) throw new Error('no LAN address for the iPhone to reach');
  const dir = path.join(RUNS, `${new Date().toISOString().replace(/[:.]/g, '-')}-iphone-locktabs`);
  fs.mkdirSync(dir, { recursive: true });
  // lday: the files are not prepared beforehand, so the first page's first request gets 503 pcm_preparing
  if (lpcm) backend = await startBackend({ binary: backendBinary, work: path.join(dir, 'backend'), files: lpcm.files.map((f) => ({ path: f })), log, prepare: plan !== 'lday' && plan !== 'lps' });
  const Ts = targets.map((t) => (typeof t === 'string' ? { name: t, ...TARGETS[t] } : t));
  const extRoot = (Ts.find((t) => t.extRoot) || {}).extRoot || null;
  const planOf = (T) => (T.plan ? T.plan : T.name === 'native-plain' ? 'v5' : plan);
  const listQ = lsoak ? 'list=' + lsoak.files.map((_, k) => '/media/' + (k + 1)).join(',') + '&titles=' + encodeURIComponent(lsoak.files.map((_, k) => '长测第' + (k + 1) + '轨').join(',')) + '&peq=A&'
    : 'list=/media/1,/media/2,/media/3,/media/4&titles=' + encodeURIComponent('第一轨,第二轨,第三轨,第四轨') + '&peq=A&';
  const pcmQ = backend ? 'pcm=' + backend.ids.join(',') + '&titles=' + encodeURIComponent('长测第1轨,长测第2轨,长文件') + '&peq=A&' : '';
  const url = (T) => { const plan = planOf(T); return T.url + (T.url.includes('?') ? '&' : '?') + (backend && T.external ? (plan === 'lps' ? 'pcm=' + backend.ids[2] + '&titles=' + encodeURIComponent('长文件') + '&peq=A&rphvis=2&' : pcmQ) + (plan === 'lday' ? 'rphstart=1:23.4&rphpre=153,207.3,415.9,100.9&' : '') : (plan === 'v3' || plan === 'v4' || plan === 'v6' || plan === 'lsoak') && T.external ? listQ : '') + (T.query ? T.query + '&' : '') + 'rphlock=1&rphname=' + encodeURIComponent(T.name) + '&rphplan=' + plan
    + (plan === 'v2' ? '&rphplaylist=' + encodeURIComponent('/media/1,/media/2') : (plan === 'v3' || plan === 'v4' || plan === 'v6' || plan === 'lsoak') ? '&rphplaylist=/media/1' : (T.external ? '&rphlong=1' : '')) + (T.external && pageQuery ? '&' + pageQuery : ''); };
  const landing = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>锁屏测试</title><body style="font:20px -apple-system,sans-serif;padding:16px"><h2>锁屏测试</h2><p>每轮：点一个链接，等大按钮变成"开始"，点开始，立刻按侧边键锁屏；收到"请解锁"后解锁并后退回到这里。</p>` + Ts.map((T, i) => `<p><a style="display:block;padding:18px;background:#eef;border-radius:12px" href="${url(T)}">${i + 1}. ${T.name === 'native-plain' ? '原生对照（可选，最后做）' : T.name}${planOf(T) === 'v5' ? '（锁屏约 4–6 分钟）' : plan === 'v4' ? '（锁屏约 10 分钟）' : plan === 'v3' ? '（锁屏约 18 分钟）' : plan === 'v2' ? '（锁屏约 8.5 分钟）' : T.external ? '（约 7 分钟）' : '（约 2.5 分钟）'}</a></p>`).join('') + '</body>';
  const pages = new Map();   // sid -> { name, pushes: [], last }
  const reqLog = path.join(dir, 'server-requests.jsonl'), pushLog = path.join(dir, 'pushes.jsonl');
  const srv = await startServer({ port: +(process.env.RPH_LOCKTAB_PORT || 0), media: path.join(tones.dir, FORMATS.wav48.file), mediaName: FORMATS.wav48.file, mediaType: 'audio/wav', host, extRoot, landing,
    ...(backend ? { apiProxy: { base: backend.base, cookie: backend.cookie, onResponse: (x) => { if (!/\/pcm$/.test(x.path)) return; apiStats.total++; apiStats.byStatus[x.status] = (apiStats.byStatus[x.status] || 0) + 1; } } } : {}),
    extraMedia: lsoak ? Object.fromEntries(lsoak.files.map((f, k) => [k + 1, f])) : v6 ? { 1: path.join(v6.t1.dir, FORMATS.wav48.file), 2: path.join(tones.dir, FORMATS.wav48.file), 3: path.join(tones.dir, FORMATS.wav48.file), 4: path.join(tones.dir, FORMATS.wav48.file) }
      : v4 ? { 1: path.join(tones.dir, FORMATS.wav48.file), 2: path.join(tones.dir, FORMATS.wav48.file), 3: path.join(tones.dir, FORMATS.wav48.file), 4: path.join(tones.dir, FORMATS.wav48.file) }
      : v3 ? { 1: path.join(v3.t1.dir, FORMATS.wav48.file), 2: path.join(v3.t2.dir, FORMATS.wav48.file), 3: path.join(tones.dir, FORMATS.wav48.file), 4: path.join(tones.dir, FORMATS.wav48.file) }
      : tones1 ? { 1: path.join(tones1.dir, FORMATS.wav48.file), 2: path.join(tones.dir, FORMATS.wav48.file) } : {},
    onRequest: (r) => fs.appendFileSync(reqLog, JSON.stringify(r) + '\n'),
    onPost: (b, recvNs) => {
      const m = b.lock && b.lock.meta; if (!m || !m.sid) return;
      const pg = pages.get(m.sid) || { name: m.name, sid: m.sid, samples: [] }; pages.set(m.sid, pg);
      pg.last = b; pg.lastAt = Date.now(); pg.samples.push({ pageMs: b.t, recvNs: String(recvNs) });
      // every push in full, on disk as it arrives: the page's arrays only grow, so each line holds the
      // entries new since this page's previous push (plus the whole, mutable command list); replaying the
      // lines in order rebuilds every body exactly. The latest full body is also kept as one file.
      try {
        const prev = pg.lens || {}, lens = {}, fresh = {};
        const take = (key, v) => { if (Array.isArray(v)) { lens[key] = v.length; fresh[key] = v.slice(Math.min(prev[key] || 0, v.length)); } else fresh[key] = v; };
        for (const [k, v] of Object.entries(b)) if (k !== 'lock') take(k, v);
        for (const [k, v] of Object.entries(b.lock)) if (k !== 'cmds') take('lock.' + k, v);
        pg.lens = lens;
        fs.appendFileSync(path.join(dir, `pushes-full-${m.sid}.jsonl`), JSON.stringify({ recvNs: String(recvNs), t: b.t, cmds: b.lock.cmds, fresh }) + '\n');
        fs.writeFileSync(path.join(dir, `page-latest-${m.sid}.json`), JSON.stringify(b));
      } catch (e) {}
      // on disk as they arrive (the operator paces the user's steps by these): the Media Session actions so far
      const acts = (b.lock.session || []).filter((x) => x.ev === 'action').map((x) => [b.lock.hiddenAt ? +((x.t - b.lock.hiddenAt) / 1000).toFixed(1) : null, x.action, x.seekTime != null ? +(+x.seekTime).toFixed(2) : undefined]);
      const tk = b.lock.ticks && b.lock.ticks.length ? b.lock.ticks[b.lock.ticks.length - 1] : null;
      const med = (b.lock.media || []).filter((x) => ['play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'emptied'].includes(x.ev)).slice(-6).map((x) => [b.lock.hiddenAt ? +((x.t - b.lock.hiddenAt) / 1000).toFixed(1) : null, x.ev, x.ct != null ? +x.ct.toFixed(2) : null]);
      fs.appendFileSync(pushLog, JSON.stringify({ recvNs: String(recvNs), sid: m.sid, name: m.name, t: b.t, cmds: b.lock.cmds.length, vis: b.lock.vis.length ? b.lock.vis[b.lock.vis.length - 1].s : null, hidden: b.lock.hiddenAt, actions: acts, media: med, state: tk ? { ct: tk.ct, paused: tk.paused, track: tk.track, msState: tk.msState } : null }) + '\n');
    } });
  const landingUrl = `http://${host}:${srv.port}/`;
  let cap = null, airIv = null, alertVolBefore = null, runAwake = null; const airLog = [];
  try {
    // record from the moment the phone first connects by AirPlay (before that: page side only)
    const startRec = async () => {
      cap = await startMacAudio(dir, Math.min(totalMin * 60 + 60, 11100));   // a WAV stays under 4 GiB: at most ~3 h 05 min of float stereo
      let lastState = null; const chk = () => { const c = airplayConnected(); if (c !== lastState) { airLog.push({ at: new Date().toISOString(), hostNs: String(hr()), connected: c }); log('AirPlay ' + (c ? 'connected' : 'DISCONNECTED')); lastState = c; } }; chk(); airIv = setInterval(chk, 1000);
      log('recording AirPlay audio from BlackHole');
    };
    // Mac alert sounds (notifications) would land in the BlackHole recording: alert volume 0 for the run
    // the alert volume the user had: remembered outside the run (a run that is killed cannot restore it, and
    // the next run would otherwise take the 0 it left behind for the original; that happened 2026-11-16)
    const ALERT_STATE = path.join(os.homedir(), 'Library', 'Caches', 'player-harness', 'alert-volume.json');
    try {
      const cur = +execFileSync('/usr/bin/osascript', ['-e', 'alert volume of (get volume settings)']).toString().trim();
      let saved = null; try { saved = JSON.parse(fs.readFileSync(ALERT_STATE, 'utf8')).volume; } catch (e) {}
      alertVolBefore = cur === 0 && Number.isFinite(saved) && saved > 0 ? saved : cur;
      if (cur > 0) { fs.mkdirSync(path.dirname(ALERT_STATE), { recursive: true }); fs.writeFileSync(ALERT_STATE, JSON.stringify({ volume: cur, at: new Date().toISOString() })); }
      execFileSync('/usr/bin/osascript', ['-e', 'set volume alert volume 0']);
      log('Mac alert volume ' + cur + (alertVolBefore !== cur ? ' (left at 0 by an interrupted run; the user\'s ' + alertVolBefore + ' is restored afterwards)' : '') + ' -> 0 for the run');
    } catch (e) { log('could not set the alert volume: ' + e.message); }
    // the phone's AirPlay audio comes out of the Mac's default output: BlackHole before anything can play
    // recordFromPage (a page started hours later, e.g. overnight): the output goes to BlackHole whenever the
    // phone is connected by AirPlay (it could play), back to the previous device while it is not and no page
    // has opened yet, and the recording starts only once a page has opened with AirPlay connected, so no
    // recording time (a WAV stays under 4 GiB) is spent before the run
    let idleRestored = false;
    // routeAudio() also sets BlackHole's input and output to full volume, unmuted (restoreAudio() puts the
    // machine's own values back): it must run once per run even when BlackHole is already the default output,
    // or the capture can be a muted device (the Mac mini keeps BlackHole silent between runs: all-zero
    // recordings in the first lock-tab dry runs, 2026-11-17)
    let routedHere = false;
    const toBlackHole = () => { if (!routedHere || currentOutput() !== 'BlackHole 2ch') { routeAudio('BlackHole 2ch'); routedHere = true; } if (currentOutput() !== 'BlackHole 2ch') throw new Error('could not route the Mac output to BlackHole; not serving the lock test'); };
    if (audio === 'airplay' && (!recordFromPage || airplayConnected())) { toBlackHole(); log('Mac output on BlackHole'); }
    else if (audio === 'airplay') log('waiting for the phone: output stays on ' + currentOutput() + ' until AirPlay connects; recording starts when a page opens');
    if (audio === 'airplay' && !recordFromPage && airplayConnected()) await startRec();
    else if (!recordFromPage) log('no AirPlay connection yet: recording starts when the phone connects');
    // local: this Mac's own Safari stands in for the phone (dry runs): its output on BlackHole from the start,
    // recorded once a page opens. mic: the phone plays on its speaker, recorded by this Mac's microphone (the
    // raw room recording is reduced to pilot-tone levels and deleted, see lib/miclevels.mjs)
    if (audio === 'local') { toBlackHole(); log('dry run on this Mac: output on BlackHole'); }
    const MIC = process.env.RPH_MIC_DEVICE || 'MacBook Pro麦克风';
    const startLocalRec = async () => {
      const dev = audio === 'mic' ? MIC : 'BlackHole 2ch';
      if (audio === 'local' && currentOutput() !== 'BlackHole 2ch') toBlackHole();
      const rec = startRecorder(path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json'), dev, Math.min(totalMin * 60 + 60, 11100));
      await rec.waitFor(/"recording":true/, 10000); await sleep(1300);
      cap = { kind: audio, rec, stop: async () => { await rec.stop(); return null; } };
      log('recording ' + (audio === 'mic' ? 'the microphone (' + dev + ')' : 'BlackHole (this Mac\'s Safari)'));
    };
    // as in --mac runs, the display is woken before recording: with the display asleep the Mac mini's console
    // is locked and audio input delivers only zeros (output still works), which made the first dry runs
    // silent (2026-11-17). keepDisplayAwake is a no-op on machines not configured for it (the MacBook); for
    // the microphone there the display is only kept from sleeping (no wake), so the console does not lock
    if (audio === 'local' || audio === 'mic') {
      const { keepDisplayAwake } = await import('./machine.mjs');
      runAwake = keepDisplayAwake(log); if (runAwake && runAwake.active) await sleep(2500);
      if (audio === 'mic' && !(runAwake && runAwake.active)) { const h = spawn('/usr/bin/caffeinate', ['-d', '-i', '-w', String(process.pid)], { stdio: 'ignore' }); runAwake = { active: true, stop: () => { try { h.kill(); } catch (e) {} } }; log('display kept from sleeping for the microphone recording (caffeinate -d -i, ends with the run)'); }
      await startLocalRec();
    }
    log('landing page: ' + landingUrl);
    status({ phase: 'landing', url: landingUrl, dir });
    // dry run: drive this Mac's Safari through every page as the user would (real click on the start button,
    // minimize instead of locking, restore instead of unlocking)
    let dryDone = null;
    let dryFailed = false;
    let dryEndedAt = null;
    if (dryLocal) dryDone = driveDry({ Ts, url, base: `http://${host}:${srv.port}`, log, pagesSeen: () => pages }).then(() => { dryEndedAt = Date.now(); }, (e) => { dryFailed = true; log('dry driver failed: ' + e.message + ' (finishing the run)'); });
    // follow the pages: phases from their pushes; "locked" when a started page stops pushing
    const t0 = Date.now(); const phaseOf = new Map(); let lastDoneAt = null;
    const doneNames = new Set();
    while (Date.now() - t0 < totalMin * 60000 && doneNames.size < Ts.length && !dryFailed && !(dryEndedAt && Date.now() - dryEndedAt > 20000)) {
      if (audio === 'airplay' && !cap && !recordFromPage && airplayConnected()) await startRec();
      if ((audio === 'local' || audio === 'mic') && !cap && pages.size) await startLocalRec();
      if (audio === 'airplay' && !cap && recordFromPage) {
        const conn = airplayConnected();
        if ((conn || pages.size) && currentOutput() !== 'BlackHole 2ch') { toBlackHole(); idleRestored = false; log((conn ? 'AirPlay connected' : 'a test page opened') + ': Mac output on BlackHole'); }
        if (!conn && !pages.size && currentOutput() === 'BlackHole 2ch' && !idleRestored) { idleRestored = true; const r = restoreAudio(); routedHere = false; log('AirPlay not connected and no page open: Mac output back to ' + currentOutput() + ' ' + JSON.stringify(r || {})); }
        if (conn && pages.size) { toBlackHole(); await startRec(); }
      }
      if (startBy && Date.now() > Date.parse(startBy) && ![...pages.values()].some((pg) => (pg.last.lock.plays || []).length)) { log('no page started by ' + startBy + ': finishing (not run tonight)'); break; }
      // an optional last page (the native control): finish if it is not opened within optionalWaitMin of the others
      if (optionalLast && lastDoneAt && doneNames.size === Ts.length - 1 && ![...pages.values()].some((pg) => pg.name === Ts[Ts.length - 1].name) && Date.now() - lastDoneAt > optionalWaitMin * 60000) { log('optional last page not opened: finishing'); break; }
      for (const pg of pages.values()) {
        const L = pg.last.lock, need = (pg.last.lock.cmds && L.meta) ? null : null;
        const T = Ts.find((x) => x.name === pg.name); if (!T) continue;
        const pPlan = planOf(T);
        const nSched = (pPlan === 'v4' || pPlan === 'v5' || pPlan === 'v6') ? 1 : (pPlan === 'lsoak' || pPlan === 'lsoakpcm' || pPlan === 'lday' || pPlan === 'lps') ? 7 : plan === 'v3' ? 2 : plan === 'v2' ? 10 : T.external ? 9 : 8;
        const playing = (L.plays || []).length > 0;
        // finished: every command ran, or the page has come back after being hidden (unlocked) and pushed
        const backAfterLock = L.hiddenAt && L.vis.some((v) => v.t > L.hiddenAt && v.s === 'visible') && (pg.last.t - L.vis.filter((v) => v.s === 'visible').pop().t) > 4000;
        const finished = (pPlan === 'v3' || pPlan === 'v4' || pPlan === 'v5' || pPlan === 'v6' || pPlan === 'lsoak' || pPlan === 'lsoakpcm' || pPlan === 'lday' || pPlan === 'lps') ? !!L.afterEnd : (L.cmds.length >= (L.meta.peq ? nSched : nSched - 1) || backAfterLock);   // v3: after the page's own pause following the unlock
        const ph = finished && L.vis.length && L.vis[L.vis.length - 1].s === 'visible' ? 'done'
          : !playing ? 'opened'
          : Date.now() - pg.lastAt > 8000 ? 'locked (no pushes)'
          : L.hiddenAt ? 'hidden' : 'started';
        if (phaseOf.get(pg.sid) !== ph) {
          phaseOf.set(pg.sid, ph); log(`${pg.name}: ${ph}`);
          const lockedFor = plan === 'v5' ? 340 : plan === 'v4' ? 555 : plan === 'v3' ? 1050 : plan === 'v2' ? 492 : T.external ? 412 : 112;
          // when the page reports hidden: the wall-clock times for the user's prompts
          if (L.hiddenAt && !pg.hiddenWall) { pg.hiddenWall = Date.now() - (pg.last.t - L.hiddenAt); }
          const prompts = pg.hiddenWall ? { hiddenAt: new Date(pg.hiddenWall).toISOString(), ...((plan === 'v3' || plan === 'v4' || plan === 'v5') ? { userPrompts: (plan === 'v5' ? V5_PROMPTS : plan === 'v4' ? V4_PROMPTS : V3_PROMPTS).map(([sec, what]) => ({ at: new Date(pg.hiddenWall + sec * 1000).toISOString(), what })) } : {}), ...(plan === 'v2' ? { manualAt: new Date(pg.hiddenWall + 368000).toISOString(), manualUntil: new Date(pg.hiddenWall + 430000).toISOString() } : {}), unlockAt: new Date(pg.hiddenWall + (lockedFor + 8) * 1000).toISOString() } : {};
          status({ phase: ph, target: pg.name, sid: pg.sid, url: landingUrl, dir, ...prompts });
          if (ph === 'done') { doneNames.add(pg.name); lastDoneAt = Date.now(); }
        }
      }
      await sleep(1000);
    }
    if (airIv) clearInterval(airIv);
    if (cap) await cap.stop();
    if (dryDone) await dryDone;
    if (audio === 'local') { restoreAudio(); log('Mac output restored (' + currentOutput() + ')'); }
    // mic: pilot-tone levels per 0.25 s, then the raw room recording is deleted (unless --keep-recording)
    if (audio === 'mic' && fs.existsSync(path.join(dir, 'recording.wav'))) {
      try { const lv = micLevels(path.join(dir, 'recording.wav'), JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8'))); fs.writeFileSync(path.join(dir, 'mic-levels.json'), JSON.stringify(lv)); log('microphone: pilot levels written (' + lv.frames.length + ' frames)'); if (!keepRecording) { fs.unlinkSync(path.join(dir, 'recording.wav')); log('microphone recording deleted (room audio); mic-levels.json kept'); } } catch (e) { log('mic analysis failed: ' + e.message); }
    }
    if (audio === 'airplay') {
      const allPaused = [...pages.values()].every((pg) => pg.last && pg.last.lock && pg.last.lock.afterEnd && pg.last.lock.afterEnd.paused === true);
      if (allPaused || !airplayConnected()) { restoreAudio(); log('Mac output restored (' + currentOutput() + '): ' + (allPaused ? 'every page reported paused' : 'AirPlay disconnected')); }
      else log('Mac output stays on BlackHole: a page did not report paused and AirPlay is still connected (verify --restore-audio once the phone is quiet)');
    }
    // analysis per page
    const results = [];
    for (const pg of pages.values()) {
      const T = Ts.find((x) => x.name === pg.name); if (!T) continue;
      const L = pg.last.lock;
      const fit = fitPushClock(pg.samples);
      const toHost = (pageMs) => pageMs * 1e6 - fit.theta(pageMs);
      const logs = pg.last.log || [];
      const lp = logs.find((x) => x.seq === 2 && x.type === 'loadPlay');
      const pre = lp ? logs.filter((x) => x.seq === '2:play').map((x) => ({ type: 'play', args: {}, hostNs: toHost(x.t), uncMs: fit.uncMs, seq: '2:play' }))
        : logs.filter((x) => x.seq === 2 && !x.err).map((x) => ({ type: 'play', args: {}, hostNs: toHost(x.t), uncMs: fit.uncMs, seq: 2 }));
      const ld = lp ? [{ type: 'load', args: { startAt: (lpcm ? lpcm.offsets[lp.args[1].startIndex] : 0) + lp.args[1].startAt }, hostNs: toHost(lp.t), uncMs: fit.uncMs, seq: 2 }]
        : logs.filter((x) => x.seq === 1 && !x.err).map((x) => ({ type: 'load', args: {}, hostNs: toHost(x.t), uncMs: fit.uncMs, seq: 1 }));
      // the user's own lock-screen actions (Media Session) are commands too, for the analysis
      const userActs = (L.session || []).filter((x) => x.ev === 'action' && ['play', 'pause', 'seekto', 'nexttrack', 'previoustrack'].includes(x.action)).map((x, k) => ({ type: ['seekto', 'nexttrack', 'previoustrack'].includes(x.action) ? 'seek' : x.action, args: x.action === 'seekto' ? { to: x.seekTime } : ['nexttrack', 'previoustrack'].includes(x.action) ? { to: 0 } : {}, hostNs: toHost(x.t), uncMs: fit.uncMs, seq: 5000 + k }));
      const globalTo = (c) => { const k = (c.before && c.before.track) || 0; return planOf(T) === 'lsoak' && lsoak ? k * lsoak.trackSeconds + c.args[0] : (planOf(T) === 'lsoakpcm' || planOf(T) === 'lday' || planOf(T) === 'lps') && lpcm ? (planOf(T) === 'lps' ? 960 : (lpcm.offsets[k] || 0)) + c.args[0] : c.args[0]; };   // soak timeline: track-local -> global
      const locked = L.cmds.filter((c) => c.type !== 'mark').map((c) => { const pl = logs.find((x) => x.seq === c.seq); const t = c.type === 'setPeq' ? 'peq' : c.type; return pl && !pl.err ? { type: t, args: t === 'seek' ? { to: globalTo(c) } : t === 'peq' ? { profile: c.args[0] } : {}, hostNs: toHost(pl.t), uncMs: fit.uncMs, seq: c.seq } : null; }).filter(Boolean);
      const commands = [...ld, ...pre, ...locked, ...userActs].sort((x, y) => x.hostNs - y.hostNs);
      const trackOffset = (k) => (planOf(T) === 'lsoak' && lsoak ? (k.track || 0) * lsoak.trackSeconds : (planOf(T) === 'lsoakpcm' || planOf(T) === 'lday' || planOf(T) === 'lps') && lpcm ? (planOf(T) === 'lps' ? 960 : (lpcm.offsets[k.track || 0] || 0)) : 0);
      const polls = L.ticks.filter((k) => k.ct != null && k.paused === false).map((k) => ({ hostNs: toHost(k.t), currentTime: k.ct + trackOffset(k), uncMs: fit.uncMs }));
      const runLog = { commands, polls, profiles: L.meta.peq ? PROFILES : {}, initialPeq: 'A', startAt: 0, spec, peqMode: 'calibrated', loopUncalibrated: true, pathLatency: 'auto' };
      let a = null, output = null, soakSummary = null;
      if (cap && audio !== 'mic' && fs.existsSync(path.join(dir, 'recording.wav'))) {
        try {
          if (planOf(T) === 'lsoak' || planOf(T) === 'lsoakpcm' || planOf(T) === 'lday' || planOf(T) === 'lps') {   // a 30+ min recording: windowed analysis, on the soak timeline
            const soakInfo = lpcm ? { spec: lpcm.spec, soak: { switchPositions: lpcm.switchPositions, fileStartTransientMs: lpcm.fileStartTransientMs } } : { spec: lsoak.spec, soak: { tracks: lsoak.tracks, trackSeconds: lsoak.trackSeconds } };
            const sk = analyzeSoak(path.join(dir, 'recording.wav'), JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8')), { ...runLog, ...soakInfo }, { log });
            fs.writeFileSync(path.join(dir, `soak-${pg.name}-${pg.sid}.json`), JSON.stringify(sk, null, 1)); soakSummary = sk.summary;
          } else { const wav = readWav(path.join(dir, 'recording.wav')); output = measureOutput(wav.channels, wav.sampleRate); a = analyze(wav, JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8')), runLog); scopeForeign(a, pages.size); fs.writeFileSync(path.join(dir, `analysis-${pg.name}-${pg.sid}.json`), JSON.stringify(a, null, 1)); }
        } catch (e) { log('analysis failed for ' + pg.name + ': ' + e.message); }
      }
      const throttling = timerStats(L);
      const summary = lockSummary({ a, L, pageData: pg.last, cmdIndex: (c) => commands.findIndex((x) => x.seq === c.seq), schedule: [{ rel: 'start', at: 112 }], throttling, probes: [], output });
      Object.assign(summary, lockExtras({ a, L, evOfSeq: (seq) => { const i = commands.findIndex((x) => x.seq === seq); return a && i >= 0 ? a.events.find((e) => e.i === i) : undefined; }, track1Seconds: tones1 ? track1Seconds : null, durations: planOf(T) === 'v6' && v6 ? v6.durations : v4 ? v4.durations : v3 ? v3.durations : null }));
      if (soakSummary) summary.soak = { ...soakSummary, ...(backend ? { pcmRequests: apiStats, backendPrepared: backend.prepared } : {}) };
      Object.assign(summary, { target: pg.name, sid: pg.sid, mode: 'ordinary tab (no automation, no autoplay capability), started by the user\'s tap', firstPlay: (L.plays || [])[0] || null, pushes: pg.samples.length, pushClock: { uncMs: fit.uncMs, driftPpm: fit.driftPpm, n: pg.samples.length }, pathLatency: a ? a.pathLatency : null, airplay: airLog });
      fs.writeFileSync(path.join(dir, `lock-summary-${pg.name}-${pg.sid}.json`), JSON.stringify(summary, null, 1));
      fs.writeFileSync(path.join(dir, `page-${pg.name}-${pg.sid}.json`), JSON.stringify({ last: pg.last, samples: pg.samples, runLog }, null, 1));
      results.push({ target: pg.name, sid: pg.sid, summary });
    }
    return { dir, landingUrl, results, airplay: airLog };
  } finally {
    if (airIv) clearInterval(airIv);
    if (cap) { try { await cap.stop(); } catch (e) {} }
    if (backend) backend.stop();
    if (runAwake) runAwake.stop();
    if (alertVolBefore !== null) { try { execFileSync('/usr/bin/osascript', ['-e', 'set volume alert volume ' + alertVolBefore]); log('Mac alert volume restored to ' + alertVolBefore); } catch (e) { log('could not restore the alert volume (' + alertVolBefore + '): ' + e.message); } }
    await srv.close();
  }
}

/** Page clock from one-way pushes: page time <= arrival, so page - arrival is a lower bound of the
 *  offset; the windowed maxima (30 s) are fitted with a line. Uncertainty: spread of those maxima. */
export function fitPushClock(samples) {
  const rows = samples.map((s) => ({ p: s.pageMs, d: s.pageMs * 1e6 - Number(s.recvNs) }));
  if (!rows.length) return { theta: () => 0, uncMs: null, driftPpm: null };
  const p0 = rows[0].p, win = new Map();
  for (const r of rows) { const k = Math.floor((r.p - p0) / 30000); if (!win.has(k) || win.get(k).d < r.d) win.set(k, r); }
  const pts = [...win.values()];
  let a = pts[0].d, b = 0;
  if (pts.length >= 2) { const n = pts.length, mx = pts.reduce((x, r) => x + (r.p - p0), 0) / n, my = pts.reduce((x, r) => x + r.d, 0) / n; let sxx = 0, sxy = 0; for (const r of pts) { sxx += (r.p - p0 - mx) ** 2; sxy += (r.p - p0 - mx) * (r.d - my); } b = sxx > 0 ? sxy / sxx : 0; a = my - b * mx; }
  const theta = (pageMs) => a + b * (pageMs - p0);
  const resid = Math.max(...pts.map((r) => Math.abs(r.d - theta(r.p)))) / 1e6;
  return { theta, uncMs: +(resid + 5).toFixed(1), driftPpm: +(b / 1e3).toFixed(2) };
}


/**
 * Lock test extras: the user's lock-screen actions (Media Session) with what followed (page side and,
 * with a recording, sound), the automatic track switch as heard, and the last things the page logged
 * before it was suspended (first gap of > 5 s between 1 s ticks while hidden).
 */
export function lockExtras({ a, L, evOfSeq = () => undefined, track1Seconds, durations = null }) {
  const rel = (t) => (L.hiddenAt ? +((t - L.hiddenAt) / 1000).toFixed(1) : null);
  const ticksAfter = (t, sec) => L.ticks.filter((k) => k.t > t && k.t < t + sec * 1000);
  let k = 0;   // same numbering as the analysis commands built from the play / pause / seekto actions
  const actions = (L.session || []).filter((x) => x.ev === 'action').map((x) => {
    const seq = ['play', 'pause', 'seekto'].includes(x.action) ? 5000 + k++ : null;
    const tk = ticksAfter(x.t, 6);
    const row = { action: x.action, atS: rel(x.t), seekTime: x.seekTime, vis: x.vis, plays: (L.plays || []).filter((p) => p.t >= x.t - 5 && p.t < x.t + 3000).map((p) => ({ dtMs: Math.round(p.t - x.t), rejected: p.err || null })), pausedAfter: tk.length ? tk[tk.length - 1].paused : null, ctAfter: tk.length ? tk[tk.length - 1].ct : null, ticksAfter6s: tk.length };
    const e = seq !== null ? evOfSeq(seq) : undefined;
    if (e) Object.assign(row, { kind: e.kind, soundBack: e.settled ?? null, latencyMs: e.latencyMs ?? null, posErrorMs: e.posErrorMs ?? null, stopMs: e.stopMs ?? null, stepRepeatMs: e.stepRepeatMs ?? null, stepSkipMs: e.stepSkipMs ?? null });
    return row;
  });
  // the automatic switch as heard: a decoded segment starting near position 0 right after one ending near the end of track 1
  let trackSwitch = null;
  if (a && track1Seconds) {
    const segs = a.decode.segments;
    for (let i = 1; i < segs.length; i++) if (segs[i - 1].posEnd > track1Seconds - 3 && segs[i].posStart < 2) { trackSwitch = { endOfTrack1AtRecS: segs[i - 1].recEnd, lastPosTrack1: segs[i - 1].posEnd, startOfTrack2AtRecS: segs[i].recStart, firstPosTrack2: segs[i].posStart, gapMs: +((segs[i].recStart - segs[i - 1].recEnd) * 1000).toFixed(1) }; break; }
  }
  // every switch to a new track start as heard: a decoded segment starting near position 0 after one that ended well into a track
  const switches = [];
  if (a && a.decode) {
    const segs = a.decode.segments;
    for (let i = 1; i < segs.length; i++) if (segs[i].posStart < 2 && segs[i - 1].posEnd > 20) {
      const near = durations ? durations.find((d) => Math.abs(segs[i - 1].posEnd - d) < 3) : null;
      switches.push({ atRecS: +segs[i].recStart.toFixed(2), prevEndPos: segs[i - 1].posEnd, prevTrackEnd: near ?? null, endedAtTrackEnd: near != null, gapMs: +((segs[i].recStart - segs[i - 1].recEnd) * 1000).toFixed(1), firstPos: segs[i].posStart });
    }
  }
  // the page's own trace: the entries that matter for these questions, on the hidden-relative clock
  const traceHi = (L.trace || []).filter((e) => /track|gap|peq|drain|play\.error|error|stall|session|suspend|visib/i.test(e.type || '')).slice(0, 300).map((e) => ({ atS: e.tPage != null ? rel(e.tPage) : null, ...e, tPage: undefined }));
  // what happened last before the page went quiet (suspended)
  let suspension = null;
  for (let i = 1; i < L.ticks.length; i++) {
    const gap = L.ticks[i].t - L.ticks[i - 1].t;
    if (gap > 5000 && L.ticks[i - 1].vis === 'hidden') {
      const tEnd = L.ticks[i - 1].t;
      const evs = [
        ...(L.media || []).map((m) => ({ t: m.t, what: 'media ' + m.ev + (m.rs != null ? ' rs' + m.rs : '') })),
        ...(L.mms || []).map((m) => ({ t: m.t, what: 'mms ' + m.ev + (m.streaming !== undefined ? ' streaming=' + m.streaming : '') })),
        ...(L.session || []).map((m) => ({ t: m.t, what: 'session ' + m.ev + ' ' + (m.action || m.prop || '') + (m.value !== undefined ? '=' + m.value : '') })),
        ...(L.plays || []).map((p) => ({ t: p.t, what: 'play() ' + (p.err ? 'rejected ' + p.err : 'ok') })),
        ...(L.cmds || []).map((c) => ({ t: c.t, what: 'command ' + c.label })),
        ...(L.vis || []).map((v) => ({ t: v.t, what: 'page ' + v.s }))
      ].filter((x) => x.t <= tEnd + 1000).sort((x, y) => x.t - y.t).slice(-15).map((x) => ({ atS: rel(x.t), what: x.what }));
      suspension = { lastTickAtS: rel(tEnd), gapS: +(gap / 1000).toFixed(1), resumedAtS: rel(L.ticks[i].t), resumedVis: L.ticks[i].vis, lastState: L.ticks[i - 1], lastEvents: evs };
      break;
    }
  }
  // the engine's keep-alive: its trace events, and clicks in the recording within 0.3 s of a start/stop
  const keep = (L.trace || []).filter((e) => /^keepalive\.|^el\./.test(e.type || '')).map((e) => ({ atS: e.tPage != null ? rel(e.tPage) : null, type: e.type, ...(e.why ? { why: e.why } : {}), ...(e.err !== undefined ? { err: e.err } : {}), ...(e.e ? { e: e.e } : {}) }));
  // every quiet stretch (> 5 s between ticks) while hidden, with the action or event just before it
  const quiet = [];
  for (let i = 1; i < L.ticks.length; i++) { const g = L.ticks[i].t - L.ticks[i - 1].t; if (g > 5000) quiet.push({ fromS: rel(L.ticks[i - 1].t), toS: rel(L.ticks[i].t), gapS: +(g / 1000).toFixed(1), visBefore: L.ticks[i - 1].vis, visAfter: L.ticks[i].vis, pausedBefore: L.ticks[i - 1].paused }); }
  // media element events (elements in the document only): dispatch time vs the event's own time (a
  // gap means it was delivered late, e.g. on wake), position, paused; and whether currentTime moved
  // while hidden after each play (page-side evidence of real playback when there is no recording)
  const mediaTimeline = (L.media || []).filter((m) => ['play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'emptied', 'seeking', 'seeked', 'suspend'].includes(m.ev)).map((m) => ({ atS: rel(m.t), eventAtS: m.et ? rel(m.et) : null, lateS: m.et ? +((m.t - m.et) / 1000).toFixed(1) : null, ev: m.ev, ct: m.ct != null ? +m.ct.toFixed(2) : null, paused: m.paused, vis: m.vis }));
  const unlockT = (L.vis || []).find((v) => L.hiddenAt && v.t > L.hiddenAt && v.s === 'visible');
  const lastHiddenTick = L.ticks.filter((k) => k.vis === 'hidden').pop() || null;
  const firstVisibleTick = unlockT ? L.ticks.find((k) => k.t >= unlockT.t) : null;
  const atUnlock = { unlockAtS: unlockT ? rel(unlockT.t) : null, lastHiddenTick: lastHiddenTick ? { atS: rel(lastHiddenTick.t), ct: lastHiddenTick.ct, paused: lastHiddenTick.paused } : null, firstVisibleTick: firstVisibleTick ? { atS: rel(firstVisibleTick.t), ct: firstVisibleTick.ct, paused: firstVisibleTick.paused } : null };
  return { mediaTimeline, atUnlock, keepalive: keep, actionSequence: (L.session || []).filter((x) => x.ev === 'action').map((x) => `${rel(x.t)}s ${x.action}${x.seekTime != null ? ' ' + (+x.seekTime).toFixed(2) : ''}`), sessionActions: actions, trackSwitch, switches, quiet, traceHighlights: traceHi, traceCount: (L.trace || []).length, endedByHarness: L.endedByHarness || null, afterEnd: L.afterEnd || null, suspension, sessionLog: (L.session || []).slice(0, 60).map((x) => ({ ...x, atS: rel(x.t) })), mmsLog: (L.mms || []).slice(-40).map((x) => ({ ...x, atS: rel(x.t) })) };
}


/** Dry run of the lock-tab pages on this Mac's Safari: open each page, click its start button (a real click,
 *  so the first play is in a user gesture), wait for the lock prompt, minimize (page hidden, as when the phone
 *  locks), wait until the page's schedule is done, restore (as the unlock), wait for the page to finish. */
async function driveDry({ Ts, url, base, log, pagesSeen }) {
  // as for --mac runs: wake the display for the run (a sleeping or locked console refuses the session)
  const { keepDisplayAwake } = await import('./machine.mjs');
  const awake = keepDisplayAwake(log);
  if (awake && awake.active) await sleep(2500);
  const drv = await startMacDriver('safari', 4700 + Math.floor(Math.random() * 300));
  const wd = drv.wd;
  // interrupted (SIGINT/SIGTERM): end the WebDriver session properly (DELETE) before safaridriver stops, as
  // --mac runs do; killing it with the session open left Safari paired to a dead session and the Safari that
  // was then quit crashed (Mac mini, 2026-11-17 16:48)
  let stopping = false;
  const onSig = async () => { if (stopping) return; stopping = true; log('dry: interrupted: closing the WebDriver session'); try { await wd.close(); } catch (e) {} try { drv.proc.kill(); } catch (e) {} if (awake) awake.stop(); process.exit(130); };
  process.once('SIGINT', onSig); process.once('SIGTERM', onSig);
  try {
    await wd.newSession({ browserName: 'safari' });
    try { execFileSync('osascript', ['-e', 'tell application "Safari" to activate']); } catch (e) {}
    for (const T of Ts) {
      await wd.navigate(base + url(T));
      let btn = null;
      for (let i = 0; i < 300; i++) { try { const r = await wd.execute('const b = document.getElementById("rph-lock-start"); return b ? [!b.disabled, b.textContent] : null;'); if (r && r[0]) break; } catch (e) {} await sleep(200); }
      btn = await wd.find('#rph-lock-start');
      try { execFileSync('osascript', ['-e', 'tell application "Safari" to activate']); } catch (e) {}
      await wd.click(btn);
      log(`dry: ${T.name}: start clicked`);
      for (let i = 0; i < 1200; i++) { const t = await wd.execute('const b = document.getElementById("rph-lock-start"); return b ? b.textContent : "";'); if (/锁屏/.test(t) && /现在请|立刻/.test(t)) break; await sleep(500); }
      await wd.minimize(); log(`dry: ${T.name}: minimized (as the lock)`);
      for (let i = 0; i < 2400; i++) { const d = await wd.execute('return !!(window.__rph && window.__rph.lock && window.__rph.lock.done && window.__rph.lock.done());'); if (d) break; await sleep(1000); }
      await sleep(3000);
      await wd.setRect({ width: 1200, height: 900 }); log(`dry: ${T.name}: restored (as the unlock)`);
      for (let i = 0; i < 120; i++) { const t = await wd.execute('const b = document.getElementById("rph-lock-start"); return b ? b.textContent : "";'); if (/完成/.test(t)) break; await sleep(500); }
      log(`dry: ${T.name}: finished`);
      await sleep(5000);   // the page's last log push (after its final pause) must reach the runner
    }
  } catch (e) { log('dry driver error: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')); throw e; }
  finally { process.removeListener('SIGINT', onSig); process.removeListener('SIGTERM', onSig); try { await wd.close(); } catch (e) {} try { drv.proc.kill(); } catch (e) {} if (awake) awake.stop(); }
}
