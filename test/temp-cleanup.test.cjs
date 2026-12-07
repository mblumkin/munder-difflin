'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('temporary fixtures disappear even when a test process fails', () => {
  const result = spawnSync(process.execPath, ['-e', `
    const tempDir = require('./test/temp-dir.cjs');
    console.log(tempDir(require('node:path').join(require('node:os').tmpdir(), 'md-cleanup-')));
    throw new Error('intentional failure');
  `], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /intentional failure/);
  const dir = result.stdout.trim();
  assert.equal(path.dirname(dir), os.tmpdir());
  assert.equal(fs.existsSync(dir), false);
});

test('all test fixtures allocate temporary directories through the cleanup helper', () => {
  const directAllocation = /\bmkdtemp(?:Sync)?\b/;
  function inspect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) inspect(file);
      else if (/\.[cm]?js$/.test(file) && file !== __filename && file !== path.join(__dirname, 'temp-dir.cjs')) {
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), directAllocation, path.relative(__dirname, file));
      }
    }
  }
  inspect(__dirname);
});
