'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = require('./temp-dir.cjs');
const load = require('./load-ts.cjs');
const { setOfficePaths } = load('src/core/paths.ts');
const ledgers = [
  ['slack-history.json', load('src/main/slackHistory.ts').appendSlackHistory,
    { direction: 'inbound', channel: 'office', thread_ts: '1', text: 'hello', ok: true }],
  ['trigger-history.json', load('src/main/triggerHistory.ts').appendTriggerHistory,
    { source: 'webhook', direction: 'inbound', body: 'hello' }],
  ['worker-history.jsonl', load('src/main/workerHistory.ts').appendWorkerHistory,
    { workerId: 'w', reqId: 'r', name: 'W', job: 'job', baseBranch: 'main', hasSlack: false, spawnedAt: 1, tokensUsed: 3, result: 'done' }]
];
for (const [name, append, input] of ledgers) {
  for (const fault of ['read', 'write', 'malformed file']) {
    test(name + ' preserves earlier rows on ' + fault + ' failure', t => {
      const dir = temp(path.join(os.tmpdir(), 'md-history-'));
      setOfficePaths({ userData: () => dir });
      const file = path.join(dir, name);
      const warn = t.mock.method(console, 'warn', () => {});
      append({ ...input, id: 'first' });
      assert.equal(warn.mock.callCount(), 0, 'missing ledgers start silently');
      if (fault === 'malformed file') fs.writeFileSync(file, 'incomplete document');
      const previous = fs.readFileSync(file, 'utf8');
      const fail = () => { throw Object.assign(new Error('injected I/O failure'), { code: 'EIO' }); };
      if (fault === 'read') {
        const read = fs.readFileSync;
        t.mock.method(fs, 'readFileSync', (p, ...args) => p === file ? fail() : read(p, ...args));
      } else if (fault === 'write') {
        const write = fs.writeFileSync;
        t.mock.method(fs, 'writeFileSync', (p, ...args) => {
          if (p !== file) return write(p, ...args);
          write(p, 'partial');
          fail();
        });
        t.mock.method(fs, 'renameSync', fail);
      }
      append({ ...input, id: 'second' });
      const warnings = warn.mock.calls.map(call => call.arguments.join(' '));
      t.mock.restoreAll();
      if (fault === 'read') {
        assert.deepEqual(fs.readdirSync(dir), [name]);
        assert.equal(fs.readFileSync(file, 'utf8'), previous);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes(file));
        append({ ...input, id: 'third' });
        const text = fs.readFileSync(file, 'utf8').trim();
        const rows = name.endsWith('.jsonl') ? text.split('\n').map(line => JSON.parse(line)) : JSON.parse(text);
        assert.deepEqual(rows.map(row => row.id), ['third', 'first']);
        return;
      }
      if (fault === 'write') {
        assert.equal(fs.readFileSync(file, 'utf8'), previous);
        assert.deepEqual(fs.readdirSync(dir), [name]);
        return;
      }
      const archived = fs.readdirSync(dir).filter(entry => entry.startsWith(name + '.unreadable-'));
      assert.equal(archived.length, 1);
      const backup = path.join(dir, archived[0]);
      assert.equal(fs.readFileSync(backup, 'utf8'), previous);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes(file) && warnings[0].includes(backup));
      const firstFresh = fs.readFileSync(file, 'utf8');
      assert.equal((name.endsWith('.jsonl') ? JSON.parse(firstFresh) : JSON.parse(firstFresh)[0]).id, 'second');
      append({ ...input, id: 'third' });
      assert.equal(fs.readdirSync(dir).length, 2);
      assert.match(fs.readFileSync(file, 'utf8'), /third/);
    });
  }
}

test('a refused quarantine leaves the original in place and skips the append', t => {
  const [name, append, input] = ledgers[0];
  const dir = temp(path.join(os.tmpdir(), 'md-history-'));
  setOfficePaths({ userData: () => dir });
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'broken ledger');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('cannot rename'); });
  const warn = t.mock.method(console, 'warn', () => {});
  append(input);
  assert.equal(rename.mock.callCount(), 1);
  assert.ok(warn.mock.calls[0].arguments.join(' ').includes(file));
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken ledger');
  assert.deepEqual(fs.readdirSync(dir), [name]);
});
