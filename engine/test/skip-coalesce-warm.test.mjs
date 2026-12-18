// skip-coalesce.test.mjs run again with warmPrevious on (README W10): every player those tests build gets
// { warmPrevious: true, warmMinAheadSec: 0 } on top of its own options (warmMinAheadSec 0 so that the warm can start on
// their short buffers). The last test checks that the option really was on for every player. Those tests call tick()
// rarely, so a warm starts at most about once in the whole run (timing-dependent, 0 or 1; printed, not asserted): this
// run shows that the option being on does not change the skip behaviour; warms during pending changes are covered by
// warm-previous.test.mjs (W3 pending, W5, W8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes } from './fakes.mjs';

installFakes({ sr: 48000, priming: 2112 });
const { RouteDPlayer } = await import('../src/engine.js');
const WARM = { warmPrevious: true, warmMinAheadSec: 0 };
const seen = { players: 0, on: 0, start: 0, ready: 0, hit: 0 };
/* The constructor assigns this.o once: the merged options pass through this setter. */
Object.defineProperty(RouteDPlayer.prototype, 'o', {
  configurable: true,
  get() { return undefined; },
  set(v) {
    seen.players++;
    Object.defineProperty(this, 'o', { value: Object.assign(v, WARM), writable: true, configurable: true, enumerable: true });
    if (this.o.warmPrevious === true) seen.on++;
  }
});
const log = RouteDPlayer.prototype.log;
RouteDPlayer.prototype.log = function (type, data) {
  if (type === 'warm.start') seen.start++;
  if (type === 'warm.ready') seen.ready++;
  if (type === 'jump' && data && data.hit === 'warm') seen.hit++;
  return log.call(this, type, data);
};

await import('./skip-coalesce.test.mjs');

test('skip-coalesce with warmPrevious on: the option was on for every player', () => {
  console.log('# skip-coalesce-warm: ' + JSON.stringify(seen));
  assert.ok(seen.players > 10, 'players built: ' + seen.players);
  assert.equal(seen.on, seen.players, 'all with warmPrevious on');
});
