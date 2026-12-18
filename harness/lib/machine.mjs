// Machine identity and the silent-machine guard.
//
// A machine-level config file (not in the repository) describes the test machine:
//   ~/Library/Application Support/player-harness/machine.json   (or $RPH_MACHINE_CONFIG)
//   { "name": "lab-mac", "silentOnly": true, "loopback": "BlackHole 2ch",
//     "audioctl": "/path/to/audioctl" }
// silentOnly: the machine is wired to speakers and must never make a sound. Every audio run checks,
// before anything plays, that the default output and the system (alert) output are the loopback device
// and that every physical output that has a volume control is at volume 0 and muted; devices without
// controls (e.g. HDMI) must simply never be selected. If any of that does not hold, or another process
// is holding audio, the run is refused (nothing is "fixed" automatically). Routing on such a machine
// may only target the loopback device, and restoring may only land on it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const CONFIG = process.env.RPH_MACHINE_CONFIG || path.join(os.homedir(), 'Library', 'Application Support', 'player-harness', 'machine.json');
let cached;
export function machine() {
  if (cached !== undefined) return cached;
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) {}
  let safari = null;
  try { safari = execFileSync('/usr/bin/defaults', ['read', '/Applications/Safari.app/Contents/Info', 'CFBundleShortVersionString'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (e) {}
  cached = { name: (cfg && cfg.name) || os.hostname().replace(/\.local$/, ''), silentOnly: !!(cfg && cfg.silentOnly), loopback: (cfg && cfg.loopback) || 'BlackHole 2ch', audioctl: cfg && cfg.audioctl, keepDisplayAwake: !!(cfg && cfg.keepDisplayAwake), safari, config: cfg ? CONFIG : null };
  return cached;
}

/** Devices as reported by the audioctl tool (never plays sound): [{name, uid, outCh, defaultOutput, systemOutput, controls: [{vol, mute}] | 'NONE'}] */
function devices(audioctl) {
  const out = execFileSync(audioctl, [], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  return out.split('\n').filter(Boolean).map((line) => {
    const f = Object.fromEntries(line.split(' | ').map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
    const controls = f.outputControls === undefined ? null : f.outputControls === 'NONE' ? 'NONE'
      : [...f.outputControls.matchAll(/vol=([\d.]+) mute=(\d)/g)].map((m) => ({ vol: +m[1], mute: m[2] === '1' }));
    return { name: f.name, uid: f.uid, outCh: +f.outCh || 0, defaultOutput: f.defaultOutput === 'true', systemOutput: f.systemOutput === 'true', transport: f.transport, controls };
  });
}

/**
 * On a silentOnly machine: problems that make an audio run unsafe (empty = safe). Elsewhere: [].
 * Also refuses when another process holds audio (pmset assertions naming coreaudiod).
 */
export function silentGuardProblems() {
  const m = machine();
  if (!m.silentOnly) return [];
  const problems = [];
  if (!m.audioctl || !fs.existsSync(m.audioctl)) return ['machine config: audioctl not found (' + m.audioctl + ')'];
  let ds;
  try { ds = devices(m.audioctl); } catch (e) { return ['audioctl failed: ' + e.message]; }
  const outs = ds.filter((d) => d.outCh > 0);
  const def = outs.find((d) => d.defaultOutput), sys = outs.find((d) => d.systemOutput);
  if (!def || def.name !== m.loopback) problems.push(`default output is "${def ? def.name : 'none'}", not ${m.loopback}`);
  if (!sys || sys.name !== m.loopback) problems.push(`system (alert) output is "${sys ? sys.name : 'none'}", not ${m.loopback}`);
  for (const d of outs) {
    if (d.name === m.loopback) continue;
    if (d.controls === 'NONE' || !d.controls || !d.controls.length) { if (d.defaultOutput || d.systemOutput) problems.push(`"${d.name}" has no volume control and is selected`); continue; }
    for (const c of d.controls) if (c.vol > 0 || !c.mute) problems.push(`"${d.name}" is not silent (volume ${c.vol}, ${c.mute ? 'muted' : 'not muted'})`);
  }
  try {
    const a = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const audio = a.split('\n').filter((l) => /coreaudiod/i.test(l) && /pid \d+/.test(l));
    if (audio.length) problems.push('another process is holding audio: ' + audio.map((l) => l.trim()).join(' / ').slice(0, 300));
  } catch (e) {}
  return problems;
}

/** Throws (with every problem listed) when this is a silent machine and it is not safe right now. */
export function assertSilentSafe(what) {
  const p = silentGuardProblems();
  if (p.length) { const e = new Error(`refusing ${what} on silent machine "${machine().name}": ` + p.join('; ')); e.blocked = true; e.silentGuard = p; throw e; }
}

/** May the default output be set to this device here? (On a silent machine only the loopback device.) */
export function routeAllowed(deviceName) { const m = machine(); return !m.silentOnly || deviceName === m.loopback; }

/**
 * What the screen is doing (read only): display(s) asleep, screen saver running, seconds since the last
 * keyboard/mouse input. A page in Safari counts as hidden while the display sleeps or the screen saver
 * covers it, which defers visibility-dependent behaviour (e.g. the engine's PEQ switch while playing).
 */
export function screenState(buildTool) {
  const st = { at: new Date().toISOString() };
  try { Object.assign(st, JSON.parse(execFileSync(buildTool('screenstate'), [], { stdio: ['ignore', 'pipe', 'ignore'] }).toString())); } catch (e) { st.displayErr = e.message.split('\n')[0]; }
  try { execFileSync('/usr/bin/pgrep', ['-x', 'ScreenSaverEngine'], { stdio: 'ignore' }); st.screenSaver = true; } catch (e) { st.screenSaver = false; }
  try {   // the console session: logged in, screen locked (a locked screen hides every Safari page)
    const u = JSON.parse(execFileSync('/bin/sh', ['-c', "/usr/sbin/ioreg -n Root -d1 -a | /usr/bin/plutil -extract IOConsoleUsers json -o - -"], { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
    const c = u.find((x) => x.kCGSSessionOnConsoleKey) || u[0];
    if (c) Object.assign(st, { consoleUser: !!c.kCGSSessionUserNameKey, loginDone: !!c.kCGSessionLoginDoneKey, screenLocked: !!c.CGSSessionScreenIsLocked });
    else st.consoleUser = false;
  } catch (e) {}
  try { st.screenSharing = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().includes('Remote user is connected'); } catch (e) {}
  try { const m = execFileSync('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 }).toString().match(/"HIDIdleTime" = (\d+)/); if (m) st.idleS = Math.round(Number(m[1]) / 1e9); } catch (e) {}
  return st;
}

/**
 * Machines whose config says keepDisplayAwake (the Mac mini: headless, its TV is off; user-approved
 * 2026-11-16): for the duration of this process, keep the display from idle sleep (caffeinate -d -i -w
 * <this pid>, which ends with this process) and declare user activity every minute (caffeinate -u -t 2,
 * which wakes a sleeping display and holds off the screen saver), so the Safari page can stay visible.
 * Nothing persists and no setting is changed. A locked screen stays locked (and the page hidden).
 */
export function keepDisplayAwake(log = () => {}) {
  if (!machine().keepDisplayAwake) return { stop: () => {}, active: false };
  const hold = spawn('/usr/bin/caffeinate', ['-d', '-i', '-w', String(process.pid)], { stdio: 'ignore' });
  const poke = () => { try { spawn('/usr/bin/caffeinate', ['-u', '-t', '2'], { stdio: 'ignore' }).unref(); } catch (e) {} };
  poke(); const iv = setInterval(poke, 60000);
  log('display kept awake for this run (caffeinate, ends with the run)');
  return { active: true, stop: () => { clearInterval(iv); try { hold.kill(); } catch (e) {} } };
}
