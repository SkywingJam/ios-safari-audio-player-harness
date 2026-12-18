import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAudio, FakeMediaSource, FRAME, installFakes } from './fakes.mjs';
import { makeFakePcm } from './pcm-fake.mjs';

const SR = 48000;
const POSITION = 1;
const SEEK_TARGET = 3;
const LONG_IDLE_MS = 30 * 60 * 1000;
const SOURCE_ERROR = 'pcm_unsupported';

installFakes({ sr: SR });
const { RouteDPlayer } = await import('../src/engine.js');

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function fakeClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10000 });
  t.mock.method(performance, 'now', () => Date.now());
  return async (ms) => {
    t.mock.timers.tick(ms);
    // Let encoding and fetch Promise callbacks run between timer ticks.
    await nextTurn();
  };
}

// The fake encoder stores a PCM sample in each AAC frame. Look ahead by two frames
// because the first sample of a real-audio fade-in can also be zero.
function sampleAt(el, sb) {
  const at = el.currentTime * SR;
  for (const [frame, sample] of sb.frames) {
    if (frame > at || frame + FRAME <= at) continue;
    const samples = [sample, sb.frames.get(frame + FRAME), sb.frames.get(frame + 2 * FRAME)];
    return samples.find((entry) => entry?.v)?.v ?? 0;
  }
}

function outputAt(el, sb) {
  if (el.paused || el.seeking || el.ended || el.readyState < 3) return 'none';
  const sample = sampleAt(el, sb);
  return sample === undefined ? 'none' : sample === 0 ? 'silence' : 'audio';
}

function externalPause(el) {
  // Queue the OS notification after any pause event already queued by the element.
  // When already paused, this models a delayed/duplicate notification.
  el.paused = true;
  setTimeout(() => {
    el.dispatchEvent(new Event('pause'));
    el._settlePlays(new DOMException('External pause', 'AbortError'));
  }, 0);
}

async function fixture(t, { twoTracks = false, sourceError = false } = {}) {
  const advance = fakeClock(t);
  const handlers = new Map();
  const media = { setActionHandler: (action, handler) => handlers.set(action, handler), setPositionState() {} };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: media });
  const tracks = twoTracks ? [1, 2] : [1];
  const fake = makeFakePcm({ 1: SR * (sourceError ? 80 : 6), 2: SR * 6 }, {
    offsets: { 1: 2 ** 20, 2: 2 ** 22 },
  });
  const player = new RouteDPlayer({
    tickMs: 1e7, drainMinSec: Infinity, aheadSec: 8,
    pcm: { fetch: fake.fetch, format: 'f32le' },
  });
  t.after(async () => {
    player.destroy();
    try { await advance(1); } finally { delete navigator.mediaSession; }
  });

  const load = player.setPlaylist(tracks.map((id) => ({ pcm: `/api/v1/files/${id}/pcm` })));
  await nextTurn();
  await advance(1);
  await load;
  const el = FakeAudio.last;
  const ms = FakeMediaSource.last;
  const sb = ms.sb;

  function snapshot() {
    const { status, paused } = player.state();
    return { status, paused, media: media.playbackState, element: el.paused ? 'paused' : 'running', output: outputAt(el, sb) };
  }

  async function until(condition, description) {
    for (let i = 0; i < 120; i++) {
      if (condition()) return;
      player.fill();
      await advance(1);
    }
    assert.fail(`${description}: ${JSON.stringify(snapshot())}`);
  }

  await until(() => player.state().ready && !sb.updating && !player.queue.length, 'initial buffer is ready');
  const play = player.play();
  await advance(1);
  await play;
  el._t = POSITION;
  assert.equal(outputAt(el, sb), 'audio', 'fixture starts with audible source data');

  function inject(action) {
    if (action === 'external pause') externalPause(el);
    else {
      const handler = handlers.get(action);
      assert.equal(typeof handler, 'function', `${action} registered with Media Session`);
      handler();
    }
  }

  return { advance, el, fake, inject, ms, player, sb, snapshot, until };
}

