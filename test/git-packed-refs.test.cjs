'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const load = require('./load-ts.cjs');
const { publishPackedRefs, finishPackedRefsSync, packedRefsSnapshot } = load('src/shared/gitPackedRefs.ts');

function syncPackedRefs(...args) {
  return finishPackedRefsSync(publishPackedRefs(...args));
}

function fixture() {
  const root = tempDir(path.join(os.tmpdir(), 'md-packed-'));
  const real = path.join(root, 'packed-refs');
  const mine = path.join(root, 'snapshot');
  const initial = Buffer.from('old');
  fs.writeFileSync(real, initial);
  fs.writeFileSync(mine, initial);
  return { real, mine, sync: (platform = 'win32') => syncPackedRefs(fs, platform, real, mine, initial, packedRefsSnapshot) };
}
test('unchanged private snapshot leaves a newer real ref and its lock alone', () => {
  const { real, sync } = fixture();
  fs.writeFileSync(real, 'new');
  fs.writeFileSync(real + '.lock', 'another writer');
  sync();
  assert.equal(fs.readFileSync(real, 'utf8'), 'new');
  assert.equal(fs.readFileSync(real + '.lock', 'utf8'), 'another writer');
});
test('a private mutation observes the git lock and checks for conflict under it', () => {
  const { real, mine, sync } = fixture();
  fs.writeFileSync(mine, 'packed after gc');
  fs.writeFileSync(real + '.lock', 'writer');
  assert.throws(sync, /EEXIST/);
  fs.unlinkSync(real + '.lock');
  fs.writeFileSync(real, 'concurrent ref');
  assert.throws(sync, /changed/);
  assert.equal(fs.readFileSync(real, 'utf8'), 'concurrent ref');
  assert.ok(!fs.existsSync(real + '.lock'));
});
test('a committed private update, creation or deletion reaches the real file', () => {
  const { real, mine, sync } = fixture();
  fs.writeFileSync(mine, 'packed after gc');
  sync('darwin');
  assert.equal(fs.readFileSync(real, 'utf8'), 'old');
  sync();
  assert.equal(fs.readFileSync(real, 'utf8'), 'packed after gc');
  fs.unlinkSync(mine);
  syncPackedRefs(fs, 'win32', real, mine, Buffer.from('packed after gc'), packedRefsSnapshot);
  assert.ok(!fs.existsSync(real));
  fs.writeFileSync(mine, 'first packed ref');
  syncPackedRefs(fs, 'win32', real, mine, null, packedRefsSnapshot);
  assert.equal(fs.readFileSync(real, 'utf8'), 'first packed ref');
});
test('a transient lock is retried before publishing the private change', () => {
  const { real, mine } = fixture();
  fs.writeFileSync(mine, 'new private ref');
  fs.writeFileSync(real + '.lock', 'writer');
  let attempts = 0;
  const fixtureFs = { ...fs, openSync(file, flags) {
    if (file === real + '.lock' && ++attempts === 2) fs.unlinkSync(file);
    return fs.openSync(file, flags);
  } };
  syncPackedRefs(fixtureFs, 'win32', real, mine, Buffer.from('old'), packedRefsSnapshot);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(real, 'utf8'), 'new private ref');
});
