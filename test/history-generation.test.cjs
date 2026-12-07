'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = require('./temp-dir.cjs');
const load = require('./load-ts.cjs');
const { HistoryService } = load('src/main/historyService.ts');
const { applyTail, applyNewer } = load('src/renderer/src/components/historyModel.ts');

function fixture() {
  const home = temp(path.join(os.tmpdir(), 'md-rollout-'));
  const dir = path.join(home, 'sessions', '2026', '12', '07');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-time-session.jsonl');
  fs.writeFileSync(file, '{}\n');
  const svc = new HistoryService({ agent: () => ({ provider: 'codex', sessionId: 'session' }),
    transcriptPath: () => file, codexHomeFor: () => home });
  return { svc, file };
}

for (const extra of ['', '{}\n']) {
  test('follow reloads a replacement ' + (extra ? 'larger than the cursor' : 'at the cursor size'), () => {
    const { svc, file } = fixture();
    const window = applyTail(svc.page({ agentId: 'a' }));
    assert.equal(window.end, 3);
    fs.writeFileSync(file + '.new', '[]\n' + extra);
    fs.renameSync(file + '.new', file);
    assert.equal(applyNewer(window, svc.page({ agentId: 'a', after: window.end })), 'reload');
  });
}

test('exact validated hook opens without enumerating the sessions tree', t => {
  const { svc, file } = fixture();
  const calls = t.mock.method(fs, 'readdirSync');
  assert.equal(svc.resolve('a').file, fs.realpathSync(file));
  assert.equal(calls.mock.callCount(), 0);
});

test('appending to the same rollout keeps its generation', () => {
  const { svc, file } = fixture();
  const window = applyTail(svc.page({ agentId: 'a' }));
  fs.appendFileSync(file, '{}\n');
  assert.equal(applyNewer(window, svc.page({ agentId: 'a', after: window.end })).end, 6);
});
