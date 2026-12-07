'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpawnAgent } = require('./load-ts.cjs')('src/core/spawnAgent.ts');

function fixture() {
  let live = false;
  const grants = new Set();
  const boots = [];
  const deps = {
    ptyManager: {
      info: () => live ? { pid: 11 } : null,
      spawn: () => {
        if (live) return { ok: false, error: 'already running' };
        live = true;
        return { ok: true };
      }
    },
    launchEnvReady: async () => {}, pendingCliSetup: new Map(), pendingCliMissing: new Map(),
    agentRuns: new Map(), worktreePaths: new Map(), worktreeFinalizing: new Map(),
    ptyOwners: new Map(), ptyToAgent: new Map(), loginWatcher: { track() {} },
    readConfig: () => ({}), hive: { enabled: () => false },
    integrations: { listSecretRefs: () => [] }, workerWake: { noteSpawn: id => boots.push(id) },
    brokerGrants: { grant: id => { grants.add(id); return {}; }, release: id => grants.delete(id) },
    nextRestoreSlowSeq: () => 0, isPackaged: () => true, syncKeepAwake() {}, spawnFailReason: () => 'other'
  };
  const spawn = createSpawnAgent(deps);
  const start = () => spawn({ id: 'p', command: 'gemini', cwd: __dirname, provider: 'gemini',
    noAutoInstall: true, hive: { id: 'w', cwd: __dirname } }, null);
  return { start, deps, grants, boots };
}

test('overlapping and duplicate starts preserve the live run and its grant', async () => {
  const f = fixture();
  const results = await Promise.all([f.start(), f.start()]);
  assert.equal(results.filter(r => r.ok).length, 1);
  const run = f.deps.agentRuns.get('p');
  assert.ok(run, 'winning run remains registered');
  assert.equal((await f.start()).ok, false);
  assert.equal(f.deps.agentRuns.get('p'), run);
  assert.equal(f.grants.has('p'), true);
  assert.deepEqual(f.boots, ['p']);
});

test('a failed first launch leaves the worker absent and eligible for another wake', async () => {
  const f = fixture();
  const succeed = f.deps.ptyManager.spawn;
  f.deps.ptyManager.spawn = () => ({ ok: false, error: 'launch failed' });
  assert.equal((await f.start()).ok, false);
  assert.equal(f.deps.ptyToAgent.size, 0);
  assert.deepEqual(f.boots, []);
  assert.equal(f.grants.size, 0);
  f.deps.ptyManager.spawn = succeed;
  assert.equal((await f.start()).ok, true);
  assert.equal(f.deps.ptyToAgent.get('p'), 'w');
  assert.deepEqual(f.boots, ['p']);
});
