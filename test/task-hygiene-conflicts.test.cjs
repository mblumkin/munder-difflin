'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planSweep, applySweepPlan, TASK_HYGIENE_DEFAULTS, DAY_MS } = require('./load-ts.cjs')('src/shared/taskHygiene.ts');
const now = Date.UTC(2026, 11, 7);
const old = now - 30 * DAY_MS;
const plan = cards => planSweep(cards, TASK_HYGIENE_DEFAULTS, now);
test('ambiguous cards survive while unique cards archive and repaired ids resume', () => {
  const card = { id: 'dup', status: 'done', doneAt: old };
  const live = [card, { id: 'dup', status: 'doing' }, { ...card, id: 'unique' }];
  const sweep = plan(live);
  assert.deepEqual(sweep.duplicateIds, ['dup']);
  const result = applySweepPlan(live, [], sweep, new Date(now).toISOString());
  assert.deepEqual(result.live, live.slice(0, 2));
  assert.equal(result.archived, 1);
  assert.deepEqual(plan([card]).archive.map(row => row.id), ['dup']);
  const stalePlan = plan([card]);
  assert.equal(applySweepPlan(live, [], stalePlan, '').archived, 0);
});
test('overdue questions nag on open and reopened cards', () => {
  const card = { id: 'ask', status: 'done', doneAt: now, humanQA: [{ q: 'Which?', askedAt: old }] };
  assert.deepEqual(plan([card]).nags, []);
  for (const status of ['todo', 'doing', 'blocked']) {
    assert.deepEqual(plan([{ ...card, status }]).nags, [{ id: 'ask', days: 30 }]);
  }
});
