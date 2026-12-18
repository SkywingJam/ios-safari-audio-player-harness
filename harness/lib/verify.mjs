#!/usr/bin/env node
// Entry point: harness/verify --fast | --mac | --device  (see README.md)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { runSelftest } from './selftest.mjs';
import { runMac, reanalyze, restoreAudio, gitInfo, ROOT, RUNS, Blocked, buildTool } from './mac.mjs';
import { TARGETS, externalTarget } from './targets.mjs';
import { acquireLock, LOCK_FILE, readLock, holderAlive } from './lock.mjs';
import { machine, silentGuardProblems, screenState } from './machine.mjs';
import { WebDriver } from './webdriver.mjs';
import { median } from './dsp.mjs';
import { assertFreeSpace, pruneRecordings, DISK } from './diskguard.mjs';
import { score, computeBaseline } from './score.mjs';
import { compactChecks, targetRows, previousLines, attachDeltas, markdown } from './report.mjs';
import { readWav } from './wav.mjs';
import { rescoreSoak } from './soakrescore.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const log = (...m) => console.error(...m);
// runs.jsonl may live outside the checkout (RPH_RUNS_JSONL)
const RUNS_JSONL = process.env.RPH_RUNS_JSONL || path.join(ROOT, 'runs.jsonl');

// every line says which machine and Safari version it came from; trends only compare within a machine
function appendRun(rec) { const m = machine(); fs.appendFileSync(RUNS_JSONL, JSON.stringify({ ...rec, machine: m.name, safari: m.safari }) + '\n'); }
function writeOut(name, obj) { fs.mkdirSync(RUNS, { recursive: true }); const p = path.join(RUNS, name); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); return p; }
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function usage() {
  console.log(`usage: harness/verify <mode> [options]
  --fast                       layer 1: analyzer self-test on synthetic recordings (no browser, ~1 min)
  --mac                        layer 2: drive Mac Safari, record through BlackHole, analyze, score
      --targets a,b            ${Object.keys(TARGETS).join(', ')}  (default: aplus-direct,native,aplus,d-aac)
      --seed N                 scenario seed (default 1)
      --repeat N               run each target N times with the same seed (repeatability)
      --engine safari|wkwebview  wkwebview = development stand-in, not a Safari result
      --format wav48|wav44|mp3|m4a|flac  source file served to the page (default wav48)
      --page PATH|URL          test a page outside the harness (implements window.playerControl)
      --page-root DIR          directory served as /ext/ (default: the page's directory)
      --name NAME              label for --page runs (default ext-<file name>)
      --peq yes|no             override the page's playerControl.capabilities.peq
      --baseline-runs N        native <audio> runs for the relative gates (default 3; native
                               runs listed in --targets count towards it)
      --commands execute|click execute (default): commands via WebDriver execute script with
                               webkit:alwaysAllowAutoplay; click: tap #rph-go (real user gesture,
                               needs the Safari window frontmost)
  --mac and --device take a machine-wide lock (${LOCK_FILE}) and wait for it.
  --soak                       long playback on Mac Safari (--minutes 29): a playlist cut from one continuous
                               timeline (--tracks 6 --track-seconds 330), automatic switches, seeks, pauses,
                               a minimized-window stretch; windowed analysis; takes --page/--page-root/--name;
                               --source pcm: the page plays through the reference PCM segment API
                               (engine/tools/pcm-local.mjs, proxied same-origin); --long-file F: one long file instead
                               of the playlist (start, deep seeks, uninterrupted stretches; memory sampled);
                               --night (with --minutes 150): six tracks then a 3 h file on one timeline,
                               switches, deep seeks, pauses up to 5 min, two hidden stretches
                               --scenario farseek | ending | startseek: startseek (3 x 480 s) loads track 2 at
                               23.4 s and plays the moment load() resolves (PCM: the server answers the
                               first request 503 pcm_preparing), then seeks while playing to
                               153, 207.3, 415.9, 100.9 s; verdict in lib/startseek.mjs (engine M13);
                               --pcm-delay-ms N delays each PCM segment request (slow link)
                               a recording of 10 min or more is deleted once analysed (soak.json stays);
                               --keep-recording keeps it
  --device                     layer 3: iPhone Safari over USB (probes, then runs if available);
                               takes --targets, --page/--page-root/--name, --repeat, --level (default -20);
                               --wait-device [MIN] polls every 20 s until the phone is unlocked (default 30 min)
      --audio usb|airplay      usb (default): screen/audio capture over USB; airplay: the phone sends its
                               audio to this Mac (AirPlay receiver), recorded from BlackHole; waits until
                               the phone has connected (--airplay-wait MIN, default 30)
      --lock                   lock-screen scenario (start unlocked, wait for the phone to lock, commands
                               scheduled in the page; started by a real tap unless --no-tap; page log
                               read back after the unlock); --lock-wait MIN (10), --unlock-wait MIN (25);
                               --audio airplay records the sound too, otherwise page side only
      --lock-tab               lock test in ordinary Safari tabs opened by the user (landing page); --plan v2|v3|v4|v6|lsoak|lsoakpcm (native-plain always v5); --optional-last;
                               lsoakpcm: PCM via the reference PCM server, long file;
                               --variants 'A:,C:keepalive=context' (the external page per variant)
                               (v3: engine playlist of 4 tracks, timer PEQ while hidden, the user's
                               lock-screen controls on prompt; v2 default: 5 min continuous, automatic next track, seeks, user's lock-screen
                               controls, then pause/resume) or v1; --track1-seconds N (325); --page-query
                               'k=v' appended to the external page's URL (e.g. its own playlist parameter)
  --rescore MAC_JSON           re-analyze + re-score a whole stored --mac invocation (.runs/mac-*.json)
  --reanalyze DIR              re-run analysis + scoring on a stored run
  --rescore-soak DIR           re-run the soak analysis (+ review-3 verdicts) on a stored --soak run directory
                               (current analyzer and thresholds; nothing is written there; --out FILE for the JSON;
                               exit 0 pass, 1 fail, 3 incomplete or no valid measurement)
      --baseline-dirs A,B,C    stored native runs to use as the baseline for relative gates
  --restore-audio              put the default output device back if a run was interrupted
  --only SUBSTR                (with --fast) run matching self-test cases only
Output: score JSON on stdout; one line per run appended to harness/runs.jsonl.`);
}

