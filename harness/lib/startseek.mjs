// Verdict for "start from a saved position, then far seeks while playing" (makeStartSeekScenario; iPhone
// report 16f83a42, engine M13). From the recording:
//   - the first sound starts at the saved position (|error| <= startTolMs, default 50 ms)
//   - every seek while playing lands (|error| <= seekTolMs: thresholds.json seek.pos_error_ms goal, 30 ms)
//   - after landing, nothing goes back to where playback was before the seek (the M13 pull-back)
// From the engine trace (playerControl.trace()):
//   - no error entries (sb.error, attach.error, ...); page errors are listed too
//   - per seek: the element is not resumed before it reports seeked (resume in the same millisecond as
//     seek.extend was the M13 signature), and any gap repair / restart in between is listed

const ERR = /error/;

/**
 * sk: analyzeSoak() result (trajectories, events with ci, commandRecS); runLog: the runner's run log
 * (commands, same order as sk.commandRecS); cmdOfSeq: seq -> index in runLog.commands; sent: runner's sent
 * commands (startSeek index, globalTo, local); pageLog: page command log (t = page ms); trace: engine
 * trace entries (tPage); start: { globalPos, playSeq }; pageErrors; pcm: proxy stats or null.
 */
export function judgeStartSeek({ sk, runLog, cmdOfSeq, sent, pageLog = [], trace = [], start, pageErrors = [], pcm = null, startTolMs = 50, seekTolMs = 30 }) {
  const traj = (sk.trajectories || []).slice().sort((a, b) => a.recStart - b.recStart);
  const recOf = (seq) => { const i = cmdOfSeq.get(seq); return i === undefined ? null : sk.commandRecS[i]; };
  const evOf = (seq) => { const i = cmdOfSeq.get(seq); return i === undefined ? null : (sk.events || []).find((e) => e.ci === i) || null; };
  const pageMsOf = (seq) => { const p = pageLog.find((x) => x.seq === seq); return p ? p.t : null; };
  const posAt = (t) => { const g = traj.find((x) => t >= x.recStart - 0.02 && t <= x.recEnd + 0.02); return g ? g.posStart + (t - g.recStart) : null; };
  const problems = [];

  // start
  const tPlay = recOf(start.playSeq), evStart = evOf(start.playSeq);
  const first = tPlay === null ? null : traj.find((g) => g.recEnd > tPlay + 0.02);
  const startRes = {
    expectedPos: start.globalPos,
    heardFrom: first ? +first.posStart.toFixed(3) : null,
    errorMs: first ? +((first.posStart - start.globalPos) * 1000).toFixed(1) : null,
    latencyMs: first && tPlay !== null ? +((first.recStart - tPlay) * 1000).toFixed(1) : null,
    analyzer: evStart ? { kind: evStart.kind, posErrorMs: evStart.posErrorMs, latencyMs: evStart.latencyMs } : null,
    ...(start.playRejected ? { playRejected: start.playRejected } : {}),
    ...(start.pageClock ? { pageClock: start.pageClock } : {})
  };
  // the page's own clock: not moving while the sound plays (a lost start seek leaves the target pending)
  if (start.pageClock && !start.pageClock.moving) problems.push(`page clock did not move after the start (stayed at ${start.pageClock.at})`);
  if (startRes.errorMs === null) problems.push('no sound after the start');
  else if (Math.abs(startRes.errorMs) > startTolMs) problems.push(`start heard at ${startRes.heardFrom} s, saved position ${start.globalPos} s (${startRes.errorMs} ms)`);

  // seeks
  const seeks = sent.filter((x) => x.startSeek !== undefined).sort((a, b) => a.startSeek - b.startSeek);
  const cmdTimes = runLog.commands.map((c, i) => sk.commandRecS[i]).sort((a, b) => a - b);
  const seekRes = [];
  for (const x of seeks) {
    const tc = recOf(x.seq); const G = x.globalTo;
    const r = { n: x.startSeek, to: x.local ? x.local.to : null, globalTo: G };
    if (tc === null) { r.note = 'command did not run'; problems.push(`seek ${r.to}: command did not run`); seekRes.push(r); continue; }
    const tNext = cmdTimes.find((t) => t > tc + 0.001) ?? Infinity;
    const before = posAt(tc - 0.02);
    r.posBefore = before === null ? null : +before.toFixed(3);
    // landing: the first trajectory starting after the command near the target
    const after = traj.filter((g) => g.recEnd > tc && g.recStart < tNext);
    const land = after.find((g) => g.recStart >= tc - 0.05 && Math.abs(g.posStart - G) < 2);
    const ev = evOf(x.seq);
    r.analyzer = ev ? { kind: ev.kind, posErrorMs: ev.posErrorMs, latencyMs: ev.latencyMs } : null;
    r.landed = !!land;
    r.errorMs = land ? +((land.posStart - G) * 1000).toFixed(1) : null;
    r.latencyMs = land ? +((land.recStart - tc) * 1000).toFixed(1) : null;
    const err = ev && ev.posErrorMs != null ? ev.posErrorMs : r.errorMs;
    if (!land) {
      const g = after.find((q) => q.recStart >= tc - 0.05) || after[0];
      const oldNow = g && before !== null ? before + (g.recStart - tc) : null;
      r.heardInstead = g ? { from: +g.posStart.toFixed(3), recS: +g.recStart.toFixed(3), oldPlace: oldNow !== null && Math.abs(g.posStart - oldNow) < 2 } : null;
      problems.push(`seek ${r.to}: never landed` + (r.heardInstead ? (r.heardInstead.oldPlace ? `, playback went on from the old position (${r.heardInstead.from} s)` : `, heard ${r.heardInstead.from} s instead`) : ', no sound'));
    } else if (Math.abs(err) > seekTolMs) problems.push(`seek ${r.to}: landed ${err} ms off`);
    // pull-back: after the landing (and before the next command) audio from the old place again
    if (land) {
      const back = after.filter((g) => g.recStart > land.recStart + 0.01).find((g) => {
        const expect = G + (g.recStart - land.recStart);
        return Math.abs(g.posStart - expect) > 0.25;
      });
      if (back) {
        const oldNow = before === null ? null : before + (back.recStart - tc);
        r.wentBack = { atRecS: +back.recStart.toFixed(3), to: +back.posStart.toFixed(3), afterLandingMs: +((back.recStart - land.recStart) * 1000).toFixed(0), toOldPlace: oldNow !== null && Math.abs(back.posStart - oldNow) < 2 };
        problems.push(`seek ${r.to}: ${r.wentBack.toOldPlace ? 'pulled back to the old position' : 'jumped away'} (${r.wentBack.to} s, ${r.wentBack.afterLandingMs} ms after landing)`);
      }
    }
    // trace between this seek and the next command
    const p0 = pageMsOf(x.seq);
    const nextSent = sent[sent.indexOf(x) + 1];
    const p1 = nextSent ? pageMsOf(nextSent.seq) : Infinity;
    if (p0 !== null) {
      const tr = trace.filter((e) => e.tPage != null && e.tPage >= p0 - 1 && e.tPage < (p1 ?? Infinity));
      const t = (e) => Math.round(e.tPage - p0);
      const ext = tr.find((e) => e.type === 'seek.extend');
      const sk0 = tr.find((e) => e.type === 'seek');
      const resume = tr.find((e) => e.type === 'resume');
      // the element must be at the target when the engine resumes it (resume.ct): the engine's own seek
      // target (track seconds) or, for a seek past the MediaSource duration, the extend target (timeline);
      // M13 resumed at the old position in the same millisecond as seek.extend
      const targets = [sk0 && sk0.to, ext && ext.to].filter((v) => v != null);
      const seeked = tr.find((e) => e.type === 'el.seeked');
      r.trace = {
        engineSeekTo: sk0 ? sk0.to : null, extend: ext ? t(ext) : null, resume: resume ? t(resume) : null, resumeCt: resume ? resume.ct : null, seeked: seeked ? t(seeked) : null,
        gaps: tr.filter((e) => e.type === 'gap').map((e) => ({ at: t(e), ct: e.ct, pending: e.pending })),
        restarts: tr.filter((e) => e.type === 'restart').length,
        errors: tr.filter((e) => ERR.test(e.type)).map((e) => e.type + (e.op ? ':' + e.op : '') + (e.e ? ':' + e.e : ''))
      };
      if (resume && resume.ct != null && targets.length && !targets.some((v) => Math.abs(resume.ct - v) < 0.1)) {
        r.trace.resumedBeforeLanding = true;
        problems.push(`seek ${r.to}: element resumed at ${resume.ct}, before the seek to ${targets[0]} landed`);
      }
      const back = r.trace.gaps.find((g) => targets.length && g.ct != null && !targets.some((v) => Math.abs(g.ct - v) < 1));
      if (back) problems.push(`seek ${r.to}: gap repair at ${back.ct} (not the target) ${back.at} ms after the seek`);
      if (ext && resume && Math.abs(resume.tPage - ext.tPage) < 2) r.trace.resumeWithExtend = true;
    }
    seekRes.push(r);
  }

  // trace errors over the whole run, page errors
  const errs = trace.filter((e) => ERR.test(e.type)).map((e) => ({ type: e.type, op: e.op, e: e.e, msg: e.msg, at: e.tPage != null && pageMsOf(start.loadSeq) != null ? Math.round(e.tPage - pageMsOf(start.loadSeq)) : null }));
  if (errs.length) problems.push('engine trace errors: ' + [...new Set(errs.map((e) => e.type + (e.op ? ':' + e.op : '') + (e.e ? ':' + e.e : '')))].join(', '));
  if (pageErrors.length) problems.push('page errors: ' + pageErrors.slice(0, 3).map((e) => e.msg).join('; '));
  const sc = (k) => trace.filter((e) => e.type === k).length;
  return {
    ok: problems.length === 0, problems, start: startRes, seeks: seekRes,
    trace: { errors: errs, gaps: sc('gap'), restarts: sc('restart'), seekExtends: sc('seek.extend'), stuck: sc('stuck') },
    pcm
  };
}
