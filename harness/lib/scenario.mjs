// Seeded scenario generator. Same seed -> same steps, so two runs of one commit are comparable.
import { rng } from './dsp.mjs';

const PEQ_CYCLE = { A: 'B', B: 'off', off: 'A' };

/**
 * Steps: {do:'load'|'play'|'pause'|'seek'|'peq', args?} or {wait: seconds}.
 * Waits after transport changes leave >= 1.8 s for the analyzer to see the result settle.
 */
export function makeScenario({ seed = 1, peq = true, duration = 150, loud = { start: 120, end: 124 }, initialPeq = 'A' } = {}) {
  const r = rng(seed);
  const U = (a, b) => a + (b - a) * r();
  const steps = [];
  let pos = 0, playing = false, profile = initialPeq;
  const wait = (s) => { steps.push({ wait: +s.toFixed(3) }); if (playing) pos += s; };
  const seekTarget = (near) => {
    let t;
    for (let k = 0; k < 20; k++) {
      t = near ? pos + (r() < 0.5 ? -1 : 1) * U(3, 12) : U(5, 112);
      if (t > 5 && t < 112 && !(t > loud.start - 3 && t < loud.end + 1)) break;
    }
    return +Math.min(112, Math.max(5, t)).toFixed(4);
  };
  const seek = (t) => { steps.push({ do: 'seek', args: [t] }); pos = t; };
  const actions = ['seekNear', 'seekNear', 'seekNear', 'seekFar', 'seekFar', 'seekFar', 'pauseResume', 'pauseResume', 'pauseSeekResume', 'pauseSeekResume', 'burst'];
  if (peq) actions.push('peq', 'peq', 'peq', 'peq');
  for (let i = actions.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [actions[i], actions[j]] = [actions[j], actions[i]]; }

  steps.push({ do: 'load' });
  wait(1.0);
  steps.push({ do: 'play' }); playing = true;
  wait(U(2.4, 3.0));
  for (const a of actions) {
    if (a === 'seekNear') seek(seekTarget(true));
    else if (a === 'seekFar') seek(seekTarget(false));
    else if (a === 'pauseResume') { steps.push({ do: 'pause' }); playing = false; wait(U(0.8, 1.6)); steps.push({ do: 'play' }); playing = true; }
    else if (a === 'pauseSeekResume') { steps.push({ do: 'pause' }); playing = false; wait(U(0.6, 1.0)); seek(seekTarget(r() < 0.5)); wait(U(0.6, 1.0)); steps.push({ do: 'play' }); playing = true; }
    else if (a === 'burst') { for (let k = 0; k < 4; k++) { seek(seekTarget(false)); if (k < 3) wait(0.15); } }
    else if (a === 'peq') { profile = PEQ_CYCLE[profile]; steps.push({ do: 'peq', args: [profile] }); }
    wait(U(2.0, 2.6));
  }
  // Headroom: play through the +12 dB section with profile A (no clipping expected with its preamp).
  if (peq && profile !== 'A') { while (profile !== 'A') { profile = PEQ_CYCLE[profile]; steps.push({ do: 'peq', args: [profile] }); wait(2.2); } }
  seek(loud.start - 1.0); wait(loud.end - loud.start + 2.5);
  steps.push({ do: 'pause' }); playing = false;
  wait(1.5);
  return { seed, steps, finalPeq: profile, initialPeq: peq ? initialPeq : null };
}


/**
 * Soak (about 29 min of a multi-track playlist): long uninterrupted stretches with automatic track
 * switches, a few seeks and pauses, and a stretch with the browser window minimized (page hidden)
 * that spans two switches. Seeks are relative to the current position ('seekRel'); the runner turns
 * them into track-local seeks and records the global source position.
 */
