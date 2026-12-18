// Turn an analysis into two-tier results against thresholds.json (version 2).
//   gate: must hold; a failing or unmeasured gate makes ok = false.
//   goal: reported with its distance; never affects ok.
// A gate can be absolute ({max}/{absMax}) or relative to the native <audio> baseline measured in the
// same verify invocation ({relative:{plusMs}} or, for clicks per event, {relative:{perEvent, plus}}).
// Rules: an applicable check without a value FAILS ("not measured"); a relative gate without a
// baseline FAILS; checks with no events of their kind are n/a unless listed in requiredChecks; an
// invalid run (alignment, markers, timecode, foreign sound, page errors) is never ok.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { median } from './dsp.mjs';
import { foldPeqFaults } from './analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export function loadThresholds(file = path.join(HERE, '..', 'thresholds.json')) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

const KIND = {
  start: (e) => e.type === 'play' && e.kind === 'start',
  resume: (e) => e.type === 'play' && e.kind !== 'start',
  seek: (e) => e.kind === 'seek_playing',
  pause: (e) => e.kind === 'pause',
  seek_paused: (e) => e.kind === 'seek_paused',
  // only a switch the analyzer marked as made while paused is exempt; anything else must be measured
  // a deferred change the page never applied (e.cancelled: superseded or dropped, lib/peqdefer.mjs) is no switch
  peq: (e) => e.kind === 'peq' && !e.cancelled && !(e.effective === undefined && typeof e.note === 'string' && /while paused/.test(e.note))
};
const FIELD = { step_repeat_ms: 'stepRepeatMs', step_skip_ms: 'stepSkipMs', latency_ms: 'latencyMs', stale_ms: 'staleMs', replay_ms: 'replayMs', continuation_ms: 'continuationMs', pos_error_ms: 'posErrorMs', stop_ms: 'stopMs', audible_ms: 'audibleWhilePausedMs', silence_ms: 'silenceMs', position_jumps: 'positionJumps' };

/** Per-event values for an event check id like "seek.latency_ms" (null = not measured). */
export function eventValues(a, id) {
  const [kind, field] = id.split('.');
  if (!KIND[kind] || !FIELD[field]) return undefined;
  return a.events.filter(KIND[kind]).map((e) => {
    let v = e[FIELD[field]], why = null;
    if (v === undefined || v === null || Number.isNaN(v)) {
      why = (kind === 'peq' && e.effective === false) || e.settled === false ? e.reason : (kind === 'pause' && e.reason) ? e.reason : 'not measured';
      v = null;
    }
    return { i: e.i, v, why };
  });
}

/** Scalar (whole-run) values. */
function scalarValue(a, id) {
  const pops = a.pops || {};
  switch (id) {
    case 'alignment.error_ms': return a.alignment ? a.alignment.errorMs ?? null : null;
    case 'playback.dropouts': return a.dropouts.length;
    case 'playback.dropout_ms': return a.dropouts.reduce((s, d) => s + d.ms, 0);
    case 'playback.jumps': return a.jumps.length;
    case 'playback.garbled': return a.garbled.length;
    case 'playback.block_errors': return (a.blockErrors || []).reduce((n, e) => n + e.missingBlocks, 0);
    case 'pops.steady': return pops.steady ?? null;
    case 'pops.peq': return pops.boundaryEvents && pops.boundaryEvents.peq ? pops.boundary.peq : undefined;
    case 'clipping.samples': return a.clipping.samples;
    case 'sync.max_abs_offset_ms': return a.syncOffsets.n ? a.syncOffsets.maxAbsMs : undefined;
    case 'drift.max_abs_ppm': return a.drift.maxAbsPpm === null ? undefined : a.drift.maxAbsPpm;
  }
  const m = /^pops\.boundary\.(\w+)$/.exec(id);
  if (m) { const n = pops.boundaryEvents ? pops.boundaryEvents[m[1]] : 0; return n ? { perEvent: pops.boundary[m[1]] / n, count: pops.boundary[m[1]], events: n } : undefined; }
  return undefined;
}

