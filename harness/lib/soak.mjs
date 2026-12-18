// Windowed analysis of a long (soak) recording. One analyzer pass over 30 min would need several GB,
// so the recording is read in 5 min windows (10 s overlap); each window gets the commands that fall
// in it (plus the play state at its start), and the results are merged on the recording's time axis.
// The soak playlist is one continuous timecode timeline, so a seamless track switch must show up as
// one uninterrupted trajectory across the switch position; anything else is reported against it.
import fs from 'node:fs';
import { analyze, foldPeqFaults } from './analyze.mjs';

function wavInfo(p) {
  const fd = fs.openSync(p, 'r'), h = Buffer.alloc(65536); fs.readSync(fd, h, 0, h.length, 0);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= h.length) {
    const id = h.toString('ascii', off, off + 4), size = h.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { code: h.readUInt16LE(off + 8), ch: h.readUInt16LE(off + 10), rate: h.readUInt32LE(off + 12), bits: h.readUInt16LE(off + 22) };
    if (id === 'data') { data = { off: off + 8, size }; break; }
    off += 8 + size + (size & 1);
  }
  const bpf = fmt.ch * fmt.bits / 8, fileFrames = Math.floor((fs.statSync(p).size - data.off) / bpf);
  return { fd, ...fmt, dataOff: data.off, frames: Math.min(fileFrames, data.size ? Math.floor(data.size / bpf) || fileFrames : fileFrames), bpf };
}
function readFrames(w, a, n) {
  n = Math.max(0, Math.min(n, w.frames - a));
  const buf = Buffer.alloc(n * w.bpf); fs.readSync(w.fd, buf, 0, buf.length, w.dataOff + a * w.bpf);
  const out = Array.from({ length: w.ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < w.ch; c++) {
    const o = i * w.bpf + c * (w.bits / 8);
    out[c][i] = w.code === 3 ? buf.readFloatLE(o) : w.bits === 16 ? buf.readInt16LE(o) / 32768 : buf.readInt32LE(o) / 2147483648;
  }
  return out;
}

// a PEQ switch's own measures (judged by the PEQ gates in lib/review3.mjs), on the recording axis
const peqFields = (e, t0) => ({ effective: e.effective ?? null, ...(e.reason ? { reason: e.reason } : {}), ...(e.note ? { note: e.note } : {}), silenceMs: e.silenceMs ?? null, positionJumps: e.positionJumps ?? null,
  steps: (e.steps || []).map((x) => ({ ...x, t: +(x.t + t0).toFixed(4) })), deferred: !!e.deferred,
  ...(e.applyT != null ? { applyT: +(e.applyT + t0).toFixed(3), appliedAfterMs: e.appliedAfterMs, commandToEffectMs: e.commandToEffectMs ?? null } : {}),
  ...(e.cancelled ? { cancelled: e.cancelled } : {}), ...(e.seekStepExcludedAt != null ? { seekStepExcludedAt: +(e.seekStepExcludedAt + t0).toFixed(4) } : {}),
  switchWin: e.switchWin ? [+(e.switchWin[0] + t0).toFixed(4), +(e.switchWin[1] + t0).toFixed(4)] : null, peqFaultsBackInSteady: !!e.peqFaultsBackInSteady,
  attributed: { dropouts: (e.dropoutsInSwitch || []).map((d) => d.ms), jumps: (e.jumpsInSwitch || []).length, blockErrors: (e.blockErrorsInSwitch || []).length, garbled: (e.garbledInSwitch || []).length } });

// peqJudged: indices (in runLog.commands) of the PEQ commands whose switch is judged by the PEQ gates (review-3
// peqseek verdicts). Faults the analyzer attributed to any other switch stay in the steady counts.
export function analyzeSoak(wavPath, meta, runLog, { log = () => {}, windowS = 300, overlapS = 10, peqJudged = new Set() } = {}) {
  const w = wavInfo(wavPath), fs48 = w.rate, W = Math.round(windowS * fs48), O = Math.round(overlapS * fs48);
  const minFrames = fs48 * 5;
  // host ns <-> recording frame from the recorder's stamps
  const st = (meta.stamps || []).slice().sort((x, y) => x.frame - y.frame);
  const hostOf = (f) => { let i = st.findIndex((s) => s.frame > f); if (i <= 0) i = i === 0 ? 1 : st.length - 1; const a = st[i - 1], b = st[i]; return a.hostNs + (f - a.frame) * (b.hostNs - a.hostNs) / (b.frame - a.frame); };
  const frameOf = (h) => { let i = st.findIndex((s) => s.hostNs > h); if (i <= 0) i = i === 0 ? 1 : st.length - 1; const a = st[i - 1], b = st[i]; return a.frame + (h - a.hostNs) * (b.frame - a.frame) / (b.hostNs - a.hostNs); };
  const cmds = runLog.commands.slice().sort((x, y) => x.hostNs - y.hostNs);
  const T = runLog.soak ? runLog.soak.trackSeconds : null;
  const out = { windows: [], dropouts: [], jumps: [], garbled: [], blockErrors: [], pops: [], popsAtCommands: [], events: [], segments: [] };
  // a marker's recording frame from the device sample time (as lib/analyze.mjs measureLoop predicts it)
  const markerFrame = (m) => (st[0] && st[0].sampleTime !== undefined && Number.isFinite(m.outSampleTime) ? m.outSampleTime - st[0].sampleTime + st[0].frame : null);
  for (let a = 0, k = 0; a < w.frames; a += W - O, k++) {
    // the previous window already reached the end of the recording: a further one would only repeat its tail
    // (both run to the end, so both would count the same defects and command events)
    if (k > 0 && a - (W - O) + W >= w.frames) break;
    const n = Math.min(W, w.frames - a); if (n < minFrames) break;
    const ch = readFrames(w, a, n);
    const h0 = hostOf(a), h1 = hostOf(a + n);
    // play state at the window start
    let playing = false; for (const c of cmds) { if (c.hostNs >= h0) break; if (c.type === 'play') playing = true; if (c.type === 'pause') playing = false; }
    const inWin = cmds.filter((c) => c.hostNs >= h0 && c.hostNs < h1);
    const pre = k === 0 ? [] : [{ type: 'load', args: {}, hostNs: h0 - 3e9, uncMs: 1, synthetic: true }, ...(playing ? [{ type: 'play', args: {}, hostNs: h0 - 2e9, uncMs: 1, synthetic: true }] : [])];
    // the recorder marks the loop at the start and again after the last command (while the page is silent): each
    // window gets the markers that fall inside it, so the analyzer finds and blanks them instead of scoring them
    // as clicks or as sound after a pause (window 0 keeps all of them, as before)
    // (the window's stamps have frame and sampleTime both shifted by -a, so a marker's outSampleTime is shifted too)
    // Only whole markers: one cut by the window's end is not found (measureLoop needs the full burst) and would make
    // the window invalid; the next window, overlapping by overlapS, holds it whole, and the cut piece lies outside
    // this window's core range, so it is not scored here.
    const mlen = meta.markerLength || Math.round(fs48 * 0.02);
    const wMarkers = k === 0 ? meta.markers : (meta.markers || []).filter((m) => { const f = markerFrame(m); return f !== null && f >= a && f + mlen <= a + n; }).map((m) => ({ ...m, outSampleTime: m.outSampleTime - a }));
    const wmeta = { ...meta, frames: n, stamps: st.filter((s) => s.frame >= a - fs48 && s.frame <= a + n + fs48).map((s) => ({ ...s, frame: s.frame - a, ...(s.sampleTime !== undefined ? { sampleTime: s.sampleTime - a } : {}) })), markers: wMarkers };
    const wlog = { ...runLog, commands: [...pre, ...inWin], polls: (runLog.polls || []).filter((p) => p.hostNs >= h0 && p.hostNs < h1), loopUncalibrated: k === 0 ? !!runLog.loopUncalibrated : true };
    log(`soak window ${k + 1}: ${(a / fs48).toFixed(0)}-${((a + n) / fs48).toFixed(0)} s, ${inWin.length} command(s)`);
    const realOf = (i) => (i >= pre.length ? runLog.commands.indexOf(inWin[i - pre.length]) : -1);
    // clicks at a PEQ boundary always go back to steady: no soak verdict scores them (pops.peq is --mac only)
    const an = foldPeqFaults(analyze({ sampleRate: fs48, channels: ch.length > 1 ? ch : [ch[0], ch[0]] }, wmeta, wlog), (e) => peqJudged.has(realOf(e.i)), { popsJudged: () => false });
    const t0 = a / fs48, coreA = k === 0 ? 0 : t0 + overlapS / 2, coreB = a + n >= w.frames ? Infinity : t0 + n / fs48 - overlapS / 2;
    const core = (t) => t + t0 >= coreA && t + t0 < coreB;
    const posAt = (t) => { const s = an.decode.segments.find((g) => t >= g.recStart - 0.05 && t <= g.recEnd + 0.05); return s ? +(s.posStart + (t - s.recStart)).toFixed(3) : null; };
    for (const d of an.dropouts || []) if (core(d.t)) out.dropouts.push({ t: +(d.t + t0).toFixed(3), ms: d.ms, pos: posAt(d.t) });
    for (const j of an.jumps || []) if (core(j.t)) out.jumps.push({ t: +(j.t + t0).toFixed(3), from: j.fromPos, to: j.toPos, pos: posAt(j.t) });
    for (const g of an.garbled || []) if (core(g.t)) out.garbled.push({ t: +(g.t + t0).toFixed(3), ms: g.ms, pos: posAt(g.t) });
    for (const b of an.blockErrors || []) if (core(b.t)) out.blockErrors.push({ t: +(b.t + t0).toFixed(3), pos: posAt(b.t) });
    // steady clicks, plus clicks the analyzer gives a transport command only for --mac scoring (`wide`: inside a
    // PEQ switch window and the command's former wide window, not at its edges): no soak verdict scores them
    for (const p of (an.pops && an.pops.events) || []) if (core(p.t) && (p.at === 'steady' || p.wide)) out.pops.push({ t: +(p.t + t0).toFixed(3), peakDbfs: p.peakDbfs, pos: posAt(p.t), ...(p.wide ? { wideAt: p.at } : {}) });
    // clicks at a transport command's edges (start, seek, pause, ...): no soak verdict scores them; listed, not counted
    for (const p of (an.pops && an.pops.events) || []) if (core(p.t) && p.at && p.at !== 'steady' && !p.wide) out.popsAtCommands.push({ t: +(p.t + t0).toFixed(3), at: p.at, peakDbfs: p.peakDbfs });
    // Split overlap ownership at its midpoint on the recorder's host clock. The analyzer's event time
    // includes a window-specific latency correction. Keep the full tail here if no next window will run.
    const eventCoreStart = k === 0 ? h0 : hostOf(a + O / 2);
    const hasNext = a + n < w.frames && w.frames - (a + W - O) >= minFrames;
    const eventCoreEnd = hasNext ? hostOf(a + n - O / 2) : h1;
    for (const e of an.events) {
      const ci = realOf(e.i);
      if (ci < 0 || e.kind === 'load') continue;
      const { hostNs } = runLog.commands[ci];
      if (hostNs < eventCoreStart || hostNs >= eventCoreEnd) continue;
      out.events.push({ kind: e.kind, ci, t: +(e.t + t0).toFixed(3), latencyMs: e.latencyMs ?? null, posErrorMs: e.posErrorMs ?? null, stopMs: e.stopMs ?? null, replayMs: e.replayMs ?? null, stepRepeatMs: e.stepRepeatMs ?? null, stepSkipMs: e.stepSkipMs ?? null, settled: e.settled,
        ...(e.kind === 'peq' ? peqFields(e, t0) : {}) });
    }
    for (const g of an.decode.segments) out.segments.push({ recStart: +(g.recStart + t0).toFixed(3), recEnd: +(g.recEnd + t0).toFixed(3), posStart: g.posStart, posEnd: g.posEnd, win: k });
    out.windows.push({ k, fromS: +t0.toFixed(1), toS: +(t0 + n / fs48).toFixed(1), commands: inWin.length, valid: an.valid, driftPpm: an.drift ? an.drift.maxAbsPpm : null, syncMedianMs: an.syncOffsets ? an.syncOffsets.medianMs : null, foreignSound: (an.foreignSound || []).length });
  }
  fs.closeSync(w.fd);
  // merge overlapping window segments into trajectories on the recording axis, then check continuity
  const segs = out.segments.sort((x, y) => x.recStart - y.recStart);
  const merged = [];
  for (const g of segs) {
    const last = merged[merged.length - 1];
    // the recording clock and the player's clock differ by a few ppm (AirPlay ~15 ppm): over a 5 min
    // window that is several ms, so the same content seen by two overlapping windows may sit a few ms apart
    const tol = 0.003 + 40e-6 * Math.max(0, g.recStart - (last ? last.recStart : g.recStart));
    const sameTraj = last && g.recStart <= last.recEnd + 0.06 && Math.abs((g.posStart - g.recStart) - (last.posStart - last.recStart)) < tol;
    if (sameTraj) { if (g.recEnd > last.recEnd) { last.posEnd = last.posStart + (g.recEnd - last.recStart); last.recEnd = g.recEnd; } }
    else merged.push({ ...g });
  }
  const cmdRec = cmds.filter((c) => !c.synthetic).map((c) => ({ type: c.type, t: frameOf(c.hostNs) / fs48, to: c.args && typeof c.args.to === 'number' ? c.args.to : null }));
  const breaks = [];
  for (let i = 1; i < merged.length; i++) {
    const p = merged[i - 1], q = merged[i];
    const near = cmdRec.find((c) => c.t > p.recEnd - 3 && c.t < q.recStart + 3);
    breaks.push({ atRecS: +p.recEnd.toFixed(3), gapMs: +((q.recStart - p.recEnd) * 1000).toFixed(1), fromPos: +p.posEnd.toFixed(3), toPos: +q.posStart.toFixed(3), contentStepMs: +(((q.posStart - p.posEnd) - (q.recStart - p.recEnd)) * 1000).toFixed(1), explainedBy: near ? near.type : null });
  }
  // a window that begins inside a pause sees the following play as a start (expected at 0): judge such a
  // play as the resume it is, from the merged trajectories around the pause it ends
  const starts = out.events.filter((e) => e.kind === 'start').sort((x, y) => x.t - y.t);
  for (const e of starts.slice(1)) {
    const br = breaks.find((b) => b.explainedBy === 'pause' && e.t > b.atRecS && e.t < b.atRecS + b.gapMs / 1000 + 5);
    if (!br) continue;
    // a seek while paused between the pause and this play: the resume is judged by where it lands (the
    // seek target), not as a repeat / skip against the position heard before the pause
    const sk = cmdRec.filter((c) => c.type === 'seek' && c.t > br.atRecS && c.t < e.t).pop();
    if (sk) {
      Object.assign(e, { kind: 'resume_after_seek', posErrorMs: sk.to != null ? +((br.toPos - sk.to) * 1000).toFixed(1) : null, seekTarget: sk.to, stepRepeatMs: null, stepSkipMs: null, landedAt: br.toPos, note: 'window began during the pause; a seek while paused came before this play: judged by its landing, not as a step' });
      continue;
    }
    const d = br.toPos - br.fromPos;
    Object.assign(e, { kind: 'resume', posErrorMs: null, stepRepeatMs: +Math.max(0, -d * 1000).toFixed(1), stepSkipMs: +Math.max(0, d * 1000).toFixed(1), note: 'window began during the pause: landing judged from the merged trajectories' });
  }
  // end of the playlist (scenario 'ending'): the audio up to the end, nothing after it before the replay,
  // and the replay landing at the last track's start
  let ending = null, endedSpan = null;
  if (runLog.soak && runLog.soak.endCheck) {
    const ec = runLog.soak.endCheck, tRep = frameOf(Number(ec.replayHostNs)) / fs48;
    const before = merged.filter((g) => g.recStart < tRep);
    const last = before.reduce((m, g) => (m && m.posEnd >= g.posEnd ? m : g), null);
    const afterEnd = last ? before.filter((g) => g.recStart > last.recEnd + 0.02) : [];
    const rep = merged.find((g) => g.recStart >= tRep - 0.05);
    // between the natural end and the replay the playlist has ended: silence there is not a dropout,
    // missing blocks there are not block errors, and the replay's jump to the last track's start is not
    // a break at that track's switch
    if (last) {
      const inEnded = (t) => t >= last.recEnd - 0.05 && t <= tRep + 0.05;
      for (const k of ['dropouts', 'blockErrors', 'garbled']) out[k] = out[k].filter((d) => !inEnded(d.t));
      endedSpan = { fromRecS: +last.recEnd.toFixed(3), toRecS: +tRep.toFixed(3), lastTrackStart: ec.lastTrackStart, endPos: ec.endPos };
    }
    ending = { endPos: ec.endPos, heardTo: last ? +last.posEnd.toFixed(3) : null, truncatedMs: last ? +Math.max(0, (ec.endPos - last.posEnd) * 1000).toFixed(1) : null,
      extraAfterEndMs: +afterEnd.reduce((s, g) => s + (g.recEnd - g.recStart) * 1000, 0).toFixed(1),
      replay: rep ? { latencyMs: +((rep.recStart - tRep) * 1000).toFixed(1), landedAt: +rep.posStart.toFixed(3), posErrorMs: +((rep.posStart - ec.lastTrackStart) * 1000).toFixed(1) } : null };
  }
  // every automatic switch position inside the played range: covered by one trajectory, or a break near it
  const switches = [];
  if (T || (runLog.soak && runLog.soak.switchPositions)) {
    const maxPos = Math.max(...merged.map((g) => g.posEnd));
    const positions = runLog.soak && runLog.soak.switchPositions ? runLog.soak.switchPositions.filter((x) => x < maxPos) : Array.from({ length: Math.max(0, Math.ceil(maxPos / T) - 1) }, (_, i) => (i + 1) * T).filter((x) => x < maxPos);
    for (const s of positions) {
      // a seek may land just before a switch (e.g. past a track's end: clamped to duration - 0.3 s); the
      // switch is then judged on the trajectory that starts at that landing
      const cover = merged.find((g) => g.posStart < s - 0.1 && g.posEnd > s + 0.5);
      const isReplay = (b) => endedSpan && Math.abs(b.atRecS - endedSpan.fromRecS) < 0.1 && Math.abs(b.fromPos - endedSpan.endPos) < 0.1 && Math.abs(b.toPos - endedSpan.lastTrackStart) < 0.1;
      const br = breaks.find((b) => !isReplay(b) && (Math.abs(b.fromPos - s) < 3 || (b.toPos > s - 0.1 && b.toPos < s + 3)));
      const near = [...out.dropouts, ...out.jumps, ...out.garbled, ...out.blockErrors, ...out.pops].filter((d) => d.pos !== null && Math.abs(d.pos - s) < 1.5);
      // the next file's own start transient (measured when the test file was made, e.g. AAC run-up):
      // defects inside it belong to the test signal, not to the player; listed separately
      const tr = runLog.soak && runLog.soak.fileStartTransientMs ? runLog.soak.fileStartTransientMs[s] : null;
      const inTransient = (d) => tr != null && d.pos >= s - 0.001 && d.pos < s + tr / 1000 + 0.04;
      const defects = near.filter((d) => !inTransient(d)), testSignal = near.filter(inTransient);
      switches.push({ switchPosS: s, seamless: !!cover && !br && !defects.length, ...(testSignal.length ? { testFileStartDefects: testSignal.length, testFileStartTransientMs: tr } : {}), coveredByOneTrajectory: !!cover, break: br || null, defectsNear: defects.length, ...(cover && cover.posStart > s - 1.5 ? { afterSeekLandingS: +(s - cover.posStart).toFixed(3) } : {}) });
    }
  }
  // hidden stretch(es) from the visibility polls
  const vis = (runLog.visibility || []).filter((v) => v.vis).map((v) => ({ t: frameOf(v.hostNs) / fs48, vis: v.vis }));
  const hidden = []; let hs = null;
  for (const v of vis) { if (v.vis === 'hidden' && hs === null) hs = v.t; if (v.vis !== 'hidden' && hs !== null) { hidden.push([+hs.toFixed(1), +v.t.toFixed(1)]); hs = null; } }
  if (hs !== null) hidden.push([+hs.toFixed(1), null]);
  const inHidden = (t) => hidden.some(([a, b]) => t >= a && (b === null || t <= b));
  const unexplained = breaks.filter((b) => !b.explainedBy);
  const summary = {
    recordedS: +(w.frames / fs48).toFixed(1), windows: out.windows.length, trajectories: merged.length,
    dropouts: out.dropouts.length, jumps: out.jumps.length, garbled: out.garbled.length, blockErrors: out.blockErrors.length, pops: out.pops.length, popsAtCommands: out.popsAtCommands.length,
    unexplainedBreaks: unexplained.length, switches, hidden, defectsWhileHidden: [...out.dropouts, ...out.jumps, ...out.garbled, ...out.blockErrors, ...out.pops].filter((d) => inHidden(d.t)).length,
    ...(ending ? { ending } : {}),
    driftMaxPpm: Math.max(0, ...out.windows.map((x) => x.driftPpm || 0)), syncMedianMs: out.windows.map((x) => x.syncMedianMs), events: out.events, windowEvents: runLog.windowEvents || [], foreignSound: out.windows.reduce((s, x) => s + x.foreignSound, 0)
  };
  // each command's time on the recording axis (index as in runLog.commands)
  const commandRecS = runLog.commands.map((c) => +(frameOf(c.hostNs) / fs48).toFixed(4));
  return { summary, breaks, trajectories: merged, commandRecS, ...out };
}

/**
 * Verdict of a soak run from its steady-playback faults (lib/soak.mjs summary and lists) and the scenario's
 * own verdicts. status:
 *   'invalid'    no valid measurement (no analysis window, no trajectory at all)
 *   'fail'       any steady fault (dropouts, jumps, garbled audio, broken blocks, clicks), a break no command
 *                explains, a track switch that is not seamless, an analysis window judged invalid, a command
 *                that failed in the page or never reached it, or a scenario verdict that failed
 *   'incomplete' nothing failed, but an expected scenario verdict is missing or could only be judged in part
 *                (e.g. offline: the page side of a check is not stored)
 *   'pass'       everything measured and nothing failed
 * ok is true only for 'pass'. Used for the runs.jsonl `ok` of a --soak run and the exit code of verify
 * --rescore-soak (0 pass, 1 fail, 3 incomplete / invalid).
 *   verdicts: { name: {ok, problems, partial?} | null }   expected: names that must be present
 *   commandErrors: [{seq, type, err}]
 */
export function soakVerdict(sk, verdicts = {}, { expected = [], commandErrors = [] } = {}) {
  const s = sk.summary || sk, problems = [], incomplete = [];
  const at = (list) => (list || []).slice(0, 3).map((d) => d.t + ' s').join(', ') + ((list || []).length > 3 ? ', ...' : '');
  const windows = Array.isArray(sk.windows) ? sk.windows : [];
  const trajectories = Array.isArray(sk.trajectories) ? sk.trajectories.length : s.trajectories || 0;
  if (!windows.length && !s.windows) return { ok: false, status: 'invalid', problems: ['no analysis window (recording too short or unreadable)'], incomplete };
  if (!trajectories) return { ok: false, status: 'invalid', problems: ['no trajectory decoded: no valid measurement'], incomplete };
  for (const [k, name] of [['dropouts', 'steady dropout(s)'], ['jumps', 'steady jump(s)'], ['garbled', 'garbled stretch(es)'], ['blockErrors', 'broken block(s)'], ['pops', 'steady click(s)']]) {
    const n = (sk[k] && Array.isArray(sk[k])) ? sk[k].length : s[k] || 0;
    if (n) problems.push(`${n} ${name}` + (Array.isArray(sk[k]) ? ' at ' + at(sk[k]) : ''));
  }
  if (s.unexplainedBreaks) problems.push(`${s.unexplainedBreaks} break(s) no command explains`);
  for (const w of s.switches || []) if (!w.seamless) problems.push(`track switch at ${w.switchPosS} s not seamless`);
  const bad = windows.filter((w) => w.valid === false);
  if (bad.length) problems.push(`${bad.length} analysis window(s) invalid`);
  for (const e of commandErrors) problems.push(`command ${e.type} (seq ${e.seq}) ${e.err === 'command never ran in the page' ? 'never ran in the page' : 'failed in the page: ' + e.err}`);
  for (const name of new Set([...expected, ...Object.keys(verdicts)])) {
    const v = verdicts[name];
    if (!v) { if (expected.includes(name)) incomplete.push(`${name}: not judged`); continue; }
    if (v.ok === false) problems.push(`${name}: ` + ((v.problems || []).join('; ') || 'failed'));
    else if (v.partial) incomplete.push(`${name}: ` + v.partial);
  }
  const status = problems.length ? 'fail' : incomplete.length ? 'incomplete' : 'pass';
  return { ok: status === 'pass', status, problems, incomplete };
}

/** The scenario verdicts a soak run must have (scenario object as stored in commands.json, runLog). */
export function expectedSoakVerdicts(scen = {}, runLog = {}) {
  const out = [];
  if (scen.review3) out.push('review3');
  if (scen.pauseSeek) out.push('pauseSeek');
  if (scen.startSeek) out.push('startSeek');
  if ((scen.steps || []).some((st) => st.replay) || (runLog.soak && runLog.soak.endCheck)) out.push('ending');
  return out;
}

/** Commands that failed in the page or never reached it (as lib/mac.mjs builds the command list), except the
 *  expected ones: the play issued when load() resolves (loadPlay) may be rejected by a restart, and the first
 *  play of the review-3 'refused' scenario must be refused. */
export function soakCommandErrors(sent = [], pageLog = [], { startInfo = null, review3 = null } = {}) {
  const out = [];
  for (const c of sent) {
    const pl = pageLog.find((x) => x.seq === c.seq);
    if (pl && pl.err && c.synthetic && startInfo && c.seq === startInfo.playSeq) continue;
    if (pl && !pl.err) continue;
    if (pl && pl.err && review3 === 'refused' && c.type === 'play' && /NotAllowed/.test(pl.err)) continue;
    out.push({ seq: c.seq, type: c.type, err: pl ? pl.err : 'command never ran in the page' });
  }
  return out;
}

/** The recording side of the end-of-playlist check (summary.ending): the end intact, nothing after it before the
 *  replay, and the replay heard at the last track's start. */
export function endingRecordingProblems(rec) {
  const problems = [];
  if (!rec) return ['no end of playlist measured in the recording'];
  if (rec.truncatedMs > 40) problems.push('end cut short by ' + rec.truncatedMs + ' ms');
  if (rec.extraAfterEndMs > 0) problems.push(rec.extraAfterEndMs + ' ms of audio after the end before the replay');
  if (!rec.replay) problems.push('no sound after pressing play at the end');
  else if (Math.abs(rec.replay.posErrorMs) > 100) problems.push('replay landed ' + rec.replay.posErrorMs + ' ms from the last track start');
  return problems;
}
