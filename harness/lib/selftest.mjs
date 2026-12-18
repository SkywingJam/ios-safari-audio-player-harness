// Layer 1: analyzer self-test. Synthetic recordings with known defects must be detected (each by
// the check meant for it), clean recordings must pass every check, measured values must match the
// injected truth, and a broken measurement (no tone, no markers, poor alignment, missing event)
// must never score as "ok".
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { synth } from './sim.mjs';
import { simPlayer, baseScript } from './simplayer.mjs';
import { analyze } from './analyze.mjs';
import { score, computeBaseline } from './score.mjs';
import { PROFILES } from './profiles.mjs';
import { rng } from './dsp.mjs';
import { withLevel } from './signal.mjs';
import { fitPageClock } from './mac.mjs';
import { attachDeltas } from './report.mjs';
import { lockSummary } from './device.mjs';
import { measureOutput, judgeOutput } from './outputcheck.mjs';
import { judgeReview3 } from './review3.mjs';
import { deferredPeqApplies } from './peqdefer.mjs';
import { rescoreSoak } from './soakrescore.mjs';
import { soakVerdict, analyzeSoak } from './soak.mjs';
import { writeWav } from './wav.mjs';
import fs from 'node:fs';
import os from 'node:os';

// lock summary for one synthetic command event (page side faked: one command at the event time)
const lockSummaryOf = (a, e) => { if (!e) return {}; const L = { hiddenAt: 0, cmds: [{ label: 'x', type: e.kind === 'resume' ? 'play' : 'seek', args: [], t: e.t * 1000, lateMs: 0, vis: 'hidden' }], plays: [], media: [], vis: [], ticks: [], pushes: 0, pushErrors: 0 }; return lockSummary({ a, L, pageData: {}, cmdIndex: () => e.i, schedule: [], throttling: {}, probes: [], output: {} }).commands[0]; };

const SECONDS = 14.8;
const ALL_CHECKS_BASE = ['start.latency_ms', 'resume.latency_ms', 'seek.latency_ms', 'seek.continuation_ms', 'seek.replay_ms', 'resume.replay_ms', 'seek.pos_error_ms', 'resume.pos_error_ms', 'pause.stop_ms', 'peq.latency_ms', 'peq.silence_ms', 'pops.steady', 'pops.boundary.seek'];

function build(over = {}, synthOpts = {}) {
  if (over.pieces) {   // hand-made program (no simulated player)
    const s = synth({ seconds: over.seconds || SECONDS, pieces: over.pieces, commands: over.commands, profiles: PROFILES, initialPeq: 'A', ...synthOpts });
    return { ...s, truth: [] };
  }
  const sp = simPlayer(over.script || baseScript(over), { seconds: over.seconds || SECONDS, initialPeq: 'A' });
  if (synthOpts.replay10At) {   // splice 10 ms of audio from 40 ms earlier into the sounding piece
    const at = synthOpts.replay10At, k = sp.pieces.findIndex((p) => p.at <= at && p.at + p.dur > at + 0.01);
    const p = sp.pieces[k], off = at - p.at;
    sp.pieces.splice(k, 1, { ...p, dur: off, fadeOut: 0.5 }, { ...p, at, pos: p.pos + off - 0.04, dur: 0.01, fadeIn: 0.5, fadeOut: 0.5 }, { ...p, at: at + 0.01, pos: p.pos + off + 0.01, dur: p.dur - off - 0.01, fadeIn: 0.5 });
    delete synthOpts.replay10At;
  }
  let polls = sp.polls;
  if (over.claimBias) polls = polls.map((p) => ({ ...p, currentTime: p.currentTime + over.claimBias }));
  const s = synth({ seconds: over.seconds || SECONDS, pieces: sp.pieces, commands: sp.commands, polls, profiles: PROFILES, initialPeq: 'A', ...synthOpts });
  return { ...s, truth: sp.truth };
}

/** Compare per-event measurements with the simulator's truth. Returns a list of mismatches. */
function accuracy(a, truth, tol) {
  const bad = [];
  for (const t of truth) {
    const e = a.events.find((x) => x.i === t.i);
    if (!e) { bad.push('event ' + t.i + ' missing'); continue; }
    if (e.kind === 'seek_superseded') continue;   // only the last seek of a burst is measured
    const cmp = (name, meas, want, tl) => { if (meas === undefined || meas === null || Math.abs(meas - want) > tl) bad.push(`event ${t.i} ${t.type} ${name}: measured ${meas}, truth ${want.toFixed(1)} ±${tl}`); };
    if (t.type === 'play' || t.type === 'seek') {
      cmp('latencyMs', e.latencyMs, t.latencyMs, tol.latency + (e.kind === 'start' ? 4 : 0));
      cmp('posErrorMs', e.posErrorMs, t.posErrorMs, tol.pos + (e.kind === 'start' ? 5 : 0));
      if (t.type === 'seek') cmp('staleMs', e.staleMs, t.staleMs, tol.stale);
      else cmp('staleMs', e.staleMs, t.staleMs, tol.stale);
    }
    if (t.type === 'pause') cmp('stopMs', e.stopMs, t.stopMs, tol.latency);
    if (t.type === 'peq') { cmp('latencyMs', e.latencyMs, t.latencyMs, tol.peq); cmp('silenceMs', e.silenceMs, t.silenceMs, tol.stale); }
    if (t.type === 'seek_paused') cmp('audibleWhilePausedMs', e.audibleWhilePausedMs, t.audibleMs, tol.stale);
  }
  return bad;
}

const TOL = { latency: 7, pos: 5, stale: 15, peq: 15 };
const dw = (f) => { try { return { v: f() }; } catch (e) { return { err: e.message }; } };

