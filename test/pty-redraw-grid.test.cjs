'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PtyManager } = require('./load-ts.cjs')('src/main/pty.ts');

function terminal() {
  const manager = new PtyManager();
  const sizes = [];
  const proc = {
    cols: 80, rows: 24,
    resize(cols, rows) {
      this.cols = cols;
      this.rows = rows;
      sizes.push([cols, rows]);
    }
  };
  manager.sessions.set('p', { proc, resizeRevision: 0 });
  return { manager, proc, sizes };
}

test('a fit matching the temporary redraw grid wins', async () => {
  const { manager, proc } = terminal();
  const redraw = manager.redraw('p');
  assert.equal(proc.rows, 23);
  assert.equal(manager.resize('p', 80, 23).ok, true);
  assert.equal((await redraw).ok, true);
  assert.equal(proc.rows, 23);
});

test('overlapping redraws share one resize and restore', async () => {
  const { manager, proc, sizes } = terminal();
  const results = await Promise.all([manager.redraw('p'), manager.redraw('p')]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  assert.equal(proc.rows, 24);
  assert.deepEqual(sizes, [[80, 23], [80, 24]]);
});
