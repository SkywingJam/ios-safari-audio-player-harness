// Disk limits on the machine a run records on (MacBook or Mac mini): refuse to start below a free-space
// threshold, and keep the recordings in .runs bounded. (2026-11-17: the Mini's system storage clean-up ran
// at top urgency while our files took ~11 GB; the MacBook was down to 22 GB free with 15 GB of recordings.)
//   RPH_MIN_FREE_GB        refuse an audio run below this much free space on the system disk (default 20)
//   RPH_KEEP_RECORDINGS    recordings kept in .runs, newest first (default 30); older ones are deleted once
//                          analysed, leaving recording-deleted.json; a run directory with a file named KEEP
//                          is never touched
//   RPH_RECORDINGS_MAX_GB  and at most this much in recordings in total (default 6), newest first
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DISK = { minFreeGb: +(process.env.RPH_MIN_FREE_GB || 20), keepRecordings: +(process.env.RPH_KEEP_RECORDINGS || 30), recordingsMaxGb: +(process.env.RPH_RECORDINGS_MAX_GB || 6) };

/** Free space on the system disk (GB). */
export function freeGb(p = '/') {
  const out = execFileSync('/bin/df', ['-k', p]).toString().trim().split('\n').pop().split(/\s+/);
  return +out[3] / 1048576;
}

/** Throws when the system disk has less than DISK.minFreeGb free. */
export function assertFreeSpace(log = () => {}) {
  const g = freeGb('/');
  if (g < DISK.minFreeGb) { const e = new Error(`only ${g.toFixed(1)} GB free on the system disk (limit ${DISK.minFreeGb} GB, RPH_MIN_FREE_GB); not starting an audio run. Free space first (recordings: tests/player-harness/.runs).`); e.lowDisk = { freeGb: +g.toFixed(1), limitGb: DISK.minFreeGb }; throw e; }
  log(`system disk: ${g.toFixed(0)} GB free`);
  return g;
}

/** Recordings in runsDir beyond the newest keepRecordings, or beyond recordingsMaxGb in total, are deleted. */
export function pruneRecordings(runsDir, log = () => {}) {
  if (!fs.existsSync(runsDir)) return { deleted: 0, bytes: 0 };
  const recs = [];
  const visit = (d, depth) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((x) => x.name === 'KEEP')) return;
    for (const x of ents) {
      const p = path.join(d, x.name);
      if (x.isDirectory() && x.name !== 'backend' && depth < 3) visit(p, depth + 1);
      else if (x.isFile() && x.name === 'recording.wav') { try { const st = fs.statSync(p); recs.push({ p, bytes: st.size, mtime: st.mtimeMs }); } catch (e) {} }
    }
  };
  visit(runsDir, 0);
  recs.sort((a, b) => b.mtime - a.mtime);
  let total = 0, deleted = 0, bytes = 0;
  recs.forEach((r, i) => {
    total += r.bytes;
    // a recording still being written (last 2 h) is never touched
    if (Date.now() - r.mtime < 2 * 3600e3) return;
    if (i < DISK.keepRecordings && total <= DISK.recordingsMaxGb * 1e9) return;
    try {
      fs.unlinkSync(r.p); deleted++; bytes += r.bytes;
      fs.writeFileSync(path.join(path.dirname(r.p), 'recording-deleted.json'), JSON.stringify({ deleted: 'recording.wav', bytes: r.bytes, at: new Date().toISOString(), why: `retention: newest ${DISK.keepRecordings} recordings / ${DISK.recordingsMaxGb} GB kept (RPH_KEEP_RECORDINGS, RPH_RECORDINGS_MAX_GB); put a file named KEEP in a run directory to keep it` }));
    } catch (e) {}
  });
  if (deleted) log(`recordings retention: deleted ${deleted} older recording(s), ${(bytes / 1e9).toFixed(2)} GB`);
  return { deleted, bytes };
}
