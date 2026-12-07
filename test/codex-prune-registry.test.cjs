'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTempDir = require('./temp-dir.cjs');
const { codexHiveId, registryKeep, pruneCodexSessions } = require('./load-ts.cjs')('src/main/codexSessionPrune.ts');

function fixture(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'prune-registry-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hiveRoot = path.join(home, 'hive');
  const dir = kind => path.join(home, kind, 'munder-difflin', codexHiveId(hiveRoot), 'worker');
  for (const kind of ['sessions', 'archived_sessions']) fs.mkdirSync(dir(kind), { recursive: true });
  const file = (id, kind = 'sessions') => path.join(dir(kind), 'rollout-fixture-' + id + '.jsonl');
  for (const id of ['current', 'previous', 'unregistered']) {
    fs.writeFileSync(file(id), id);
    fs.utimesSync(file(id), 1, 1);
  }
  const run = read => pruneCodexSessions({ codexHome: home, hiveRoot, keep: () => ({
    ...registryKeep(JSON.stringify({ agents: { worker: read() } })), paths: []
  }) });
  return { file, run };
}

for (const [name, record] of Object.entries({
  'null entry': null, 'array entry': [], 'invalid current session': { sessionId: 7 },
  'mistyped history': { sessionHistory: 'previous' }, 'invalid history member': { sessionHistory: [7] }
})) test('an invalid registry preserves all rollouts: ' + name, async t => {
  const { file, run } = fixture(t);
  await run(() => record);
  for (const id of ['current', 'previous', 'unregistered']) assert.equal(fs.readFileSync(file(id), 'utf8'), id);
});

test('archiving the current session during pruning preserves the registered fallback', async t => {
  const { file, run } = fixture(t);
  const archived = file('current', 'archived_sessions');
  await run(() => {
    if (!fs.existsSync(archived)) fs.renameSync(file('current'), archived);
    return { sessionId: 'current', sessionHistory: ['previous'] };
  });
  assert.equal(fs.readFileSync(archived, 'utf8'), 'current');
  assert.equal(fs.readFileSync(file('previous'), 'utf8'), 'previous');
  assert.equal(fs.existsSync(file('unregistered')), false);
});

test('registry records predating optional session fields are valid', () => {
  assert.deepEqual(registryKeep('{"agents":{"worker":{}}}'), { agentIds: ['worker'], chains: [] });
});

test('a broken keep list reports the first error once across both stores and preserves files', async t => {
  const { file, run } = fixture(t);
  const archived = file('old', 'archived_sessions');
  fs.writeFileSync(archived, 'old');
  fs.utimesSync(archived, 1, 1);
  const result = await run(() => ({ sessionHistory: 7 }));
  assert.deepEqual(result, {
    files: 0, bytes: 0, dirs: 0, refused: ['keep list unreadable: invalid sessionHistory for worker']
  });
  assert.equal(fs.readFileSync(archived, 'utf8'), 'old');
  assert.equal(fs.readFileSync(file('unregistered'), 'utf8'), 'unregistered');
});
