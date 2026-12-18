/* Pure scheduling arithmetic for the AAC path. No browser APIs, so it can be tested in Node.

   Every AAC frame of every run sits on one global grid (multiples of 1024 PCM frames), so a new run
   can replace an older one exactly at a frame boundary. An encoder run starts feeding at `s0`, a bit
   before the frame it is really for, and its first `drop` output frames (encoder priming) are thrown
   away. With priming `pr`, output frame k carries input frames starting at s0 - pr + k*1024, so the
   first kept frame starts at W = s0 - pr + drop*1024. */

export const FRAME = 1024;

export const alignDown = (f) => Math.floor(f / FRAME) * FRAME;
export const alignUp = (f) => Math.ceil(f / FRAME) * FRAME;

/**
 * Where an encoder run starts and which output frames it keeps.
 * - Fresh run for target frame f0: start encoding about `pre` frames earlier with real audio, so the
 *   first kept frame W lies a little before f0 (the listener starts at f0 with the encoder settled).
 * - Splice at grid frame `spliceAt`: feed from further back and drop `spliceDrop` frames, so the first
 *   kept frame starts exactly at spliceAt.
 */
export function planRun({ f0, prime, pre = 4096, spliceAt, spliceDrop = 6 }) {
  if (spliceAt !== undefined) {
    if (spliceAt % FRAME) throw new Error('splice point must be on the 1024 grid');
    const drop = Math.max(spliceDrop, Math.ceil(prime / FRAME));
    const s0 = spliceAt + prime - drop * FRAME;
    return { s0, drop, W: spliceAt, f0: spliceAt };
  }
  const drop = Math.ceil(prime / FRAME);
  const s0 = Math.max(prime - drop * FRAME, alignDown(f0 - pre - prime) + prime);
  return { s0, drop, W: s0 - prime + drop * FRAME, f0 };
}

/** PCM frame index carried by encoder output frame `idx` of a run that started at s0. */
export const chunkFrame = (s0, prime, idx) => s0 - prime + idx * FRAME;

/** Immediate PEQ switch point: the first grid frame at least `leadFrames` after the playhead,
    never past what has already been appended (then it is a plain splice). */
export const switchFrame = (playheadFrame, leadFrames, appendedEnd) => Math.min(appendedEnd, alignUp(playheadFrame + leadFrames));

/**
 * Which held segments to append now: in order, skipping segments already superseded, until the
 * appended end is `targetFrames` past the playhead or `maxQueued` operations are waiting.
 * Returns { take: segments to append, appendedEnd, rest: segments left held }.
 */
export function pickAppends(held, appendedEnd, playheadFrame, targetFrames, queued, maxQueued = 3) {
  const take = [];
  let i = 0;
  while (i < held.length && appendedEnd - playheadFrame < targetFrames && queued + take.length < maxQueued) {
    const seg = held[i++];
    if (seg.end <= appendedEnd) continue;
    take.push(seg);
    appendedEnd = seg.end;
  }
  return { take, appendedEnd, rest: held.slice(i) };
}
