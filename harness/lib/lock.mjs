// Machine-wide lock for runs that use the audio output (verify --mac / --device).
// Two checkouts (two threads) must never record at the same time, or each records the other's audio.
// The lock lives outside every work tree, waits instead of failing, and is reclaimed when its holder
// process is gone (or the pid now belongs to an unrelated program).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const LOCK_DIR = process.env.RPH_LOCK_DIR || path.join(os.homedir(), 'Library', 'Caches', 'player-harness');
export const LOCK_FILE = path.join(LOCK_DIR, 'audio-run.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readLock() { try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch (e) { return null; } }

/** Is the recorded holder still the same live harness process? */
export function holderAlive(h) {
  if (!h || !Number.isInteger(h.pid)) return false;
  try { process.kill(h.pid, 0); } catch (e) { if (e.code === 'ESRCH') return false; }
  try {
    const cmd = execFileSync('/bin/ps', ['-p', String(h.pid), '-o', 'command='], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    return /verify\.mjs|player-harness/.test(cmd);    // pid reused by something else -> stale
  } catch (e) { return false; }
}

/**
 * Acquire the lock; resolves with a release function. Waits up to timeoutMs (default 3 h),
 * logging the holder every minute.
 */
export async function acquireLock({ log = console.error, timeoutMs = 3 * 3600 * 1000, purpose = 'audio run', expectedMs = null } = {}) {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const me = { pid: process.pid, cwd: process.cwd(), purpose, argv: process.argv.slice(1).join(' ').slice(0, 300), startedAt: new Date().toISOString(), host: os.hostname() };
  const t0 = Date.now();
  let lastLog = 0;
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o644);
      // long runs say when they expect to finish, so others (verify --on) can decide whether to wait
      if (expectedMs) Object.assign(me, { acquiredAt: new Date().toISOString(), expectedEndAt: new Date(Date.now() + expectedMs).toISOString() });
      fs.writeSync(fd, JSON.stringify(me));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const h = readLock();
      if (h && h.pid === process.pid) break;                               // re-entrant
      if (!h || !holderAlive(h)) {
        // stale: move it aside (only one waiter's rename can succeed), then retry the atomic create
        const aside = LOCK_FILE + '.stale-' + process.pid + '-' + Date.now();
        try { fs.renameSync(LOCK_FILE, aside); fs.unlinkSync(aside); log(`audio lock: reclaimed stale lock from pid ${h && h.pid} (${h && h.cwd})`); } catch (x) {}
        continue;
      }
      if (Date.now() - t0 > timeoutMs) throw new Error(`audio lock still held by pid ${h.pid} (${h.cwd}, since ${h.startedAt}) after ${Math.round(timeoutMs / 60000)} min`);
      if (Date.now() - lastLog > 60000) { lastLog = Date.now(); log(`audio lock held by pid ${h.pid} in ${h.cwd} since ${h.startedAt} (${h.purpose}); waiting...`); }
      await sleep(2000);
    }
  }
  const waitedMs = Date.now() - t0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const h = readLock();
    if (h && h.pid === process.pid) { try { fs.unlinkSync(LOCK_FILE); } catch (e) {} }
  };
  process.once('exit', release);
  return { release, waitedMs, file: LOCK_FILE };
}
