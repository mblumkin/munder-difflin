const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const temp = require('./temp-dir.cjs');
const { writeMemoryGate } = require('./load-ts.cjs')('src/main/memoryGate.ts');

test('refresh repairs a non-executable launcher without rewriting files or broadening private modes', { skip: process.platform === 'win32' }, () => {
  const dir = temp(path.join(os.tmpdir(), 'memory-launcher-'));
  const bin = path.join(dir, 'fixture-bin');
  fs.writeFileSync(bin, '#!/bin/sh\necho ran\n', { mode: 0o755 });
  const install = () => writeMemoryGate(dir, bin);
  install();
  const launcher = path.join(dir, 'md-memory');
  const others = ['md-memory-gate.py', 'md-memory.lock'].map(file => path.join(dir, file));
  for (const file of others) fs.chmodSync(file, 0o600);
  for (const mode of [0o644, 0o600]) {
    fs.chmodSync(launcher, mode);
    fs.utimesSync(launcher, 1, 1);
    install();
    assert.equal(execFileSync(launcher, { encoding: 'utf8' }).trim(), 'ran');
    assert.equal(fs.statSync(launcher).mtimeMs, 1000);
    if (mode === 0o600) assert.equal(fs.statSync(launcher).mode & 0o777, 0o700);
    for (const file of others) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});
