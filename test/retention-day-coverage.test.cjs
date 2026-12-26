'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planReap, retentionSummary, RETENTION_POLICIES } = require('./load-ts.cjs')('src/shared/retention.ts');
test('fresh backups cover yesterday while the daily quota protects an earlier day', () => {
  const midnight = new Date(2026, 11, 7).getTime();
  const files = [5000, -5000, -120000, -86401000].map((offset, i) => ({ name: String(i), mtimeMs: midnight + offset }));
  assert.deepEqual(planReap(files, { kind: 'count', max: 1, keepDailyDays: 1, minAgeMs: 60000 }, midnight + 10000),
    { keep: ['0', '1', '3'], drop: ['2'] });
});
test('the summary distinguishes clean, all refused, mixed and trimmed stores', () => {
  const clean = { id: 'a', label: 'A', removed: 0, freedBytes: 0 };
  const refused = { ...clean, id: 'b', label: 'B', refused: 'unreadable' };
  const trimmed = { ...clean, removed: 2, freedBytes: 12 };
  assert.match(retentionSummary([clean]), /inside its limit/);
  for (const outcomes of [[refused], [clean, refused], [trimmed, refused]]) {
    assert.match(retentionSummary(outcomes), /B: skipped, unreadable/);
    assert.doesNotMatch(retentionSummary(outcomes), /Every store/);
  }
  assert.match(retentionSummary([clean, refused]), /1 checked store is inside/);
  assert.match(retentionSummary([trimmed, refused]), /Trimmed 1 store/);
});
test('every retention policy carries the reason for its number', () => {
  const policies = Object.entries(RETENTION_POLICIES);
  assert.ok(policies.length > 0);
  for (const [key, policy] of policies) assert.ok(typeof policy.why === 'string' && policy.why.trim(), `${key} has no why`);
});
