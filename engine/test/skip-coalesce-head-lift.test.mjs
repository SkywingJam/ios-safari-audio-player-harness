// skip-coalesce.test.mjs run again with seekHead on and its head lifted at the element's 'playing' (README S12, as S9 does
// for seekHead), with diagResumeWork and warmPrevious: every player those tests build gets { seekHead: true,
// seekHeadLift: 'playing', diagResumeWork: true, warmPrevious: true, warmMinAheadSec: 0 } on top of its own options.
// The last test checks that the option really was on for every player and accounts for every head: each one set is
// either lifted (a head.lift record) or still set when its run was closed (replaced by a newer run of the same player, or
// the player torn down), never both, never lost. This run shows that the option does not change the skip behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakes } from './fakes.mjs';

installFakes({ sr: 48000, priming: 2112 });
const { RouteDPlayer } = await import('../src/engine.js');
const ON = { seekHead: true, seekHeadLift: 'playing', diagResumeWork: true, warmPrevious: true, warmMinAheadSec: 0 };
const seen = { players: 0, on: 0, heads: 0, lifts: {}, closedReplaced: 0, closedTeardown: 0, doubleLift: 0 };
const open = new Set();   // runs whose head is set, not lifted and not closed yet
/* The constructor assigns this.o once: the merged options pass through this setter. */
Object.defineProperty(RouteDPlayer.prototype, 'o', {
  configurable: true,
  get() { return undefined; },
  set(v) {
    seen.players++;
    Object.defineProperty(this, 'o', { value: Object.assign(v, ON), writable: true, configurable: true, enumerable: true });
    if (this.o.seekHead === true && this.o.seekHeadLift === 'playing') seen.on++;
  }
});
const log = RouteDPlayer.prototype.log;
RouteDPlayer.prototype.log = function (type, data) {
  if (type === 'restart' && data && data.head) { seen.heads++; open.add(this.run); }   // logged once the new run has its head
  if (type === 'head.lift') seen.lifts[data.why] = (seen.lifts[data.why] || 0) + 1;
  return log.call(this, type, data);
};
const liftHead = RouteDPlayer.prototype.liftHead;
RouteDPlayer.prototype.liftHead = function (run, why) {
  if (run && run.head) { if (!open.delete(run)) seen.doubleLift++; }
  return liftHead.call(this, run, why);
};
const closeRun = RouteDPlayer.prototype.closeRun;
RouteDPlayer.prototype.closeRun = function (run) {
  if (run && open.delete(run)) seen[this.destroyed ? 'closedTeardown' : 'closedReplaced']++;   // destroy() tears down; otherwise a newer run replaces it
  return closeRun.call(this, run);
};

await import('./skip-coalesce.test.mjs');

test('skip-coalesce with seekHead on and seekHeadLift playing: the options were on for every player; every head set was lifted or closed with its run', () => {
  const lifted = Object.values(seen.lifts).reduce((a, b) => a + b, 0);
  console.log('# skip-coalesce-head-lift: ' + JSON.stringify(seen) + ' open ' + open.size);
  assert.ok(seen.players > 10, 'players built: ' + seen.players);
  assert.equal(seen.on, seen.players, 'all with seekHead on, lifted at playing');
  assert.ok(!seen.lifts.resume, 'no lift at the resume itself');
  assert.ok(seen.heads > 0, 'heads set: ' + seen.heads);
  assert.equal(seen.doubleLift, 0);
  assert.equal(open.size, 0, 'heads neither lifted nor closed');
  assert.equal(seen.heads, lifted + seen.closedReplaced + seen.closedTeardown);
});
