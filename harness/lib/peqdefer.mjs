// When did the page apply a deferred PEQ change? The engine defers a PEQ change made while the page is
// hidden and playing (state().peqDeferred after the command) and applies it when the page is visible again,
// which can be after later commands. The analyzer must measure the switch from that moment, not cut it at
// the next command.
//
// The engine keeps ONE pending change (engine/src/engine.js): `deferredProfile` is set by a
// deferred setProfile, replaced by the next deferred one, cleared by a setProfile that is not deferred, by
// teardown() (which setPlaylist calls only when it cannot reuse the element; the default reuse path calls
// release(), which keeps it; also error and destroy paths), and by the apply; visibilityChanged logs
// `visibility` with pendingPeq, then `peq.deferred.apply`. Teardown is not in the trace and a load may or may
// not tear down, so a load decides nothing: whether the change is still pending is read from the next
// `visibility` record. Walking the setPeq commands and the trace in page-time order (commands first on
// equal times):
//   - a deferred setPeq becomes the pending one; whatever was pending before is superseded;
//   - a setPeq that was not deferred clears the pending one (superseded);
//   - a `visibility` record with state visible and no pendingPeq: the engine had nothing pending, so ours
//     was dropped (e.g. by a teardown);
//   - `peq.deferred.apply` applies the pending one, and only it;
//   - a `visibility` record with pendingPeq: true not followed by `peq.deferred.apply` within 50 ms (an engine
//     without that record) applies it at the visibility time.
// A command left without an apply gets none: the analyzer then measures it from the command and says so.
const APPLY_AFTER_VIS_MS = 50;

/** Map seq -> { pageMs, from } for every deferred setPeq the page applied, or { pageMs: null, cancelled } */
export function deferredPeqApplies(sent = [], pageLog = [], trace = []) {
  const items = [];
  for (const c of sent) {
    if (c.type !== 'setPeq') continue;
    const pl = pageLog.find((x) => x.seq === c.seq);
    if (!pl || typeof pl.t !== 'number' || pl.err) continue;
    items.push({ t: pl.t, order: 0, cmd: c });
  }
  for (const e of trace || []) if (typeof e.tPage === 'number' && (e.type === 'peq.deferred.apply' || e.type === 'visibility')) items.push({ t: e.tPage, order: 1, tr: e });
  items.sort((a, b) => a.t - b.t || a.order - b.order);
  const out = new Map();
  let pending = null;
  const drop = (why) => { if (pending !== null) out.set(pending, { pageMs: null, cancelled: why }); pending = null; };
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (it.cmd) {
      const c = it.cmd;
      drop(`superseded by setPeq seq ${c.seq}`); if (c.peqDeferred === true) pending = c.seq;
      continue;
    }
    const e = it.tr;
    if (e.type === 'peq.deferred.apply') { if (pending !== null) { out.set(pending, { pageMs: e.tPage, from: 'peq.deferred.apply' }); pending = null; } continue; }
    if (e.state !== 'visible' || pending === null) continue;
    if (e.pendingPeq !== true) { drop('dropped: the page became visible with nothing pending'); continue; }
    const ap = items.slice(k + 1).find((x) => x.tr && x.tr.type === 'peq.deferred.apply');
    if (ap && ap.t - e.tPage <= APPLY_AFTER_VIS_MS) continue;   // applied by that record
    out.set(pending, { pageMs: e.tPage, from: 'visibility' }); pending = null;
  }
  return out;
}

/** Analyzer args for a setPeq command: profile, plus deferred / applyHostNs for a deferred change.
 *  applies: deferredPeqApplies(...); toHostNs(pageMs) maps the page clock to host ns (the run's clock fit). */
export function peqCommandArgs(sentCmd, applies, toHostNs) {
  const args = { profile: sentCmd.args[0] };
  if (sentCmd.peqDeferred === true) {
    args.deferred = true;
    const ap = applies && applies.get(sentCmd.seq);
    if (ap && ap.pageMs != null) { args.applyHostNs = toHostNs(ap.pageMs); args.applyFrom = ap.from; }
    else if (ap && ap.cancelled) args.applyCancelled = ap.cancelled;
  }
  return args;
}