export function makeSoakScenario({ minutes = 29 } = {}) {
  const steps = [];
  const f = Math.min(1, minutes / 29);                            // shorter runs scale every stretch down
  const wait = (s) => steps.push({ wait: +s.toFixed(2) });
  const W = [240, 120, 60, 600, 60, 120, 30].map((x) => Math.max(5, x * f));
  steps.push({ do: 'load' }); wait(1.5);
  steps.push({ do: 'play' }); wait(W[0]);                         // uninterrupted
  steps.push({ do: 'seekRel', delta: 8 }); wait(W[1]);            // near seek; the first switch falls here at full length
  steps.push({ do: 'pause' }); wait(3); steps.push({ do: 'play' }); wait(W[2]);
  steps.push({ do: 'minimize' }); wait(W[3]);                     // hidden: two switches inside at full length
  steps.push({ do: 'restore' }); wait(W[4]);
  steps.push({ do: 'seekRel', delta: 45 * f + 5 }); wait(W[5]);   // far seek within the track
  steps.push({ do: 'pause' }); wait(W[6]); steps.push({ do: 'play' });
  const used = 1.5 + W[0] + W[1] + 3 + W[2] + W[3] + W[4] + W[5] + W[6];
  wait(Math.max(20, minutes * 60 - used));
  steps.push({ do: 'pause' }); wait(2);
  return { steps, initialPeq: 'A', soak: true };
}


/** One long file: start, deep seeks beyond 2 h (kept under the timecode wrap at 2.91 h), uninterrupted stretches. */
export function makeLongScenario({ seconds = 11400 } = {}) {
  const steps = [], wait = (x) => steps.push({ wait: x });
  steps.push({ do: 'load' }); wait(2);
  steps.push({ do: 'play' }); wait(60);
  steps.push({ do: 'seekAbs', to: 7500.25 }); wait(300);
  steps.push({ do: 'seekAbs', to: 10200.5 }); wait(150);
  steps.push({ do: 'seekAbs', to: 5400.125 }); wait(60);
  steps.push({ do: 'pause' }); wait(5); steps.push({ do: 'play' }); wait(60);
  steps.push({ do: 'pause' }); wait(2);
  return { steps, initialPeq: 'A', soak: true };
}


/**
 * Far seeks inside a playlist (about 2 min, three 330 s tracks on the soak timeline). The blind spot that
 * hid the lock-screen deadlock (e319423): every routine scenario either had one track or only sought
 * within the ~150 s already buffered. Here each later track gets a seek far past the buffered audio, one
 * while the window is minimized, one near a track's end and one past it (the engine clamps to
 * duration - 0.3 s and then switches on by itself), and a paused far seek back.
 */
export function makeFarSeekScenario() {
  const steps = [], wait = (x) => steps.push({ wait: x });
  steps.push({ do: 'load' }); wait(1.5);
  steps.push({ do: 'play' }); wait(6);
  steps.push({ do: 'seekLocal', to: 200, label: 'track 1: far past the buffered audio' }); wait(8);
  steps.push({ do: 'seekLocal', fromEnd: 4, label: 'track 1: near its end (switch follows)' }); wait(12);
  steps.push({ do: 'seekLocal', to: 250, label: 'track 2: far past the buffered audio' }); wait(8);
  steps.push({ do: 'pause' }); wait(2);
  steps.push({ do: 'seekLocal', to: 30, label: 'track 2: paused, far back' }); wait(1.5);
  steps.push({ do: 'play' }); wait(8);
  steps.push({ do: 'seekLocal', pastEnd: 20, label: 'track 2: past its end (clamped, then switch)' }); wait(10);
  steps.push({ do: 'minimize' }); wait(4);
  steps.push({ do: 'seekLocal', to: 260, label: 'track 3, hidden: far past the buffered audio' }); wait(10);
  steps.push({ do: 'restore' }); wait(4);
  steps.push({ do: 'seekLocal', to: 120, label: 'track 3: far back' }); wait(8);
  steps.push({ do: 'pause' }); wait(2);
  return { steps, initialPeq: 'A', soak: true };
}


/**
 * PEQ change racing a resume (2026-11-17, engine-K): play, B, pause, seek while paused, play, then "off"
 * d seconds after the play (before the resume has necessarily sounded), "A" 2.2 s later. d cycles through
 * the given delays, twice. Judged in lib/peqrace.mjs from the recording's pilots and the page trace.
 */