const playing = { status: 'playing', paused: false, media: 'playing', element: 'running', output: 'audio' };
const paused = { status: 'paused', paused: true, media: 'paused', element: 'paused', output: 'none' };
const silent = { ...paused, element: 'running', output: 'silence' };
const error = { ...paused, status: 'error' };

async function startSilence({ player, snapshot, until }) {
  player.pause();
  await until(() => snapshot().output === 'silence'
    && player.traceLog.some(({ type }) => type === 'silence.playing'), 'keep-alive starts');
  assert.deepEqual(snapshot(), silent);
  assert.equal(player.state().currentTime, POSITION);
}

const scenarios = [
  {
    name: 'while playing',
    outcomes: { pause: silent, play: playing, 'external pause': paused },
    todo: { pause: 'Keep-alive starts on the old audible buffer before the silent seek lands' },
  },
  {
    name: 'while user-paused keep-alive is playing',
    prepare: startSilence,
    outcomes: { pause: playing, play: playing, 'external pause': paused },
    position: POSITION,
  },
  {
    name: 'after keep-alive was interrupted',
    async prepare(f) {
      await startSilence(f);
      externalPause(f.el);
      await f.advance(800); // The route takeover's follow-up pause arrives about 0.8 s later.
      assert.ok(f.player.traceLog.some(({ type }) => type === 'silence.interrupted'));
      assert.deepEqual(f.snapshot(), paused);
      assert.equal(f.player.state().currentTime, POSITION);
    },
    outcomes: { pause: paused, play: playing, 'external pause': paused },
    position: POSITION,
  },
  {
    name: 'while the old track buffer is being removed',
    options: { twoTracks: true },
    async prepare({ el, player, sb }) {
      el.seekDelayMs = 30;
      assert.equal(await player.next(), true);
      assert.equal(player.state().index, 1);
      assert.ok(sb.removing && sb.frames.size > 0, 'old frames still exist during range removal');
      assert.ok(el.paused && player.resumePending, 'new track has not started');
    },
    outcomes: { pause: silent, play: playing, 'external pause': paused },
    position: 0,
  },
  {
    name: 'while a seek is still in progress',
    async prepare({ el, player, until }) {
      el.seekDelayMs = 30;
      player.seek(SEEK_TARGET);
      await until(() => el.seeking && player.resumePending, 'seek is awaiting seeked');
      assert.ok(el.paused);
      assert.equal(player.state().ready, false);
    },
    outcomes: { pause: silent, play: playing, 'external pause': paused },
    position: SEEK_TARGET,
  },
  {
    name: 'after the last track ends naturally',
    async prepare({ el, ms, player, sb, snapshot, until }) {
      await until(() => ms.readyState === 'ended' && !sb.updating, 'last track reaches EOS');
      el._t = sb.buffered.end(sb.buffered.length - 1);
      el.paused = true;
      el.ended = true;
      el.addEventListener('seeking', () => { el.ended = false; }, { once: true });
      el.dispatchEvent(new Event('pause'));
      el.dispatchEvent(new Event('ended'));
      await until(() => snapshot().output === 'silence', 'end-of-list keep-alive starts');
      assert.equal(player.state().ended, true);
      assert.deepEqual(snapshot(), silent);
    },
    outcomes: { pause: playing, play: playing, 'external pause': paused },
    position: 0,
    ended: true,
  },
  {
    name: 'after a fatal PCM segment error',
    options: { sourceError: true },
    async prepare({ fake, player, snapshot, until }) {
      fake.faults.next = { status: 422, code: SOURCE_ERROR };
      player.seek(60);
      await until(() => {
        player.tick();
        return player.state().status === 'error';
      }, 'fatal PCM error stops playback');
      assert.ok(fake.log.some(({ kind, status }) => kind === 'pcm' && status === 422));
      assert.equal(player.state().error, SOURCE_ERROR);
      assert.deepEqual(snapshot(), error);
    },
    outcomes: { pause: error, play: error, 'external pause': error },
    position: 60,
  },
  {
    name: 'as the third action of a rapid pause/play burst',
    async prepare({ advance, el, inject, player }) {
      el.seekDelayMs = 30;
      inject('pause');
      inject('play');
      await advance(2);
      assert.ok(el.paused && player.drain, 'third action arrives before the drain completes');
      assert.equal(player.state().paused, false, 'the middle play is still the latest intent');
    },
    outcomes: { pause: silent, play: playing, 'external pause': paused },
    position: POSITION,
    todo: { pause: 'The last pause starts keep-alive on the old audible buffer before the silent seek lands' },
  },
  {
    name: 'after 30 minutes without events past the keep-alive cap',
    async prepare(f) {
      await startSilence(f);
      await f.advance(600 * 1000);
      await f.advance(1); // Deliver the pause event caused by reaching the cap.
      assert.equal(f.player.state().keepAliveEnded, true);
      assert.deepEqual(f.snapshot(), paused);
      const traceLength = f.player.traceLog.length;
      const at = performance.now();
      await f.advance(LONG_IDLE_MS);
      assert.equal(performance.now() - at, LONG_IDLE_MS);
      assert.equal(f.player.traceLog.length, traceLength, 'no engine events during the simulated gap');
      assert.deepEqual(f.snapshot(), paused);
    },
    // The README does not specify the meaning of pause after the cap.
    outcomes: { pause: null, play: playing, 'external pause': paused },
    position: POSITION,
  },
];

