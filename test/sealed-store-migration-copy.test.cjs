'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDir = require('./temp-dir.cjs');
const { createSealedStore } = require('./load-ts.cjs')('src/main/sealedStore.ts');

for (const failure of ['short writes', 'zero progress', 'error after partial write']) {
  test('migration backup handles ' + failure, t => {
    const dir = tempDir(path.join(os.tmpdir(), 'migration-copy-'));
    const secretsFile = path.join(dir, 'secrets.json');
    const backup = secretsFile + '.before-seal';
    const original = JSON.stringify({ example: Buffer.from('fixture value').toString('base64') });
    fs.writeFileSync(secretsFile, original);
    const host = { available: () => true, encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() };
    const store = createSealedStore({ secretsFile, keyFile: path.join(dir, 'key'), cipher: () => host });
    let backupFd, calls = 0;
    const open = fs.openSync, write = fs.writeSync, close = fs.closeSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === backup && args[0] === 'wx') backupFd = fd;
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fd === backupFd) backupFd = undefined;
      return close(fd);
    });
    t.mock.method(fs, 'writeSync', (fd, bytes, ...args) => {
      if (fd !== backupFd) return write(fd, bytes, ...args);
      calls++;
      if (calls > 1 && failure === 'zero progress') return 0;
      if (calls > 1 && failure === 'error after partial write') throw Error('disk full');
      const [offset = 0, length = bytes.length - offset, position = null] = args;
      return write(fd, bytes, offset, Math.min(3, length), position);
    });
    const result = store.move({ appKeyFiles: [], sinkOf: () => ({ kind: 'none' }) });
    if (failure === 'short writes') {
      assert.equal(result.skipped, undefined);
      assert.equal(fs.readFileSync(backup, 'utf8'), original);
      assert.ok(calls > 1);
    } else {
      assert.equal(result.skipped, 'copy-failed');
      assert.equal(fs.readFileSync(secretsFile, 'utf8'), original);
      assert.equal(fs.existsSync(backup), false);
    }
  });
}
