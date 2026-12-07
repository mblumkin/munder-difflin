'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { renameIn } = require('./load-ts.cjs')('src/main/fs.ts');

for (const leaf of ['', '.', '..', 'sub/..', 'sub/.', '/']) {
  for (const source of [true, false]) {
    test('rename refuses ' + JSON.stringify(leaf) + ' as ' + (source ? 'source' : 'destination') + ' before resolving paths', async t => {
      const lookup = t.mock.method(fs, 'realpath', () => { throw Error('unexpected filesystem lookup'); });
      const result = await renameIn('/fixture', source ? leaf : 'file', source ? 'file' : leaf);
      assert.deepEqual(result, { ok: false, error: 'path escapes root' });
      assert.equal(lookup.mock.callCount(), 0);
    });
  }
}
