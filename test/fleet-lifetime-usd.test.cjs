'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTempDir = require('./temp-dir.cjs');
const loadTs = require('./load-ts.cjs');
const { writeFleet } = loadTs('src/core/fleet.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

test('usd is the lifetime cost, never less than the running session, and null before the ledger is read', () => {
  const lifetime = { veteran: 500, hired: 0, cold: null };
  const session = { veteran: 20, hired: 3, cold: 7 };
  let rows;
  writeFleet({
    hive: { enabled: () => true, root: () => null, inboxBacklog: () => 0,
      registry: () => ({ agents: { veteran: {}, hired: {}, cold: {}, pam: { provider: 'codex' } } }),
      writeFleetSnapshot: snapshot => { rows = snapshot.agents; } },
    telemetry: { snapshot: () => ({ spans: {}, usage: Object.entries(session).map(([agentId, usd]) =>
      ({ agentId, usd, ts: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })) }) },
    costTotals: { usdFor: id => lifetime[id] ?? (id === 'pam' ? 0 : null) },
    contextFor: () => undefined, breaker: { levelFor: () => 'healthy' }, floor: () => 'ready', hookHealth: () => ({}),
    codexUsageFor: () => undefined, codexLimitsFor: () => undefined
  });
  const usd = Object.fromEntries(rows.map(r => [r.id, r.usd]));
  assert.deepEqual(usd, { veteran: 500, hired: 3, cold: null, pam: 0 });
});

test('the live roster says a cost is unknown instead of leaving it out', () => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-roster-usd-'));
  fs.mkdirSync(path.join(home, 'hive'));
  fs.writeFileSync(path.join(home, 'hive', 'fleet.json'),
    JSON.stringify({ ts: Date.now(), agents: [{ id: 'cold', usd: null, sessionUsd: 7 }, { id: 'warm', usd: 500 }] }));
  const roster = new HiveManager(() => home).rosterContext();
  assert.match(roster, /cold \([^)]*cost unknown\)/);
  assert.match(roster, /warm \([^)]*\$500\.00\)/);
});
