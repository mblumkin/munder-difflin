'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vm = require('node:vm');
const path = require('node:path');

const source = ts.createSourceFile('index.ts', fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const bodies = source.statements.filter(n => ts.isFunctionDeclaration(n) &&
  ['outstandingCardNotice', 'finalizeWorkerWorktree'].includes(n.name?.text)).map(n => n.getText(source)).join('\n');

for (const kept of [true, false]) {
  test('completion lists only the temp’s open assignments, branch kept=' + kept, async () => {
    const notices = [];
    let cards = [
      { id: 'T-1', status: 'doing' }, { id: 'T-2', status: 'blocked' },
      { id: 'T-3', status: 'done' }, { id: 'T-4', status: 'cancelled' }
    ].map(c => ({ ...c, assignee: 'worker' }));
    cards.push({ id: 'T-5', assignee: 'other', status: 'ready' });
    const finalize = vm.runInNewContext(ts.transpileModule(bodies + '\nfinalizeWorkerWorktree', {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText, {
      hive: { tasks: () => ({ tasks: cards }) }, unlinkWorktreeDeps: async () => ({ ok: true }),
      worktreeHasUnintegratedWork: async () => ({}), finalizeTempWorktree: async () => ({
        removed: true, branch: 'work', branchDeleted: !kept, ahead: kept ? 1 : 0
      }), informTempAsker: (...args) => notices.push(args), setWorkerHistoryWorktree() {},
      notifyWorkerHistoryUpdated() {}, noteCloneSource() {}, gcRefusedWorktrees: new Set(),
      preservedWorktrees: new Map(), workerScratchDir: () => null
    });
    const run = () => finalize('worktree', 'repo', { workerId: 'worker', from: 'god', result: 'done' });
    await run();
    assert.equal(notices.length, 1);
    assert.deepEqual(notices[0][2].match(/T-\d+/g), ['T-1', 'T-2']);
    if (kept) assert.match(notices[0][2], /branch work/);
    notices.length = 0;
    cards = [];
    await run();
    assert.equal(notices.length, kept ? 1 : 0);
  });
}
