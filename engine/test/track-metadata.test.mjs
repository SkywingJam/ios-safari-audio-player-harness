// setTrackMetadata(index, meta): the public way to update a playlist item's title / artist / album / artwork (a cover
// that arrives after playback started). The current track's Media Session metadata is rewritten at once (lock-screen
// hint rules kept); nothing depends on the caller sharing arrays with the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes, settle, FakeAudio } from './fakes.mjs';
import { makeFakePcm } from './pcm-fake.mjs';

const SR = 48000, PR = 2112;
installFakes({ sr: SR, priming: PR });
const { RouteDPlayer } = await import('../src/engine.js');

const PCM_FAST = { format: 'f32le', retryAfterCapMs: 20, retryMaxMs: 30 };
const live = new Set();
let ms = null;
test.beforeEach(() => {
  const writes = [];
  ms = { writes, _m: null, playbackState: 'none', setActionHandler() {}, setPositionState() {},
    get metadata() { return this._m; }, set metadata(m) { this._m = m; writes.push(m && Object.assign({}, m)); } };
  Object.defineProperty(globalThis.navigator, 'mediaSession', { value: ms, configurable: true });
  globalThis.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
});
test.afterEach(() => {
  for (const p of live) p.destroy();
  live.clear();
  delete globalThis.navigator.mediaSession; delete globalThis.MediaMetadata;
});
const wait = async (p, cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) assert.fail('condition not reached'); p.fill(); await new Promise((r) => setTimeout(r, 3)); }
};
const ART = (n) => [{ src: 'blob:cover-' + n, sizes: '512x512', type: 'image/jpeg' }];

async function list(opts = {}, ids = [1, 2, 3]) {
  const files = {}; for (const id of [1, 2, 3, 4]) files[id] = SR * 20;
  const fake = makeFakePcm(files, { delayMs: opts.delayMs });
  const p = new RouteDPlayer(Object.assign({ tickMs: 1e7, priming: PR, pcm: Object.assign({ fetch: fake.fetch }, PCM_FAST) }, opts.player || {}));
  live.add(p);
  const items = ids.map((id) => ({ pcm: '/api/v1/files/' + id + '/pcm', title: 'T' + id, artist: 'A', album: 'B', artwork: [] }));
  await p.setPlaylist(items);
  return { p, items, fake };
}

test('current track: artwork set later is written to the Media Session at once; title and the rest unchanged', async () => {
  const { p, items } = await list();
  const before = ms.writes.length;
  assert.deepEqual(ms.metadata.artwork, []);
  assert.equal(p.setTrackMetadata(0, { artwork: ART(1) }), true);
  assert.equal(ms.writes.length, before + 1, 'one metadata write');
  assert.deepEqual(ms.metadata.artwork, ART(1));
  assert.equal(ms.metadata.title, 'T1'); assert.equal(ms.metadata.artist, 'A'); assert.equal(ms.metadata.album, 'B');
  assert.deepEqual(items[0].artwork, [], 'the caller\'s item is not modified');
});

test('no shared arrays: the engine keeps its own copy of the artwork it was given', async () => {
  const { p } = await list();
  const mine = ART(1);
  p.setTrackMetadata(0, { artwork: mine });
  mine.push({ src: 'blob:other' }); mine[0].src = 'blob:changed';
  p.setTrackMetadata(0, { title: 'T1b' });           // rewrites from the engine's copy
  assert.deepEqual(ms.metadata.artwork, ART(1));
  assert.equal(ms.metadata.title, 'T1b');
});

test('title / artist / album; null or undefined clears a field; other keys (pcm, url) are not taken', async () => {
  const { p } = await list();
  p.setTrackMetadata(0, { title: 'N', artist: 'M', album: 'L', pcm: '/api/v1/files/4/pcm', url: 'x' });
  assert.equal(ms.metadata.title, 'N'); assert.equal(ms.metadata.artist, 'M'); assert.equal(ms.metadata.album, 'L');
  assert.equal(p.tracks[0].pcm, '/api/v1/files/1/pcm');
  assert.equal(p.tracks[0].url, undefined);
  p.setTrackMetadata(0, { artist: null, album: undefined });
  assert.equal(ms.metadata.artist, ''); assert.equal(ms.metadata.album, ''); assert.equal(ms.metadata.title, 'N');
});

test('another track: stored, no metadata write now; written when that track becomes current', async () => {
  const { p } = await list();
  const before = ms.writes.length;
  assert.equal(p.setTrackMetadata(2, { artwork: ART(3), title: 'T3x' }), true);
  assert.equal(ms.writes.length, before, 'no write for a track that is not current');
  await p.jumpTo(2);
  assert.equal(ms.metadata.title, 'T3x');
  assert.deepEqual(ms.metadata.artwork, ART(3));
});

