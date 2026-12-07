'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const path = require('node:path');
const { readLogTail } = require('./load-ts.cjs')('src/main/integrationActivity.ts');

test('the activity window retains a whole first line and drops a partial one', async t => {
  const dir = tempDir(path.join(os.tmpdir(), 'activity-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log');
  const window = '☀first\nlast\n';
  fs.writeFileSync(file, 'older\n' + window);
  assert.equal(await readLogTail(file, Buffer.byteLength(window) - 1), 'last\n');
  assert.equal(await readLogTail(file, Buffer.byteLength(window)), window);
});