for (const scenario of scenarios) {
  for (const [action, expected] of Object.entries(scenario.outcomes)) {
    test(`${scenario.name}: ${action}`, { todo: scenario.todo?.[action] }, async (t) => {
      const f = await fixture(t, scenario.options);
      await scenario.prepare?.(f);
      const injectedAt = performance.now();
      const before = f.snapshot();
      const transitions = [], starts = [];
      const sample = () => {
        const state = f.snapshot();
        if (JSON.stringify(state) !== JSON.stringify(transitions.at(-1)?.state)) {
          transitions.push({ ms: performance.now() - injectedAt, state });
        }
      };
      f.el.addEventListener('playing', () => {
        starts.push({ ms: performance.now() - injectedAt, at: f.el.currentTime, output: outputAt(f.el, f.sb) });
        sample();
      });
      f.player.addEventListener('statuschange', sample);
      f.inject(action);
      sample();
      for (let ms = 0; ms < 80; ms++) {
        f.player.fill();
        await f.advance(1);
        sample();
      }
      f.player.tick();
      sample();
      const after = f.snapshot();
      const state = f.player.state();
      t.diagnostic(JSON.stringify({ before, transitions, starts, after, position: state.currentTime, ended: state.ended }));
      if (expected) {
        assert.deepEqual(after, expected);
        assert.equal(transitions.some(({ state }) => state.output === 'audio'), expected.output === 'audio',
          'only a play request or the documented silence toggle may start audible samples');
        if (expected.output === 'audio' && before.output !== 'audio') {
          assert.ok(starts.some(({ output }) => output === 'audio'), 'playing fires on audible samples');
        }
      } else {
        // Assert state/output agreement without choosing a meaning for the capped pause.
        assert.deepEqual(after, after.paused ? paused : playing);
        if (after.paused) assert.ok(transitions.every(({ state }) => state.output !== 'audio'));
      }
      if (scenario.ended) assert.equal(state.ended, action === 'external pause');
      if (scenario.position !== undefined) {
        const expectedPosition = state.ended ? state.duration : scenario.position;
        assert.ok(Math.abs(state.currentTime - expectedPosition) < 0.05, 'the logical position survives the action');
      }
      if (scenario.options?.twoTracks && action === 'play') {
        assert.equal(state.index, 1);
        assert.ok(sampleAt(f.el, f.sb) > 0.2, 'the buffered PCM marker is from the new track');
        assert.ok(starts.every(({ at }) => at < 0.05), 'play only starts once the switch has landed');
      }
      if (scenario.position === SEEK_TARGET && action === 'play') {
        assert.ok(starts.every(({ at }) => Math.abs(at - SEEK_TARGET) < 0.05), 'play only starts once the seek has landed');
      }
      if (scenario.options?.sourceError) {
        assert.equal(state.error, SOURCE_ERROR);
        assert.ok(transitions.every(({ state }) => state.status === 'error' && state.media === 'paused'),
          'an exhausted source cannot report playing before a new load');
      }
    });
  }
}
