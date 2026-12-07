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
      append(input);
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
      append(input);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(file, 'utf8'), previous);
      assert.deepEqual(fs.readdirSync(dir), [name]);
    });
  }
}
