// The test fakes themselves: the behaviours the engine tests rely on, so a change to a fake that makes it
// more lenient than WebKit shows up here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeMediaSource, FakeAudio } from './fakes.mjs';
import { initAac, aacSegment } from '../src/fmp4.js';

const SR = 48000, FRAME = 1024;
installFakes({ sr: SR });

async function setup() {
  const el = new Audio(), ms = new ManagedMediaSource();
  el.srcObject = ms;
  await settle(2);
  const sb = ms.addSourceBuffer('audio/mp4');
  ms.duration = 100;
  const events = [];
  for (const t of ['waiting', 'canplay', 'canplaythrough', 'playing']) el.addEventListener(t, () => events.push(t));
  return { el, ms, sb, events };
}
const seg = (f0, n) => aacSegment({ seq: 1, baseFrame: f0, frames: Array.from({ length: n }, (_, i) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat32(4, (f0 + i * FRAME) / 2 ** 24); return b; }) });
const done = (sb) => new Promise((r) => sb.addEventListener('updateend', r, { once: true }));

test('fake: ready state follows the buffer; waiting when a playing element runs out; canplay/playing when data comes', async () => {
  const { el, sb, events } = await setup();
  assert.equal(el.readyState, 0, 'nothing before the init segment');
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  assert.equal(el.readyState, 1, 'metadata only');
  el.play(); await settle(2);
  assert.deepEqual(events, ['waiting'], 'play with no data: waiting, not playing');
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(2);   // ~1 s
  assert.equal(el.readyState, 4);
  assert.deepEqual(events, ['waiting', 'canplay', 'canplaythrough', 'playing']);
  el._t = 0.8; assert.equal(el.readyState, 3, 'less than 0.5 s ahead');
  el._t = 1.2; await settle(2);
  assert.equal(el.readyState, 1);
  assert.equal(events.at(-1), 'waiting', 'ran out of data while playing');
  /* a removal of the current position while playing: waiting once it completes, not before */
  el._t = 0.2; sb.appendBuffer(seg(47 * FRAME, 47)); await done(sb); await settle(2);
  events.length = 0;
  sb.remove(0, 10);
  assert.equal(el.readyState, 4, 'still there while the removal runs');
  await done(sb); await settle(2);
  assert.deepEqual(events, ['waiting']);
  /* paused: no waiting */
  el.pause(); sb.appendBuffer(seg(0, 47)); await done(sb); await settle(2);
  events.length = 0; el._t = 5; await settle(2);
  assert.ok(!events.includes('waiting'));
  /* a forced ready state stays (tests that set it on purpose) */
  el.readyState = 2; el._t = 0.1; assert.equal(el.readyState, 2);
});

test('fake: appends take effect on completion and need an init segment; abort drops an append; remove cannot be aborted', async () => {
  const { sb } = await setup();
  assert.throws(() => sb.appendBuffer(seg(0, 4)), /initialization segment/);
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); sb.abort();
  assert.equal(sb.hasInit, undefined, 'aborted init is not parsed');
  await settle(2);                                                   // the abort's own updateend
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 4));
  assert.equal(sb.buffered.length, 0, 'not there before it completes');
  await done(sb);
  assert.equal(sb.buffered.length, 1);
  sb.remove(0, 1);
  assert.throws(() => sb.abort(), /abort during remove/);
  await done(sb);
});

test('fake: play() resolves when playback really starts; a pause before that rejects it with AbortError', async () => {
  const { el, sb } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  let state = 'pending';
  const p1 = el.play().then(() => { state = 'resolved'; }, (e) => { state = e.name; });
  await settle(3);
  assert.equal(state, 'pending', 'no data: still pending');
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  assert.equal(state, 'resolved', 'resolved once data came and it plays');
  await p1;
  el.pause(); await settle(2);
  /* with data, but paused again before 'playing' */
  let s2 = 'pending';
  el.play().then(() => { s2 = 'resolved'; }, (e) => { s2 = e.name; });
  el.pause();
  await settle(3);
  assert.equal(s2, 'AbortError');
});