function aggregate(vals, agg) {
  const v = vals.map((x) => x.v);
  switch (agg) {
    case 'median': return median(v);
    case 'absMedian': return median(v.map(Math.abs));
    case 'absMax': return Math.max(...v.map(Math.abs));
    default: return Math.max(...v);
  }
}

/** Baseline from native <audio> analyses (same verify invocation): pooled medians per check. */
export function computeBaseline(analyses, sources = []) {
  const pooled = {};
  const add = (id, v) => { if (typeof v === 'number' && Number.isFinite(v)) (pooled[id] ||= []).push(v); };
  const popCount = {}, popEvents = {};
  // Same validity rule as scoring: invalid runs and runs with poor or unknown alignment are excluded.
  const alignLimit = loadThresholds().checks['alignment.error_ms']?.validity?.max ?? 10;
  const used = analyses.filter((a) => a && a.valid && a.alignment && typeof a.alignment.errorMs === 'number' && a.alignment.errorMs <= alignLimit);
  const hiddenRuns = used.filter((a) => a.pageVisibility && a.pageVisibility.hidden).length;
  for (const a of used) {
    for (const id of ['start.latency_ms', 'resume.latency_ms', 'seek.latency_ms', 'seek.continuation_ms', 'pause.stop_ms']) for (const x of eventValues(a, id) || []) add(id, x.v);
    for (const id of ['seek.pos_error_ms', 'resume.pos_error_ms']) for (const x of eventValues(a, id) || []) add(id, x.v === null ? null : Math.abs(x.v));
    const p = a.pops || {};
    for (const k of ['start', 'resume', 'pause', 'seek']) if (p.boundaryEvents && p.boundaryEvents[k]) { popCount[k] = (popCount[k] || 0) + p.boundary[k]; popEvents[k] = (popEvents[k] || 0) + p.boundaryEvents[k]; }
  }
  const values = {};
  for (const [id, arr] of Object.entries(pooled)) values[id] = { median: +median(arr).toFixed(1), n: arr.length, min: +Math.min(...arr).toFixed(1), max: +Math.max(...arr).toFixed(1) };
  // full precision: the limit must not be rounded below the value it was computed from
  for (const k of Object.keys(popEvents)) values['pops.boundary.' + k] = { perEvent: popCount[k] / popEvents[k], count: popCount[k], events: popEvents[k] };
  return { source: 'native <audio>, same verify invocation', runs: used.length, invalidRunsExcluded: analyses.length - used.length, hiddenRuns, dirs: sources, values };
}

// Page hidden during the run (display asleep, screen saver, locked screen): the engine defers PEQ switches
// while playing until the page is visible (by design), and timings shift (native resumes measured ~300 ms
// hidden vs ~500 ms visible on the Mac mini), so PEQ checks are not applicable and relative gates are not
// comparable when the run or its native baseline was hidden. Values are still reported.
const HIDDEN_NA = /^(peq\.|pops\.peq$)/;
/** Per-event step gate (7a/7b, user 2026-11-17): every resume / PEQ switch within the limit. A skip of the known
 *  Mac/Mini form (def.knownIssue: platform and range) is counted as a known issue, not as a failure; a
 *  repeat over the limit after a pause is labelled with its likely cause (post-pause tail longer than the
 *  re-anchor: the preceding pause's stopMs). Events without a value (e.g. a resume after a seek while
 *  paused, judged by resume.pos_error_ms) are not applicable to this check. */
