// Offline re-analysis of a stored review-3 soak run (verify --rescore-soak DIR): recording.wav,
// recorder.json, commands.json and trace.json of the run directory, the current analyzer and thresholds.
// Writes nothing into the run directory; the result goes to stdout (or --out FILE).
// Page times map to host time with the run's own clock fit, rebuilt from the stored clock samples
// (commands.json clockSamples, the same fitPageClock as the run); the rebuilt fit must reproduce every
// stored command time (within 0.05 ms), otherwise the run is refused. A PEQ apply time the run already
// stored (runLog args.applyHostNs) is kept as it is.
import fs from 'node:fs';
import path from 'node:path';
import { analyzeSoak, soakVerdict, expectedSoakVerdicts, soakCommandErrors, endingRecordingProblems } from './soak.mjs';
import { analyze } from './analyze.mjs';
import { readWav } from './wav.mjs';
import { judgeReview3 } from './review3.mjs';
import { peqCommandArgs, deferredPeqApplies } from './peqdefer.mjs';
import { fitPageClock } from './mac.mjs';

export function rescoreSoak(dir, { log = () => {} } = {}) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const cj = read('commands.json'), meta = read('recorder.json');
  const trace = fs.existsSync(path.join(dir, 'trace.json')) ? read('trace.json') : [];
  const { sent, pageLog, startInfo = null } = cj, scen = cj.scenario || {};
  const runLog = JSON.parse(JSON.stringify(cj.runLog));
  // command <-> sent entry, as lib/mac.mjs built the list
  const cmdOfSeq = new Map(), pairs = [];
  for (const c of sent) {
    const pl = pageLog.find((x) => x.seq === c.seq);
    if (!(pl && pl.err && c.synthetic && startInfo && c.seq === startInfo.playSeq) && (!pl || pl.err)) continue;
    if (c.type === 'previous') continue;
    cmdOfSeq.set(c.seq, pairs.length); pairs.push({ c, pl });
  }
  if (pairs.length !== runLog.commands.length) throw new Error(`command list mismatch: ${pairs.length} sent vs ${runLog.commands.length} stored`);
  if (!Array.isArray(cj.clockSamples) || cj.clockSamples.length < 2) throw new Error('no stored clock samples: cannot map page times');
  const fit = fitPageClock(cj.clockSamples);
  // every value must be a finite number (a missing sendNs gives NaN, which no comparison would catch)
  let worst = 0;
  pairs.forEach(({ c, pl }, i) => {
    const d = Math.abs(pl.t * 1e6 - fit.theta(c.sendNs) - runLog.commands[i].hostNs);
    if (!Number.isFinite(d)) throw new Error(`clock fit: command ${i} (seq ${c.seq}) has no finite page / host time (sendNs ${c.sendNs})`);
    worst = Math.max(worst, d);
  });
  if (!Number.isFinite(fit.theta(cj.clockSamples[0].sendNs))) throw new Error('clock fit: the stored clock samples do not give a finite fit');
  if (worst > 5e4) throw new Error(`the rebuilt clock fit does not reproduce the stored command times (worst ${(worst / 1e6).toFixed(3)} ms)`);
  const applies = deferredPeqApplies(sent, pageLog, trace);
  const applied = [];
  pairs.forEach(({ c }, i) => {
    const want = c.type === 'setPeq' ? 'peq' : c.type === 'loadPlay' ? 'load' : c.type;
    if (runLog.commands[i].type !== want) throw new Error(`command ${i}: stored ${runLog.commands[i].type}, sent ${c.type}`);
    if (want !== 'peq') return;
    const stored = runLog.commands[i].args || {};
    if (stored.applyHostNs != null) { applied.push({ seq: c.seq, source: 'stored' }); return; }
    runLog.commands[i].args = { ...stored, ...peqCommandArgs(c, applies, (ms) => ms * 1e6 - fit.theta(c.sendNs)) };
    applied.push({ seq: c.seq, source: runLog.commands[i].args.applyHostNs != null ? 'trace (rebuilt fit)' : runLog.commands[i].args.applyCancelled ? 'cancelled' : 'none' });
  });
  const wav = path.join(dir, 'recording.wav');
  const peqJudged = new Set(scen.review3 ? sent.filter((x) => x.check && x.check.kind === 'peq' && cmdOfSeq.has(x.seq)).map((x) => cmdOfSeq.get(x.seq)) : []);
  const sk = analyzeSoak(wav, meta, runLog, { log, peqJudged });
  let review3 = null;
  if (scen.review3) {
    let peqFrames = null;
    if (scen.review3 === 'peqseek') { const a2 = analyze(readWav(wav), meta, { ...runLog, __debugPeq: true }); peqFrames = (a2.peq && a2.peq.frames) || null; }
    review3 = judgeReview3({ sk, cmdOfSeq, sent, trace, pageLog, startInfo, kind: scen.review3, peqFrames });
  }
  // offline: review-3 verdicts are recomputed in full; the end-of-playlist check only on its recording side
  // (the page state at the end is not stored); pauseseek / startseek were judged from page data at run time
  const expected = expectedSoakVerdicts(scen, cj.runLog);
  const verdicts = { review3 };
  if (expected.includes('ending')) { const p = endingRecordingProblems(sk.summary.ending); verdicts.ending = p.length ? { ok: false, problems: p } : { ok: null, partial: 'recording side ok; the page side of the end is not stored, not re-checked offline' }; }
  for (const k of ['pauseSeek', 'startSeek']) if (expected.includes(k)) verdicts[k] = { ok: null, partial: 'judged from page data at run time; not re-judged offline' };
  const verdict = soakVerdict(sk, verdicts, { expected, commandErrors: soakCommandErrors(sent, pageLog, { startInfo, review3: scen.review3 || null }) });
  return { dir, verdict, clockFit: { refitWorstMs: +(worst / 1e6).toFixed(4) }, peqApply: applied, peqArgs: runLog.commands.filter((c) => c.type === 'peq').map((c) => c.args), soak: { dropouts: sk.dropouts, jumps: sk.jumps, garbled: sk.garbled, blockErrors: sk.blockErrors, pops: sk.pops, popsAtCommands: sk.popsAtCommands, unexplainedBreaks: sk.summary.unexplainedBreaks, switches: sk.summary.switches, windowsValid: sk.windows.map((w) => w.valid), events: sk.summary.events, trajectories: sk.trajectories.map((g) => [g.recStart, g.recEnd, +g.posStart.toFixed(3), +g.posEnd.toFixed(3)]) }, review3 };
}