test('a pending track change: the target\'s update waits for the commit; the current track\'s is written', async () => {
  const { p } = await list({ delayMs: (u) => (/files\/3\/pcm\/info/.test(u) ? 60 : 0) });
  const r = p.jumpTo(2);
  assert.equal(p.state().pendingIndex, 2);
  const before = ms.writes.length;
  p.setTrackMetadata(2, { artwork: ART(3) });
  assert.equal(ms.writes.length, before, 'the lock screen still shows the playing track');
  p.setTrackMetadata(0, { artwork: ART(1) });
  assert.equal(ms.writes.length, before + 1);
  assert.deepEqual(ms.metadata.artwork, ART(1));
  await r;
  assert.deepEqual(ms.metadata.artwork, ART(3));
});

test('lock-screen hint on: the rewrite keeps the hint layout (hint title, track title on the second line)', async () => {
  const { p } = await list({ player: { lockHint: 'HINT', pauseKeepAlive: false } });
  const el = FakeAudio.last;
  await wait(p, () => p.appendedEnd >= 5 * SR && !p.queue.length);
  p.play();
  await wait(p, () => !el.paused && !el.seeking && !p.resumePending);
  p.pause();
  assert.equal(p.lockHintOn, true);
  assert.equal(ms.metadata.title, 'HINT');
  p.setTrackMetadata(0, { artwork: ART(1), title: 'T1b' });
  assert.equal(ms.metadata.title, 'HINT'); assert.equal(ms.metadata.artist, 'T1b');
  assert.deepEqual(ms.metadata.artwork, ART(1));
  assert.equal(p.lockHintOn, true);
  p.play();
  assert.equal(ms.metadata.title, 'T1b', 'back to the normal layout with the new data');
  assert.deepEqual(ms.metadata.artwork, ART(1));
});

test('out of range, not an integer, destroyed: false, nothing written, nothing thrown', async () => {
  const { p } = await list();
  const before = ms.writes.length, snap = JSON.stringify(p.tracks);
  for (const i of [-1, 3, 1.5, NaN, Infinity, '0', null, undefined]) assert.equal(p.setTrackMetadata(i, { title: 'X' }), false, String(i));
  assert.equal(p.setTrackMetadata(0, null), false);
  assert.equal(p.setTrackMetadata(0, 'x'), false);
  assert.equal(ms.writes.length, before);
  assert.equal(JSON.stringify(p.tracks), snap);
  p.destroy();                                         // (destroy itself clears the metadata: one write)
  const n = ms.writes.length;
  assert.equal(p.setTrackMetadata(0, { title: 'X' }), false);
  assert.equal(ms.writes.length, n);
});

test('while a new playlist opens: the new list\'s item is updated without a write; the load writes it', async () => {
  const { p } = await list({ delayMs: (u) => (/files\/4\/pcm\/info/.test(u) ? 60 : 0) });
  const loading = p.setPlaylist([{ pcm: '/api/v1/files/4/pcm', title: 'T4', artwork: [] }]);
  const before = ms.writes.length;
  assert.equal(p.setTrackMetadata(0, { artwork: ART(4) }), true);
  assert.equal(p.setTrackMetadata(1, { artwork: ART(9) }), false, 'the new list has one item');
  assert.equal(ms.writes.length, before, 'no current track: nothing written');
  await loading;
  assert.equal(ms.metadata.title, 'T4');
  assert.deepEqual(ms.metadata.artwork, ART(4));
});

test('mediaSession: false: the item is updated, the Media Session is not touched', async () => {
  const { p } = await list({ player: { mediaSession: false } });
  const before = ms.writes.length;
  assert.equal(p.setTrackMetadata(0, { artwork: ART(1) }), true);
  assert.equal(ms.writes.length, before);
  assert.deepEqual(p.tracks[0].artwork, ART(1));
});

test('artwork entries are copied as MediaImage fields (src, sizes, type); entries without a src string are dropped', async () => {
  const { p } = await list();
  p.setTrackMetadata(0, { artwork: [{ src: 'blob:a', sizes: '1x1', type: 'image/png', extra: 1 }, { sizes: '2x2' }, null, 'blob:b'] });
  assert.deepEqual(ms.metadata.artwork, [{ src: 'blob:a', sizes: '1x1', type: 'image/png' }]);
  p.setTrackMetadata(0, { artwork: 'nonsense' });
  assert.deepEqual(ms.metadata.artwork, [], 'not an array: cleared');
  await settle(2);
});

test('a trace listener that replaces the playlist during the call: no stale (blank) metadata write afterwards', async () => {
  const { p } = await list({ delayMs: (u) => (/files\/4\/pcm\/info/.test(u) ? 60 : 0) });
  let loading = null;
  const onTrace = (e) => { if (e.detail.type === 'track.meta' && !loading) loading = p.setPlaylist([{ pcm: '/api/v1/files/4/pcm', title: 'T4' }]); };
  p.addEventListener('trace', onTrace);
  const before = ms.writes.length;
  const r = p.setTrackMetadata(0, { artwork: ART(1) });
  p.removeEventListener('trace', onTrace);
  assert.ok(loading, 'the listener reloaded');
  assert.equal(p.state().index, -1);
  const written = ms.writes.slice(before);
  assert.ok(!written.some((m) => m && m.title === '' && m.artist === ''), 'blank metadata written: ' + JSON.stringify(written));
  assert.equal(typeof r, 'boolean');
  await loading;
  assert.equal(ms.metadata.title, 'T4');
});
