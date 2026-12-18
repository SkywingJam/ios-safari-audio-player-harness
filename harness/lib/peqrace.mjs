// Verdict for the PEQ-change-racing-a-resume scenario (makePeqRaceScenario): per trial, when the "off"
// change became audible (pilots steadily "off" for 150 ms; single frames at fade edges are ignored because
// the flat test profile B looks like a fade), whether B was still heard more than 1 s after "off", whether
// the page had deferred the change or was hidden, and how long the resume took (recording and trace).
// Reproduced = page visible, change not deferred, and B still steady more than 1 s after "off".

/**
 * a: analysis with peq.frames (analyze(..., { __debugPeq: true })); sent: the runner's sent commands (with
 * trial, peqDeferred, vis); cmdIndexOfSeq: seq -> index in runLog.commands (= analysis event index);
 * pageLog: the page's command log (t = page ms when it ran); trace: playerControl.trace() entries (tPage).
 */
export function judgePeqRace({ a, sent, cmdIndexOfSeq, pageLog = [], trace = [] }) {
  const fr = (a.peq && a.peq.frames) || [];
  const evOf = (seq) => { const i = cmdIndexOfSeq.get(seq); return i === undefined ? null : a.events.find((e) => e.i === i) || null; };
  const pageMsOf = (seq) => { const p = pageLog.find((x) => x.seq === seq); return p ? p.t : null; };
  const steadyFrom = (t0, t1, id, needMs = 150) => {
    let start = null;
    for (const f of fr) {
      if (f.t < t0) continue; if (f.t > t1) break;
      if (f.id === id) { if (start === null) start = f.t; if ((f.t - start) * 1000 >= needMs) return start; }
      else if (f.id !== null) start = null;
    }
    return null;
  };
  const trials = new Map();
  for (const x of sent) {
    if (!x.trial) continue;
    const t = trials.get(x.trial.n) || { n: x.trial.n, offDelayS: x.trial.offDelayS };
    const ev = evOf(x.seq);
    t[x.trial.role] = { seq: x.seq, t: ev ? ev.t : null, pageMs: pageMsOf(x.seq), ...(x.peqDeferred !== undefined ? { peqDeferred: x.peqDeferred } : {}), ...(x.vis ? { vis: x.vis } : {}) };
    trials.set(x.trial.n, t);
  }
  const out = [];
  for (const tr of trials.values()) {
    const { off, A, play } = tr;
    const r = { n: tr.n, offDelayS: tr.offDelayS };
    if (!off || off.t === null || !A || A.t === null || !play) { r.note = 'command times missing'; out.push(r); continue; }
    const tOff = steadyFrom(off.t - 0.05, A.t, 'off');
    r.offAudibleAfterMs = tOff === null ? null : Math.round((tOff - off.t) * 1000);
    r.bStillAfter1s = steadyFrom(off.t + 1.0, A.t, 'B') !== null;
    const tA = steadyFrom(A.t - 0.05, A.t + 2.5, 'A');
    r.aAudibleAfterMs = tA === null ? null : Math.round((tA - A.t) * 1000);
    const pe = evOf(play.seq);
    r.resumeLatencyMs = pe && pe.latencyMs != null ? pe.latencyMs : null;
    r.offBeforeSound = r.resumeLatencyMs === null ? null : tr.offDelayS * 1000 < r.resumeLatencyMs;
    r.offDeferred = off.peqDeferred ?? null; r.offVis = off.vis ?? null;
    // trace: from the play to the element running, and what the engine did between "off" and "A"
    if (play.pageMs !== null) {
      const st = trace.find((e) => e.tPage != null && e.tPage > play.pageMs && (e.type === 'el.playing' || e.type === 'resume'));
      r.elementStartAfterPlayMs = st ? Math.round(st.tPage - play.pageMs) : null;
    }
    if (off.pageMs !== null && A.pageMs !== null) r.traceOffToA = trace.filter((e) => e.tPage != null && e.tPage >= off.pageMs && e.tPage < A.pageMs).map((e) => e.type + (e.status ? ':' + e.status : '') + '@' + Math.round(e.tPage - off.pageMs));
    r.reproduced = r.offVis === 'visible' && r.offDeferred !== true && (r.bStillAfter1s || r.offAudibleAfterMs === null);
    out.push(r);
  }
  const done = out.filter((r) => !r.note);
  return {
    trials: out,
    summary: {
      trials: done.length, reproduced: done.filter((r) => r.reproduced).length,
      offAudibleAfterMs: done.map((r) => r.offAudibleAfterMs), resumeLatencyMs: done.map((r) => r.resumeLatencyMs),
      longResumes: done.filter((r) => r.resumeLatencyMs !== null && r.resumeLatencyMs > 1500).length,
      deferred: done.filter((r) => r.offDeferred === true).length, hidden: done.filter((r) => r.offVis && r.offVis !== 'visible').length
    }
  };
}