export function makePeqRaceScenario({ delays = [0.3, 0.8, 1.5, 2.4], cycles = 2 } = {}) {
  const steps = [], wait = (x) => steps.push({ wait: x });
  const targets = [20, 45, 70, 95];
  steps.push({ do: 'load' }); wait(1.5);
  steps.push({ do: 'play' }); wait(3);
  let k = 0;
  for (let c = 0; c < cycles; c++) for (const d of delays) {
    const trial = { n: k + 1, offDelayS: d };
    steps.push({ do: 'peq', args: ['B'], trial: { ...trial, role: 'B' } }); wait(3);
    steps.push({ do: 'pause', trial: { ...trial, role: 'pause' } }); wait(1.3);
    steps.push({ do: 'seek', args: [targets[k % targets.length] + 0.5189], trial: { ...trial, role: 'seek' } }); wait(1.0);
    steps.push({ do: 'play', trial: { ...trial, role: 'play' } }); wait(d);
    steps.push({ do: 'peq', args: ['off'], trial: { ...trial, role: 'off' } }); wait(2.2);
    steps.push({ do: 'peq', args: ['A'], trial: { ...trial, role: 'A' } }); wait(3);
    k++;
  }
  steps.push({ do: 'pause' }); wait(1.5);
  return { steps, initialPeq: 'A', peqRace: true };
}


/**
 * The end of the playlist (two 30 s tracks): play into track 2 across the switch, seek to 5 s before its
 * end and let it end by itself; read the page state 15 s after the end ('endState'), then press play: the
 * engine replays the last track from its start (engine 005c5fb). Judged in lib/soak.mjs (runLog.soak.
 * endCheck): the end not cut short, nothing after it before the replay, the replay at the last track's
 * start; and in lib/mac.mjs from the page: ended, paused, no buffering/stuck after the end.
 */
export function makeEndingScenario() {
  const steps = [], wait = (x) => steps.push({ wait: x });
  steps.push({ do: 'load' }); wait(1.5);
  steps.push({ do: 'play' }); wait(8);
  steps.push({ do: 'seekLocal', fromEnd: 4, label: 'track 1 near its end (switch follows)' }); wait(10);
  // the state is read 15 s after the end: the stall watchdog of earlier engines reported buffering/stuck
  // only 12-14 s after the end (iPhone overnight 2026-11-17), so an earlier look would miss it
  steps.push({ do: 'seekLocal', fromEnd: 5, label: 'last track: 5 s before its end', endSeek: true }); wait(20);
  steps.push({ do: 'endState', label: 'atEnd' });
  // engine cc09bc3: a pause after the end must keep the ended state (no re-anchoring, no restart at the
  // end), also after the page goes to the background and comes back
  steps.push({ do: 'pause' }); wait(2);
  steps.push({ do: 'minimize' }); wait(6);
  steps.push({ do: 'restore' }); wait(4);
  steps.push({ do: 'endState', label: 'afterPauseBackground' });
  steps.push({ do: 'play', replay: true }); wait(5);
  steps.push({ do: 'pause' }); wait(2);
  return { steps, initialPeq: 'A', soak: true };
}


/**
 * Review round 3 (engine 1f02b03) checks on the soak playlist (3 x 330 s, PEQ A at the start); each step
 * that is judged carries `check` (lib/review3.mjs):
 *  peqseek   (a) a PEQ change right after a seek far past the buffered audio (before it lands), playing;
 *            then the hidden variant: minimized, a PEQ change (deferred), a far seek and at once restore,
 *            so the deferred change runs while the seek is pending. Each seek must land on its target and
 *            stay there; each PEQ change must be heard.
 *  refused   (b) a start from a saved position (track 2, 23.4 s) whose play() is not in a user gesture and is
 *            refused (session without autoplay permission, command by execute script), then a real click on
 *            play: the sound must start at the saved position, not at 0.
 *  prevsil   (c) direction A: 1.5 s into track 2, pause into silence, previous(), play: track 1 from its start
 *            (fewer than 3 s heard). Then again after the keep-alive expired (pause > 600 s; long: ~11 min).
 */