// ------------------------------------------------------------------------------------------
// Cases. expectFail: checks that must fail. mayFail: side effects that are allowed to fail.
// measure: [eventIndex, field, value, tolerance] or [check id, value, tolerance].
export const CASES = [
  { id: 'clean.48k', clean: true },
  { id: 'clean.48k.seed2', clean: true, synth: { seed: 2 } },
  { id: 'clean.source44k_resampled', clean: true, synth: { sourceFs: 44100 } },
  { id: 'clean.aac256_afconvert', clean: true, synth: { codec: 'afconvert' } },
  { id: 'clean.aac256_ffmpeg_source44k', clean: true, synth: { codec: 'ffmpeg', sourceFs: 44100 } },
  { id: 'clean.level_minus20db_tone', clean: true, synth: { spec: withLevel(-20) } },
  { id: 'clean.no_loop_markers_device_style', clean: true, synth: { markers: false, loopUncalibrated: true }, uncalibrated: true },
  { id: 'clean.gain_minus9db_calibrated_peq', clean: true, synth: { gain: 0.355, peqMode: 'calibrated' } },
  { id: 'fault.gap30_hard', over: {}, synth: { defects: [{ type: 'zero', at: 5.3, ms: 30 }] }, expectFail: ['playback.dropouts', 'playback.dropout_ms'], mayFail: ['playback.block_errors', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'], measure: [['playback.dropout_ms', 30, 3]] },
  { id: 'fault.gap30_faded', synth: { defects: [{ type: 'zero', at: 5.3, ms: 30, fadeMs: 5 }] }, mayFail: ['playback.block_errors'], expectFail: ['playback.dropouts', 'playback.dropout_ms'] },
  { id: 'fault.gap10_faded', synth: { defects: [{ type: 'zero', at: 5.3, ms: 10, fadeMs: 2 }] }, mayFail: ['playback.block_errors'], expectFail: ['playback.dropouts', 'playback.dropout_ms'] },
  { id: 'fault.gap6_faded1', synth: { defects: [{ type: 'zero', at: 5.3, ms: 6, fadeMs: 1 }] }, mayFail: ['playback.block_errors'], expectFail: ['playback.dropouts', 'playback.dropout_ms'] },
  { id: 'fault.gap5_hard', synth: { defects: [{ type: 'zero', at: 5.3, ms: 5 }] }, expectFail: ['playback.dropouts', 'playback.dropout_ms'], mayFail: ['pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek', 'playback.block_errors'] },
  {
    // review finding: a 20 ms replay exactly 40 ms back, starting on a block boundary (aliased in short windows)
    id: 'fault.replay_20ms_back_40ms_aliased', seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.2 - 1.56, fadeIn: 10, profile: PROFILES.A }, { at: 3.2, pos: 3.2 - 1.56 - 0.04, dur: 0.02, profile: PROFILES.A }, { at: 3.22, pos: 3.22 - 1.56, dur: 6.52 - 3.22, fadeOut: 15, profile: PROFILES.A }] },
    expectFail: ['playback.block_errors'], mayFail: ['playback.jumps', 'playback.garbled', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek']
  },
  {
    // review round 2: a 10 ms replay exactly 40 ms back with 0.5 ms fades (decodes, but weakly)
    id: 'fault.replay_10ms_back_40ms_smooth', seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.2 - 1.56, fadeIn: 10, fadeOut: 0.5 }, { at: 3.2, pos: 3.2 - 1.56 - 0.04, dur: 0.01, fadeIn: 0.5, fadeOut: 0.5 }, { at: 3.21, pos: 3.21 - 1.56, dur: 3.31, fadeIn: 0.5, fadeOut: 15 }] },
    expectFail: ['playback.block_errors'], mayFail: ['playback.jumps', 'playback.garbled', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek']
  },
  {
    // review round 2: after a seek, 600 ms of replay that starts 100 ms before the target, then the target
    id: 'fault.seek_replay_inside_expected_window', seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 1.85 } }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, fadeIn: 10, fadeOut: 5 }, { at: 3.53, pos: 1.75, dur: 0.6, fadeIn: 3, fadeOut: 3 }, { at: 4.15, pos: 1.85, dur: 2.37, fadeIn: 10, fadeOut: 15 }] },
    expectFail: ['seek.replay_ms', 'seek.latency_ms'], mayFail: ['playback.block_errors', 'seek.continuation_ms', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'], measure: [[2, 'replayMs', 600, 20], [2, 'posErrorMs', 0, 5]]
  },
  {
    // review round 2: three quick seeks, ordinary 10 ms continuation before each; must pass clean
    id: 'clean.burst_continuation_10ms', clean: true, seconds: 8,
    over: { seconds: 8, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 20.01 } }, { t: 3.8, type: 'seek', args: { to: 40.0137 } }, { t: 4.1, type: 'seek', args: { to: 60.023 } }, { t: 6.5, type: 'pause' }] }
  },
  {
    id: 'clean.peq_100ms_after_play', clean: true, seconds: 8,
    over: { seconds: 8, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 1.6, type: 'peq', args: { profile: 'B' } }, { t: 6.5, type: 'pause' }] }
  },
  // review round 3
  { id: 'fault.dropout_just_after_peq_switch_window', synth: { defects: [{ type: 'zero', at: 3.56, ms: 5, fadeMs: 1 }] }, expectFail: ['playback.dropouts', 'playback.dropout_ms'], mayFail: ['playback.block_errors'] },
  {
    id: 'fault.click_at_seek_right_after_peq', seconds: 8,
    over: { seconds: 8, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.0, type: 'peq', args: { profile: 'B' } }, { t: 3.4, type: 'seek', args: { to: 40.0137 } }, { t: 6.5, type: 'pause' }] },
    synth: { defects: [{ type: 'impulse', at: 3.4101, amp: 0.01 }] }, expectFail: ['pops.boundary.seek'], measure: [['pops.steady', 0, 0]]
  },
  {
    id: 'fault.click_after_seek_onset_with_peq_following', seconds: 8,
    over: { seconds: 8, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.5, type: 'seek', args: { to: 40.0137 } }, { t: 4.55, type: 'peq', args: { profile: 'B' } }, { t: 6.5, type: 'pause' }] },
    synth: { defects: [{ type: 'impulse', at: 4.6211, amp: 0.01 }] }, expectFail: ['pops.boundary.seek'], mayFail: ['peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps'], measure: [['pops.steady', 0, 0]]
  },
  {
    id: 'fault.resume_before_heard_range_replays_it', seconds: 12,
    over: { seconds: 12, script: [{ t: 1.0, type: 'load', args: { startAt: 20.0137 } }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'pause' }, { t: 4.8, type: 'play', b: { landOffset: -2.5 } }, { t: 7.0, type: 'pause' }, { t: 7.6, type: 'play' }, { t: 9.0, type: 'pause' }, { t: 9.6, type: 'play' }, { t: 10.6, type: 'pause' }] },
    expectFail: ['resume.replay_ms', 'resume.step_repeat_ms'], mayFail: ['resume.pos_error_ms', 'pops.steady', 'pops.boundary.resume', 'playback.block_errors'], measure: [[3, 'replayMs', 2200, 120]]
  },
  // review round 4: a short replay must keep its block failure even with a separate silence nearby
  { id: 'fault.replay_10ms_with_separate_silence_after', synth: { defects: [{ type: 'zero', at: 3.46, ms: 5, fadeMs: 1 }] }, over: {}, replay10At: 3.4, expectFail: ['playback.block_errors'], mayFail: ['playback.dropouts', 'playback.dropout_ms', 'playback.jumps', 'playback.garbled', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'] },
  // Engine report (2026-11-16): an accurate seek, then a PEQ switch spliced into the same trajectory
  // across a ~360 ms silence, resuming 0.8 ms early (a sub-millisecond step). The seek is clean; since the
  // 7b gate (user 2026-11-17: skip <= 30 ms) the ~360 ms of content the silence swallows is a skip.
  {
    id: 'splice.peq_same_trajectory_0p8ms_step_swallows_360ms', seconds: 10, expectFail: ['peq.step_skip_ms'], mayFail: [],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 5.8, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, fadeIn: 10, fadeOut: 8, profile: PROFILES.A },
        { at: 3.62, pos: 12.2086, dur: 5.85 - 3.62, fadeIn: 8, fadeOut: 8, profile: PROFILES.A },
        { at: 6.21, pos: 12.2086 + (6.21 - 3.62) - 0.0008, dur: 8.52 - 6.21, fadeIn: 8, fadeOut: 15, profile: PROFILES.B }] }
  },
  // Defect control for the case above: the part before the switch is really another position (40 s);
  // the target only starts after the switch -> the seek must report the wrong audio.
  {
    id: 'fault.peq_splice_front_part_wrong_position', seconds: 10,
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 5.8, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, fadeIn: 10, fadeOut: 8, profile: PROFILES.A },
        { at: 3.96, pos: 40.0137, dur: 6.29 - 3.96, fadeIn: 8, fadeOut: 8, profile: PROFILES.A },
        { at: 6.65, pos: 12.2086, dur: 8.52 - 6.65, fadeIn: 8, fadeOut: 15, profile: PROFILES.B }] },
    expectFail: ['seek.pos_error_ms'], mayFail: ['seek.replay_ms', 'seek.latency_ms', 'seek.continuation_ms', 'peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps', 'peq.step_repeat_ms', 'peq.step_skip_ms', 'playback.jumps', 'playback.dropouts', 'playback.dropout_ms', 'playback.block_errors', 'pops.peq', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek']
  },
  // MacBook peqseek runs (2026-11-27): a PEQ change made while the page is hidden is applied by the page when
  // it is visible again (~2.7 s later), after a later seek has landed; its transaction re-renders the landing
  // across a ~250 ms silence, 20 ms early. The switch must be measured from the apply time (latency, silence,
  // repeat under the PEQ gates) and its silence must not count as a steady-playback dropout.
  {
    id: 'peqseek.deferred_peq_applied_after_later_seek', seconds: 10, expectFail: [], mayFail: ['pops.peq', 'pops.steady', 'pops.boundary.seek'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 2.5, type: 'peq', args: { profile: 'B', deferred: true, applyAt: 4.0 } }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, fadeIn: 10, fadeOut: 8, profile: PROFILES.A },
        { at: 3.62, pos: 12.2086, dur: 0.48, fadeIn: 8, fadeOut: 8, profile: PROFILES.A },
        { at: 4.35, pos: 12.2086 + 0.48 - 0.020, dur: 8.52 - 4.35, fadeIn: 8, fadeOut: 15, profile: PROFILES.B }] },
    measure: [[2, 'latencyMs', 350, 30], [2, 'silenceMs', 250, 15], [3, 'posErrorMs', 0, 5]],
    reported: { 'peq.step_repeat_ms': [20, true], 'peq.step_skip_ms': [0, true] },
    post: (a) => { const e = a.events.find((x) => x.i === 2), p = []; if (!e || !e.deferred || e.applyT == null || Math.abs(e.applyT - 4.0) > 0.01) p.push('deferred PEQ: apply time not used (' + (e && e.applyT) + ')'); if (e && (e.dropoutsInSwitch || []).length !== 1) p.push('deferred PEQ: the silence is not attributed to it'); if (a.dropouts.length) p.push('steady dropouts: ' + JSON.stringify(a.dropouts)); return p; }
  },
  // Same runs: a far seek lands exactly on the target, plays 0.44 s, then a PEQ transaction re-renders it
  // across 340 ms of silence (position held). The landing is the first stream (error 0), not the longer one
  // after the PEQ (which starts 440 ms past the target).
  {
    id: 'peqseek.landing_cut_short_by_peq_rerender', seconds: 10, expectFail: [], mayFail: ['pops.peq', 'pops.steady', 'pops.boundary.seek'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 4.0, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, fadeIn: 10, fadeOut: 8, profile: PROFILES.A },
        { at: 3.62, pos: 12.2086, dur: 0.44, fadeIn: 8, fadeOut: 8, profile: PROFILES.A },
        { at: 4.40, pos: 12.2086 + 0.44, dur: 8.52 - 4.40, fadeIn: 8, fadeOut: 15, profile: PROFILES.B }] },
    measure: [[2, 'posErrorMs', 0, 5], [3, 'silenceMs', 340, 15]],
    reported: { 'peq.step_skip_ms': [0, true] }
  },
  // Same runs: the PEQ change sent 25 ms after a far seek is applied with it (one restart). The seek's jump
  // to the target is the seek's (before: a "skip" of the whole seek distance was charged to the PEQ switch);
  // the seek's 100 ms wait counts as PEQ silence, as before this branch (no soak verdict scores seek latency).
  {
    id: 'peqseek.peq_right_after_seek_not_charged_with_the_seek', seconds: 10, expectFail: [], mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.60 - 1.56, fadeIn: 10, fadeOut: 8, profile: PROFILES.A },
        { at: 3.70, pos: 12.2086, dur: 8.52 - 3.70, fadeIn: 8, fadeOut: 15, profile: PROFILES.B }] },
    measure: [[2, 'posErrorMs', 0, 5], [3, 'silenceMs', 97.5, 10], [3, 'stepSkipMs', 0, 1]],
    reported: { 'peq.step_skip_ms': [0, false], 'peq.step_repeat_ms': [0, false] }
  },
  // Review of 38f93a7 (GPT 6.2 Sol, 2026-11-27): faults moved out of steady playback must be scored by a PEQ gate.
  // 1. Page hidden: the PEQ checks are n/a, so the deferred switch's 600 ms silence and its broken blocks must
  //    count as steady-playback faults again (the parent commit failed this run on them).
  ...[['hidden', true, ['playback.dropouts', 'playback.dropout_ms', 'playback.block_errors'], 'playback.dropout_ms'], ['visible', false, ['peq.silence_ms'], 'peq.silence_ms']].map(([name, hidden, fail, where]) => ({
    id: 'review38f.deferred_peq_600ms_silence_page_' + name, seconds: 10, hidden, expectFail: fail, measure: [[where, 601.5, 10]],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'seek.replay_ms', 'seek.pos_error_ms', 'start.latency_ms', 'pause.stop_ms', 'peq.latency_ms', 'pops.steady', 'pops.peq', 'pops.boundary.start', 'pops.boundary.pause', 'pops.boundary.seek', 'playback.block_errors', 'playback.jumps'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 2.5, type: 'peq', args: { profile: 'B', deferred: true, applyAt: 5.45 } }, { t: 3.2, type: 'seek', args: { to: 12.2086 } }, { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.21 - 1.56, profile: PROFILES.A, fadeIn: 8, fadeOut: 8 }, { at: 3.29, pos: 12.2086, dur: 5.55 - 3.29, profile: PROFILES.A, fadeIn: 8, fadeOut: 8 }, { at: 6.15, pos: 14.4686, dur: 8.60 - 6.15, profile: PROFILES.B, fadeIn: 8, fadeOut: 8 }] },
    post: (a) => { const e = a.events.find((x) => x.kind === 'peq'); return e && e.silenceMs > 550 ? [] : ['the PEQ silence was not measured (' + (e && e.silenceMs) + ')']; }
  })),
  // 2. A deferred switch applied at 4.0 s skips 45 ms 8, 12 or 16 ms later (hard splice): the window starts at
  //    the apply, so the run before the skip is shorter than a jump run; the skip must still be the switch's.
  ...[8, 12, 16].map((d) => ({
    id: 'review38f.deferred_peq_skip_45ms_' + d + 'ms_after_apply', seconds: 10, expectFail: ['peq.step_skip_ms'],
    mayFail: ['pops.peq', 'pops.steady', 'pops.boundary.pause', 'playback.block_errors', 'playback.garbled'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 2.5, type: 'peq', args: { profile: 'B', deferred: true, applyAt: 4 } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4 + d / 1000 - 1.56, profile: PROFILES.A }, { at: 4 + d / 1000, pos: 4 + d / 1000 - 1.56 + 0.045, dur: 8.52 - 4 - d / 1000, profile: PROFILES.B }] },
    measure: [[2, 'stepSkipMs', 45, 4]]
  })),
  // 3. PEQ 25 ms after a seek takes effect on the old audio first, skipping 45 ms there, and only then does the
  //    seek land: only the seek's own step into its target is the seek's; the 45 ms skip is the switch's.
  {
    id: 'review38f.peq_skip_on_old_audio_before_the_seek_lands', seconds: 10, expectFail: ['peq.step_skip_ms'],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'seek.replay_ms', 'seek.pos_error_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek', 'playback.block_errors'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.62 - 1.56, profile: PROFILES.A }, { at: 3.62, pos: 3.62 - 1.56 + 0.045, dur: 0.15, profile: PROFILES.B }, { at: 3.77, pos: 12.2086, dur: 8.52 - 3.77, profile: PROFILES.B, fadeIn: 2, fadeOut: 2 }] },
    measure: [[3, 'stepSkipMs', 45, 4]],
    post: (a) => { const e = a.events.find((x) => x.kind === 'peq'); return e && e.seekStepExcludedAt != null ? [] : ['the seek step into the target was not identified']; }
  },
  // Review of 4881feb (GPT 6.2 Sol, 2026-11-27).
  // 3. Old audio stops for 550 ms after the seek command, comes back at its old position (320 ms), the PEQ
  //    switch takes effect on it, and only then does the seek land: only the seek's own wait (none here: the
  //    old audio runs right up to the landing) is the seek's; the 550 ms silence is the switch's and the old
  //    audio after it is the seek's replay.
  {
    id: 'review488.old_audio_back_after_550ms_before_the_landing', seconds: 10, expectFail: ['peq.silence_ms', 'seek.replay_ms'],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'peq.latency_ms', 'peq.step_skip_ms', 'peq.step_repeat_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek', 'playback.block_errors'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.65 - 1.56, profile: PROFILES.A, fadeIn: 4, fadeOut: 4 }, { at: 4.20, pos: 2.09, dur: 0.14, profile: PROFILES.A, fadeIn: 4, fadeOut: 4 }, { at: 4.34, pos: 2.23, dur: 0.18, profile: PROFILES.B }, { at: 4.52, pos: 12.2086, dur: 8.60 - 4.52, profile: PROFILES.B, fadeIn: 2, fadeOut: 2 }] },
    measure: [[3, 'silenceMs', 550, 20]]
  },
  // 4. A clean landing at 3.620 s with the PEQ command 20 ms before to 5 ms after it: the landing edge
  //    (estimated ~1 ms early) is the seek's own step whichever side of the command it falls on, never a PEQ skip.
  ...[-0.02, -0.005, -0.001, 0, 0.001, 0.005].map((off) => {
    const t = 3.62, c = t + off, b = Math.max(c, t), G = 12.2086;
    // no command-time jitter: the defect lives within a millisecond of the command time
    return { id: 'review488.clean_landing_peq_at_' + (off * 1000) + 'ms', seconds: 10, synth: { hostJitterMs: 0 }, expectFail: [], mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek', 'pops.boundary.start', 'pops.boundary.pause'],
      over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: G } }, { t: c, type: 'peq', args: { profile: 'B' } }, { t: 8.55, type: 'pause' }],
        pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, profile: PROFILES.A, fadeIn: 3, fadeOut: 3 }, ...(b > t ? [{ at: t, pos: G, dur: b - t, profile: PROFILES.A }] : []), { at: b, pos: G + b - t, dur: 8.60 - b, profile: PROFILES.B }] },
      measure: [[3, 'stepSkipMs', 0, 1], [2, 'posErrorMs', 0, 5]] };
  }),
  // fromSteady merge on its own: the switch window ends at 4.310 s and a 45 ms skip comes at 4.297 s; the run
  // after it is too short for the switch's own step measure, so only the step moved from steady playback counts.
  {
    id: 'review488.skip_13ms_before_the_switch_window_ends', seconds: 10, expectFail: ['peq.step_skip_ms'], mayFail: ['pops.peq', 'pops.steady', 'pops.boundary.pause', 'playback.block_errors'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'peq', args: { profile: 'B' } }, { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 2.44, profile: PROFILES.A }, { at: 4.0, pos: 2.44, dur: 0.297, profile: PROFILES.B }, { at: 4.297, pos: 2.782, dur: 4.303, profile: PROFILES.B }] },
    measure: [[2, 'stepSkipMs', 45, 4]],
    post: (a) => { const e = a.events.find((x) => x.kind === 'peq'); return e && (e.steps || []).some((x) => x.fromSteady) ? [] : ['the skip did not come from the steady-playback steps (' + JSON.stringify(e && e.switchWin) + ')']; }
  },
  // Third review (d01434b, GPT 6.2 Sol, 2026-11-27).
  // 1. Old audio stops for 510 ms, comes back for 7.5 ms (audible, too short to recognize), then 52.5 ms of
  //    silence before the landing: the 510 ms silence is the switch's (PEQ silence gate), not excused.
  {
    id: 'review3rd.silence_before_a_short_old_audio_blip', seconds: 10, synth: { hostJitterMs: 0 }, expectFail: ['peq.silence_ms'],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'seek.replay_ms', 'peq.latency_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek', 'playback.block_errors'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.65 - 1.56, profile: PROFILES.A, fadeIn: 5, fadeOut: 5 }, { at: 4.16, pos: 2.09, dur: 0.0075, profile: PROFILES.A, fadeIn: 1, fadeOut: 1 }, { at: 4.22, pos: 12.2086, dur: 8.6 - 4.22, profile: PROFILES.B, fadeIn: 5, fadeOut: 5 }] },
    post: (a) => { const e = a.events.find((x) => x.kind === 'peq'); return e && e.silenceMs >= 500 ? [] : ['PEQ silence ' + (e && e.silenceMs) + ' ms, want >= 500']; }
  },
  // 2. Old audio runs right up to 3.620 s, a clean cut to the seek target, PEQ at 3.621 s: the landing step is
  //    the seek's whichever time base finds its edge (labels vs envelope), never a 10 s PEQ skip.
  {
    id: 'review3rd.clean_cut_landing_peq_1ms_later', seconds: 7, synth: { hostJitterMs: 0 }, expectFail: [],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'pops.peq', 'pops.steady', 'pops.boundary.seek', 'pops.boundary.pause', 'pops.boundary.start'],
    over: { seconds: 7, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.621, type: 'peq', args: { profile: 'B' } }, { t: 5.66, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.62 - 1.56, profile: PROFILES.A }, { at: 3.62, pos: 12.2086, dur: 0.001, profile: PROFILES.A }, { at: 3.621, pos: 12.2096, dur: 5.7 - 3.621, profile: PROFILES.B }] },
    measure: [[3, 'stepSkipMs', 0, 1]]
  },
  // 4. A real A->B switch with a 150 ms silence, plus a deferred A command sent before it sounds and later
  //    superseded (never applied): the cancelled command cuts nothing, B is measured and its silence is the switch's.
  ...[['without', false], ['with', true]].map(([name, withCancelled]) => ({
    id: 'review3rd.switch_' + name + '_a_cancelled_command_after_it', seconds: 10, synth: { hostJitterMs: 0 }, expectFail: [], mayFail: ['pops.peq', 'pops.steady'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'peq', args: { profile: 'B' } }, ...(withCancelled ? [{ t: 4.1, type: 'peq', args: { profile: 'A', deferred: true, applyCancelled: 'superseded by setPeq seq 9' } }] : []), { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.05 - 1.56, profile: PROFILES.A, fadeIn: 4, fadeOut: 4 }, { at: 4.2, pos: 2.49, dur: 8.6 - 4.2, profile: PROFILES.B, fadeIn: 4, fadeOut: 4 }] },
    measure: [[2, 'silenceMs', 150, 15]],
    post: (a) => { const e = a.events.find((x) => x.i === 2); return e && e.effective && !a.dropouts.length ? [] : ['B not measured or its silence left in steady playback: ' + JSON.stringify({ eff: e && e.effective, reason: e && e.reason, dropouts: a.dropouts })]; }
  })),
  // 6. A click 1 s after a pause, when the audio stopped ~950 ms earlier: the click itself must not stretch the
  //    pause's exemption (it widened the measured stopMs); it is a steady click.
  {
    id: 'review3rd.click_1s_after_the_pause', seconds: 10, synth: { hostJitterMs: 0, defects: [{ type: 'impulse', at: 9.55, amp: 0.2 }] }, expectFail: ['pops.steady'], mayFail: ['pause.stop_ms'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 8.55, type: 'pause' }], pieces: [{ at: 1.56, pos: 0, dur: 8.6 - 1.56, profile: PROFILES.A, fadeIn: 5, fadeOut: 5 }] },
    measure: [['pops.steady', 1, 0]]
  },
  //    The same click inside the seek's silence and a PEQ window, in --mac scoring: still the seek's (pops.boundary.seek
  //    is a gate, pops.peq only a goal), as before this branch; soak counts it steady (control.soakrescore_review3_end_to_end).
  {
    id: 'review3rd.click_in_seek_silence_inside_a_peq_window', seconds: 10, synth: { hostJitterMs: 0, defects: [{ type: 'impulse', at: 3.57, amp: 0.2 }] }, expectFail: ['pops.boundary.seek'],
    mayFail: ['seek.latency_ms', 'seek.continuation_ms', 'pops.peq'],
    over: { seconds: 10, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.55, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 3.51 - 1.56, profile: PROFILES.A, fadeIn: 8, fadeOut: 8 }, { at: 3.62, pos: 12.2086, dur: 8.6 - 3.62, profile: PROFILES.B, fadeIn: 8, fadeOut: 8 }] },
    post: (a) => { const p = a.pops.events.find((x) => Math.abs(x.t - 3.57) < 0.01); return p && p.at === 'seek' && p.wide ? [] : ['click at 3.57: ' + JSON.stringify(p)]; }
  },
  // review round 6: small steps without a silent gap are jumps (a 6 ms repeat; 3-4 ms tapered steps)
  ...[['repeat_6ms', -0.006], ['repeat_4ms_tapered', -0.004], ['skip_3ms_tapered', 0.003], ['skip_4ms_tapered', 0.004]].map(([name, d]) => ({
    id: 'fault.small_step_' + name, seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 1.64, profile: PROFILES.A, fadeIn: 10, fadeOut: 1 }, { at: 3.2, pos: 1.64 + d, dur: 3.32, profile: PROFILES.A, fadeIn: 1, fadeOut: 15 }] },
    expectFail: ['playback.jumps'], mayFail: ['playback.garbled', 'playback.block_errors', 'pops.steady']
  })),
  // review round 7: an exactly held position across 360 ms of real silence is not a jump (the silence is the defect)
  ...[['taper1', 1], ['taper8', 8]].map(([name, f]) => ({
    id: 'fault.silence_360ms_position_held_' + name, seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 1.64, profile: PROFILES.A, fadeIn: 10, fadeOut: f }, { at: 3.56, pos: 1.64, dur: 2.96, profile: PROFILES.A, fadeIn: f, fadeOut: 15 }] },
    expectFail: ['playback.dropouts', 'playback.dropout_ms'], mayFail: ['playback.block_errors', 'pops.steady']
  })),
  // Reported repeat / skip durations (report only, never part of ok): known repeats and skips must be
  // measured to the millisecond, a held position across real silence must read 0 / 0 (marked across silence).
  ...[['repeat_25ms', -0.025], ['skip_66ms', 0.066]].map(([name, d]) => ({
    id: 'report.steady_' + name, seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 1.64, profile: PROFILES.A, fadeIn: 10, fadeOut: 1 }, { at: 3.2, pos: 1.64 + d, dur: 3.32, profile: PROFILES.A, fadeIn: 1, fadeOut: 15 }] },
    expectFail: ['playback.jumps'], mayFail: ['playback.garbled', 'playback.block_errors', 'pops.steady'],
    reported: { 'playback.step_repeat_ms': [Math.max(0, -d * 1000), false], 'playback.step_skip_ms': [Math.max(0, d * 1000), false] }
  })),
  ...[['held', 0], ['repeat_12ms', -0.012], ['skip_40ms', 0.040]].map(([name, d]) => ({
    id: 'report.steady_across_360ms_silence_' + name, seconds: 8,
    over: { seconds: 8, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 6.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 1.64, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }, { at: 3.56, pos: 1.64 + d, dur: 2.96, profile: PROFILES.A, fadeIn: 8, fadeOut: 15 }] },
    expectFail: ['playback.dropouts', 'playback.dropout_ms'], mayFail: ['playback.jumps', 'playback.garbled', 'playback.block_errors', 'pops.steady'],
    reported: { 'playback.step_repeat_ms': [Math.max(0, -d * 1000), true], 'playback.step_skip_ms': [Math.max(0, d * 1000), true] }
  })),
  // a PEQ switch rebuilt across a 300 ms silence: held, 20 ms early (repeat), 66 ms late (skip)
  ...[['held', 0], ['repeat_20ms', -0.020], ['skip_66ms', 0.066]].map(([name, d]) => ({
    id: 'report.peq_across_silence_' + name, seconds: 9,
    over: { seconds: 9, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'peq', args: { profile: 'B' } }, { t: 8.0, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.05 - 1.56, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }, { at: 4.35, pos: 4.05 - 1.56 + d, dur: 8.05 - 4.35, profile: PROFILES.B, fadeIn: 8, fadeOut: 15 }] },
    expectFail: name === 'skip_66ms' ? ['peq.step_skip_ms'] : [], mayFail: ['playback.block_errors', 'pops.peq', 'pops.steady'],
    reported: { 'peq.step_repeat_ms': [Math.max(0, -d * 1000), true], 'peq.step_skip_ms': [Math.max(0, d * 1000), true] }
  })),
  // resume after pause: from exactly the last heard position, 120 ms earlier (repeat), 250 ms later (skip)
  ...[['exact', 0], ['repeat_120ms', -0.120], ['skip_250ms', 0.250]].map(([name, d]) => ({
    id: 'report.resume_' + name, seconds: 9,
    over: { seconds: 9, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'pause' }, { t: 5.0, type: 'play' }, { t: 8.0, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.06 - 1.56, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }, { at: 5.06, pos: 4.06 - 1.56 + d, dur: 8.06 - 5.06, profile: PROFILES.A, fadeIn: 8, fadeOut: 15 }] },
    expectFail: name === 'repeat_120ms' ? ['resume.step_repeat_ms'] : name === 'skip_250ms' ? ['resume.step_skip_ms'] : [], mayFail: ['resume.pos_error_ms', 'resume.replay_ms', 'resume.latency_ms', 'pause.stop_ms', 'start.latency_ms', 'pops.boundary.resume', 'playback.block_errors'],
    reported: { 'resume.step_repeat_ms': [Math.max(0, -d * 1000), true], 'resume.step_skip_ms': [Math.max(0, d * 1000), true] }
  })),
  // Lock screen (2026-11-16): after a command the sound never comes back -> the event is not
  // settled, the resume is judged not recovered (missing measurement fails), and the lock summary says
  // so. Covered for a resume after pause, a seek, and a resume on the uncalibrated device path.
  {
    id: 'lock.resume_never_returns', seconds: 9,
    over: { seconds: 9, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'pause' }, { t: 5.0, type: 'play' }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.06 - 1.56, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }] },
    expectFail: ['resume.latency_ms', 'resume.pos_error_ms'], mayFail: ['pause.stop_ms', 'pops.boundary.resume', 'resume.replay_ms'],
    post: (a) => { const e = a.events.find((x) => x.kind === 'resume'); const sm = lockSummaryOf(a, e); return [...(e && e.settled === false ? [] : ['resume event should be not settled, got ' + JSON.stringify(e && { settled: e.settled, latencyMs: e.latencyMs })]), ...(sm.soundBack === false ? [] : ['lock summary should say the sound did not come back'])]; }
  },
  {
    id: 'lock.seek_never_returns', seconds: 9,
    over: { seconds: 9, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'seek', args: { to: 40 } }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.1 - 1.56, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }] },
    expectFail: ['seek.latency_ms', 'seek.pos_error_ms'], mayFail: ['seek.continuation_ms', 'seek.replay_ms', 'pops.boundary.seek', 'pause.stop_ms'],
    post: (a) => { const e = a.events.find((x) => x.kind === 'seek_playing'); const sm = lockSummaryOf(a, e); return [...(e && e.settled === false ? [] : ['seek event should be not settled']), ...(sm.soundBack === false ? [] : ['lock summary should say the sound did not come back'])]; }
  },
  {
    id: 'lock.resume_never_returns_uncalibrated', seconds: 9, uncalibratedLoop: true,
    over: { seconds: 9, commands: [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'pause' }, { t: 5.0, type: 'play' }, { t: 8.5, type: 'pause' }],
      pieces: [{ at: 1.56, pos: 0, dur: 4.06 - 1.56, profile: PROFILES.A, fadeIn: 10, fadeOut: 8 }] },
    expectFail: ['resume.pos_error_ms'], mayFail: ['pause.stop_ms', 'pops.boundary.resume', 'resume.replay_ms', 'resume.latency_ms'],
    post: (a) => { const e = a.events.find((x) => x.kind === 'resume'); return e && e.settled === false ? [] : ['resume event should be not settled']; }
  },
  { id: 'fault.single_pop', synth: { defects: [{ type: 'impulse', at: 5.2512, amp: 0.01 }] }, expectFail: ['pops.steady'], measure: [['pops.steady', 1, 0]] },
  { id: 'fault.small_pop_-52dBFS', synth: { defects: [{ type: 'impulse', at: 5.2512, amp: 0.0025 }] }, expectFail: ['pops.steady'] },
  { id: 'fault.pop_in_aac', synth: { codec: 'afconvert', defects: [{ type: 'impulse', at: 7.3011, amp: 0.01 }] }, expectFail: ['pops.steady'] },
  // a click right at a seek (12.0 s, inside its boundary window): classified as a seek-boundary click, not steady
  { id: 'fault.pop_at_seek_boundary', synth: { defects: [{ type: 'impulse', at: 12.13, amp: 0.01 }] }, expectFail: ['pops.boundary.seek'], measure: [['pops.boundary.seek', 0.333, 0.001], ['pops.steady', 0, 0]] },
  { id: 'fault.stale_seek_300ms', over: { seek1: { staleMs: 300, latency: 320 } }, expectFail: ['seek.continuation_ms'], mayFail: ['seek.latency_ms'], measure: [[3, 'staleMs', 300, 15]] },
  { id: 'fault.stale_seek_300ms_aac', over: { seek1: { staleMs: 300, latency: 320 } }, synth: { codec: 'afconvert' }, expectFail: ['seek.continuation_ms'], mayFail: ['seek.latency_ms'], measure: [[3, 'staleMs', 300, 15]] },
  { id: 'fault.resume_replay_500ms', over: { play2: { replay: { ms: 500, back: 0.5 } } }, expectFail: ['resume.replay_ms', 'resume.pos_error_ms', 'resume.step_repeat_ms'], mayFail: ['pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek', 'playback.block_errors'], measure: [[5, 'staleMs', 500, 15]] },
  { id: 'fault.seek_replay_webkit_signature', over: { seek1: { staleMs: 140, replay: { gapMs: 30, ms: 170 }, latency: 370 } }, expectFail: ['seek.replay_ms', 'seek.continuation_ms'], mayFail: ['seek.latency_ms'], measure: [[3, 'replayMs', 170, 15], [3, 'staleMs', 310, 20]] },
  { id: 'fault.seek_jumps_back_1s_replays_600ms_safari_signature', over: { seek1: { staleMs: 210, replay: { gapMs: 0, back: 1.05, ms: 600 }, latency: 820 } }, expectFail: ['seek.replay_ms', 'seek.continuation_ms', 'seek.latency_ms'], mayFail: ['pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek', 'playback.block_errors', 'playback.dropouts', 'playback.dropout_ms'], measure: [[3, 'replayMs', 600, 15], [3, 'posErrorMs', 0, 5]] },
  { id: 'fault.resume_after_paused_seek_replays_old', over: { play3: { replay: { from: 'stop', ms: 170, gapMs: 10 } } }, expectFail: ['resume.replay_ms', 'resume.latency_ms'], measure: [[9, 'replayMs', 170, 15], [9, 'posErrorMs', 0, 5]] },
  { id: 'fault.peq_late_1200ms', over: { peq1: { latency: 1200 } }, expectFail: ['peq.latency_ms'], measure: [[2, 'latencyMs', 1200, 15]] },
  { id: 'fault.peq_silence_450ms', over: { peq1: { silenceMs: 450 } }, expectFail: ['peq.silence_ms', 'peq.step_skip_ms'], mayFail: ['playback.block_errors', 'playback.dropouts', 'playback.dropout_ms', 'playback.jumps', 'peq.latency_ms'], measure: [[2, 'silenceMs', 450, 10]] },
  // 60 ms PEQ silence: within the 400 ms silence gate, short of its 0 ms goal (reported as not met); the ~60 ms of
  // content the silence swallows is a skip over the 7b gate (30 ms, user 2026-11-17)
  { id: 'goal.peq_silence_60ms_goal_only', over: { peq1: { silenceMs: 60 } }, expectFail: ['peq.step_skip_ms'], mayFail: ['playback.block_errors', 'playback.dropouts', 'playback.dropout_ms'], expectGoalNotMet: ['peq.silence_ms'], measure: [[2, 'silenceMs', 60, 10]] },
  { id: 'fault.clipping', over: { play3: { gain: 6 } }, expectFail: ['clipping.samples'], mayFail: ['pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'] },
  { id: 'fault.start_late_450ms', over: { play1: { latency: 450 } }, expectFail: ['start.latency_ms'], measure: [[1, 'latencyMs', 450, 10]] },
  { id: 'fault.seek_slow_600ms', over: { seek1: { latency: 600 }, seek2: { latency: 600 } }, expectFail: ['seek.latency_ms'], measure: [[10, 'latencyMs', 600, 8]] },
  { id: 'fault.seek_wrong_target_500ms', over: { seek1: { landOffset: 0.5 }, seek2: { landOffset: 0.5 } }, expectFail: ['seek.pos_error_ms'], measure: [[10, 'posErrorMs', 500, 5]] },
  { id: 'fault.skip_150ms_no_gap', over: { glitch: 0.15 }, expectFail: ['playback.jumps'], mayFail: ['playback.block_errors', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'] },
  { id: 'fault.repeat_200ms_no_gap', over: { glitch: -0.2 }, expectFail: ['playback.jumps'], mayFail: ['playback.block_errors', 'pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'] },
  { id: 'fault.pause_late_400ms', over: { pause1: { stopAfter: 400 }, pause2: { stopAfter: 400 } }, expectFail: ['pause.stop_ms'], measure: [[4, 'stopMs', 400, 8]] },
  { id: 'fault.sound_while_paused_200ms', over: { seekPaused: { blipMs: 200 } }, expectFail: ['seek_paused.audible_ms'], mayFail: ['pops.steady', 'pops.boundary.start', 'pops.boundary.resume', 'pops.boundary.pause', 'pops.boundary.seek'] },
  { id: 'fault.claimed_position_80ms_off', over: { claimBias: 0.08 }, expectFail: ['sync.max_abs_offset_ms'], measure: [['sync.max_abs_offset_ms', 80, 3]] },
  {
    id: 'fault.drift_500ppm', seconds: 16,
    over: { seconds: 16, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play', b: { rate: 1.0005 } }, { t: 13.5, type: 'pause' }] },
    expectFail: ['drift.max_abs_ppm'], measure: [['drift.max_abs_ppm', 500, 30]]
  },
  {
    id: 'clean.long_play_no_drift', clean: true, seconds: 16,
    over: { seconds: 16, script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 13.5, type: 'pause' }] }
  }
];