function controlVerdicts(results) {
  const out = {};
  const ev = (r, kind, f) => r.analysis ? r.analysis.events.filter((e) => e.kind === kind || (kind === 'resume' && e.kind && e.kind.startsWith('resume'))).map((e) => e[f]).filter((x) => typeof x === 'number') : [];
  for (const r of results) {
    if (!r.score) continue;
    const role = TARGETS[r.target]?.role;
    const seekReplay = ev(r, 'seek_playing', 'replayMs'), resumeReplay = ev(r, 'resume', 'replayMs');
    const v = { role, valid: r.score.valid, seekReplayMs: seekReplay, resumeReplayMs: resumeReplay, seekStaleMs: ev(r, 'seek_playing', 'staleMs') };
    if (role === 'positive control') { v.pass = r.score.valid && seekReplay.length > 0 && Math.max(...seekReplay) >= 100; v.rule = 'must detect >= 100 ms of replayed old audio after at least one seek (WebKit 294248)'; }
    if (role === 'negative control') { v.pass = r.score.valid && seekReplay.length > 0 && Math.max(...seekReplay, ...resumeReplay) <= 10; v.rule = 'must not report replayed old audio (<= 10 ms) after any seek or resume'; }
    (out[r.target] ||= []).push(v);
  }
  return out;
}

function repeatability(results) {
  const byTarget = {};
  for (const r of results) if (r.score && r.score.valid) (byTarget[r.target] ||= []).push(r);
  const out = {};
  for (const [t, rs] of Object.entries(byTarget)) {
    if (rs.length < 2) continue;
    const metrics = {};
    const keys = ['start', 'resumeLatency', 'resumeStale', 'seekLatency', 'seekStale', 'seekPosError', 'pauseStop', 'peqLatency', 'peqSilence'];
    for (const k of keys) {
      const meds = rs.map((r) => r.analysisSummary[k] && r.analysisSummary[k].median).filter((x) => typeof x === 'number');
      const maxs = rs.map((r) => r.analysisSummary[k] && r.analysisSummary[k].max).filter((x) => typeof x === 'number');
      if (meds.length === rs.length) metrics[k] = { medians: meds, medianRangeMs: +(Math.max(...meds) - Math.min(...meds)).toFixed(1), maxes: maxs, maxRangeMs: maxs.length ? +(Math.max(...maxs) - Math.min(...maxs)).toFixed(1) : null };
    }
    for (const k of ['pops', 'dropouts', 'jumps', 'clipping']) metrics[k] = rs.map((r) => r.analysisSummary[k]);
    const verdicts = rs.map((r) => r.score.summary.failed.slice().sort().join(','));
    out[t] = { runs: rs.length, sameFailedChecks: verdicts.every((v) => v === verdicts[0]), failedChecksPerRun: rs.map((r) => r.score.summary.failed), alignmentErrorMs: rs.map((r) => r.analysisSummary.alignment.errorMs), metrics };
  }
  return out;
}

