'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-1510: `HiveManager.git()`/`commit()` used to be fully synchronous
 * (`spawnSync`), which blocked the whole Electron main thread — renderer IPC,
 * every timer, every window — for the duration of `git add -A` + `commit` on
 * the hive's own tree. Converted to async, serialized through one internal
 * queue (`gitQueue`) so concurrent commits still land one at a time exactly
 * as the old synchronous calls did for free (with `gc.autoDetach=false`, two
 * real git processes racing `.git/objects/` is exactly the hazard that flag
 * exists to prevent).
 *
 * Queue each write with its own path. Git reads the file when the queued
 * turn runs. A caller needing a distinct revision of the same file must
 * await flushGit() before overwriting it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

async function initializeRepo(hive, root) {
  hive.ensureHive();
  await hive.flushGit();
  const timeout = hive.logTail().find(event => event.kind === 'git-timeout');
  assert.ok(!timeout, `hive setup failed: ${timeout?.message}`);
  const head = git(root, ['log', '-1', '--format=%s']);
  assert.equal(head.status, 0, `hive setup failed to read initial commit: ${head.error || head.stderr}`);
  assert.equal(head.stdout.trim(), 'hive: init', 'hive setup is missing its initial commit');
}

test('a git init timeout is reported as a setup failure', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-git-setup-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  t.mock.method(cp, 'spawn', (file, args, options) => {
    if (file === 'git' && args.includes('init')) {
      return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    }
    return spawn(file, args, options);
  });
  hive.gitTimeoutMs = 100;
  await assert.rejects(initializeRepo(hive, path.join(home, 'hive')), /setup.*git timed out.*git init/i);
});

test('many rapid unawaited commit() calls: no data lost, only the final timing line remains, no index.lock failures', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-git-async-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const root = path.join(home, 'hive');
  await initializeRepo(hive, root);

  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(path.join(root, `file-${i}.txt`), String(i), 'utf8');
    // Include the log so each turn saves prior timing rows, leaving only its own.
    hive.commit(`test commit ${i}`, [path.join(root, `file-${i}.txt`), path.join(root, 'log.jsonl')]); // deliberately not awaited — fire-and-forget
  }

  await hive.flushGit();

  const log = git(root, ['log', '--format=%s']);
  assert.equal(log.status, 0, 'git log must succeed — a wedged/half-finished repo would fail here');
  for (let i = 0; i < 10; i++) {
    assert.ok(fs.existsSync(path.join(root, `file-${i}.txt`)), `file-${i}.txt must exist on disk`);
    const inHistory = git(root, ['log', '--all', '--format=', '--name-only']).stdout.includes(`file-${i}.txt`);
    assert.ok(inHistory, `file-${i}.txt must appear in SOME commit, not just on disk uncommitted`);
  }
  assert.ok(log.stdout.includes('hive: init'), 'the init commit must still be present');

  const status = git(root, ['status', '--porcelain']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, ' M log.jsonl\n');
  const committed = git(root, ['show', 'HEAD:log.jsonl']).stdout;
  const current = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8');
  assert.ok(current.startsWith(committed));
  const tail = JSON.parse(current.slice(committed.length));
  assert.equal(tail.kind, 'hive-commit-timing');
  assert.equal(tail.outcome, 'committed');
});

test('a caller that awaits flushGit() between writes gets one distinct commit per write', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-git-async-distinct-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const root = path.join(home, 'hive');
  await initializeRepo(hive, root);

  fs.writeFileSync(path.join(root, 'note.txt'), 'hi', 'utf8');
  hive.commit('add note', [path.join(root, 'note.txt')]);
  await hive.flushGit(); // the tool a caller uses to guarantee separation

  fs.writeFileSync(path.join(root, 'note2.txt'), 'hi again', 'utf8');
  hive.commit('add note2', [path.join(root, 'note2.txt')]);
  await hive.flushGit();

  const log = git(root, ['log', '--format=%s']);
  const subjects = log.stdout.trim().split('\n');
  assert.deepEqual(subjects, ['add note2', 'add note', 'hive: init'], 'awaiting flushGit() between writes must yield one commit per write');
});

test('flushGit() actually waits — a read right after resolves against the finished commit', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-git-async-flush-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const root = path.join(home, 'hive');
  await initializeRepo(hive, root);
  fs.writeFileSync(path.join(root, 'note.txt'), 'hi', 'utf8');
  hive.commit('add note', [path.join(root, 'note.txt')]);

  await hive.flushGit();

  const log = git(root, ['log', '-1', '--format=%s']);
  assert.equal(log.stdout.trim(), 'add note', 'flushGit() resolving must mean the commit already landed');
});

test('flushGit() resolves immediately (no hang) when nothing was ever queued', async () => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-git-async-idle-'));
  const hive = new HiveManager(() => home);
  try {
    await hive.flushGit(); // must not hang — no queued work, no repo, nothing to wait on
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