// Measurement-integrity controls: the ruler itself must refuse to pass these.
export const CONTROLS = [
  { id: 'control.no_test_tone', expect: 'invalid', make: () => { const s = build(); const r = rng(9); for (const ch of s.rec.channels) for (let i = 48000; i < ch.length - 48000; i++) ch[i] = (r() * 2 - 1) * 0.05; return s; } },
  { id: 'control.no_markers', expect: 'invalid', make: () => build({}, { markers: false }) },
  { id: 'control.foreign_sound_in_one_channel', expect: 'invalid', make: () => { const s = build(); const r = rng(3); const ch = s.rec.channels[0]; for (let i = Math.round(7.3 * 48000); i < Math.round(7.6 * 48000); i++) ch[i] += (r() * 2 - 1) * 0.02; return s; } },
  // the recorder once reported a wrapped-around clock offset (~6.1e18 ns, Mac mini 2026-11-16)
  { id: 'control.recorder_clock_offset_garbage', expect: 'invalid', make: () => { const s = build(); s.meta = { ...s.meta, continuousOffsetNs: 6148914691236517163, startNs: s.meta.startNs || 9.6e15 }; return s; } },
  { id: 'control.alignment_30ms', expect: 'invalid', make: () => { const s = build(); s.log.commands.forEach((c) => { c.uncMs = 30; }); return s; } },
  { id: 'control.never_starts', expect: 'fail:start.latency_ms', make: () => build({ play1: { latency: 99000 } }) },
  { id: 'control.peq_switch_without_profiles', expect: 'fail:peq.latency_ms', make: () => { const s = build(); s.log.profiles = {}; return s; } },
  { id: 'control.alignment_field_missing', expect: 'invalid', postAnalyze: (a) => { delete a.alignment.errorMs; }, make: () => build() },
  { id: 'control.analysis_flag_invalid', expect: 'invalid', postAnalyze: (a) => { a.valid = false; }, make: () => build() },
  { id: 'control.required_and_not_applicable', expect: 'fail:start.latency_ms', requiredChecks: ['start.latency_ms'], notApplicable: ['start.latency_ms'], make: () => build() },
  { id: 'control.peq_event_missing_fields', expect: 'fail:peq.latency_ms', postAnalyze: (a) => { a.events.push({ i: 99, type: 'peq', kind: 'peq', t: 3 }); }, make: () => build() },
  // relative gates (latency vs native) must not pass without a native baseline from the same invocation
  { id: 'control.no_native_baseline', expect: 'fail:seek.latency_ms', noBaseline: true, make: () => build() },
  // a native run that is invalid for alignment must not supply the baseline (review round 3)
  { id: 'control.baseline_from_misaligned_native', expect: 'fail:start.latency_ms', customBaseline: () => { const n = build({ play1: { latency: 450 }, seek1: { latency: 600 }, seek2: { latency: 600 } }, { hostJitterMs: 30 }); return computeBaseline([analyze(n.rec, n.meta, n.log)], ['misaligned']); }, make: () => build({ play1: { latency: 450 }, seek1: { latency: 600 }, seek2: { latency: 600 } }) },
  { id: 'control.required_check_absent', expect: 'fail:peq.latency_ms', requiredChecks: ['peq.latency_ms'], make: () => build({ script: [{ t: 1.0, type: 'load' }, { t: 1.5, type: 'play' }, { t: 4.0, type: 'pause' }] }) }
];

