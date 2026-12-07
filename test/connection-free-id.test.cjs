const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const { freeConnectionId, slugify } = load('src/renderer/src/integrations/registryClient.ts');

test('taken 40-character connection ids leave room for the entire numeric suffix', () => {
  const base = 'a'.repeat(40);
  const taken = new Set([base]);
  for (let n = 2; n <= 10; n++) {
    const id = freeConnectionId(base, taken);
    assert.equal(id, base.slice(0, 39 - String(n).length) + '-' + n);
    assert.equal(slugify(id), id);
    taken.add(id);
  }
});

test('a clipped separator and an already numbered base give canonical free ids', () => {
  for (const seed of ['a'.repeat(37) + '-bc', 'a'.repeat(38) + '-2', 'A small label']) {
    const base = slugify(seed);
    assert.equal(freeConnectionId(seed, new Set()), base);
    const id = freeConnectionId(seed, new Set([base]));
    assert.notEqual(id, base);
    assert.equal(id, slugify(id));
  }
});
