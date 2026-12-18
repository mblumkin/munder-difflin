const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const load = require('./load-ts.cjs');
const { createMissionScheduler } = load('src/main/automationArming.ts');
const { HiveManager } = load('src/main/hive.ts');

const tempDir = require('./temp-dir.cjs');

function scratch(t) {
  const root = tempDir(path.join(os.tmpdir(), 'office-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('restart reports disconnected parked temps together and catches one missed weekly slot', t => {
  const root = scratch(t);
  const now = Date.parse('2026-12-13T14:30:00Z');
  const agents = {};
  for (const id of ['worker-parked', 'worker-overdue', 'worker-online', 'worker-retired', 'worker-no-hold']) {
    agents[id] = { archived: id === 'worker-retired' };
    if (id === 'worker-no-hold') continue;
    const dir = path.join(root, 'agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'parked.json'), JSON.stringify({
      holder: id, kind: 'park', reason: 'weekly reset', since: '2026-12-10T18:52:38Z',
      expected_by: id === 'worker-overdue' ? '2026-12-13T13:00:00Z' : '2026-12-14T13:00:00Z'
    }));
  }
  const state = path.join(root, 'missions.json');
  fs.writeFileSync(state, JSON.stringify([{ id: 'weekly', enabled: true,
    weekly: { days: [0], minute: 360, zone: 'UTC' }, lastFiredAt: now - 7 * 86400_000 }]));
  let fires = 0;
  function restart() {
    const pending = [];
    const scheduler = createMissionScheduler({
      readMissions: () => JSON.parse(fs.readFileSync(state)), armHeartbeat() {},
      fire(m) { fires++; fs.writeFileSync(state, JSON.stringify([{ ...m, lastFiredAt: now }])); },
      clock: { now: () => now, setTimeout(fn, delay) { pending.push({ fn, delay }); return pending.length; },
        clearTimeout() {}, clearInterval() {} }
    });
    scheduler.sync(true);
    pending.filter(timer => timer.delay === 0).forEach(timer => timer.fn());
    scheduler.clear();
  }
  restart();
  assert.equal(fires, 1, 'Sunday 06:00 slot must fire at 14:30 startup');
  restart();
  assert.equal(fires, 1, 'a second restart must not replay the slot');
  const { disconnectedParkedWorkers } = load('src/main/workerHold.ts');
  assert.deepEqual(disconnectedParkedWorkers(root, agents, ['worker-online'], now),
    ['worker-parked', 'worker-overdue (hold expired)']);
});

test('bootstrap records an ignore-rule migration and a second boot leaves the tree clean', async t => {
  const home = scratch(t);
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  await hive.flushGit();
  const cwd = hive.root();
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const file = path.join(cwd, '.gitignore');
  fs.writeFileSync(file, '# site rules\n');
  git('add', '.gitignore');
  git('-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'older office');
  for (let i = 0; i < 2; i++) {
    const next = new HiveManager(() => home);
    next.ensureHive();
    await next.flushGit();
    assert.equal(git('status', '--porcelain', '--', '.gitignore'), '');
    assert.match(fs.readFileSync(file, 'utf8'), /# site rules/);
  }
});
