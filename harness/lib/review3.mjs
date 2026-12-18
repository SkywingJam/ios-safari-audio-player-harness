// Verdicts for the review round 3 scenarios (makeReview3Scenario: peqseek, refused, prevsil), from the
// recording (soak trajectories and events) and the engine trace. Each judged command carries `check`:
//   landing  a seek (globalTo): heard at the target within 6 s (|error| <= 30 ms) and staying on that line
//            for the next 6 s or up to the next transport command (no pull-back to the old position, and no
//            step off the line that no command explains: each change between adjacent trajectories (its local
//            offset change) is explained only by a step the PEQ gates here actually scored: one of a judged PEQ
//            change's measured steps at the same time (STEP_MATCH_S) with the same direction and size (its
//            offset change, vsAdvancedMs, within STEP_SIZE_TOL); each scored step explains one change), and the seek's replay of old
//            audio within the seek.replay_ms gate (absolute, so it applies offline too)
//   peq      the new profile is identified in the recording (soak event latencyMs not null), and the switch's
//            silence and position steps pass the PEQ gates of thresholds.json (peq.silence_ms, per-event
//            peq.step_repeat_ms / peq.step_skip_ms; a skip inside the Mac knownIssue range is counted as known,
//            not failed). A deferred change (page hidden) is measured from the page's apply time: latencyMs is
//            from the apply, commandToEffectMs from the command.
//   startAt  the first sound after this command starts at check.global (|error| <= 50 ms)
// Any error entry in the trace (sb.error, play.error other than the expected refusal, ...) is listed too.
import { loadThresholds } from './score.mjs';

const ERR = /error/;
const STEP_MATCH_S = 0.05;   // a trajectory's decoded start vs the PEQ step's audible edge: 9-12 ms apart in the 2026-11-27 runs
const STEP_SIZE_TOL = (ms) => Math.max(10, 0.1 * Math.abs(ms));   // trajectory offsets vs the step's: 0.1-0.5 ms apart in those runs

/** The PEQ gates on one switch (soak event fields: silenceMs, stepRepeatMs, stepSkipMs). */
export function peqSwitchGates(ev, { thresholds = loadThresholds(), platform = 'mac' } = {}) {
  const out = [];
  for (const [id, field] of [['peq.silence_ms', 'silenceMs'], ['peq.step_repeat_ms', 'stepRepeatMs'], ['peq.step_skip_ms', 'stepSkipMs']]) {
    const def = thresholds.checks[id], lim = def && def.gate ? def.gate.max : null, v = ev[field];
    if (lim === null) continue;
    const g = { id, value: typeof v === 'number' ? v : null, limit: lim };
    const k = def.knownIssue;
    if (g.value === null) g.status = 'not measured';
    else if (g.value <= lim + 1e-6) g.status = 'pass';
    else if (k && field === 'stepSkipMs' && k.platforms.includes(platform) && g.value > k.minMs && g.value <= k.maxMs) { g.status = 'known'; g.knownIssue = `${k.minMs}-${k.maxMs} ms skip (${platform})`; }
    else g.status = 'fail';
    out.push(g);
  }
  return out;
}

