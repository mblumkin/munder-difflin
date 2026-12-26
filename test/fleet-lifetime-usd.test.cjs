'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { writeFleet } = loadTs('src/core/fleet.ts');

test('usd is the lifetime cost, and never less than the running session', () => {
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
  assert.deepEqual(usd, { veteran: 500, hired: 3, cold: 7, pam: 0 });
});
