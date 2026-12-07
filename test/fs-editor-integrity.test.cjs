'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const { writeFileText, readFileText, renameIn } = require('./load-ts.cjs')('src/main/fs.ts');
const workspace = () => tempDir(path.join(os.tmpdir(), 'editor-save-'));

for (const failure of ['writeFile', 'close']) {
  test('editor preserves original bytes and removes staged file on ' + failure + ' failure', async t => {
    const root = workspace(), dest = path.join(root, 'notes');
    await fs.writeFile(dest, 'original');
    const open = fs.open;
    t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      if (args[1] === 'wx' || (Number(args[1]) & (constants.O_TRUNC | constants.O_EXCL))) {
        const close = handle.close.bind(handle);
        handle[failure] = async () => {
          if (failure === 'close') await close();
          throw Object.assign(Error('fixture disk failure'), { code: 'ENOSPC' });
        };
      }
      return handle;
    });
    const result = await writeFileText(root, 'notes', 'replacement');
    assert.equal(result.ok, false);
    assert.equal(await fs.readFile(dest, 'utf8'), 'original');
    assert.deepEqual(await fs.readdir(root), ['notes']);
  });
}

test('rename refuses a destination whose stat failed with EIO', async t => {
  const root = workspace();
  await fs.writeFile(path.join(root, 'a'), 'first');
  await fs.writeFile(path.join(root, 'b'), 'second');
  const stat = fs.stat;
  t.mock.method(fs, 'stat', (file, ...args) => {
    if (path.basename(file) === 'b') throw Object.assign(Error('destination unavailable'), { code: 'EIO' });
    return stat(file, ...args);
  });
  assert.equal((await renameIn(root, 'a', 'b')).ok, false);
  assert.equal(await fs.readFile(path.join(root, 'a'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(root, 'b'), 'utf8'), 'second');
});

test('editor refuses Latin-1 and preserves valid UTF-8 including a BOM and the existing mode', async () => {
  const root = workspace(), file = path.join(root, 'text');
  await fs.writeFile(file, Buffer.from([0xe9]));
  const result = await readFileText(root, 'text');
  assert.equal(result.ok, false);
  assert.match(result.error, /UTF-8/i);
  const text = '\ufeffcafé';
  await fs.writeFile(file, text);
  await fs.chmod(file, 0o750);
  const read = await readFileText(root, 'text');
  assert.equal(read.content, text);
  assert.equal((await writeFileText(root, 'text', read.content + '!')).ok, true);
  assert.equal(await fs.readFile(file, 'utf8'), text + '!');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o750);
});
