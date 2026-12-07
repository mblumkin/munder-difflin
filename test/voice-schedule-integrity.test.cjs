'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { voiceAction, voiceConfirm } = require('./load-ts.cjs')('src/main/realtimeActions.ts');

function fixture(writable = true) {
  const schedules = [{ id: 'week', label: 'Weekly report' }, { id: 'day', label: 'Daily report' }];
  let saves = 0;
  const deps = { hiveEnabled: () => true, hiveLog() {}, hiveRegistry: () => ({
    godId: 'boss', agents: { boss: { name: 'Michael' }, a: { name: 'Sam' }, b: { name: 'Sam' } }
  }), listMissions: () => schedules, saveMissions() { saves++; return writable; } };
  return { act: p => voiceAction(deps, p), confirm: () => voiceConfirm(deps, { phrase: 'confirm' }), saves: () => saves };
}

for (const args of [{ action: 'enable' }, { schedule: 'report', action: 'disable' }, { schedule: 'week', action: 'inspect' }, { schedule: 'week' }]) {
  test('rejects incomplete or ambiguous schedule edit ' + JSON.stringify(args), async () => {
    const f = fixture();
    assert.equal((await f.act({ verb: 'edit_schedule', ...args })).ok, false);
    assert.equal(f.saves(), 0);
  });
}

for (const to of ['missing-person', 'Sam']) {
  test('refuses unresolved schedule recipient ' + to, async () => {
    const f = fixture();
    assert.equal((await f.act({ verb: 'create_schedule', label: 'Review', prompt: 'Review notes', to })).ok, false);
    assert.equal((await f.confirm()).ok, false);
    assert.equal(f.saves(), 0);
  });
}

for (const action of ['create', 'enable', 'delete']) {
  test('reports a paused schedule save during ' + action, async () => {
    const f = fixture(false);
    let result = await f.act(action === 'create'
      ? { verb: 'create_schedule', label: 'Review', prompt: 'Review notes' }
      : { verb: 'edit_schedule', schedule: 'week', action });
    if (action !== 'enable') { assert.equal(result.needsConfirm, true); result = await f.confirm(); }
    assert.equal(result.ok, false);
    assert.match(result.spoken, /sav|writ/i);
    assert.equal(f.saves(), 1);
  });
}
