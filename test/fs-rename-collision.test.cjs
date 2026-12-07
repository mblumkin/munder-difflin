'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const { renameIn } = require('./load-ts.cjs')('src/main/fs.ts');

for (const directory of [false, true]) {
  test('rename preserves a concurrently created ' + (directory ? 'directory' : 'file'), async t => {
    const root = await fs.realpath(tempDir(path.join(os.tmpdir(), 'rename-collision-')));
    const from = path.join(root, 'from'), to = path.join(root, 'to');
    if (directory) await fs.mkdir(from);
    await fs.writeFile(directory ? path.join(from, 'content') : from, 'source');
    const stat = fs.stat;
    let occupant;
    t.mock.method(fs, 'stat', async (...args) => {
      try { return await stat(...args); }
      catch (error) {
        if (args[0] === to && error.code === 'ENOENT' && !occupant) {
          if (directory) await fs.mkdir(to);
          else await fs.writeFile(to, 'other');
          occupant = await stat(to);
        }
        throw error;
      }
    });
    const result = await renameIn(root, 'from', 'to');
    assert.equal(result.ok, false);
    assert.ok(occupant);
    assert.equal((await stat(to)).ino, occupant.ino);
    assert.equal(await fs.readFile(directory ? path.join(from, 'content') : from, 'utf8'), 'source');
    if (directory) assert.deepEqual(await fs.readdir(to), []);
    else assert.equal(await fs.readFile(to, 'utf8'), 'other');
    await fs.rename(to, path.join(root, 'other'));
    assert.equal((await renameIn(root, 'from', 'to')).ok, true);
    assert.equal(await fs.readFile(directory ? path.join(to, 'content') : to, 'utf8'), 'source');
  });
}

test('failed directory rename releases its empty reservation', async t => {
  const root = tempDir(path.join(os.tmpdir(), 'rename-failure-'));
  await fs.mkdir(path.join(root, 'from'));
  t.mock.method(fs, 'rename', async () => { throw Object.assign(Error('busy'), { code: 'EBUSY' }); });
  assert.equal((await renameIn(root, 'from', 'to')).ok, false);
  assert.deepEqual(await fs.readdir(root), ['from']);
});

for (const dangling of [true, false]) {
  test('moves the symlink entry, dangling=' + dangling, async () => {
    const root = tempDir(path.join(os.tmpdir(), 'move-link-'));
    if (!dangling) await fs.writeFile(path.join(root, 'target'), 'untouched');
    await fs.symlink('target', path.join(root, 'old'));
    assert.equal((await renameIn(root, 'old', 'new')).ok, true);
    assert.equal(await fs.readlink(path.join(root, 'new')), 'target');
    await assert.rejects(fs.lstat(path.join(root, 'old')), { code: 'ENOENT' });
    if (!dangling) assert.equal(await fs.readFile(path.join(root, 'target'), 'utf8'), 'untouched');
  });
}

for (const collision of [false, true]) {
  test('filesystem without hard links, competing destination=' + collision, async t => {
    const root = tempDir(path.join(os.tmpdir(), 'move-no-links-'));
    const from = path.join(root, 'old'), to = path.join(root, 'new');
    await fs.writeFile(from, 'original');
    t.mock.method(fs, 'link', async () => {
      if (collision) await fs.writeFile(to, 'concurrent');
      throw Object.assign(Error('unsupported'), { code: 'ENOTSUP' });
    });
    const result = await renameIn(root, 'old', 'new');
    assert.equal(result.ok, !collision);
    if (collision) assert.equal(result.error, 'already exists');
    assert.equal(await fs.readFile(to, 'utf8'), collision ? 'concurrent' : 'original');
    if (collision) assert.equal(await fs.readFile(from, 'utf8'), 'original');
    else await assert.rejects(fs.lstat(from), { code: 'ENOENT' });
  });
}
