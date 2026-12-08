const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');

test('bootstrap marks generated tools and preserves a same-name local tool', async t => {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'published-tools-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const h = new HiveManager(() => home);
  const bin = path.join(h.root(), 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const local = path.join(bin, 'md-models.cjs');
  fs.writeFileSync(local, 'local tool\n');
  const notices = t.mock.method(console, 'warn', () => {});
  h.ensureHive();
  await h.flushCommits();
  assert.equal(fs.readFileSync(local, 'utf8'), 'local tool\n');
  assert.ok(notices.mock.calls.some(call => call.arguments.join(' ').includes(local)));
  for (const name of ['apply-reflection.cjs', 'hive-compact.cjs', 'md-limits.cjs', 'cth-hook.cjs', 'hive-proxy.cjs']) {
    const head = fs.readFileSync(path.join(bin, name), 'utf8').split('\n').slice(0, 12);
    assert.ok(head.some(line => /^\/\/ trigger: \S/.test(line)), name);
  }
});
