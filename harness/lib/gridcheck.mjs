// Per-run check of the M15 grid model from the recording and the engine trace (independent of the engine's own
// anchor.grid entries): the real stop after every pause / PEQ switch (recording: the pause's stoppedAt, the PEQ
// switch's last heard position) against the element position at the command (trace: pause.ct, peq.switch.at) and
// the grid origin (the last el.playing outside a silence region). Reports the fitted offset, the residuals and the
// interval of L every event agrees with; warns when the configured L lies outside it. Also counts the engine's
// anchor.grid decisions (grid / fallback) when the grid anchor was on.
const G = 4096 / 48000;

export function gridCheck({ a, trace = [], configuredL = 112.5, offsetMs = 24 } = {}) {
  const stops = []; let origin = null, inSilence = false;
  for (const e of trace) {
    const t = e.type;
    if (t === 'silence.start') inSilence = true;
    if (t === 'silence.stop' || t === 'restart') inSilence = false;
    if (t === 'el.playing' && !inSilence && typeof e.ct === 'number') origin = e.ct;
    if (t === 'pause' && typeof e.ct === 'number') stops.push({ kind: 'pause', P: e.ct, O: origin });
    if (t === 'peq.switch' && e.mode === 'transaction' && typeof e.at === 'number') stops.push({ kind: 'peq', P: e.at, O: origin });
  }
  const heard = [];
  for (const e of a.events || []) {
    if (e.kind === 'pause' && e.stoppedAt != null) heard.push({ kind: 'pause', S: e.stoppedAt });
    if (e.kind === 'peq') heard.push({ kind: 'peq', S: e.steps && e.steps.length ? e.steps[0].fromPos : null });
  }
  const ev = [];
  for (const kind of ['pause', 'peq']) {
    const st = stops.filter((x) => x.kind === kind), hd = heard.filter((x) => x.kind === kind);
    if (st.length !== hd.length) continue;   // pairing uncertain: leave this kind out rather than guess
    st.forEach((x, i) => { if (hd[i].S != null && x.O != null) ev.push({ kind, P: x.P, O: x.O, S: hd[i].S }); });
  }
  const anchors = trace.filter((e) => e.type === 'anchor.grid');
  const out = { events: ev.length, configuredL, anchorGrid: anchors.length ? { grid: anchors.filter((x) => x.mode === 'grid').length, fallback: anchors.filter((x) => x.mode === 'fallback').length } : null };
  if (ev.length < 3) return { ...out, note: 'too few paired stops' };
  const c = offsetMs / 1000;
  let lo = -Infinity, hi = Infinity; const res = [];
  for (const e of ev) {
    const x = e.S - e.O - c, k = Math.round(x / G), r = x - k * G, gk = e.O + c + k * G;
    res.push(r); lo = Math.max(lo, gk - G - e.P); hi = Math.min(hi, gk - e.P);
  }
  const rms = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length);
  out.residualRmsMs = +(rms * 1000).toFixed(2); out.residualMaxMs = +(Math.max(...res.map(Math.abs)) * 1000).toFixed(2);
  out.modelHolds = out.residualMaxMs <= 4;
  out.L = lo <= hi ? [+(lo * 1000).toFixed(1), +(hi * 1000).toFixed(1)] : null;
  if (!out.modelHolds) out.warning = 'grid model does not fit this run (residual max ' + out.residualMaxMs + ' ms)';
  else if (!out.L) out.warning = 'no single L fits every stop of this run';
  else if (configuredL <= out.L[0] || configuredL > out.L[1]) out.warning = `configured L ${configuredL} ms is outside this run's interval (${out.L[0]}, ${out.L[1]}] ms`;
  return out;
}
