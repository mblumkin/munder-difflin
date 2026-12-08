'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const makeTempDir = require('./temp-dir.cjs');
const loadTs = require('./load-ts.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { mergeIgnoreLines } = loadTs('src/shared/hiveRepo.ts');

const legacyPatterns = [
  '/agents/*/memory.md',
  '/agents/*/memory-archive.md',
  '/agents/*/memory-archive-raw*.md',
  '/agents/*/memory-archive-laptop.md',
  '/agents/*/memory-archive-cloud.md',
  '/agents/*/**/.sync-*.tmp',
  '/sync.git/',
  '/agents/*/handoff.md',
  '/agents/*/codex-memory.md',
];

for (const upgrade of [false, true]) {
  test('bootstrap preserves hive seat history policy on ' + (upgrade ? 'upgrade' : 'first launch'), async t => {
    const home = makeTempDir(path.join(os.tmpdir(), 'md-seat-history-'));
    const root = path.join(home, 'hive');
    fs.mkdirSync(root);
    const policy = '/sync.git/\n/agents/*/*\n!/agents/*/memory.md\n!/agents/*/memory-archive*.md\n';
    const ignore = path.join(root, '.gitignore');
    fs.writeFileSync(ignore, upgrade ? mergeIgnoreLines(policy, legacyPatterns) : policy);
    const hive = new HiveManager(() => home);
    t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
    hive.ensureHive();
    await hive.flushGit();
    function ignored(file) {
      const r = spawnSync('git', ['check-ignore', '--no-index', '-q', '--', file], { cwd: root });
      assert.ok([0, 1].includes(r.status));
      return r.status === 0;
    }
    for (const name of ['memory.md', 'memory-archive.md', 'memory-archive-raw-x.md']) {
      assert.equal(ignored('agents/new/' + name), false, name);
    }
    for (const name of ['agents/new/handoff.md', 'agents/new/codex-memory.md', 'sync.git/objects/file']) {
      assert.equal(ignored(name), true, name);
    }
    const once = fs.readFileSync(ignore, 'utf8');
    const restart = new HiveManager(() => home);
    restart.ensureHive();
    await restart.flushGit();
    assert.equal(fs.readFileSync(ignore, 'utf8'), once);
  });
}