function stepGate(a, id, def, platform) {
  const [kind, field] = id.split('.');
  const rule = def.gate, isSkip = field === 'step_skip_ms';
  const c = { id, tier: 'gate', kind: 'absolute', agg: 'max', perEvent: true, limit: rule.max, confirmed: def.confirmed && (typeof def.confirmed === 'string' ? def.confirmed : def.confirmed.gate) };
  const evs = a.events.filter(KIND[kind]);
  const items = evs.map((e) => ({ event: e.i, ms: typeof e[FIELD[field]] === 'number' ? +e[FIELD[field]].toFixed(1) : null, acrossSilence: kind === 'peq' ? (e.steps || []).some((x) => x.acrossSilence) : true }));
  const got = items.filter((x) => x.ms !== null);
  c.n = items.length; c.notApplicableEvents = items.length - got.length;
  if (!got.length) { c.status = 'n/a'; c.note = items.length ? 'no ' + kind + ' step measured (e.g. resumes after a seek while paused: judged by resume.pos_error_ms)' : undefined; return c; }
  const k = def.knownIssue, knownHere = k && isSkip && k.platforms.includes(platform);
  const failing = [], known = [];
  for (const x of got) {
    if (x.ms <= rule.max + 1e-6) continue;
    if (knownHere && x.ms > k.minMs && x.ms <= k.maxMs) { known.push(x); continue; }
    const f = { ...x };
    if (!isSkip && kind === 'resume') {
      const pause = a.events.filter((e) => e.kind === 'pause' && e.i < x.event).pop();
      if (pause && typeof pause.stopMs === 'number' && pause.stopMs > rule.max) f.cause = `drain underestimated: sound went on ${Math.round(pause.stopMs)} ms after the pause, the resume started before the last heard position`;
      else f.cause = 'repeat over the limit (cause not classified)';
    } else if (isSkip) f.cause = knownHere ? `skip outside the known ${k.minMs}-${k.maxMs} ms form` : 'skip over the limit';
    else f.cause = 'PEQ switch repeat over the limit';
    failing.push(f);
  }
  c.value = +Math.max(...got.map((x) => x.ms)).toFixed(1); c.sum = +got.reduce((s0, x) => s0 + x.ms, 0).toFixed(1);
  c.items = items;
  if (known.length) c.knownIssue = { count: known.length, values: known.map((x) => x.ms), label: k.label };
  if (failing.length) { c.status = 'fail'; c.failing = failing; c.note = failing.map((f) => `${kind} event ${f.event}: ${f.ms} ms (${f.cause})`).join('; '); }
  else { c.status = 'pass'; c.headroom = +(rule.max - Math.max(...got.filter((x) => !known.includes(x)).map((x) => x.ms), 0)).toFixed(1); }
  return c;
}