function measureValue(a, sc, m) {
  if (typeof m[0] === 'number') { const e = a.events.find((x) => x.i === m[0]); return e ? e[m[1]] : undefined; }
  const c = sc.checks.find((x) => x.id === m[0] && x.value !== undefined && x.value !== null) || sc.checks.find((x) => x.id === m[0]);
  return c ? c.value : undefined;
}

// Stand-in for the native baseline: the clean base recording (what relative gates compare against).
let BASELINE = null;
function baseline() {
  if (!BASELINE) { const s = build(); BASELINE = computeBaseline([analyze(s.rec, s.meta, s.log)], ['synthetic clean base']); }
  return BASELINE;
}

export function runSelftest({ only, log = () => {} } = {}) {
  const results = [];
  for (const c of CASES) {
    if (only && !c.id.includes(only)) continue;
    const t0 = Date.now();
    const s = build(c.over || {}, { ...(c.synth || {}), ...(c.replay10At ? { replay10At: c.replay10At } : {}) });
    const a = analyze(s.rec, s.meta, c.uncalibratedLoop ? { ...s.log, loopUncalibrated: true } : s.log);
    if (c.hidden) a.pageVisibility = { hidden: true };   // page hidden during the run: PEQ checks n/a
    const sc = score(a, { baseline: baseline() });
    const problems = [];
    const failed = sc.summary.failed;
    if (!sc.valid) problems.push('run judged invalid: ' + sc.invalidReasons.join('; '));
    if (c.clean) {
      if (failed.length) problems.push('false positives: ' + failed.map((id) => id + '=' + JSON.stringify(sc.checks.find((x) => x.id === id).value)).join(', '));
      problems.push(...accuracy(a, s.truth, TOL));
      if (!c.over?.script && !c.over?.pieces) for (const id of ALL_CHECKS_BASE) if (!sc.checks.find((x) => x.id === id && (x.status === 'pass' || (c.uncalibrated && x.status === 'n/a' && /latency_ms|stop_ms|continuation_ms/.test(id))))) problems.push('expected check not exercised: ' + id);
    } else {
      for (const id of c.expectFail) if (!failed.includes(id)) problems.push('MISSED: ' + id + ' did not fail (value ' + JSON.stringify(sc.checks.find((x) => x.id === id)?.value) + ')');
      for (const id of c.expectGoalNotMet || []) if (!sc.summary.goalsNotMet.includes(id)) problems.push('goal ' + id + ' should be reported as not met');
      if (c.expectGoalNotMet && !c.expectFail.length && !sc.ok && !failed.filter((id) => !(c.mayFail || []).includes(id)).length) problems.push('a goal-only shortfall made ok false');
      const extra = failed.filter((id) => !c.expectFail.includes(id) && !(c.mayFail || []).includes(id));
      if (extra.length) problems.push('collateral false positives: ' + extra.map((id) => id + '=' + JSON.stringify(sc.checks.find((x) => x.id === id).value)).join(', '));
    }
    for (const m of c.measure || []) {
      const v = measureValue(a, sc, m), want = m[m.length - 2], tol = m[m.length - 1];
      if (v === undefined || v === null || Math.abs(Math.abs(v) - want) > tol) problems.push(`measured ${m.slice(0, m.length - 2).join('.')} = ${v}, injected ${want} ±${tol}`);
    }
    if (c.post) problems.push(...c.post(a));
    for (const [id, [want, across]] of Object.entries(c.reported || {})) {
      const ch = sc.checks.find((x) => x.id === id && (x.tier === 'report' || x.perEvent));
      if (!ch) { problems.push(`reported ${id}: absent`); continue; }
      if (ch.tier === 'report' && ch.status !== 'info') { problems.push(`reported ${id}: status ${ch.status}`); continue; }
      if (ch.value === null || ch.value === undefined || Math.abs(ch.value - want) > 1.5) problems.push(`reported ${id} = ${ch.value}, injected ${want} ±1.5`);
      // the step must have been measured (items present); a step across silence must be one, whatever its size
      if (!ch.items || !ch.items.length) problems.push(`reported ${id}: no per-event items (nothing measured)`);
      else if (across) { if (!ch.items.some((x) => x.acrossSilence === true)) problems.push(`reported ${id}: no step measured across silence`); }
      else if (ch.value > 0.5 || want > 0) { const it = ch.items.find((x) => x.ms === Math.max(...ch.items.map((y) => y.ms ?? -1))); if (it && it.acrossSilence !== undefined && it.acrossSilence !== across) problems.push(`reported ${id}: acrossSilence ${it.acrossSilence}, expected ${across}`); }
      if (ch.tier === 'report' && failed.includes(id)) problems.push(`reported ${id} entered the gate summary`);
      if (ch.perEvent) { const want2 = want <= ch.limit ? 'pass' : 'fail'; if (ch.status !== want2) problems.push(`gated ${id} = ${ch.value}: status ${ch.status}, want ${want2} (limit ${ch.limit})`); }
    }
    const r = { id: c.id, ok: problems.length === 0, problems, failedChecks: failed, ms: Date.now() - t0, alignmentErrorMs: a.alignment.errorMs, popFloorDbfs: a.pops.floorDbfs, ...(c.reported ? { reported: Object.fromEntries(Object.keys(c.reported).map((id) => { const ch = sc.checks.find((x) => x.id === id && (x.tier === 'report' || x.perEvent)); return [id, ch && { value: ch.value, sum: ch.sum, status: ch.status, items: ch.items }]; })) } : {}) };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + c.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  for (const c of CONTROLS) {
    if (only && !c.id.includes(only)) continue;
    const s = c.make();
    const a = analyze(s.rec, s.meta, s.log);
    if (c.postAnalyze) c.postAnalyze(a);
    const sc = score(a, { requiredChecks: c.requiredChecks || [], notApplicable: c.notApplicable || [], baseline: c.noBaseline ? null : c.customBaseline ? c.customBaseline() : baseline() });
    const problems = [];
    if (sc.ok) problems.push('measurement fault scored as ok');
    if (c.expect === 'invalid' && sc.valid) problems.push('expected the run to be judged invalid');
    if (c.expect.startsWith('fail:')) {
      const id = c.expect.slice(5), ch = sc.checks.find((x) => x.id === id);
      if (!ch || ch.status !== 'fail') problems.push(id + ' should fail, got ' + (ch ? ch.status : 'absent'));
    }
    const r = { id: c.id, ok: problems.length === 0, problems, invalidReasons: sc.invalidReasons, failedChecks: sc.summary.failed };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + c.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Trend verdicts (review round 3): lost measurements are worse, a noisy new run cannot hide a clear
  // slowdown, a count going from 0 to 1 is worse.
  if (!only || 'report'.includes(only) || only.includes('report')) {
    const prev = (vals) => ({ commit: 'abcdef0', lines: vals.map((v) => ({ checks: { 'x.latency_ms@gate': { v } } })) });
    const row = (vals, id = 'x.latency_ms') => { const nums = vals.filter((v) => typeof v === 'number'); const srt = [...nums].sort((a, b) => a - b); const med = nums.length ? srt[srt.length >> 1] : null; return { id, tier: 'gate', values: vals, runs: vals.length, median: med, medianRaw: med, range: nums.length ? srt[srt.length - 1] - srt[0] : 0 }; };
    const v = (r, p) => attachDeltas([r], p)[0].delta.verdict;
    const problems = [];
    if (v(row([50, null, null]), prev([100, 100, 100])) !== 'worse') problems.push('lost measurements not reported as worse');
    if (v(row([1000, 1000, 10000]), prev([100, 100, 100])) !== 'worse') problems.push('clear slowdown with a noisy new run not reported as worse');
    const cnt = (vals) => ({ commit: 'abcdef0', lines: vals.map((x) => ({ checks: { 'playback.dropouts@gate': { v: x } } })) });
    if (v(row([1, 1, 1], 'playback.dropouts'), cnt([0, 0, 0])) !== 'worse') problems.push('0 -> 1 dropouts not reported as worse');
    if (v(row([100, 102, 101]), prev([100, 101, 99])) !== 'same') problems.push('unchanged values not reported as same');
    if (v(row([60, 61, 59]), prev([100, 101, 99])) !== 'better') problems.push('clear improvement not reported as better');
    // partial event loss inside a run (finite aggregate) must not read as better
    const rowM = { ...row([50, 50, 50]), missingPerRun: [1, 1, 1], medianRaw: 50 };
    if (attachDeltas([rowM], prev([100, 100, 100]))[0].delta.verdict !== 'worse') problems.push('runs with unmeasured events not reported as worse');
    // per-event rates compared unrounded: 1/6 vs 1/25 differ by 0.127 < 0.15 floor -> same, both ways
    const rr = (x) => ({ id: 'pops.boundary.seek', tier: 'gate', values: [x, x, x], runs: 3, medianRaw: x, median: +x.toFixed(1), range: 0 });
    const pr = (x) => ({ commit: 'abcdef0', lines: [x, x, x].map((v) => ({ checks: { 'pops.boundary.seek@gate': { v } } })) });
    if (attachDeltas([rr(1 / 6)], pr(1 / 25))[0].delta.verdict !== 'same' || attachDeltas([rr(1 / 25)], pr(1 / 6))[0].delta.verdict !== 'same') problems.push('rounded per-event rates changed the verdict');
    const r = { id: 'control.report_trend_verdicts', ok: problems.length === 0, problems };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + r.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Page hidden (display asleep / screen saver / locked screen, Mac mini 2026-11-16): PEQ checks become
  // n/a instead of failing, relative gates n/a (this run or its native baseline hidden), absolute gates
  // and validity still apply.
  if (!only || 'control.hidden_page'.includes(only) || only.includes('hidden')) {
    const problems = [];
    const s = build(); s.log.profiles = {};                     // PEQ never identifiable: fails when visible
    const a = analyze(s.rec, s.meta, s.log);
    const vis = score(a, { requiredChecks: ['peq.latency_ms'], baseline: baseline() });
    if (vis.checks.find((x) => x.id === 'peq.latency_ms' && x.tier === 'gate').status !== 'fail') problems.push('visible run: unidentified PEQ should fail');
    a.pageVisibility = { hidden: true, start: 'hidden', end: 'hidden' };
    const hid = score(a, { requiredChecks: ['peq.latency_ms'], baseline: baseline() });
    for (const c of hid.checks.filter((x) => /^peq\./.test(x.id))) if (c.status !== 'n/a') problems.push('hidden run: ' + c.id + ' ' + c.tier + ' is ' + c.status + ', want n/a');
    for (const c of hid.checks.filter((x) => x.kind === 'relative')) if (c.status !== 'n/a') problems.push('hidden run: relative ' + c.id + ' is ' + c.status + ', want n/a');
    if (!hid.checks.some((x) => x.kind === 'absolute' && x.status === 'pass')) problems.push('hidden run: absolute gates no longer scored');
    if (!hid.pageHidden) problems.push('score does not report pageHidden');
    const b = build(); const ab = analyze(b.rec, b.meta, b.log);
    const hb = { ...baseline(), hiddenRuns: 1 };
    const vb = score(ab, { baseline: hb });
    for (const c of vb.checks.filter((x) => x.kind === 'relative')) if (c.status !== 'n/a') problems.push('hidden native baseline: relative ' + c.id + ' is ' + c.status + ', want n/a');
    const r = { id: 'control.hidden_page', ok: problems.length === 0, problems };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + r.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // SIGINT cleanup order (MacBook, 2026-11-17 17:50): the PCM backend's reaper used to exit the process at once,
  // cutting the runner's cleanup short (WebDriver session not ended, output left on the loopback). In a child
  // process: the reaper, then a finished run's handler (registered and removed), then the current run's
  // handler whose cleanup takes 300 ms; SIGINT to the process alone must reap the child AND complete the cleanup.
  if (!only || only.includes('sigint') || only.includes('cleanup')) {
    const problems = [];
    const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), 'backend.mjs');
    const script = `
      const { installReaper } = await import(${JSON.stringify('file://' + lib)});
      const out = []; const say = (x) => { out.push(x); process.stdout.write(x + '\\n'); };
      installReaper(() => say('reaped'));
      const old = () => say('stale handler'); process.once('SIGINT', old); process.removeListener('SIGINT', old);
      process.once('SIGINT', () => { setTimeout(() => { say('cleaned'); process.exit(130); }, 300); });
      setTimeout(() => process.kill(process.pid, 'SIGINT'), 50);
      setTimeout(() => { say('timeout'); process.exit(1); }, 3000);`;
    const cp = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 });
    const lines = (cp.stdout || '').trim().split('\n').filter(Boolean);
    if (cp.status !== 130) problems.push('exit code ' + cp.status + ' (want 130 from the runner\'s cleanup)');
    if (!lines.includes('reaped')) problems.push('backend child not reaped on SIGINT');
    if (!lines.includes('cleaned')) problems.push('runner cleanup cut short: ' + JSON.stringify(lines) + ' ' + (cp.stderr || '').slice(0, 200));
    if (lines.includes('stale handler')) problems.push('a removed handler ran');
    const r = { id: 'control.sigint_cleanup_order', ok: problems.length === 0, problems };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + r.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // 7a/7b step gates (user 2026-11-17: repeat <= 60 ms, skip <= 30 ms, per event): both sides of each limit,
  // the Mac/Mini known-issue window for skips (60-90 ms: counted, not failed; not on the iPhone), a skip
  // beyond it, and a large repeat after a pause labelled as an underestimated drain.
  if (!only || only.includes('step') || only.includes('7a')) {
    const problems = [];
    const base = () => ({ valid: true, invalidReasons: [], alignment: { errorMs: 1 }, dropouts: [], jumps: [], garbled: [], blockErrors: [], clipping: { samples: 0 }, syncOffsets: { n: 0 }, drift: { maxAbsPpm: null }, pops: {}, steps: [] });
    const resume = (rep, skip, stopMs = 40) => ({ ...base(), events: [{ i: 0, type: 'play', kind: 'start' }, { i: 1, type: 'pause', kind: 'pause', stopMs }, { i: 2, type: 'play', kind: 'resume', stepRepeatMs: rep, stepSkipMs: skip }] });
    const peqA = (rep, skip) => ({ ...base(), events: [{ i: 0, type: 'play', kind: 'start' }, { i: 1, type: 'peq', kind: 'peq', stepRepeatMs: rep, stepSkipMs: skip, latencyMs: 300, silenceMs: 0, positionJumps: rep || skip ? 1 : 0, effective: true }] });
    const st = (a, id, platform = null) => { const c = score(a, { platform }).checks.find((x) => x.id === id && x.tier === 'gate'); return c ? c : { status: 'absent' }; };
    const want = (label, c, status, extra) => { if (c.status !== status) problems.push(`${label}: ${c.status}, want ${status}`); if (extra && !extra(c)) problems.push(`${label}: ` + JSON.stringify({ knownIssue: c.knownIssue, failing: c.failing })); };
    want('resume repeat 60', st(resume(60, 0), 'resume.step_repeat_ms'), 'pass');
    want('resume repeat 60.5', st(resume(60.5, 0), 'resume.step_repeat_ms'), 'fail');
    want('resume skip 30', st(resume(0, 30), 'resume.step_skip_ms'), 'pass');
    want('resume skip 30.5', st(resume(0, 30.5), 'resume.step_skip_ms'), 'fail');
    want('peq repeat 60', st(peqA(60, 0), 'peq.step_repeat_ms'), 'pass');
    want('peq repeat 61', st(peqA(61, 0), 'peq.step_repeat_ms'), 'fail');
    want('peq skip 30', st(peqA(0, 30), 'peq.step_skip_ms'), 'pass');
    want('peq skip 31', st(peqA(0, 31), 'peq.step_skip_ms'), 'fail');
    want('mac skip 70 (known)', st(resume(0, 70), 'resume.step_skip_ms', 'mac'), 'pass', (c) => c.knownIssue && c.knownIssue.count === 1);
    want('mac peq skip 79 (known)', st(peqA(0, 79), 'peq.step_skip_ms', 'mac'), 'pass', (c) => c.knownIssue && c.knownIssue.count === 1);
    want('mac skip 45 (not the known form)', st(resume(0, 45), 'resume.step_skip_ms', 'mac'), 'fail');
    want('mac skip 95 (beyond the known form)', st(resume(0, 95), 'resume.step_skip_ms', 'mac'), 'fail');
    want('iphone skip 70', st(resume(0, 70), 'resume.step_skip_ms', 'iphone'), 'fail');
    want('mac repeat 109 after a 150 ms tail', st(resume(109, 0, 151.6), 'resume.step_repeat_ms', 'mac'), 'fail', (c) => c.failing && /drain underestimated/.test(c.failing[0].cause));
    const pj = score(peqA(25, 0)).checks.find((x) => x.id === 'peq.position_jumps');
    if (!pj || pj.tier !== 'report') problems.push('peq.position_jumps should be a report item now: ' + JSON.stringify(pj && { tier: pj.tier, status: pj.status }));
    const r = { id: 'control.step_gates_7a7b', ok: problems.length === 0, problems };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + r.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Page-clock fit: 30 ppm drift and 0.5 ms quantization must be absorbed; a 4 ms step must surface.
  if (!only || 'clock'.includes(only) || only.includes('clock')) {
    const mk = (step) => { const r = rng(5), out = []; let t = 1e15; for (let i = 0; i < 200; i++) { t += 3e8 * (0.5 + r()); const rtt = 6e5 + r() * 6e6, exec = t + r() * rtt; const page = Math.floor((exec + 30e-6 * (exec - 1e15) + 1.7e18 + (step && i > 120 ? 4e6 : 0)) / 1e6); out.push({ sendNs: BigInt(Math.round(t)), recvNs: BigInt(Math.round(t + rtt)), pageMs: page }); } return out; };
    const f1 = fitPageClock(mk(false), 1), f2 = fitPageClock(mk(true), 1);
    const problems = [];
    if (!f1.consistent || f1.uncMs > 2.5 || Math.abs(f1.driftPpm - 30) > 3) problems.push('drift fit: ' + JSON.stringify({ ...f1, theta: undefined }));
    if (f2.consistent || f2.uncMs < 3) problems.push('4 ms clock step not reflected in uncertainty: ' + JSON.stringify({ ...f2, theta: undefined }));
    // busy machine (Mac mini, 2026-11-16): a fast first burst (~1 ms round trips, 1 s long), everything
    // later 4-6 ms. The fit must still span the run, not extrapolate the burst's slope.
    const mkBurst = () => { const r = rng(9), out = []; let t = 1e15; for (let i = 0; i < 200; i++) { t += i < 15 ? 6e7 : 3e8 * (0.5 + r()); const rtt = i < 15 ? 9e5 + r() * 5e5 : 4e6 + r() * 2.5e6, exec = t + r() * rtt; const page = Math.floor((exec + 30e-6 * (exec - 1e15) + 1.7e18) / 1e6); out.push({ sendNs: BigInt(Math.round(t)), recvNs: BigInt(Math.round(t + rtt)), pageMs: page }); } return out; };
    const f3 = fitPageClock(mkBurst(), 1);
    if (!f3.consistent || f3.uncMs > 4 || Math.abs(f3.driftPpm - 30) > 10) problems.push('fast first burst: ' + JSON.stringify({ ...f3, theta: undefined }));
    const r = { id: 'control.page_clock_fit', ok: problems.length === 0, problems, drift: { uncMs: f1.uncMs, driftPpm: f1.driftPpm }, step: { uncMs: f2.uncMs, violations: f2.bracketViolations }, burst: { uncMs: f3.uncMs, driftPpm: f3.driftPpm } };
    results.push(r);
    log((r.ok ? 'ok   ' : 'FAIL ') + r.id + (r.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Lock screen, page side only (no recording): a resume whose ticks show currentTime advancing is
  // "page shows playing"; one stuck paused is "page shows paused"; a play() rejection is reported.
  if (!only || only.includes('lock')) {
    const problems = [];
    const mk = (advance, paused, err) => {
      const ticks = []; for (let i = 0; i <= 10; i++) ticks.push({ t: 100000 + i * 1000, vis: 'hidden', ct: 20 + (advance ? i : 0), paused });
      const L = { hiddenAt: 70000, cmds: [{ label: 'resume', type: 'play', args: [], t: 99000, lateMs: 3, vis: 'hidden', seq: 1 }], plays: [{ t: 99001, vis: 'hidden', ...(err ? { err } : { resolved: 99050 }) }], media: [{ t: 99010, ev: 'play', rs: 4 }], vis: [], ticks, pushes: 0, pushErrors: 0 };
      return lockSummary({ a: null, L, pageData: {}, cmdIndex: () => -1, schedule: [], throttling: {}, probes: [], output: null }).commands[0];
    };
    const ok1 = mk(true, false), ok2 = mk(false, true, 'NotAllowedError: The request is not allowed by the user agent');
    if (ok1.page.verdict !== 'page shows playing') problems.push('advancing ticks: ' + ok1.page.verdict);
    if (ok2.page.verdict !== 'page shows paused') problems.push('paused ticks: ' + ok2.page.verdict);
    if (!ok2.plays[0].rejected || !/NotAllowedError/.test(ok2.plays[0].rejected)) problems.push('play() rejection not reported');
    if ('soundBack' in ok1) problems.push('a page-only summary must not claim anything about sound');
    const res = { id: 'control.lock_page_side_verdicts', ok: !problems.length, problems };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Review-3 PEQ verdicts (lib/review3.mjs): the PEQ gates on each switch (silence, per-event repeat / skip,
  // the Mac known-issue skip range), the deferred label and apply-based latency, and the apply time taken
  // from the engine trace (lib/peqdefer.mjs).
  if (!only || only.includes('review3')) {
    const problems = [];
    const judge = (ev, deferred = false) => {
      const sent = [{ seq: 1, type: 'setPeq', args: ['B'], check: { kind: 'peq', profile: 'B', ...(deferred ? { deferred: true } : {}) } }];
      return judgeReview3({ sk: { trajectories: [], events: [{ kind: 'peq', ci: 0, ...ev }], commandRecS: [10] }, cmdOfSeq: new Map([[1, 0]]), sent, kind: 'peqseek', platform: 'mac' });
    };
    const base = { latencyMs: 400, effective: true, silenceMs: 0, stepRepeatMs: 0, stepSkipMs: 0, steps: [] };
    const cases = [
      ['clean switch', base, true],
      ['silence 450 ms', { ...base, silenceMs: 450 }, false],
      ['repeat 19.6 ms', { ...base, silenceMs: 253, stepRepeatMs: 19.6 }, true],
      ['repeat 70 ms', { ...base, stepRepeatMs: 70 }, false],
      ['skip 45 ms', { ...base, stepSkipMs: 45 }, false],
      ['skip 64.5 ms (Mac known form)', { ...base, stepSkipMs: 64.5 }, true],
      ['skip 120 ms', { ...base, stepSkipMs: 120 }, false],
    ];
    for (const [name, ev, want] of cases) { const v = judge(ev); if (v.ok !== want) problems.push(`${name}: ok ${v.ok}, want ${want} (${v.problems.join('; ')})`); }
    // identified only frame by frame (peqFrames: profile B steady 300 ms after the command), the switch itself
    // not measured by the analyzer: the latency comes from the frames, and the check must still fail
    { const frames = Array.from({ length: 60 }, (_, k) => ({ t: 10 + k * 0.01, id: k < 30 ? 'A' : 'B' }));
      const sent = [{ seq: 1, type: 'setPeq', args: ['B'], check: { kind: 'peq', profile: 'B' } }];
      const v = judgeReview3({ sk: { trajectories: [], events: [{ kind: 'peq', ci: 0, latencyMs: null, effective: false, reason: 'new profile never identified before the next command' }], commandRecS: [10] }, cmdOfSeq: new Map([[1, 0]]), sent, kind: 'peqseek', platform: 'mac', peqFrames: frames });
      const c0 = v.checks[0];
      if (c0.heardAfterMs !== 300 || c0.latencyMs !== 300) problems.push('frame-by-frame identification: heardAfterMs ' + c0.heardAfterMs + ', latencyMs ' + c0.latencyMs + ' (want 300)');
      if (v.ok) problems.push('identified frame by frame but not measured: judged ok'); }
    const k = judge({ ...base, stepSkipMs: 64.5 }).checks[0];
    if (!k.knownIssues || !k.knownIssues.length) problems.push('a 64.5 ms skip is not reported as the known issue');
    const d = judge({ ...base, latencyMs: 398, applyT: 31.79, appliedAfterMs: 2708, commandToEffectMs: 3106, deferred: true }, true).checks[0];
    if (!d.deferred || d.latencyFrom !== 'apply' || d.latencyMs !== 398 || d.commandToEffectMs !== 3106) problems.push('deferred switch: label / apply-based latency wrong ' + JSON.stringify(d));
    // apply time from the trace, one pending change at a time (lib/peqdefer.mjs; engine: one deferredProfile)
    const P = (seq, t, deferred = true) => ({ c: { seq, type: 'setPeq', args: ['B'], peqDeferred: deferred }, l: { seq, t } });
    const ap = (cmds, trace) => deferredPeqApplies(cmds.map((x) => x.c), cmds.map((x) => x.l), trace);
    const vis = (t, pending) => ({ type: 'visibility', state: 'visible', ...(pending ? { pendingPeq: true } : {}), tPage: t });
    const apply = (t) => ({ type: 'peq.deferred.apply', tPage: t });
    const tests = [
      ['one deferred change', [P(1, 1000)], [vis(3700, true), apply(3701)], { 1: 3701 }],
      ['two deferred changes, one apply: only the last one', [P(1, 1000), P(2, 2000)], [vis(3700, true), apply(3701)], { 1: null, 2: 3701 }],
      ['a later setPeq that is not deferred clears the pending one', [P(1, 1000), P(2, 2000, false)], [vis(3700, false)], { 1: null, 2: undefined }],
      ['a load that tears down: visible with nothing pending', [P(1, 1000), { c: { seq: 2, type: 'load', args: [] }, l: { seq: 2, t: 2000 } }], [vis(3700, false)], { 1: null }],
      ['a load that reuses the element (release keeps it): still applied', [P(1, 1000), { c: { seq: 2, type: 'load', args: [] }, l: { seq: 2, t: 2000 } }], [{ type: 'release', tPage: 2001 }, vis(3700, true), apply(3701)], { 1: 3701 }],
      ['visible with nothing pending (teardown): no apply, even if one comes later', [P(1, 1000)], [vis(3700, false), apply(5000)], { 1: null }],
      ['an engine without peq.deferred.apply: the visibility with pendingPeq', [P(1, 1000)], [vis(3700, true)], { 1: 3700 }],
      ['a change that was not deferred', [P(1, 1000, false)], [vis(3700, true), apply(3701)], { 1: undefined }]
    ];
    for (const [name, cmds, trace, want] of tests) {
      const got = ap(cmds, trace);
      for (const [seq, w] of Object.entries(want)) {
        const g = got.get(+seq), gv = g === undefined ? undefined : g.pageMs;
        if (gv !== w) problems.push(`${name}: seq ${seq} apply ${JSON.stringify(g)}, want ${w}`);
      }
    }
    const res = { id: 'control.review3_peq_verdicts', ok: !problems.length, problems };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  const runSoak = ({ seconds, windowS, overlapS, defects = [], stopS = 0.02 }) => {
    const commands = [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }, { t: seconds - 2, type: 'pause' }];
    const pieces = [{ at: 1.56, pos: 0, dur: seconds - 2 + stopS - 1.56, profile: PROFILES.A, fadeIn: 8, fadeOut: 8 }];
    const sy = synth({ seconds, pieces, commands, profiles: PROFILES, initialPeq: 'A', hostJitterMs: 0, defects });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rph-soak-'));
    try {
      writeWav(path.join(dir, 'recording.wav'), sy.rec.sampleRate, sy.rec.channels, 'float32');
      const sk = analyzeSoak(path.join(dir, 'recording.wav'), sy.meta, sy.log, { windowS, overlapS });
      return { sk, verdict: soakVerdict(sk) };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  // Long-run windows at the recording's end (lib/soak.mjs analyzeSoak), on short windows: the recorder's tail markers
  // (after the last command, while silent) are found and blanked in later windows, not scored as clicks or as sound
  // after the pause; no extra window repeats the tail; a marker cut by a window's end does not make it invalid.
  if (!only || only.includes('soak')) {
    const problems = [];
    const desc = (r) => JSON.stringify({ windows: r.sk.windows.map((w) => [w.fromS, w.toS, w.valid]), pops: r.sk.pops.map((p) => p.t), pauses: r.sk.events.filter((e) => e.kind === 'pause').map((e) => e.stopMs), verdict: r.verdict.status });
    // 15.4 s, 12 s windows, 8 s overlap: the window at 4 s reaches the end (before: a third one at 8 s, 6 clicks, 2 pauses)
    const t1 = dw(() => runSoak({ seconds: 15.4, windowS: 12, overlapS: 8 }));
    if (t1.err) problems.push('tail markers: ' + t1.err);
    else {
      const pauses = t1.v.sk.events.filter((e) => e.kind === 'pause');
      if (t1.v.sk.windows.length !== 2 || t1.v.sk.windows.some((w) => !w.valid) || t1.v.sk.pops.length || pauses.length !== 1 || !(pauses[0].stopMs < 300) || t1.v.verdict.status !== 'pass')
        problems.push('tail markers: want 2 valid windows, 0 clicks, one pause stopping < 300 ms, pass: ' + desc(t1.v));
    }
    // the same with a click between the first two tail markers (outside their blanking): counted once
    const t2 = dw(() => runSoak({ seconds: 15.4, windowS: 12, overlapS: 8, defects: [{ type: 'impulse', at: 15.4 - 0.9 + 0.1, amp: 0.2 }] }));
    if (t2.err || t2.v.sk.pops.length !== 1 || t2.v.verdict.status !== 'fail') problems.push('click between tail markers: want 1 click, fail: ' + (t2.err || desc(t2.v)));
    // 18.89 s, 12 s windows, 6 s overlap: the first tail marker (17.99 s) is cut by the second window's end (18 s)
    const t3 = dw(() => runSoak({ seconds: 18.89, windowS: 12, overlapS: 6 }));
    if (t3.err || t3.v.sk.windows.length !== 3 || t3.v.sk.windows.some((w) => !w.valid) || t3.v.sk.pops.length || t3.v.verdict.status !== 'pass')
      problems.push('marker cut by a window end: want 3 valid windows, 0 clicks, pass: ' + (t3.err || desc(t3.v)));
    const res = { id: 'control.soak_tail_markers', ok: !problems.length, problems };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  if (!only || 'control.soak_overlap_events'.includes(only)) {
    const problems = [], measurements = {};
    const cases = [
      // Pause at 11.94 s. Both windows see the command, but only the second sees the whole 120 ms stop.
      { name: 'overlap', seconds: 13.94, windowS: 12, overlapS: 6, stopS: 0.12, windows: 2 },
      // Pause at 7.9 s, beyond the nominal core end at 7 s. The second window is under the 5 s minimum.
      { name: 'short tail', seconds: 9.9, windowS: 8, overlapS: 2, stopS: 0.02, windows: 1 }
    ];
    for (const c of cases) {
      const r = dw(() => runSoak(c));
      if (r.err) { problems.push(`${c.name}: ${r.err}`); continue; }
      const { windows, events } = r.v.sk;
      const measured = events.map(({ ci, kind, latencyMs, stopMs }) => ({ ci, kind, latencyMs, stopMs }));
      measurements[c.name] = measured;
      if (windows.length !== c.windows || r.v.verdict.status !== 'pass' || events.length !== 2 ||
          events[0].ci !== 1 || events[0].kind !== 'start' || !Number.isFinite(events[0].latencyMs) || Math.abs(events[0].latencyMs - 60) > 15 ||
          events[1].ci !== 2 || events[1].kind !== 'pause' || !Number.isFinite(events[1].stopMs) || Math.abs(events[1].stopMs - c.stopS * 1000) > 15)
        problems.push(`${c.name}: want ${c.windows} valid window(s), one start near 60 ms and one pause near ${c.stopS * 1000} ms; got ${JSON.stringify({ windows, measured, verdict: r.v.verdict.status })}`);
    }
    const res = { id: 'control.soak_overlap_events', ok: !problems.length, problems, measurements };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Review-3 verdicts end to end through verify --rescore-soak (lib/soakrescore.mjs): a synthetic run directory
  // (recording, recorder stamps, commands with page times and clock samples, engine trace) re-scored offline.
  if (!only || only.includes('review3') || only.includes('soakrescore')) {
    const problems = [];
    const P0 = 1.7e12;   // page clock (ms) at recording time 0
    const soakDir = ({ commands, pieces, deferred = {}, scenario = { review3: 'peqseek' }, defects = [], mutate = null, seconds = 10 }) => {
      const sy = synth({ seconds, pieces, commands, profiles: PROFILES, initialPeq: 'A', hostJitterMs: 0, defects });
      const h0 = sy.log.commands[0].hostNs - commands[0].t * 1e9, host = (t) => h0 + t * 1e9, page = (t) => P0 + t * 1000;
      const sent = commands.map((c, i) => ({ seq: i + 1, type: c.type === 'peq' ? 'setPeq' : c.type, args: c.type === 'peq' ? [c.args.profile] : c.type === 'seek' ? [c.args.to] : [], sendNs: String(Math.round(host(c.t) - 2e5)), recvNs: String(Math.round(host(c.t) + 2e5)),
        ...(c.type === 'seek' ? { globalTo: c.args.to, check: { kind: 'landing' } } : {}), ...(c.type === 'peq' ? { check: { kind: 'peq', profile: c.args.profile, ...(deferred[i] ? { deferred: true } : {}) }, peqDeferred: !!deferred[i] } : {}) }));
      const pageLog = commands.map((c, i) => ({ seq: i + 1, t: page(c.t) }));
      const clockSamples = Array.from({ length: 41 }, (_, k) => ({ sendNs: String(Math.round(host(k * 0.25) - 2e5)), recvNs: String(Math.round(host(k * 0.25) + 2e5)), pageMs: page(k * 0.25) }));
      const trace = [];
      commands.forEach((c, i) => { if (deferred[i]) trace.push({ type: 'peq.deferred', tPage: page(c.t) }); });
      for (const at of [...new Set(Object.values(deferred).filter((x) => typeof x === 'number'))]) trace.push({ type: 'visibility', state: 'visible', pendingPeq: true, tPage: page(at) }, { type: 'peq.deferred.apply', tPage: page(at) });
      // what an older run stored: PEQ args without the apply time (the rescore takes it from the trace)
      const runLog = { ...sy.log, commands: sy.log.commands.map((c) => (c.type === 'peq' ? { ...c, args: { profile: c.args.profile } } : c)) };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rph-soakrescore-'));
      const cj = { sent, pageLog, clockSamples, runLog, scenario };
      if (mutate) mutate(cj, { host, page });
      fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify(cj));
      fs.writeFileSync(path.join(dir, 'recorder.json'), JSON.stringify(sy.meta));
      fs.writeFileSync(path.join(dir, 'trace.json'), JSON.stringify(trace));
      writeWav(path.join(dir, 'recording.wav'), sy.rec.sampleRate, sy.rec.channels, 'float32');
      try { return rescoreSoak(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };
    const A = PROFILES.A, B = PROFILES.B, pc = (at, pos, end, profile = A, fade = 8) => ({ at, pos, dur: end - at, profile, fadeIn: fade, fadeOut: fade });
    const base = [{ t: 1, type: 'load' }, { t: 1.5, type: 'play' }];
    // the MacBook peqseek shape: deferred PEQ applied after a later seek landed, 250 ms silence, 20 ms repeat
    const shape = { commands: [...base, { t: 2.5, type: 'peq', args: { profile: 'B' } }, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 8.5, type: 'pause' }],
      pieces: [pc(1.56, 0, 3.51), pc(3.62, 12.2086, 4.10), pc(4.35, 12.2086 + 0.48 - 0.02, 8.52, B)], deferred: { 2: 4.0 } };
    const r1 = dw(() => soakDir(shape));
    if (r1.err) problems.push('peqseek shape: ' + r1.err);
    else {
      if (!r1.v.review3.ok) problems.push('peqseek shape: review3 not ok: ' + r1.v.review3.problems.join('; '));
      if (r1.v.soak.dropouts.length) problems.push('peqseek shape: steady dropouts ' + JSON.stringify(r1.v.soak.dropouts));
      const e = r1.v.soak.events.find((x) => x.kind === 'peq');
      if (!e || e.applyT == null || Math.abs(e.applyT - 4.0) > 0.005) problems.push('peqseek shape: apply time from the trace / clock fit: ' + (e && e.applyT));
    }
    // 1 (soak side): the same run without a PEQ verdict (no review3 scenario): nothing scores the switch, so its silence stays a steady dropout
    const r1b = dw(() => soakDir({ ...shape, scenario: {} }));
    if (r1b.err || !r1b.v.soak.dropouts.some((d) => d.ms > 200)) problems.push('no PEQ verdict: the switch silence left the steady dropouts ' + (r1b.err || JSON.stringify(r1b.v.soak.dropouts)));
    // 3: PEQ 25 ms after a seek skips 45 ms on the old audio before the seek lands
    const r3 = dw(() => soakDir({ commands: [...base, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 3.525, type: 'peq', args: { profile: 'B' } }, { t: 8.5, type: 'pause' }], pieces: [pc(1.56, 0, 3.62, A, 0), pc(3.62, 3.62 - 1.56 + 0.045, 3.77, B, 0), pc(3.77, 12.2086, 8.55, B, 2)] }));
    if (r3.err || r3.v.review3.ok || !r3.v.review3.problems.some((x) => /step_skip_ms/.test(x))) problems.push('PEQ skip before the seek landed: ' + (r3.err || 'review3 ' + JSON.stringify(r3.v.review3.problems)));
    // 4: the seek lands exactly, plays 280 ms, then jumps 500 ms ahead and stays there (no PEQ, no command)
    const r4 = dw(() => soakDir({ commands: [...base, { t: 3.5, type: 'seek', args: { to: 12.2086 } }, { t: 8.55, type: 'pause' }], pieces: [pc(1.56, 0, 3.51), pc(3.62, 12.2086, 3.9), pc(3.9, 12.2086 + 0.28 + 0.5, 8.55)] }));
    if (r4.err || r4.v.review3.ok || !r4.v.review3.problems.some((x) => /without a command/.test(x))) problems.push('wrong final landing: ' + (r4.err || 'review3 ' + JSON.stringify(r4.v.review3.problems)));
    // 5: two deferred changes (B then A) and one apply: only A is applied; B gets no apply time
    const r5 = dw(() => soakDir({ commands: [...base, { t: 2.5, type: 'peq', args: { profile: 'B' } }, { t: 2.8, type: 'peq', args: { profile: 'off' } }, { t: 8.5, type: 'pause' }], pieces: [pc(1.56, 0, 4.0), pc(4.3, 4.0 - 1.56, 8.52, null)], deferred: { 2: 4.0, 3: 4.0 } }));
    if (r5.err) problems.push('two deferred changes: ' + r5.err);
    else { const [aB, aOff] = r5.v.peqArgs; if (aB.applyHostNs != null || !aB.applyCancelled || aOff.applyHostNs == null) problems.push('two deferred changes, one apply: ' + JSON.stringify(r5.v.peqArgs)); }
    // exit code (verdict): the clean shape passes; the run without a PEQ verdict fails on its steady dropout
    if (!r1.err && !r1.v.verdict.ok) problems.push('peqseek shape: verdict not ok: ' + r1.v.verdict.problems.join('; '));
    if (!r1b.err && r1b.v.verdict.ok) problems.push('no PEQ verdict, steady dropout: verdict ok (exit 0)');
    // --- review of 4881feb ---
    const G = 12.2086, seekC = { t: 3.5, type: 'seek', args: { to: G } }, pauseC = { t: 8.55, type: 'pause' };
    // 1. clicks inside the deferred switch window (4.27 s) and in steady playback (5.7 s): no soak verdict scores
    //    PEQ clicks, so both are steady clicks and the verdict (exit code) fails
    const k1 = dw(() => soakDir({ ...shape, defects: [{ type: 'impulse', at: 4.27, amp: 0.2 }, { type: 'impulse', at: 5.7, amp: 0.2 }] }));
    if (k1.err || k1.v.soak.pops.length !== 2 || k1.v.verdict.ok || !k1.v.review3.ok) problems.push('clicks in and out of the PEQ window: ' + (k1.err || JSON.stringify({ pops: k1.v.soak.pops.map((x) => x.t), verdict: k1.v.verdict.ok, review3: k1.v.review3.ok })));
    // 2. a 45 ms skip 25 ms before the PEQ command / 14 ms after its switch window: no PEQ step scored it, so the
    //    landing check must not let the PEQ explain it; a legitimate second seek 1.7 s after the landing passes
    const land = (r) => r.v.review3.checks.filter((c) => c.kind === 'landing');
    const k2a = dw(() => soakDir({ commands: [...base, seekC, { t: 4.3, type: 'peq', args: { profile: 'B' } }, pauseC], pieces: [pc(1.56, 0, 3.51), pc(3.62, G, 4.275, A, 0), pc(4.275, G + 4.275 - 3.62 + 0.045, 4.3, A, 0), pc(4.3, G + 4.3 - 3.62 + 0.045, 8.60, B, 0)] }));
    if (k2a.err || !land(k2a)[0].unexplainedSteps) problems.push('skip 25 ms before the PEQ command explained by the PEQ: ' + (k2a.err || JSON.stringify(land(k2a)[0])));
    const k2b = dw(() => soakDir({ commands: [...base, seekC, { t: 4.0, type: 'peq', args: { profile: 'B' } }, pauseC], pieces: [pc(1.56, 0, 3.51), pc(3.62, G, 4.0, A, 0), pc(4.0, G + 0.38, 4.324, B, 0), pc(4.324, G + 0.704 + 0.045, 8.60, B, 0)] }));
    if (k2b.err || !land(k2b)[0].unexplainedSteps) problems.push('skip after the PEQ window explained by the PEQ: ' + (k2b.err || JSON.stringify(land(k2b)[0])));
    const k2c = dw(() => soakDir({ commands: [...base, seekC, { t: 5.3, type: 'seek', args: { to: 25.487 } }, pauseC], pieces: [pc(1.56, 0, 3.51), pc(3.62, G, 5.32), pc(5.43, 25.487, 8.60)] }));
    if (k2c.err || !k2c.v.review3.ok || land(k2c).length !== 2) problems.push('a legitimate second seek: ' + (k2c.err || JSON.stringify(k2c.v.review3.problems)));
    // 3. old audio back after a 550 ms gap before the landing: the PEQ silence gate and the seek replay gate
    const k3 = dw(() => soakDir({ commands: [...base, seekC, { t: 3.525, type: 'peq', args: { profile: 'B' } }, pauseC], pieces: [pc(1.56, 0, 3.65, A, 4), pc(4.20, 2.09, 4.34, A, 4), pc(4.34, 2.23, 4.52, B, 0), pc(4.52, G, 8.60, B, 2)] }));
    if (k3.err || k3.v.review3.ok || !k3.v.review3.problems.some((x) => /silence_ms/.test(x)) || !k3.v.review3.problems.some((x) => /replay/.test(x))) problems.push('old audio back before the landing: ' + (k3.err || JSON.stringify(k3.v.review3.problems)));
    // 5. the pending A (already the current profile) replaced by B before the apply: A is no switch (no latency,
    //    nothing attributed, not judged), B is measured from the apply
    const k5 = dw(() => soakDir({ commands: [...base, { t: 2.5, type: 'peq', args: { profile: 'A' } }, { t: 2.9, type: 'peq', args: { profile: 'B' } }, pauseC], pieces: [pc(1.56, 0, 4.0, A, 0), pc(4.0, 2.44, 8.6, B, 0)], deferred: { 2: 4.0, 3: 4.0 } }));
    if (k5.err) problems.push('cancelled change: ' + k5.err);
    else {
      const [eA, eB] = k5.v.soak.events.filter((e) => e.kind === 'peq');
      if (!eA.cancelled || eA.latencyMs != null || eA.effective) problems.push('cancelled change judged as a switch: ' + JSON.stringify(eA));
      if (!eB || eB.applyT == null || !eB.effective) problems.push('the applied change after a cancelled one: ' + JSON.stringify(eB));
      if (!k5.v.review3.ok) problems.push('cancelled (superseded) change failed review3: ' + k5.v.review3.problems.join('; '));
    }
    // clock fit: a missing sendNs must be refused, not give refitWorstMs null and exit 0
    const kc = dw(() => soakDir({ ...shape, mutate: (cj) => { delete cj.sent[3].sendNs; } }));
    if (!kc.err || !/finite/.test(kc.err)) problems.push('missing sendNs not refused: ' + (kc.err || JSON.stringify(kc.v.clockFit)));
    // --- third review (d01434b) ---
    // 3. after the landing a +45 ms forward step, then 40 ms later the PEQ's scored -45 ms step back: the scored
    //    step must not explain the forward one (direction and size checked on adjacent trajectories)
    { const skU = { commandRecS: [1, 1.16], events: [{ kind: 'seek_playing', ci: 0, t: 1, posErrorMs: 0, replayMs: 0 }, { kind: 'peq', ci: 1, t: 1.16, effective: true, switchWin: [1.16, 1.46], latencyMs: 10, silenceMs: 0, stepRepeatMs: 45, stepSkipMs: 0, steps: [{ t: 1.17, deltaMs: -45, vsAdvancedMs: -45 }] }],
        trajectories: [{ recStart: 1.01, recEnd: 1.13, posStart: G }, { recStart: 1.13, recEnd: 1.18, posStart: G + 0.165 }, { recStart: 1.18, recEnd: 7, posStart: G + 0.17 }] };
      const v = judgeReview3({ sk: skU, cmdOfSeq: new Map([[1, 0], [2, 1]]), sent: [{ seq: 1, type: 'seek', globalTo: G, check: { kind: 'landing' } }, { seq: 2, type: 'setPeq', check: { kind: 'peq', profile: 'B' } }], kind: 'peqseek' });
      const l = v.checks.find((c) => c.kind === 'landing');
      if (l.ok || !(l.unexplainedSteps || []).some((x) => x.ms === 45)) problems.push('a +45 ms step explained by a later -45 ms PEQ step: ' + JSON.stringify(l)); }
    { const landing = 3.62, d = 0.028, len = 0.0375, skip = landing + d, back = skip + len, sw = skip + 0.004, G2 = 12.32 - 0.045 - d;
      const k3s = dw(() => soakDir({ commands: [...base, { t: 3.5, type: 'seek', args: { to: G2 } }, { t: sw, type: 'peq', args: { profile: 'B' } }, { t: 5.9, type: 'pause' }], seconds: 7,
        pieces: [pc(1.56, 0, 3.51, A, 4), pc(landing, G2, skip, A, 0), pc(skip, G2 + d + 0.045, sw, A, 0), pc(sw, G2 + d + 0.049, back, B, 0), pc(back, G2 + back - landing + 0.008, 5.96, B, 4)] }));
      if (k3s.err || !land(k3s)[0].unexplainedSteps) problems.push('forward step paired with the PEQ step back (end to end): ' + (k3s.err || JSON.stringify(land(k3s)[0]))); }
    // 5. the overall verdict must tell a complete measurement from a partial or missing one
    const k5a = dw(() => soakDir({ commands: base, pieces: [pc(1.56, 0, 3.9)], seconds: 4, scenario: {} }));
    if (k5a.err || k5a.v.verdict.status !== 'invalid') problems.push('a 4 s recording (no window): ' + (k5a.err || JSON.stringify(k5a.v.verdict)));
    const k5b = dw(() => soakDir({ commands: [...base, { t: 7, type: 'play' }, pauseC], pieces: [pc(1.56, 0, 6.5), pc(7.07, 0, 8.6)], scenario: { steps: [{ do: 'play', replay: true }] },
      mutate: (cj, { host }) => { cj.runLog.soak = { endCheck: { endPos: 5.15, lastTrackStart: 0, replayHostNs: host(7.0) } }; } }));
    if (k5b.err || k5b.v.verdict.status !== 'fail' || !k5b.v.verdict.problems.some((x) => /cut short by/.test(x))) problems.push('end cut short 230 ms (offline): ' + (k5b.err || JSON.stringify(k5b.v.verdict)));
    const k5c = dw(() => soakDir({ commands: [...base, pauseC], pieces: [pc(1.56, 0, 8.6)], scenario: {},
      mutate: (cj, { host, page }) => { cj.sent.push({ seq: 99, type: 'seek', args: [12], sendNs: String(host(5)), recvNs: String(host(5) + 4e5) }); cj.pageLog.push({ seq: 99, t: page(5), err: 'seek rejected' }); } }));
    if (k5c.err || k5c.v.verdict.status !== 'fail' || !k5c.v.verdict.problems.some((x) => /seek rejected/.test(x))) problems.push('a command rejected by the page: ' + (k5c.err || JSON.stringify(k5c.v.verdict)));
    const k5d = dw(() => soakDir({ commands: [...base, { t: 3.2, type: 'pause' }, { t: 3.6, type: 'seek', args: { to: G } }, { t: 4.2, type: 'play' }, pauseC], pieces: [pc(1.56, 0, 3.25), pc(4.26, 25, 8.6)], scenario: { pauseSeek: { targets: [G] } } }));
    if (k5d.err || k5d.v.verdict.status !== 'incomplete' || k5d.v.verdict.ok) problems.push('pauseseek offline must be incomplete, not a pass: ' + (k5d.err || JSON.stringify(k5d.v.verdict)));
    { const vU = soakVerdict({ windows: [{ valid: true }], trajectories: [{}], dropouts: [], jumps: [], garbled: [], blockErrors: [], pops: [], summary: { switches: [] } }, {}, { expected: ['ending'] });
      if (vU.ok || vU.status !== 'incomplete') problems.push('an expected verdict that is missing: ' + JSON.stringify(vU)); }
    // 6. a click in the silence of a seek, 50 ms before the landing, inside the PEQ window: neither edge of the
    //    seek, so not exempt as the seek's; no soak verdict scores PEQ clicks, so it is a steady click
    const k6 = dw(() => soakDir({ commands: [...base, seekC, { t: 3.525, type: 'peq', args: { profile: 'B' } }, pauseC], pieces: [pc(1.56, 0, 3.51), pc(3.62, G, 8.6, B)], defects: [{ type: 'impulse', at: 3.57, amp: 0.2 }] }));
    if (k6.err || !k6.v.soak.pops.some((x) => Math.abs(x.t - 3.57) < 0.01) || k6.v.verdict.ok) problems.push('click in the seek silence inside the PEQ window: ' + (k6.err || JSON.stringify({ pops: k6.v.soak.pops, atCommands: k6.v.soak.popsAtCommands, verdict: k6.v.verdict })));
    const res = { id: 'control.soakrescore_review3_end_to_end', ok: !problems.length, problems };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  // Output check (device runs): a clean synthetic recording at -20 dB passes; broadband noise, a level
  // 20 dB too high, and clipping fail.
  if (!only || only.includes('output')) {
    const problems = [];
    const clean = build({}, { spec: withLevel(-20) });
    const chans = clean.rec.channels || clean.rec;
    const m0 = measureOutput(chans, clean.rec.sampleRate || 48000), j0 = judgeOutput(m0, -20);
    if (!j0.ok) problems.push('clean -20 dB recording judged bad: ' + j0.problems.join('; '));
    const r = rng(7), noisy = chans.map((x) => Float32Array.from(x, (v) => v + (r() * 2 - 1) * 0.05));
    if (judgeOutput(measureOutput(noisy, 48000), -20).ok) problems.push('broadband noise passed');
    if (judgeOutput(measureOutput(chans.map((x) => Float32Array.from(x, (v) => v * 10)), 48000), -20).ok) problems.push('+20 dB level passed');
    if (judgeOutput(measureOutput(chans.map((x) => Float32Array.from(x, (v) => Math.max(-1, Math.min(1, v * 60)))), 48000), -20).ok) problems.push('clipping passed');
    const res = { id: 'control.output_check', ok: !problems.length, problems, measured: m0 };
    results.push(res); log((res.ok ? 'ok   ' : 'FAIL ') + res.id + (res.ok ? '' : '\n       ' + problems.join('\n       ')));
  }
  return { passed: results.filter((r) => r.ok).length, total: results.length, results };
}
