'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const path = require('node:path');
const { tailLines } = require('./load-ts.cjs')('src/main/tailLines.ts');

test('trailing blank chunks do not hide the last nonempty log lines', t => {
  const dir = tempDir(path.join(os.tmpdir(), 'tail-lines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log');
  const long = '☀'.repeat(30000);
  fs.writeFileSync(file, ['older', long, '  last  ', '\u3000', '\n'.repeat(65536)].join('\n'));
  assert.deepEqual(tailLines(file, 2), [long, '  last  ']);
});
