const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = require('./load-ts.cjs');
const { HiveManager } = load('src/main/hive.ts');
const { integrationActivity } = load('src/main/integrationActivity.ts');
const { HIVE_IGNORE_LINES } = load('src/shared/hiveRepo.ts');

test('both views read the newest plain segment and the refilling log', async t => {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'md-rotation-readers-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  fs.mkdirSync(hive.root());
  const log = path.join(hive.root(), 'log.jsonl');
  const segment = n => log + '.rotation-' + n + '-aaaaaaaa-0000-4000-8000-000000000000';
  const row = ts => JSON.stringify({ kind: 'slack', event: 'stopped', ts }) + '\n';
  fs.writeFileSync(segment(1000000000000), row(1));
  fs.writeFileSync(segment(1000000000001), row(2));
  fs.symlinkSync(segment(1000000000000), segment(1000000000002));
  for (const expected of [[2], [2, 3]]) {
    if (expected.length === 2) fs.writeFileSync(log, row(3));
    assert.deepEqual(hive.logTail(3).map(e => e.ts), expected);
    assert.deepEqual((await integrationActivity(log, 'slack')).map(e => e.at), [...expected].reverse());
  }
  assert.deepEqual(hive.logTail(1).map(e => e.ts), [3]);
  assert.deepEqual((await integrationActivity(log, 'slack', { tailBytes: Buffer.byteLength(row(3)) })).map(e => e.at), [3]);
});

test('floor git ignores rotated log and board archives', () => {
  for (const file of ['log.jsonl', 'board-archive.md']) assert.ok(HIVE_IGNORE_LINES.includes(file + '.rotation-*'));
});