export function makeReview3Scenario(kind, { capWait = true } = {}) {
  const steps = [], wait = (x) => steps.push({ wait: x });
  if (kind === 'peqseek') {
    steps.push({ do: 'load' }); wait(1.5);
    steps.push({ do: 'play' }); wait(6);
    steps.push({ do: 'seekLocal', to: 200, label: 'far seek, PEQ right after', check: { kind: 'landing' } });
    steps.push({ do: 'peq', args: ['B'], check: { kind: 'peq', profile: 'B' } }); wait(8);
    steps.push({ do: 'seekLocal', to: 260, label: 'far seek, PEQ right after (2)', check: { kind: 'landing' } });
    steps.push({ do: 'peq', args: ['A'], check: { kind: 'peq', profile: 'A' } }); wait(8);
    steps.push({ do: 'minimize' }); wait(3);
    steps.push({ do: 'peq', args: ['B'], check: { kind: 'peq', profile: 'B', deferred: true } }); wait(2);
    steps.push({ do: 'seekLocal', to: 60, label: 'hidden: far seek back, then restore at once (deferred PEQ runs with the seek pending)', check: { kind: 'landing' } });
    steps.push({ do: 'restore' }); wait(8);
    steps.push({ do: 'pause' }); wait(1.5);
    return { steps, initialPeq: 'A', soak: true, review3: kind };
  }
  if (kind === 'refused') {
    steps.push({ do: 'loadPlay', startIndex: 1, startAt: 23.4, via: 'execute' }); wait(4);
    steps.push({ do: 'play', check: { kind: 'startAt', global: 330 + 23.4 } }); wait(6);
    steps.push({ do: 'pause' }); wait(1.5);
    return { steps, initialPeq: 'A', soak: true, review3: kind, clickCommands: true };
  }
  if (kind === 'prevsil') {
    steps.push({ do: 'load' }); wait(1.5);
    steps.push({ do: 'play' }); wait(4);
    steps.push({ do: 'seekLocal', fromEnd: 3, label: 'track 1: 3 s before its end' }); wait(4.5);   // ~1.5 s into track 2
    steps.push({ do: 'pause' }); wait(4);
    steps.push({ do: 'previous', check: { kind: 'previous', expectGlobal: 0, label: 'in silence, 1.5 s heard' } }); wait(2);
    steps.push({ do: 'play', check: { kind: 'startAt', global: 0, label: 'after previous() in silence' } }); wait(5);
    if (capWait) {
      steps.push({ do: 'seekLocal', fromEnd: 3, label: 'track 1 again: 3 s before its end' }); wait(4.5);
      steps.push({ do: 'pause' }); wait(615);   // past pauseKeepAliveSec (600 s): silence.cap
      steps.push({ do: 'previous', check: { kind: 'previous', expectGlobal: 0, label: 'after the keep-alive expired' } }); wait(2);
      steps.push({ do: 'play', check: { kind: 'startAt', global: 0, label: 'after previous() after the cap' } }); wait(5);
    }
    steps.push({ do: 'pause' }); wait(1.5);
    return { steps, initialPeq: 'A', soak: true, review3: kind };
  }
  throw new Error('unknown review3 scenario ' + kind);
}


/**
 * Seek while paused, then play (iPhone daytime C round 2026-11-17: under the lock, a timer seek while paused
 * and a play 10 s later gave ~100 s of digital silence while the page reported playing). Cycles of pause,
 * 10 s, seek +60 s while paused, 9 s, play, 15 s of playing; the first four with the window minimized (page
 * hidden), the last two visible. Every play after a paused seek must be heard at the seek target.
 */
export function makePauseSeekScenario({ targets = [130, 280, 60, 200], hidden = [true, false, true, false], pauseToSeek = 3, seekToPlay = 9, playFor = 30 } = {}) {
  // (engine thread's sequence, 2026-11-17: play, pause, 3 s, seek while paused far away, 9 s, play, 30 s)
  const steps = [], wait = (x) => steps.push({ wait: x });
  steps.push({ do: 'load' }); wait(1.5);
  steps.push({ do: 'play' }); wait(6);
  targets.forEach((to, k) => {
    if (hidden[k]) { steps.push({ do: 'minimize' }); wait(3); }
    steps.push({ do: 'pause' }); wait(pauseToSeek);
    steps.push({ do: 'seekLocal', to, label: 'while paused: ' + to + ' s', pausedSeek: k }); wait(seekToPlay);
    steps.push({ do: 'play', afterPausedSeek: k }); wait(playFor);
    if (hidden[k]) { steps.push({ do: 'restore' }); wait(3); }
  });
  steps.push({ do: 'pause' }); wait(2);
  return { steps, initialPeq: 'A', soak: true, pauseSeek: { targets, hidden } };
}


