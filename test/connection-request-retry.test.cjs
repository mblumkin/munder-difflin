'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const tempDir = require('./temp-dir.cjs');
const loadTs = require('./load-ts.cjs');
const { processConnectionRequests } = loadTs('src/main/connectionRequests.ts');

for (const failure of ['publish', 'unlink']) {
  test('webhook add survives a failed ' + failure + ' and a second poll', (t) => {
    const root = tempDir(join(tmpdir(), 'md-conn-retry-'));
    const dir = join(root, 'agents', 'pam', 'connections');
    const request = join(dir, 'requests', 'input.json');
    const receipt = join(dir, 'results', 'r1.json');
    fs.mkdirSync(join(dir, 'requests'), { recursive: true });
    fs.writeFileSync(request, JSON.stringify({ id: 'r1', op: 'webhook.add', webhook: { name: 'desk' } }));
    let hooks = [];
    const markers = new Map();
    let saves = 0;
    const deps = {
      hiveRoot: () => root, now: Date.now, listWebhooks: () => hooks,
      newWebhookId: () => 'wh-' + (saves + 1), mintSecret: () => 'secret-' + (saves + 1),
      saveWebhooks(list, marker) {
        hooks = list;
        saves++;
        if (marker) markers.set(marker.key, marker.digest);
        return hooks;
      },
      receiptDigest: key => markers.get(key), forgetReceipt: key => markers.delete(key),
      endpointUrl: id => 'https://example.invalid/' + id, snapshot: () => ({}), log() {}
    };
    const method = failure === 'publish' ? 'renameSync' : 'unlinkSync';
    const original = fs[method];
    const fault = t.mock.method(fs, method, (...args) => {
      if ((failure === 'publish' && args[1] === receipt) || (failure === 'unlink' && args[0] === request)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return original(...args);
    });
    assert.equal(processConnectionRequests(deps), 0);
    assert.equal(fs.existsSync(request), true);
    assert.equal(saves, 1);
    fault.mock.restore();
    assert.equal(processConnectionRequests({ ...deps }), 1);
    assert.equal(saves, 1);
    assert.equal(fs.existsSync(request), false);
    const result = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    assert.equal(result.webhookId, hooks[0].id);
    assert.equal(result.secret, hooks[0].secret);
    assert.equal(result.ok, true);
  });
}

test('a webhook dropped by the store sanitizer receives an error receipt', () => {
  const root = tempDir(join(tmpdir(), 'md-conn-sanitize-'));
  const dir = join(root, 'agents', 'pam', 'connections');
  fs.mkdirSync(join(dir, 'requests'), { recursive: true });
  fs.writeFileSync(join(dir, 'requests', 'add.json'), JSON.stringify({ id: 'bad', op: 'webhook.add', webhook: { name: 'desk' } }));
  let saves = 0;
  const markers = new Map();
  const deps = {
    hiveRoot: () => root, now: Date.now, listWebhooks: () => [],
    newWebhookId: () => 'invalid/id', mintSecret: () => 'secret',
    saveWebhooks(list, marker) {
      saves++;
      markers.set(marker.key, marker.digest);
      return [];
    },
    receiptDigest: key => markers.get(key), forgetReceipt: key => markers.delete(key),
    endpointUrl: () => '', snapshot: () => ({}), log() {}
  };
  assert.equal(processConnectionRequests(deps), 1);
  const result = JSON.parse(fs.readFileSync(join(dir, 'results', 'bad.json'), 'utf8'));
  assert.equal(result.ok, false);
  assert.equal(result.error, 'the webhook was not stored');
  assert.equal(saves, 0);
});