test('fake: playingDelayMs (one-shot) delays the start after play(): paused is false at once, playing and the promise come later', async () => {
  const { el, sb, events } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  el.playingDelayMs = 40;
  let state = 'pending';
  el.play().then(() => { state = 'resolved'; });
  assert.equal(el.paused, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state, 'pending');
  assert.ok(!events.includes('playing'), 'not started 20 ms in');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(state, 'resolved');
  assert.equal(events.filter((e) => e === 'playing').length, 1);
  assert.equal(el.playingDelayMs, 0, 'one-shot');
});

test('fake: ManagedMediaSource streaming follows what is buffered ahead; evict() drops data and reports bufferedchange', async () => {
  const { el, ms, sb } = await setup();
  const ev = []; ms.addEventListener('startstreaming', () => ev.push('start')); ms.addEventListener('endstreaming', () => ev.push('end'));
  let changes = 0; sb.addEventListener('bufferedchange', () => changes++);
  await settle(2);
  assert.equal(ms.streaming, true, 'open: please append');
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  for (let f = 0; f < 32 * SR; f += 47 * FRAME) { sb.appendBuffer(seg(f, 47)); await done(sb); }
  await settle(2);
  assert.equal(ms.streaming, false, '30 s ahead: enough');
  assert.deepEqual(ev, ['end'], '(the start on open came before the listener)');
  el._t = 25; await settle(2);
  assert.equal(ms.streaming, true, 'below 10 s ahead: append again');
  sb.evict(24, 28);
  assert.equal(changes, 1);
  assert.equal(el.readyState, 1, 'nothing at the clock after the eviction');
});

test('fake: playPromiseDelayMs (one-shot) settles the promise after the playing event; a pause in between rejects it', async () => {
  const { el, sb, events } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  el.playPromiseDelayMs = 40;
  let state = 'pending';
  el.play().then(() => { state = 'resolved'; });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(events.includes('playing'), 'the event first');
  assert.equal(state, 'pending');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(state, 'resolved');
  assert.equal(el.playPromiseDelayMs, 0, 'one-shot');
  el.pause(); await settle(2);
  el.playPromiseDelayMs = 40;
  let s2 = 'pending';
  el.play().then(() => { s2 = 'resolved'; }, (e) => { s2 = e.name; });
  await new Promise((r) => setTimeout(r, 15));
  el.pause();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s2, 'AbortError');
});

test('fake: a playing still queued from an earlier play() does not resolve a later play()\'s promise', async () => {
  const { el, sb } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  el.playingDelayMs = 30;
  let s1 = 'pending', s2 = 'pending';
  el.play().then(() => { s1 = 'resolved'; }, (e) => { s1 = e.name; });
  el.pause(); await settle(2);
  assert.equal(s1, 'AbortError');
  el.playingDelayMs = 80;
  el.play().then(() => { s2 = 'resolved'; });
  let playing = 0; el.addEventListener('playing', () => playing++);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(playing, 1, 'the first call\'s queued playing');
  assert.equal(s2, 'pending', 'not resolved by it');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(playing, 2);
  assert.equal(s2, 'resolved');
});

test('fake: a pause() takes the pending play() promises when called; a play() right after keeps its own (late pause event)', async () => {
  const { el, sb } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  el.playingDelayMs = 30;
  let s1 = 'pending', s2 = 'pending';
  el.play().then(() => { s1 = 'resolved'; }, (e) => { s1 = e.name; });
  el.pauseEventDelayMs = 10;
  el.pause();
  el.playingDelayMs = 30;   // the second start comes after the late pause event
  el.play().then(() => { s2 = 'resolved'; }, (e) => { s2 = e.name; });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s1, 'AbortError', 'the paused play');
  assert.equal(s2, 'resolved', 'the play after the pause is not rejected by its late event');
});

test('fake: playCommitted (one-shot): a pause() after the call does not reject the promise, it resolves at the start', async () => {
  const { el, sb } = await setup();
  sb.appendBuffer(initAac({ sampleRate: SR, channels: 2, bitrate: 128000 })); await done(sb);
  sb.appendBuffer(seg(0, 47)); await done(sb); await settle(3);
  el.playCommitted = true; el.playingDelayMs = 20;
  let s1 = 'pending';
  el.play().then(() => { s1 = 'resolved'; }, (e) => { s1 = e.name; });
  el.pause();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s1, 'pending');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s1, 'resolved');
  assert.equal(el.playCommitted, false, 'one-shot');
});
