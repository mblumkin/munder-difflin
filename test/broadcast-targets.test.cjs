'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { selectBroadcastTargets } = loadTs('src/shared/broadcast.ts');

const roster = {
  michael: {},
  dev1: {},
  // A worker on a hookless provider (`custom`): no hook bridge, no proxy.
  toby: {},
  prep: { isAssistant: true },
  creed: { archived: true }
};

test('a broadcast reaches every live agent except the sender', () => {
  const targets = selectBroadcastTargets(roster, 'michael');
  assert.deepEqual(targets.sort(), ['dev1', 'toby']);
});

test('the send-only prep assistant is never a broadcast target', () => {
  assert.ok(!selectBroadcastTargets(roster, 'michael').includes('prep'));
});

test('an archived agent (closed PTY tab) is skipped', () => {
  assert.ok(!selectBroadcastTargets(roster, 'michael').includes('creed'));
});

test('a hookless agent is included — direct mail already reaches it', () => {
  // Regression: fan-out used to gate on canReceiveInbox, so an agent on the
  // `custom` provider silently never heard a broadcast while a DIRECT message
  // to the same agent was delivered as a terminal work order.
  assert.ok(selectBroadcastTargets(roster, 'michael').includes('toby'));
});

test('the sender is excluded even when it is the only other agent', () => {
  assert.deepEqual(selectBroadcastTargets({ solo: {} }, 'solo'), []);
});

test('a missing registry entry is not a target', () => {
  const holes = { dev1: {}, ghost: undefined };
  assert.deepEqual(selectBroadcastTargets(holes, 'michael'), ['dev1']);
});

test('broadcast leaves a sleeping seat unwoken; direct mail still wakes it', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = require('./temp-dir.cjs')(path.join(require('node:os').tmpdir(), 'broadcast-sleep-'));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => root);
  hive.registry = () => ({ godId: 'god', agents: {
    god: {}, jim: { provider: 'codex' }, kevin: { provider: 'opencode', sleeping: true, archived: false }
  } });
  hive.appendLog = hive.commit = () => {};
  const wakes = [];
  hive.setDemandWake(id => wakes.push(id));
  hive.send({ to: 'broadcast', subject: 'floor update' }, 'god');
  assert.deepEqual(wakes, ['jim']);
  const inbox = path.join(root, 'hive', 'agents', 'kevin', 'inbox');
  assert.equal(fs.readdirSync(inbox).length, 1);
  assert.equal(hive.inbox('kevin')[0].to, 'broadcast');
  assert.equal(hive.hasInboxDemand('kevin', true), false);
  hive.send({ to: 'kevin', subject: 'direct request' }, 'god');
  assert.deepEqual(wakes, ['jim', 'kevin']);
  assert.equal(fs.readdirSync(inbox).length, 2);
  assert.equal(hive.hasInboxDemand('kevin', true), true);
});