export function score(a, { thresholds = loadThresholds(), requiredChecks = [], notApplicable = [], baseline = null, platform = null } = {}) {
  const checks = [];
  const hidden = !!(a.pageVisibility && a.pageVisibility.hidden), baseHidden = !!(baseline && baseline.hiddenRuns);
  // page hidden: the PEQ checks are n/a, so nothing may be excused because a PEQ gate counts it: faults the
  // analyzer attributed to PEQ switches go back to steady playback (foldPeqFaults)
  if (hidden) a = foldPeqFaults(a);
  for (const [id, def] of Object.entries(thresholds.checks)) {
    if (def.gate && def.gate.perEvent) {
      if (notApplicable.includes(id)) { checks.push({ id, tier: 'gate', status: 'n/a', note: 'declared not applicable for this target' }); continue; }
      if (hidden && HIDDEN_NA.test(id)) { checks.push({ id, tier: 'gate', status: 'n/a', note: 'page hidden: PEQ switch deferred until visible (not applicable)' }); continue; }
      checks.push(stepGate(a, id, def, platform));
      continue;
    }
    if (def.report) {   // reporting only: values, per-run max and sum; never affects ok
      const c = { id, tier: 'report', status: 'info', agg: 'max', pending: def.pending || undefined };
      checks.push(c);
      if (notApplicable.includes(id)) { c.status = 'n/a'; continue; }
      if (hidden && HIDDEN_NA.test(id)) { c.status = 'n/a'; c.note = 'page hidden: PEQ switch deferred until visible (not applicable)'; continue; }
      let items;
      const [kind, field] = id.split('.');
      if (KIND[kind]) {
        items = a.events.filter(KIND[kind]).map((e) => {
          const ms = e[FIELD[field]];
          const it = { event: e.i, ms: typeof ms === 'number' ? ms : null };
          if (kind === 'peq') { it.acrossSilence = (e.steps || []).some((st) => st.acrossSilence); it.steps = (e.steps || []).map((st) => ({ t: st.t, deltaMs: st.deltaMs, acrossSilence: st.acrossSilence, silenceMs: st.silenceMs })); }
          else { it.acrossSilence = true; it.acrossPauseMs = e.stepAcrossPauseMs; }   // a resume always crosses the pause
          return it;
        });
      } else if (kind === 'playback') {
        const f = field === 'step_repeat_ms' ? 'repeatMs' : 'skipMs';
        items = (a.steps || []).map((st) => ({ event: st.event, t: st.t, ms: st[f], acrossSilence: st.acrossSilence, silenceMs: st.silenceMs, countedAsJump: st.countedAsJump }));
        if (!items.length && a.events.length) { c.value = 0; c.sum = 0; c.n = 0; c.items = []; continue; }   // measured: no trajectory change at all
      }
      if (!items || !items.length) { c.status = 'n/a'; continue; }
      const got = items.filter((x) => x.ms !== null);
      c.n = items.length; c.unmeasured = items.length - got.length;
      c.value = got.length ? +Math.max(...got.map((x) => x.ms)).toFixed(1) : null; c.sum = +got.reduce((x, y) => x + y.ms, 0).toFixed(1);
      c.items = items;
      continue;
    }
    for (const tier of ['gate', 'goal']) {
      const rule = def[tier];
      if (!rule) continue;
      const c = { id, tier, confirmed: def.confirmed && (typeof def.confirmed === 'string' ? def.confirmed : def.confirmed[tier]) };
      checks.push(c);
      if (notApplicable.includes(id) && requiredChecks.includes(id)) { c.status = 'fail'; c.note = 'declared both required and not applicable'; continue; }
      if (notApplicable.includes(id)) { c.status = 'n/a'; c.note = 'declared not applicable for this target'; continue; }
      if (hidden && HIDDEN_NA.test(id)) { c.status = 'n/a'; c.note = 'page hidden: PEQ switch deferred until visible (not applicable)'; const ev = eventValues(a, id); if (ev) c.values = ev.map((x) => x.v); continue; }
      if (a.alignment && a.alignment.loopCalibrated === false && /(latency_ms|stop_ms|continuation_ms)$/.test(id)) {
        c.status = 'n/a'; c.note = 'capture-path latency not calibrated on this recorder; value reported, not scored';
        const ev = eventValues(a, id); if (ev) c.values = ev.map((x) => x.v);
        continue;
      }
      const agg = rule.agg || def.agg || 'max';
      c.agg = agg;
      let value, values, missing = [];
      const ev = eventValues(a, id);
      if (ev !== undefined) {
        if (!ev.length) { c.status = requiredChecks.includes(id) ? 'fail' : 'n/a'; if (c.status === 'fail') c.note = 'required but the run produced no such event'; continue; }
        missing = ev.filter((x) => x.v === null);
        const present = ev.filter((x) => x.v !== null);
        values = ev.map((x) => x.v);
        value = present.length ? aggregate(present, agg) : null;
        c.n = ev.length;
      } else {
        const sv = scalarValue(a, id);
        if (sv === undefined) { c.status = requiredChecks.includes(id) ? 'fail' : 'n/a'; if (c.status === 'fail') c.note = 'required but not measurable in this run'; continue; }
        if (sv !== null && typeof sv === 'object') { value = sv.perEvent; c.count = sv.count; c.events = sv.events; c.unit = 'per event'; }
        else value = sv;
        if (value === null || value === undefined || Number.isNaN(value)) missing = [{ why: 'not measured' }];
      }
      c.value = value === null || value === undefined ? null : +(+value).toFixed(3);
      if (values && values.length > 1) c.values = values;
      let limit = null;
      if (rule.relative) {
        c.kind = 'relative';
        const b = baseline && baseline.values && baseline.values[id];
        if (!b) { c.status = 'fail'; c.note = 'no native baseline in this invocation: relative gate not measured'; continue; }
        const base = rule.relative.perEvent ? b.perEvent : b.median;
        limit = base + (rule.relative.plusMs ?? rule.relative.plus ?? 0);
        c.baseline = { value: base, n: b.n ?? b.events, source: baseline.source };
      } else { c.kind = 'absolute'; limit = rule.max ?? rule.absMax; }
      c.limit = typeof limit === 'number' ? +limit.toFixed(3) : limit;
      if (c.kind === 'relative' && (hidden || baseHidden)) { c.status = 'n/a'; c.note = (hidden ? 'page hidden during this run' : 'page hidden during ' + baseline.hiddenRuns + ' native baseline run(s)') + ': not comparable with the visible native baseline (value and limit reported, not scored)'; continue; }
      if (missing.length) { c.status = 'fail'; c.note = 'not measured for ' + missing.length + ' event(s): ' + [...new Set(missing.map((x) => x.why))].join('; '); if (ev) c.missingEvents = missing.map((x) => x.i); continue; }
      const cmp = /^abs/.test(agg) ? Math.abs(value) : value;
      c.headroom = +(limit - cmp).toFixed(3);
      c.status = cmp <= limit + 1e-6 ? 'pass' : 'fail';
    }
  }
  const det = (id, extra) => { for (const c of checks) if (c.id === id) Object.assign(c, extra); };
  det('playback.dropouts', { events: a.dropouts.slice(0, 10) });
  det('playback.jumps', { events: a.jumps.slice(0, 10) });
  det('pops.steady', { events: ((a.pops && a.pops.events) || []).filter((p) => p.at === 'steady').slice(0, 10) });

  const alignLimit = thresholds.checks['alignment.error_ms']?.validity?.max ?? 10;
  const invalid = [...(a.invalidReasons || [])];
  if (a.valid === false && !invalid.length) invalid.push('analysis marked invalid without a reason');
  const ae = a.alignment ? a.alignment.errorMs : undefined;
  if (ae === null || ae === undefined || Number.isNaN(ae)) invalid.push('alignment error could not be measured');
  else if (ae > alignLimit) invalid.push('alignment error ' + ae + ' ms exceeds ' + alignLimit + ' ms');
  const gates = checks.filter((c) => c.tier === 'gate'), goals = checks.filter((c) => c.tier === 'goal');
  const failed = gates.filter((c) => c.status === 'fail').map((c) => c.id);
  return {
    valid: invalid.length === 0, invalidReasons: invalid,
    ok: invalid.length === 0 && failed.length === 0,
    summary: {
      pass: gates.filter((c) => c.status === 'pass').length, fail: failed.length, na: gates.filter((c) => c.status === 'n/a').length, failed,
      goalsMet: goals.filter((c) => c.status === 'pass').map((c) => c.id), goalsNotMet: goals.filter((c) => c.status === 'fail').map((c) => c.id)
    },
    alignmentErrorMs: ae ?? null,
    pageHidden: hidden, baselineHiddenRuns: baseline ? baseline.hiddenRuns || 0 : 0, platform,
    knownIssues: checks.filter((c) => c.knownIssue).map((c) => ({ id: c.id, ...c.knownIssue })),
    baseline: baseline ? { source: baseline.source, runs: baseline.runs, values: baseline.values } : null,
    thresholdsVersion: thresholds.version,
    checks
  };
}