/**
 * Start from a saved position, then far seeks while playing (iPhone report 16f83a42, engine M13): a fresh
 * page loads the playlist at a middle track and a saved position and plays the moment load() resolves,
 * without waiting for ready (with a PCM source the backend has not prepared the file yet, so the first
 * request gets 503 pcm_preparing). About 3 s after the sound starts, seeks while playing to targets far
 * past the buffered audio (and past the MediaSource duration of a start that lost its duration change),
 * 2-3 s apart. Judged by lib/startseek.mjs. Tracks must be longer than the farthest target (480 s).
 */
export function makeStartSeekScenario({ startIndex = 1, startAt = 23.4, targets = [153, 207.3, 415.9, 100.9], gaps = [2.5, 2.2, 2.8, 3] } = {}) {
  const steps = [], wait = (x) => steps.push({ wait: x });
  steps.push({ do: 'loadPlay', startIndex, startAt });
  steps.push({ do: 'waitPlaying', timeout: 10 }); wait(3);
  targets.forEach((to, k) => { steps.push({ do: 'seekLocal', to, label: 'while playing: ' + to + ' s', startSeek: k }); wait(gaps[k % gaps.length]); });
  steps.push({ do: 'pause' }); wait(1.5);
  return { steps, initialPeq: 'A', soak: true, startSeek: { startIndex, startAt, targets } };
}


/**
 * Overnight (about 150 min) on the soak timeline: six 330 s tracks, then a long file continuing the
 * timeline at 1980 s. The first 25 min walk through the six short tracks with far seeks in every later
 * track (past the buffered audio, near the end, past the end; visible and minimized), then the long file:
 * a 30 min hidden stretch, deep seeks visible and hidden, a far seek back, pauses of 5 s, 60 s and 5 min,
 * and a 15 min hidden stretch. Long-file targets stay below the timecode wrap (global 10485 s).
 */
export function makeNightScenario({ minutes = 150 } = {}) {
  const steps = [], wait = (x) => steps.push({ wait: x }); let t = 0;
  const W = (sec) => { wait(sec); t += sec; };
  const S = (o) => steps.push({ do: 'seekLocal', ...o });
  steps.push({ do: 'load' }); W(2);
  steps.push({ do: 'play' }); W(5 * 60);                               // track 1, local ~300
  S({ fromEnd: 3, label: 'track 1 near its end' }); W(60);             // -> track 2, local ~57
  S({ to: 250, label: 'track 2 far past the buffer (visible)' }); W(3 * 60);   // -> track 3, local ~100
  S({ fromEnd: 2, label: 'track 3 near its end' }); W(60);             // -> track 4, local ~58
  steps.push({ do: 'minimize' }); W(60);                               // track 4, local ~118
  S({ to: 280, label: 'track 4 far past the buffer (hidden)' }); W(2 * 60);    // -> track 5, local ~70
  S({ pastEnd: 30, label: 'track 5 past its end (hidden)' }); W(60);   // -> track 6, local ~60
  steps.push({ do: 'restore' }); W(60);                                // track 6, local ~120
  S({ to: 200, label: 'track 6 far past the buffer (visible)' }); W(60);       // local ~260
  S({ fromEnd: 5, label: 'track 6 near its end, into the long file' }); W(10 * 60);
  steps.push({ do: 'pause' }); W(5); steps.push({ do: 'play' }); W(10 * 60);
  steps.push({ do: 'minimize' }); W(30 * 60);                          // hidden 30 min
  steps.push({ do: 'restore' }); W(3 * 60);
  S({ to: 6340, label: 'long file deep (visible; global 8320)' }); W(7 * 60);
  steps.push({ do: 'pause' }); W(60); steps.push({ do: 'play' }); W(9 * 60);
  steps.push({ do: 'minimize' }); W(30);
  S({ to: 7600, label: 'long file deep (hidden; global 9580)' }); W(10 * 60);
  steps.push({ do: 'restore' }); W(60);
  S({ to: 1200, label: 'long file far back (visible; global 3180)' }); W(5 * 60);
  steps.push({ do: 'pause' }); W(300); steps.push({ do: 'play' }); W(5 * 60);   // 5 min pause
  steps.push({ do: 'minimize' }); W(15 * 60);                          // hidden 15 min
  steps.push({ do: 'restore' });
  W(Math.max(60, minutes * 60 - t));
  steps.push({ do: 'pause' }); W(2);
  return { steps, initialPeq: 'A', soak: true };
}