export function judgeReview3({ sk, cmdOfSeq, sent, trace = [], pageLog = [], startInfo = null, kind, peqFrames = null, thresholds = loadThresholds(), platform = 'mac' }) {
  const traj = (sk.trajectories || []).slice().sort((a, b) => a.recStart - b.recStart);
  const recS = (seq) => { const i = cmdOfSeq.get(seq); return i === undefined ? null : sk.commandRecS[i]; };
  const evOf = (seq) => { const i = cmdOfSeq.get(seq); return i === undefined ? null : (sk.events || []).find((e) => e.ci === i) || null; };
  const posAt = (t) => { const g = traj.find((x) => t >= x.recStart - 0.02 && t <= x.recEnd + 0.02); return g ? +(g.posStart + (t - g.recStart)).toFixed(3) : null; };
  const checks = [], problems = [];
  // the PEQ changes judged below by the PEQ gates (their switch windows explain steps after a landing)
  const peqJudgedCi = new Set(sent.filter((y) => y.check && y.check.kind === 'peq' && cmdOfSeq.has(y.seq)).map((y) => cmdOfSeq.get(y.seq)));
  for (const x of sent.filter((y) => y.check)) {
    const c = { kind: x.check.kind, type: x.type, label: x.local ? x.local.label : x.check.label || null };
    const t = recS(x.seq);
    if (t === null) {
      if (x.type === 'previous') { c.note = 'judged by the play after it'; checks.push(c); continue; }
      const ran = pageLog.find((y) => y.seq === x.seq);
      if (!ran) { c.ok = false; c.invalid = true; c.note = 'the command never reached the page (a click not delivered): run not valid'; problems.push(`${c.kind}: command never reached the page (harness: click not delivered), run not valid`); checks.push(c); continue; }
      if (ran.err) { c.ok = false; c.note = 'the command failed in the page: ' + ran.err; problems.push(`${c.kind} ${c.label || ''}: ${x.type}() failed in the page: ${ran.err}`); checks.push(c); continue; }
      c.ok = false; c.note = 'command did not run'; problems.push(`${c.kind} ${c.label || ''}: command did not run`); checks.push(c); continue;
    }
    if (c.kind === 'landing') {
      const G = x.globalTo; c.target = G; c.posBefore = posAt(t - 0.02);
      const land = traj.find((g) => g.recStart >= t - 0.05 && g.recStart < t + 6 && Math.abs(g.posStart - G) < 2);
      c.errorMs = land ? +((land.posStart - G) * 1000).toFixed(1) : null; c.latencyMs = land ? Math.round((land.recStart - t) * 1000) : null;
      const ev = evOf(x.seq); if (ev && ev.posErrorMs != null) c.analyzerErrorMs = ev.posErrorMs;
      if (land) {
        // a pull-back (towards the old position) is a jump of more than 2 s off the target's line; smaller
        // steps (a PEQ transaction's re-render repeats ~0.3 s) are recorded, not judged
        const nextT = (sk.events || []).filter((e) => e.kind !== 'peq' && e.t > land.recStart + 0.01).reduce((m, e) => Math.min(m, e.t), Infinity);
        const later = traj.filter((g) => g.recStart > land.recStart + 0.01 && g.recStart < Math.min(land.recStart + 6, nextT));
        const dev = (g) => g.posStart - (G + (g.recStart - land.recStart));
        const off = later.find((g) => Math.abs(dev(g)) > 2);
        if (off) c.wentTo = { pos: +off.posStart.toFixed(3), afterLandingMs: Math.round((off.recStart - land.recStart) * 1000) };
        // smaller steps: explained only by a step a judged PEQ change's gates scored (same time), else a fault
        const scored = (sk.events || []).filter((e) => e.kind === 'peq' && e.effective && !e.cancelled && peqJudgedCi.has(e.ci)).flatMap((e) => (e.steps || []).map((q) => ({ t: q.t, ci: e.ci, deltaMs: q.deltaMs, offMs: q.vsAdvancedMs })));
        const used = new Set();
        const why = (g, local) => {
          const q = scored.find((x) => !used.has(x) && typeof x.offMs === 'number' && Math.abs(x.t - g.recStart) <= STEP_MATCH_S && Math.sign(x.offMs) === Math.sign(local) && Math.abs(x.offMs - local) <= STEP_SIZE_TOL(x.offMs));
          if (!q) return null; used.add(q); return { peq: q.ci, stepMs: q.deltaMs, offsetMs: q.offMs };
        };
        // each change between adjacent trajectories after the landing, by its local offset change
        const steps = [];
        let prevDev = 0;
        for (const g of later) {
          const d = dev(g), local = (d - prevDev) * 1000; prevDev = d;
          if (Math.abs(local) <= 5 || Math.abs(d) > 2) continue;
          steps.push({ ms: Math.round(local), afterLandingMs: Math.round((g.recStart - land.recStart) * 1000), explainedBy: why(g, local) });
        }
        if (steps.length) c.stepsMs = steps.map((x) => x.ms);
        const unexplained = steps.filter((x) => !x.explainedBy);
        if (unexplained.length) c.unexplainedSteps = unexplained;
      } else c.heardAt = posAt(t + 2);
      // old audio heard again after the seek (replay): the seek.replay_ms gate
      const ev2 = evOf(x.seq), rLim = thresholds.checks['seek.replay_ms'] && thresholds.checks['seek.replay_ms'].gate ? thresholds.checks['seek.replay_ms'].gate.max : null;
      if (ev2 && ev2.replayMs != null) c.replayMs = ev2.replayMs;
      if (rLim !== null && c.replayMs != null && c.replayMs > rLim) c.replayOverGate = rLim;
      c.ok = !!land && Math.abs(c.analyzerErrorMs ?? c.errorMs) <= 30 && !c.wentTo && !c.unexplainedSteps && !c.replayOverGate;
      if (!c.ok) problems.push(`seek to ${G}: ` + (!land ? `never landed (heard ${c.heardAt} s 2 s later)` : c.wentTo ? `left the target ${c.wentTo.afterLandingMs} ms after landing (to ${c.wentTo.pos} s)` : c.unexplainedSteps ? `stepped off the target's line without a command: ` + c.unexplainedSteps.map((x) => `${x.ms > 0 ? '+' : ''}${x.ms} ms at ${x.afterLandingMs} ms after landing`).join(', ') : c.replayOverGate ? `replayed ${c.replayMs} ms of old audio (seek.replay_ms > ${c.replayOverGate})` : `landed ${c.analyzerErrorMs ?? c.errorMs} ms off`));
    } else if (c.kind === 'peq') {
      const ev = evOf(x.seq); c.profile = x.check.profile; c.deferred = !!x.check.deferred;
      // a deferred change the page never applied: superseded by a later change (by design: not judged), or
      // dropped with nothing pending when the page became visible (the change was lost: a problem)
      if (ev && ev.cancelled) {
        c.cancelled = ev.cancelled;
        if (/^superseded/.test(ev.cancelled)) { c.ok = true; c.note = 'never applied: ' + ev.cancelled + ' (not judged)'; }
        else { c.ok = false; problems.push(`PEQ ${c.profile} (deferred): never applied (${ev.cancelled})`); }
        checks.push(c); continue;
      }
      c.latencyMs = ev ? ev.latencyMs : null;
      if (ev && ev.applyT != null) Object.assign(c, { latencyFrom: 'apply', applyRecS: ev.applyT, appliedAfterMs: ev.appliedAfterMs, commandToEffectMs: ev.commandToEffectMs });
      else if (c.deferred) c.latencyFrom = 'command (apply time unknown)';
      // frame by frame: the new profile steady for 150 ms within 3 s (a deferred change: within 15 s, it runs
      // when the page is visible again)
      if (peqFrames) {
        const lim = t + (c.deferred ? 15 : 3); let st = null, at = null;
        for (const f of peqFrames) { if (f.t < t) continue; if (f.t > lim) break; if (f.id === c.profile) { if (st === null) st = f.t; if (f.t - st >= 0.15) { at = st; break; } } else if (f.id !== null) st = null; }
        c.heardAfterMs = at === null ? null : Math.round((at - t) * 1000);
        if (c.latencyMs == null && at !== null) c.latencyMs = c.heardAfterMs;
      }
      c.ok = c.latencyMs != null;
      const name = `PEQ ${c.profile}${c.deferred ? ' (deferred)' : ''}`;
      if (!c.ok) problems.push(`${name}: new profile never identified`);
      else if (ev && ev.effective) {
        Object.assign(c, { silenceMs: ev.silenceMs, stepRepeatMs: ev.stepRepeatMs, stepSkipMs: ev.stepSkipMs, steps: (ev.steps || []).map((q) => ({ deltaMs: q.deltaMs, acrossSilence: q.acrossSilence, silenceMs: q.silenceMs })), attributed: ev.attributed || null });
        c.gates = peqSwitchGates(ev, { thresholds, platform });
        const bad = c.gates.filter((g) => g.status === 'fail' || g.status === 'not measured');
        if (bad.length) { c.ok = false; problems.push(`${name}: ` + bad.map((g) => `${g.id} ${g.value ?? 'not measured'}${g.value !== null ? ` > ${g.limit}` : ''}`).join(', ')); }
        const known = c.gates.filter((g) => g.status === 'known');
        if (known.length) c.knownIssues = known.map((g) => `${g.id} ${g.value} ms: known issue (${g.knownIssue})`);
      } else { c.ok = false; c.gates = null; problems.push(`${name}: identified only frame by frame; silence and steps not measured (${ev ? ev.reason || ev.note || 'switch not measured' : 'no event'})`); }
    } else if (c.kind === 'startAt') {
      c.expected = x.check.global;
      const g = traj.find((q) => q.recStart >= t - 0.05 && q.recStart < t + 5);
      c.heardFrom = g ? +g.posStart.toFixed(3) : null; c.errorMs = g ? +((g.posStart - c.expected) * 1000).toFixed(1) : null; c.latencyMs = g ? Math.round((g.recStart - t) * 1000) : null;
      c.ok = !!g && Math.abs(c.errorMs) <= 50;
      if (!c.ok) problems.push(`${c.label || 'start'}: ` + (!g ? 'no sound' : `heard from ${c.heardFrom} s, expected ${c.expected} s (${c.errorMs} ms)`));
    }
    checks.push(c);
  }
  const errs = trace.filter((e) => ERR.test(e.type) && !(kind === 'refused' && e.type === 'play.error' && /NotAllowed/.test(e.e || ''))).map((e) => e.type + (e.op ? ':' + e.op : '') + (e.e ? ':' + e.e : ''));
  if (errs.length) problems.push('engine trace errors: ' + [...new Set(errs)].join(', '));
  const out = { kind, ok: problems.length === 0 && checks.length > 0, valid: !checks.some((c) => c.invalid), problems, checks, traceErrors: errs };
  if (kind === 'refused') {
    // precondition: the first play (not in a gesture) was refused
    const refusal = trace.find((e) => e.type === 'play.error' || e.type === 'playblocked');
    out.firstPlay = { rejected: startInfo ? startInfo.playRejected || null : null, traceRefusal: refusal ? refusal.type + ':' + (refusal.e || '') : null };
    if (!out.firstPlay.rejected && !refusal) { out.ok = false; out.problems.unshift('precondition not met: the first play was not refused (autoplay allowed in this session?)'); }
  }
  if (kind === 'prevsil') out.jumps = trace.filter((e) => e.type === 'jump' || (e.type === 'seek' && e.to === 0)).map((e) => e.type + (e.to != null ? ':' + e.to : ''));
  return out;
}
