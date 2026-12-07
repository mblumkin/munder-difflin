'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const tempDir = require('./temp-dir.cjs');
const loadTs = require('./load-ts.cjs');
const { UsageLimits, LIMITS_COOLDOWN_MS } = loadTs('src/main/usageLimits.ts');

test('Grok retries an unchanged log after a temporary open failure', async (t) => {
  const home = tempDir(join(tmpdir(), 'md-grok-refresh-'));
  await fs.mkdir(join(home, 'logs'));
  const log = join(home, 'logs', 'unified.jsonl');
  await fs.writeFile(log, JSON.stringify({
    msg: 'billing: fetched credits config', ts: '2026-01-01T00:00:00Z',
    ctx: { config: { creditUsagePercent: 42, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-01-08T00:00:00Z' } } }
  }));
  const service = new UsageLimits({ env: () => ({ GROK_HOME: home }), cwd: () => home,
    commandPath: name => name === 'grok' ? name : null });
  const open = fs.open;
  let attempts = 0;
  t.mock.method(fs, 'open', async (...args) => {
    if (args[0] === log && ++attempts === 1) throw new Error('temporary failure');
    return open(...args);
  });
  const view = async () => (await service.read()).engines.find(e => e.engine === 'grok');
  assert.equal((await view()).state, 'no-reading');
  assert.equal((await view()).windows[0]?.usedPercent, 42);
  await view();
  assert.equal(attempts, 2);
});

test('OpenCode keeps the account after a failed query and clears it after an empty list', async () => {
  let clock = 0;
  let output = '● OpenAI api\n1 credential';
  const service = new UsageLimits({ env: () => ({}), cwd: () => '.', now: () => clock,
    commandPath: name => name === 'opencode' ? name : null, askOpencodeAccount: async () => output });
  const view = async () => (await service.read({ fresh: true })).engines.find(e => e.engine === 'opencode');
  assert.equal((await view()).apiKey, true);
  output = null;
  clock += LIMITS_COOLDOWN_MS;
  assert.equal((await view()).apiKey, true);
  output = '└  0 credentials';
  clock += LIMITS_COOLDOWN_MS;
  assert.equal((await view()).apiKey, false);
});

for (const scenario of ['aligned window', 'short read']) {
  test('Grok reads the credits row after a ' + scenario, async (t) => {
    const home = tempDir(join(tmpdir(), 'md-grok-tail-'));
    await fs.mkdir(join(home, 'logs'));
    const path = join(home, 'logs', 'unified.jsonl');
    const row = JSON.stringify({ msg: 'billing: fetched credits config', ts: '2026-01-01',
      ctx: { config: { creditUsagePercent: 17, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-01-08' } } } });
    if (scenario === 'aligned window') {
      await fs.writeFile(path, 'older\n' + row + '\n'.repeat(1024 * 1024 - Buffer.byteLength(row)));
    } else {
      await fs.writeFile(path, row);
      const open = fs.open;
      t.mock.method(fs, 'open', async (...args) => {
        const handle = await open(...args);
        const read = handle.read.bind(handle);
        handle.read = (buf, off, len, pos) => read(buf, off, Math.min(16, len), pos);
        return handle;
      });
    }
    const limits = new UsageLimits({ env: () => ({ GROK_HOME: home }), cwd: () => home,
      commandPath: name => name === 'grok' ? name : null });
    const view = (await limits.read()).engines.find(e => e.engine === 'grok');
    assert.equal(view.windows[0]?.usedPercent, 17);
  });
}
