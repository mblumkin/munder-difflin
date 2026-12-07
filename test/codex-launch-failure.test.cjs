'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { codexCliVersion, watchCodexLaunch } = require('./load-ts.cjs')('src/main/codexLaunchFailure.ts');

for (const fails of [true, false]) {
  test('Codex first turn ' + (fails ? 'reports a catalog refusal once' : 'finishes without a notice'), { timeout: 5000 }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const root = path.join(home, 'sessions');
    fs.mkdirSync(root);
    const dir = fails ? path.join(root, '2026', '12', '07') : root;
    const file = path.join(dir, 'rollout-test.jsonl');
    const started = Date.now();
    const code = 'model_not_in_accessible_catalog';
    const error = { message: JSON.stringify({ error: { code: 'model_not_found', subreason: code,
      message: "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account." } }) };
    const row = (ts, payload) => JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'event_msg', payload }) + '\n';
    if (!fails) fs.writeFileSync(file, row(started - 5000, { type: 'task_complete', error }));
    const logs = [], mail = [];
    let probes = 0;
    const watcher = watchCodexLaunch({ file, home, started, agentId: 'pam', model: undefined,
      version: async () => { probes++; return '0.157.0'; },
      log: e => logs.push(e), send: m => mail.push(m) });
    t.after(() => watcher.stop());
    await new Promise(resolve => setTimeout(resolve, 100));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, row(started, { type: 'agent_message', message: code }) +
      row(started + 1, { type: 'task_complete', error: fails ? error : null }));
    await watcher.finished;
    assert.equal(probes, Number(fails));
    assert.equal(logs.length, Number(fails));
    assert.equal(mail.length, Number(fails));
    if (fails) {
      assert.equal(logs[0].model, 'gpt-6.2-astra');
      assert.equal(logs[0].cliVersion, '0.157.0');
      assert.equal(mail[0].to, 'god');
      assert.match(mail[0].body, /gpt-6\.2-astra.*0\.157\.0/);
    }
  });
}

test('reads the version from the selected executable with its arguments and working directory', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-version-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'cli.cjs'), "if (process.argv[2] === '--version') console.log('codex-cli 0.174.0-alpha.17')");
  assert.equal(await codexCliVersion({ file: process.execPath, args: ['cli.cjs'] }, cwd, process.env), '0.174.0-alpha.17');
  assert.equal(await codexCliVersion(null, cwd, process.env), null);
});

test('a hook cannot report a catalog error from another seat’s rollout', { timeout: 5000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-seat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'sessions'));
  const file = path.join(root, 'rollout-other.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'task_complete', error: { message: '{"error":{"subreason":"model_not_in_accessible_catalog"}}' } } }));
  const reports = [];
  await watchCodexLaunch({ home: root, file, agentId: 'pam', started: 0,
    version: async () => '0.157.0', log: e => reports.push(e), send: m => reports.push(m) }).finished;
  assert.deepEqual(reports, []);
});
