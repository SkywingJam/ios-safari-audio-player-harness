// A tiny model player that turns commands + behaviour into program pieces with ground truth.
// Used only by the self-test: every number it is told to do (latency, stale audio, PEQ delay...)
// is the truth the analyzer must recover.
import { PROFILES } from './profiles.mjs';

export function simPlayer(script, { seconds, initialPeq = 'A' } = {}) {
  const pieces = [], commands = [], polls = [], truth = [];
  let cur = null;            // {at, pos, profile} currently sounding
  let playing = false, pos = 0, peq = initialPeq, pendingTarget = null;
  const posAt = (t) => cur ? cur.pos + (t - cur.at) * (cur.rate || 1) : pos;
  const close = (t, fadeOut = 0) => {
    if (!cur) return;
    pieces.push({ ...cur, dur: t - cur.at, fadeOut, profile: PROFILES[cur.peq] });
    pos = posAt(t);
    cur = null;
  };
  const open = (t, p, fadeIn = 10, extra = {}) => { cur = { at: t, pos: p, peq, fadeIn, ...extra }; };
  for (const s of script) {
    const b = s.b || {};
    commands.push({ t: s.t, type: s.type, args: s.args || {}, unc: s.unc });
    if (s.type === 'load') { pos = s.args?.startAt || 0; continue; }
    if (s.type === 'play') {
      const lat = (b.latency ?? 60) / 1000, start = s.t + lat;
      const target = pendingTarget ?? pos;
      pendingTarget = null;
      let t = start;
      if (b.replay) {   // old audio before the right position (WebKit-style resume replay)
        const from = b.replay.from === 'stop' ? pos : target - b.replay.back;
        open(t, from, 5); close(t + b.replay.ms / 1000, b.replay.from === 'stop' ? 5 : 0);
        t += b.replay.ms / 1000 + (b.replay.gapMs || 0) / 1000;
        pos = target;
      }
      open(t, target + (b.landOffset || 0), b.fadeIn ?? 10, { ...(b.rate ? { rate: b.rate } : {}), ...(b.gain ? { gain: b.gain } : {}) });
      truth.push({ i: commands.length - 1, type: 'play', latencyMs: lat * 1000, staleMs: b.replay ? b.replay.ms : 0, posErrorMs: (b.landOffset || 0) * 1000 });
      playing = true;
      continue;
    }
    if (s.type === 'pause') {
      const stop = s.t + (b.stopAfter ?? 20) / 1000;
      close(stop, b.fadeOut ?? 15);
      truth.push({ i: commands.length - 1, type: 'pause', stopMs: (b.stopAfter ?? 20) });
      playing = false;
      continue;
    }
    if (s.type === 'seek') {
      const T = s.args.to;
      if (!playing) {
        pendingTarget = T;
        if (b.blipMs) { open(s.t + 0.05, T, 5); close(s.t + 0.05 + b.blipMs / 1000, 5); }   // sound while paused
        truth.push({ i: commands.length - 1, type: 'seek_paused', audibleMs: b.blipMs || 0 });
        continue;
      }
      const react = (b.staleMs ?? 10) / 1000;
      close(s.t + react, b.staleMs ? 5 : 8);
      let replayMs = 0;
      if (b.replay) {   // WebKit 294248 signature: old audio comes back (after a gap, or jumping back `back` s)
        const p0 = pos - (b.replay.back || 0);
        open(s.t + react + b.replay.gapMs / 1000, p0, b.replay.gapMs ? 3 : 0); close(s.t + react + (b.replay.gapMs + b.replay.ms) / 1000, 3);
        replayMs = b.replay.ms;
      }
      const start = s.t + (b.latency ?? 120) / 1000;
      open(start, T + (b.landOffset || 0), b.fadeIn ?? 10);
      truth.push({ i: commands.length - 1, type: 'seek', latencyMs: (start - s.t) * 1000, staleMs: react * 1000 + replayMs, posErrorMs: (b.landOffset || 0) * 1000 });
      continue;
    }
    if (s.type === 'peq') {
      const to = s.args.profile, lat = (b.latency ?? 250) / 1000, xf = b.xfade ?? 40;
      if (!playing) { peq = to; continue; }
      const te = s.t + lat;
      if (b.silenceMs) {
        close(te, 3); const p = pos; peq = to;
        open(te + b.silenceMs / 1000, p + b.silenceMs / 1000, 3);
      } else {
        // overlap: old fades out over xf, new fades in over xf from te - xf/2
        const t0 = te - xf / 2000;
        const old = cur; close(t0 + xf / 1000, xf);
        peq = to; open(t0, old.pos + (t0 - old.at), xf);
      }
      truth.push({ i: commands.length - 1, type: 'peq', latencyMs: lat * 1000, silenceMs: b.silenceMs || 0 });
      continue;
    }
    if (s.type === 'jump') {     // not a command: an engine glitch (skip) during playback
      commands.pop();
      const p = posAt(s.t); close(s.t, 0); open(s.t, p + s.args.by, 0);
      continue;
    }
  }
  if (cur) close(seconds - 1.2, 15);
  // polls: claimed currentTime every 250 ms while sounding (truth = audible position), optional bias
  for (const p of pieces) for (let t = p.at + 0.3; t < p.at + p.dur - 0.05; t += 0.25) polls.push({ t, currentTime: p.pos + (t - p.at) * (p.rate || 1) });
  return { pieces, commands, polls, truth };
}

/** The base script used by most self-test cases: ~15 s, every command type. */
export function baseScript(over = {}) {
  const o = (k) => over[k] || {};
  return [
    { t: 1.0, type: 'load', args: { startAt: 0 } },
    { t: 1.5, type: 'play', b: o('play1') },
    { t: 3.0, type: 'peq', args: { profile: 'B' }, b: o('peq1') },
    { t: 4.5, type: 'seek', args: { to: 40.0137 }, b: o('seek1') },
    ...(over.glitch ? [{ t: 5.4, type: 'jump', args: { by: over.glitch } }] : []),
    { t: 6.0, type: 'pause', b: o('pause1') },
    { t: 6.8, type: 'play', b: o('play2') },
    { t: 8.0, type: 'peq', args: { profile: 'off' }, b: o('peq2') },
    { t: 9.5, type: 'pause', b: o('pause2') },
    { t: 10.0, type: 'seek', args: { to: 80.0213 }, b: o('seekPaused') },
    { t: 10.6, type: 'play', b: o('play3') },
    { t: 12.0, type: 'seek', args: { to: 20.5071 }, b: o('seek2') },
    { t: 13.5, type: 'pause', b: o('pause3') }
  ];
}