async function main() {
  if (has('--help') || has('-h') || !args.length) { usage(); return 0; }
  const git = gitInfo();
  const startedAt = new Date().toISOString();
  if (has('--probe-visibility')) {
    // No sound: open a blank Safari page and read document.visibilityState with the screen as it is, then
    // after declaring user activity for a few seconds (caffeinate -u, ends by itself; wakes a sleeping
    // display, holds off the screen saver; a locked screen stays locked). Takes the audio lock because
    // safaridriver allows one session at a time.
    const lock = await acquireLock({ log, purpose: 'verify --probe-visibility' });
    const port = 4950 + Math.floor(Math.random() * 40);
    const drv = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: 'ignore' });
    const out = { machine: machine().name, at: new Date().toISOString(), steps: [] };
    try {
      const wd = new WebDriver('http://127.0.0.1:' + port);
      for (let i = 0; i < 50; i++) { try { await wd.status(); break; } catch (e) { await new Promise((r) => setTimeout(r, 100)); } }
      await wd.newSession({ browserName: 'safari' });
      await wd.navigate('data:text/html,<title>visibility probe</title><p>visibility probe (no sound)</p>');
      const sample = async (label) => { const v = await wd.execute('return [document.visibilityState, document.hasFocus(), window.innerWidth, window.innerHeight];'); out.steps.push({ label, at: new Date().toISOString(), visibilityState: v[0], hasFocus: v[1], viewport: [v[2], v[3]], screen: screenState(buildTool) }); };
      await sample('as found');
      spawn('/usr/bin/caffeinate', ['-u', '-t', '8'], { stdio: 'ignore' });
      for (const ms of [1500, 4000]) { await new Promise((r) => setTimeout(r, ms)); await sample('after caffeinate -u (' + ms + ' ms)'); }
      try { await wd.close(); } catch (e) {}
    } finally { try { drv.kill(); } catch (e) {} lock.release(); }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  if (has('--restore-audio')) { console.log(JSON.stringify(restoreAudio() || { restored: false, reason: 'nothing to restore' })); return 0; }
  if (has('--rescore-soak')) {
    const r = rescoreSoak(path.resolve(opt('--rescore-soak')), { log: (m) => console.error(m) });
    const txt = JSON.stringify(r, null, 1);
    if (opt('--out')) fs.writeFileSync(path.resolve(opt('--out')), txt); else console.log(txt);
    return r.verdict.ok ? 0 : r.verdict.status === 'fail' ? 1 : 3;   // 3: incomplete or no valid measurement
  }
  if (has('--reanalyze')) { const r = reanalyze(path.resolve(opt('--reanalyze')), { baselineDirs: (opt('--baseline-dirs') || '').split(',').filter(Boolean).map((d) => path.resolve(d)) }); console.log(JSON.stringify({ dir: r.dir, score: r.score, summary: r.analysisSummary }, null, 2)); return r.score.ok ? 0 : 1; }

  if (has('--rescore')) {
    // Re-analyze and re-score every run of a stored `verify --mac` invocation (mac-*.json): same
    // recordings, current analyzer + thresholds, baseline rebuilt from that invocation's native runs.
    const src = JSON.parse(fs.readFileSync(path.resolve(opt('--rescore')), 'utf8'));
    const runs = src.results.filter((r) => r.dir && fs.existsSync(path.join(r.dir, 'recording.wav')));
    const reA = runs.map((r) => ({ r, x: reanalyze(r.dir) }));
    const natives = reA.filter(({ r }) => r.target === 'native');
    const baseline = natives.length ? computeBaseline(natives.map(({ x }) => x.analysis), natives.map(({ r }) => path.relative(ROOT, r.dir))) : null;
    const byTarget = {};
    for (const { r, x } of reA) {
      const c = JSON.parse(fs.readFileSync(path.join(r.dir, 'commands.json'), 'utf8'));
      const T = TARGETS[r.target] || {};
      const peq = c.target ? c.target.peq : !!T.peq;
      const sc = score(x.analysis, { notApplicable: c.target ? c.target.notApplicable : (T.notApplicable || []), requiredChecks: peq ? ['peq.latency_ms'] : [], baseline: baseline && baseline.runs ? baseline : null, platform: 'mac' });
      fs.writeFileSync(path.join(r.dir, 'score.json'), JSON.stringify(sc, null, 1));
      if (r.role !== 'baseline' || !src.results.some((q) => q.role === 'target' && q.target === r.target)) (byTarget[r.target] ||= []).push(sc);
    }
    const compact = {};
    for (const [name, scs] of Object.entries(byTarget)) compact[name] = { runs: scs.length, okRuns: scs.filter((x) => x.ok).length, invalidRuns: scs.filter((x) => !x.valid).length, rows: targetRows(scs.filter((x) => x.valid)).map((row) => ({ ...row, delta: null })) };
    const md = markdown(compact, { at: new Date().toISOString() + ' (rescored from ' + path.basename(opt('--rescore')) + ', recorded at commit ' + String(src.commit).slice(0, 7) + ')', commit: git.commit, dirty: git.dirty, engine: src.engine, seed: src.seed, repeat: src.repeat, baseline });
    const file = writeOut('rescore-' + stamp() + '.md', null);
    fs.writeFileSync(file, md);
    log(md);
    console.log(JSON.stringify({ mode: 'rescore', from: opt('--rescore'), recordedAtCommit: src.commit, scoredAtCommit: git.commit, baseline, compact, summaryFile: file }, null, 2));
    return 0;
  }

  if (has('--fast')) {
    const t0 = Date.now();
    const st = runSelftest({ only: opt('--only'), log });
    const out = { mode: 'fast', ...git, at: new Date().toISOString(), ok: st.passed === st.total, selftest: { passed: st.passed, total: st.total, seconds: +((Date.now() - t0) / 1000).toFixed(1) }, cases: st.results };
    out.file = writeOut('fast-' + stamp() + '.json', out);
    appendRun({ at: out.at, mode: 'fast', commit: git.commit, dirty: git.dirty, ok: out.ok, passed: st.passed, total: st.total, failedCases: st.results.filter((r) => !r.ok).map((r) => r.id) });
    console.log(JSON.stringify({ mode: out.mode, ok: out.ok, selftest: out.selftest, failed: st.results.filter((r) => !r.ok), file: out.file }, null, 2));
    return out.ok ? 0 : 1;
  }

  // silent test machine (machine.json silentOnly): nothing that could make a sound unless every output
  // is safe right now; never anything that needs a phone or a real output device
  const audioModes = ['--soak', '--mac', '--device'].filter((k) => has(k));
  // disk limits on this machine (lib/diskguard.mjs): old recordings pruned, no audio run below the free-space limit
  if (audioModes.length) {
    pruneRecordings(RUNS, log);
    try { assertFreeSpace(log); } catch (e) { console.log(JSON.stringify({ mode: audioModes[0].slice(2), ok: false, blocked: [e.message], lowDisk: e.lowDisk })); return 3; }
  }
  if (audioModes.length && machine().silentOnly) {
    // a lock-tab dry run with --audio local plays only this Mac's Safari into BlackHole: the usual guard
    const dryLocalRun = has('--device') && has('--lock-tab') && opt('--audio') === 'local' && has('--dry-local');
    let problems = has('--device') && !dryLocalRun ? ['--device (iPhone / AirPlay) is not run on a silent machine'] : silentGuardProblems();
    // "another process is holding audio" while another harness run holds the audio lock is that run playing
    // into BlackHole: queue on the lock instead of refusing. routeAudio() checks every output again once the
    // lock is ours, so a foreign program holding audio is still refused then.
    const holder = readLock();
    if (problems.length && problems.every((p) => /^another process is holding audio/.test(p)) && holder && holder.pid !== process.pid && holderAlive(holder)) {
      log(`audio held by another harness run (pid ${holder.pid}, ${holder.purpose}${holder.expectedEndAt ? ', expected to end ' + holder.expectedEndAt : ''}): queueing on the audio lock; outputs are checked again once it is free`);
      problems = [];
    }
    if (problems.length) { console.log(JSON.stringify({ mode: audioModes[0].slice(2), ok: false, blocked: problems, machine: machine().name })); log('REFUSED on silent machine ' + machine().name + ': ' + problems.join('; ')); return 3; }
    log(`silent machine ${machine().name}: outputs checked (${machine().loopback} default and system, physical outputs silent)`);
  }

  // diagnostics: record N s from the loopback device (with the recorder's own markers) and report the peak,
  // optionally after the lock-tab preliminaries (alert volume via osascript, a LAN server), to bisect a
  // silent capture (Mac mini, 2026-11-17)
  if (has('--record-test')) {
    const { startRecorder, routeAudio, restoreAudio } = await import('./mac.mjs');
    const dev = opt('--device-name', 'BlackHole 2ch'), secs = +opt('--record-test', '5');
    const lk = await acquireLock({ log, purpose: 'verify --record-test', expectedMs: 60e3 });
    const dir = path.join(RUNS, 'record-test-' + stamp()); fs.mkdirSync(dir, { recursive: true });
    try {
      if (has('--with-osascript')) { try { execFileSync('/usr/bin/osascript', ['-e', 'alert volume of (get volume settings)']); } catch (e) { log('osascript: ' + e.message); } }
      if (has('--with-route')) routeAudio(dev);
      const rec = startRecorder(path.join(dir, 'recording.wav'), path.join(dir, 'recorder.json'), dev, secs + 5);
      await rec.waitFor(/"recording":true/, 10000);
      await new Promise((r) => setTimeout(r, secs * 1000));
      await rec.stop();
      if (has('--with-route')) restoreAudio();
      const buf = fs.readFileSync(path.join(dir, 'recording.wav')); let off = 12, data = 0, bits = 32, ch = 2;
      while (off < 4096) { const id = buf.toString('ascii', off, off + 4), sz = buf.readUInt32LE(off + 4); if (id === 'fmt ') { ch = buf.readUInt16LE(off + 10); bits = buf.readUInt16LE(off + 22); } if (id === 'data') { data = off + 8; break; } off += 8 + sz + (sz & 1); }
      let pk = 0, nz = 0; const bps = bits / 8 * ch;
      for (let o = data; o + 4 <= buf.length; o += bps) { const v = Math.abs(bits === 32 ? buf.readFloatLE(o) : buf.readInt16LE(o) / 32768); if (v > pk) pk = v; if (v > 0) nz++; }
      console.log(JSON.stringify({ mode: 'record-test', device: dev, seconds: secs, peak: pk, nonzeroSamples: nz, dir }));
    } finally { lk.release(); }
    return 0;
  }

  if (has('--soak')) {
    // Long playback on Mac Safari (about 29 min by default): a playlist cut from one continuous
    // timeline, automatic track switches, a few seeks and pauses, a stretch with the window minimized.
    const peqOpt = opt('--peq') === undefined ? undefined : /^(1|y|yes|true|on)$/i.test(opt('--peq'));
    const target = has('--page') ? { ...externalTarget({ page: opt('--page'), root: opt('--page-root'), name: opt('--name'), peq: peqOpt }), ...(opt('--page-query') ? { query: opt('--page-query') } : {}) } : (opt('--targets', 'native'));
    const farseek = opt('--scenario') === 'farseek', ending = opt('--scenario') === 'ending', startseek = opt('--scenario') === 'startseek', pauseseek = opt('--scenario') === 'pauseseek', review3 = ['peqseek', 'refused', 'prevsil'].includes(opt('--scenario'));
    const minutes = +opt('--minutes', farseek ? '3' : ending || startseek ? '2' : pauseseek ? '4' : review3 ? (opt('--scenario') === 'prevsil' && !has('--short') ? '14' : '2') : '29');
    const lock = await acquireLock({ log, purpose: 'verify --soak', expectedMs: (minutes + 15) * 60e3 });
    let r;
    const longFile = opt('--long-file');
    const soakOpt = { tracks: +opt('--tracks', farseek || startseek || pauseseek || review3 ? '3' : ending ? '2' : '6'), trackSeconds: +opt('--track-seconds', ending ? '30' : startseek ? '480' : '330'), ...(opt('--pcm-delay-ms') ? { pcmDelayMs: +opt('--pcm-delay-ms') } : {}), minutes, source: opt('--source', 'decode'),
      ...(longFile ? { long: { file: path.resolve(longFile), seconds: +opt('--long-seconds', '11400.00285') } } : {}), ...(has('--night') ? { night: true } : {}), ...(opt('--scenario') ? { scenario: opt('--scenario') } : {}), ...(has('--keep-recording') ? { keepRecording: true } : {}), ...(has('--short') ? { short: true } : {}) };
    try { r = await runMac({ target, engine: opt('--engine', 'safari'), seed: 1, format: 'wav48', log, commandMode: 'execute', soak: soakOpt }); }
    finally { lock.release(); }
    const out = { mode: 'soak', ...git, at: new Date().toISOString(), minutes, target: r.target, dir: r.dir, soak: r.soak, soakVerdict: r.soakVerdict || null, ...(r.ending ? { ending: r.ending } : {}), ...(r.startSeek ? { startSeek: r.startSeek } : {}), ...(r.pauseSeek ? { pauseSeek: r.pauseSeek } : {}), ...(r.review3 ? { review3: r.review3 } : {}), pageTrace: r.pageTrace || null, commandErrors: r.commandErrors, pageErrors: r.pageErrors };
    out.file = writeOut('soak-' + stamp() + '.json', out);
    appendRun({ at: out.at, mode: 'soak', target: r.target, commit: git.commit, dirty: git.dirty, pageVisibility: r.pageVisibility ? { start: r.pageVisibility.start, end: r.pageVisibility.end, polls: r.pageVisibility.polls } : null, ok: !!(r.soak && r.soakVerdict && r.soakVerdict.ok), ...(r.soakVerdict && !r.soakVerdict.ok ? { problems: r.soakVerdict.problems } : {}), ...(r.review3 ? { review3: { kind: r.review3.kind, ok: r.review3.ok, problems: r.review3.problems } } : {}), ...(r.pauseSeek ? { pauseSeek: { ok: r.pauseSeek.ok, problems: r.pauseSeek.problems } } : {}), ...(r.ending ? { ending: { ok: r.ending.ok, problems: r.ending.problems } } : {}), ...(r.startSeek ? { startSeek: { ok: r.startSeek.ok, problems: r.startSeek.problems, startErrorMs: r.startSeek.start.errorMs, seekErrorsMs: r.startSeek.seeks.map((x) => x.analyzer && x.analyzer.posErrorMs != null ? x.analyzer.posErrorMs : x.errorMs), source: opt('--source', 'decode'), ...(opt('--pcm-delay-ms') ? { pcmDelayMs: +opt('--pcm-delay-ms') } : {}) } } : {}), report: true, dir: path.relative(ROOT, r.dir) });
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  if (has('--mac')) {
    const peqOpt = opt('--peq') === undefined ? undefined : /^(1|y|yes|true|on)$/i.test(opt('--peq'));
    const targets = has('--page') && !has('--targets') ? [] : (opt('--targets', 'aplus-direct,native,aplus,d-aac')).split(',');
    if (has('--page')) targets.push(externalTarget({ page: opt('--page'), root: opt('--page-root'), name: opt('--name'), peq: peqOpt }));
    // --variants 'decode:,pcm:pcm' (or label:query): the external page once per variant; 'pcm' plays the
    // test tone through the reference PCM segment server (lib/backend.mjs)
    if (has('--variants')) {
      const i = targets.findIndex((t) => t && t.external);
      if (i >= 0) { const ext = targets[i]; const vs = opt('--variants').split(',').map((v) => { const [label, ...qq] = v.split(':'); const qs = qq.join(':'); return { ...ext, name: ext.name + '-' + label, pcm: qs.split('&')[0] === 'pcm', query: qs.split('&').filter((x) => x !== 'pcm').join('&') }; }); targets.splice(i, 1, ...vs); }
    }
    const lock = await acquireLock({ log, purpose: 'verify --mac' });
    if (lock.waitedMs > 1000) log(`audio lock acquired after ${Math.round(lock.waitedMs / 1000)} s`);
    const engine = opt('--engine', 'safari'), seed = +opt('--seed', '1'), repeat = +opt('--repeat', '1'), format = opt('--format', 'wav48');
    const baselineRuns = +opt('--baseline-runs', '3');
    const commandMode = opt('--commands', 'execute');
    const results = [];
    const runOne = async (target, k, role) => {
      let r;
      try {
        r = await runMac({ target, engine, seed, format, log, commandMode, scenario: opt('--scenario') || null });
        const a = JSON.parse(fs.readFileSync(path.join(r.dir, 'analysis.json'), 'utf8'));
        results.push({ target: r.target, role, engine, seed, run: k + 1, dir: r.dir, browser: r.browser, page: r.page, pageClock: r.pageClock, scoring: r.scoring, analysisSummary: r.analysisSummary, analysis: a, commandErrors: r.commandErrors, external: r.external, commandMode });
      } catch (e) {
        if (!e.blocked) throw e;
        const name = typeof target === 'string' ? target : target.name;
        results.push({ target: name, role, engine, blocked: e.message, action: e.action });
        appendRun({ at: new Date().toISOString(), mode: 'mac', engine, target: name, seed, commit: git.commit, dirty: git.dirty, ok: false, blocked: e.message });
        log(`${name}: BLOCKED ${e.message}`);
        if (/remote automation/.test(e.message)) return 'stop';
      }
    };
    // Native baseline for the relative gates, measured in this same invocation. Native runs that are
    // targets themselves count towards it; extra ones are run first.
    const nativeAsTarget = targets.filter((t) => t === 'native').length * repeat;
    const extra = Math.max(0, baselineRuns - nativeAsTarget);
    let stop = false;
    for (let k = 0; k < extra && !stop; k++) stop = (await runOne('native', k, 'baseline')) === 'stop';
    for (let k = 0; k < repeat && !stop; k++) for (const target of targets) { if ((await runOne(target, k, 'target')) === 'stop') { stop = true; break; } }
    const nativeRuns = results.filter((r) => r.target === 'native' && r.analysis);
    const baseline = nativeRuns.length ? computeBaseline(nativeRuns.map((r) => r.analysis), nativeRuns.map((r) => path.relative(ROOT, r.dir))) : null;
    if (baseline && !baseline.runs) log('WARNING: no valid native run: relative gates cannot be measured');
    // Score every run against the shared baseline, then log it.
    for (const r of results) {
      if (!r.analysis) continue;
      r.score = score(r.analysis, { platform: 'mac', ...(r.scoring || {}), baseline: baseline && baseline.runs ? baseline : null });
      fs.writeFileSync(path.join(r.dir, 'score.json'), JSON.stringify(r.score, null, 1));
      appendRun({ at: new Date().toISOString(), mode: 'mac', engine, target: r.target, role: r.role, seed, format, commandMode, commit: git.commit, dirty: git.dirty, ...(r.peqB ? { peqB: r.peqB } : {}), ...(r.peqRace ? { peqRace: r.peqRace } : {}), ...(r.anchorConfig ? { anchorConfig: r.anchorConfig } : {}), ...(r.gridCheck ? { gridCheck: { L: r.gridCheck.L, configuredL: r.gridCheck.configuredL, residualMaxMs: r.gridCheck.residualMaxMs, events: r.gridCheck.events, anchorGrid: r.gridCheck.anchorGrid, warning: r.gridCheck.warning } } : {}), ...(r.score && r.score.knownIssues && r.score.knownIssues.length ? { knownIssues: r.score.knownIssues.map((k) => ({ id: k.id, count: k.count, values: k.values })) } : {}), pageHidden: !!(r.pageVisibility && r.pageVisibility.hidden), ok: r.score.ok, valid: r.score.valid, invalidReasons: r.score.invalidReasons, failed: r.score.summary.failed, goalsNotMet: r.score.summary.goalsNotMet, checks: compactChecks(r.score), baseline: baseline ? Object.fromEntries(Object.entries(baseline.values).map(([k, v]) => [k, v.median ?? v.perEvent])) : null, external: r.external || undefined, dir: path.relative(ROOT, r.dir) });
      log(`${r.target}${r.role === 'baseline' ? ' (baseline)' : ''}: ${r.score.ok ? 'ok' : r.score.valid ? 'FAIL ' + r.score.summary.failed.join(', ') : 'INVALID ' + r.score.invalidReasons.join('; ')}`);
    }
    // Compact per-target summary with change vs the previous different commit.
    const at = new Date().toISOString();
    const byTarget = {};
    for (const r of results) if (r.score && (r.role === 'target' || !targets.includes(r.target))) (byTarget[r.target] ||= []).push(r);
    const compact = {};
    for (const [name, rs] of Object.entries(byTarget)) {
      const valid = rs.filter((r) => r.score.valid);
      const prev = previousLines(RUNS_JSONL, { target: name, engine, commit: git.commit, before: startedAt, machine: machine().name });
      compact[name] = { runs: rs.length, okRuns: rs.filter((r) => r.score.ok).length, invalidRuns: rs.length - valid.length, hiddenRuns: rs.filter((r) => r.pageVisibility && r.pageVisibility.hidden).length, role: rs[0].role, rows: attachDeltas(targetRows(valid.map((r) => r.score)), prev), previousCommit: prev ? prev.commit : null };
    }
    const md = markdown(compact, { at, commit: git.commit, dirty: git.dirty, engine, seed, repeat, baseline });
    const out = { mode: 'mac', engine, seed, format, repeat, commandMode, ...git, at, engineNote: engine === 'safari' ? null : 'wkwebview is a development stand-in, not Safari', baseline, compact, controls: controlVerdicts(results), repeatability: repeatability(results), results: results.map((r) => { const o = { ...r }; delete o.analysis; return o; }) };
    out.ok = results.some((r) => r.role === 'target' && r.score) && results.filter((r) => r.role === 'target').every((r) => r.score && r.score.ok);
    out.file = writeOut('mac-' + stamp() + '.json', out);
    out.summaryFile = out.file.replace(/\.json$/, '.md');
    fs.writeFileSync(out.summaryFile, md);
    log('\n' + md);
    console.log(JSON.stringify({ mode: 'mac', engine, ok: out.ok, baseline: baseline && { runs: baseline.runs, values: baseline.values }, compact, controls: out.controls, runs: out.results.map((r) => ({ target: r.target, role: r.role, run: r.run, blocked: r.blocked, action: r.action, valid: r.score && r.score.valid, ok: r.score && r.score.ok, failed: r.score && r.score.summary.failed, goalsNotMet: r.score && r.score.summary.goalsNotMet, invalid: r.score && r.score.invalidReasons, dir: r.dir })), file: out.file, summaryFile: out.summaryFile }, null, 2));
    return results.some((r) => r.blocked) ? 3 : out.ok ? 0 : 1;
  }

  if (has('--device')) {
    const { probeDevice, waitForDevice, waitForAirplay } = await import('./device.mjs');
    const audio = opt('--audio', 'usb');
    // AirPlay path: wait (no retries against the phone) until the phone has picked this Mac as output
    if (audio === 'airplay' && !has('--dry') && !has('--lock-tab')) { const w = await waitForAirplay({ log, maxMin: +opt('--airplay-wait', '30') }); if (!w.ok) { console.log(JSON.stringify({ mode: 'device', ok: false, blocked: ['the iPhone did not connect to this Mac\'s AirPlay receiver within the wait'] })); return 3; } }
    let devLock = null;
    if (!has('--lock') && !has('--lock-tab')) devLock = await acquireLock({ log, purpose: 'verify --device' });
    if (has('--wait-device')) { const w = await waitForDevice({ log, everyS: 20, maxMin: +opt('--wait-device', '30') || 30 }); if (!w.ok) { console.log(JSON.stringify({ mode: 'device', ok: false, blocked: ['iPhone not available after waiting: ' + w.why] })); return 3; } }
    const peqOpt = opt('--peq') === undefined ? undefined : /^(1|y|yes|true|on)$/i.test(opt('--peq'));
    const targets = has('--page') && !has('--targets') ? [] : opt('--targets', 'native').split(',');
    if (has('--page')) targets.push(externalTarget({ page: opt('--page'), root: opt('--page-root'), name: opt('--name'), peq: peqOpt }));
    if (has('--lock-tab')) {
      // Lock-screen test in ordinary tabs (no automation session at all); takes the lock for its duration
      const { runLockTabs } = await import('./device.mjs');
      const statusFile = path.join(RUNS, 'lock-status.json');
      const status = (x) => fs.writeFileSync(statusFile, JSON.stringify({ ...x, at: new Date().toISOString() }, null, 1));
      targets.sort((x, y) => (y && y.external ? 1 : 0) - (x && x.external ? 1 : 0));   // external (engine) first, built-ins after
      // --variants 'A:,C:keepalive=context': the external page once per variant, each with its own query
      if (has('--variants')) {
        const ext = targets.find((t) => t && t.external), rest = targets.filter((t) => !(t && t.external));
        // label@plan>page: that page's own plan, and its page (a path under --page-root, e.g. two engine
        // versions side by side: old/demo/index.html, new/demo/index.html)
        const vs = opt('--variants').split(',').map((v) => { const [label0, ...q] = v.split(':'); const [label1, pagePath] = label0.split('>'); const [label, vplan] = label1.split('@'); return { ...ext, name: ext.name + '-' + label, query: q.join(':'), ...(vplan ? { plan: vplan } : {}), ...(pagePath ? { url: '/ext/' + pagePath.replace(/^\/+/, ''), page: pagePath } : {}) }; });
        targets.splice(0, targets.length, ...vs, ...rest);
      }
      const { airplayConnected } = await import('./device.mjs');
      // the machine lock only when this records over AirPlay (Mac output and BlackHole in use)
      const lk = audio === 'airplay' || audio === 'local' || audio === 'mic' ? await acquireLock({ log, purpose: 'verify --device --lock-tab (AirPlay recording)', expectedMs: +opt('--total-min', '75') * 60e3 }) : { release: () => {} };
      let r;
      try { r = await runLockTabs({ targets, level: +opt('--level', '-20'), log, audio, status, totalMin: +opt('--total-min', '75'), plan: opt('--plan', 'v2'), track1Seconds: +opt('--track1-seconds', '325'), pageQuery: opt('--page-query', ''), optionalLast: has('--optional-last'), optionalWaitMin: +opt('--optional-wait', '10'), recordFromPage: has('--record-from-page'), startBy: opt('--start-by') || null, dryLocal: has('--dry-local'), keepRecording: has('--keep-recording') }); }
      finally { lk.release(); status({ phase: 'done' }); }
      const out = { mode: 'device-lock-tab', ...git, at: new Date().toISOString(), ...r };
      out.file = writeOut('device-locktab-' + stamp() + '.json', out);
      for (const x of r.results) appendRun({ at: out.at, mode: 'device-lock-tab', target: x.target, commit: git.commit, dirty: git.dirty, ok: false, report: true, dir: path.relative(ROOT, r.dir) });
      console.log(JSON.stringify({ file: out.file, dir: r.dir, results: r.results.map((x) => ({ target: x.target, commands: x.summary.commands.map((c) => [c.label, c.lateMs, c.page && c.page.verdict, c.plays.map((p) => p.rejected).filter(Boolean)]) })) }, null, 2));
      return 0;
    }
    if (has('--lock')) {
      // Lock-screen scenario, one target after another; .runs/lock-status.json says what the run waits for.
      const { runLockOnDevice } = await import('./device.mjs');
      const statusFile = path.join(RUNS, 'lock-status.json');
      const status = (x) => fs.writeFileSync(statusFile, JSON.stringify({ ...x, at: new Date().toISOString() }, null, 1));
      targets.sort((x, y) => (y && y.external ? 1 : 0) - (x && x.external ? 1 : 0));   // the engine page first
      const out = { mode: 'device-lock', ...git, at: new Date().toISOString(), level: +opt('--level', '-20'), results: [] };
      for (const [k, T0] of targets.entries()) {
        const T = typeof T0 === 'string' ? { name: T0, ...TARGETS[T0] } : T0;
        // AirPlay: first wait (read-only, no session) until the phone is connected to this Mac again, so
        // no automation session pops up while the user is choosing the output
        if (audio === 'airplay') { status({ phase: 'waiting-airplay', target: T.name, index: k }); const wa = await waitForAirplay({ log, maxMin: +opt('--airplay-wait', '30') }); if (!wa.ok) { out.results.push({ target: T.name, error: 'AirPlay not connected' }); continue; } }
        status({ phase: 'waiting-unlock', target: T.name, index: k });
        const w = await waitForDevice({ log, everyS: 15, maxMin: +opt('--unlock-wait', '25') });
        if (!w.ok) { out.results.push({ target: T.name, error: 'phone not unlocked: ' + w.why }); continue; }
        // the machine-wide lock only once the phone is ready, released right after the read-back
        status({ phase: 'waiting-audio-lock', target: T.name, index: k });
        const lk = await acquireLock({ log, purpose: 'verify --device --lock ' + T.name });
        try { const r = await runLockOnDevice({ T, level: +opt('--level', '-20'), log, waitLockMin: +opt('--lock-wait', '10'), readbackMin: +opt('--readback-wait', '6'), status: (x) => status({ ...x, index: k }), dry: has('--dry'), audio: audio === 'usb' ? 'none' : audio, tapStart: !has('--no-tap') }); out.results.push(r); log(T.name + ': ' + JSON.stringify(r.summary.commands.map((c) => [c.label, c.page ? c.page.verdict : null, c.soundBack ?? c.effective ?? c.stopMs ?? null]))); }
        catch (e) { out.results.push({ target: T.name, error: e.message, guard: !!e.guard }); log(T.name + ' lock run failed: ' + e.message); if (e.guard) { lk.release(); break; } }
        finally { lk.release(); }
        appendRun({ at: new Date().toISOString(), mode: 'device-lock', target: T.name, commit: git.commit, dirty: git.dirty, ok: false, report: true, dir: out.results.at(-1).dir ? path.relative(ROOT, out.results.at(-1).dir) : undefined, error: out.results.at(-1).error });
      }
      status({ phase: 'done' });
      out.file = writeOut('device-lock-' + stamp() + '.json', out);
      console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    const r = await probeDevice({ log, run: !has('--probe-only'), seed: +opt('--seed', '1'), level: +opt('--level', '-20'), targets, repeat: +opt('--repeat', '1'), audio });
    for (const x of r.results || []) appendRun({ at: new Date().toISOString(), mode: 'device', target: x.target, level: +opt('--level', '-20'), commit: git.commit, dirty: git.dirty, ok: !!(x.score && x.score.ok), valid: x.score ? x.score.valid : false, failed: x.score ? x.score.summary.failed : undefined, checks: x.checks, error: x.error || x.guardTripped || x.skipped || undefined, dir: x.dir ? path.relative(ROOT, x.dir) : undefined });
    if (!r.results) appendRun({ at: new Date().toISOString(), mode: 'device', commit: git.commit, dirty: git.dirty, ok: !!r.ok, blocked: r.blocked || null, probes: r.probes });
    if (r.markdown) { r.file = writeOut('device-' + stamp() + '.json', r); fs.writeFileSync(r.file.replace(/\.json$/, '.md'), r.markdown); log('\n' + r.markdown); }
    console.log(JSON.stringify({ ...r, markdown: undefined }, null, 2));
    return r.blocked ? 3 : r.ok ? 0 : 1;
  }
  usage();
  return 2;
}

// No blanket restoreAudio() here: runMac's own cleanup restores the output only once the page is
// confirmed closed (silence guarantee); otherwise the output deliberately stays on the loopback device.
main().then((code) => process.exit(code), (e) => { console.error(e.stack || e); process.exit(2); });
