'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-3682: addWorktree ran `git worktree add` under runGit's 8 s default timeout. On the hive (30k+ tracked files)
 * the checkout outlives 8 s, git is SIGKILLed before it removes `.git/worktrees/<id>/locked`, the seat falls back to the
 * shared cwd and the tree keeps "locked initializing" forever. A smudge filter that sleeps past 8 s stands in for the
 * big checkout: the add must finish, and the new tree must carry no lock.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { addWorktree } = loadTs('src/main/git.ts');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('a worktree add that outlives 8 s completes and leaves no initializing lock', { timeout: 60_000 }, async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'aeon3682-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'filter.slow.smudge', 'sleep 10; cat');
  git(repo, 'config', 'filter.slow.clean', 'cat');
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'big.txt filter=slow\n');
  fs.writeFileSync(path.join(repo, 'big.txt'), 'payload\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');

  const wtPath = path.join(home, 'worktrees', 'worker-slow');
  const res = await addWorktree(repo, wtPath, 'main');

  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  assert.equal(fs.readFileSync(path.join(wtPath, 'big.txt'), 'utf8'), 'payload\n');
  const list = git(repo, 'worktree', 'list', '--porcelain');
  assert.doesNotMatch(list, /^locked/m, `a lock survived the add:\n${list}`);
});

test('an add killed by its timeout is cleaned up, not left locked', { timeout: 60_000 }, async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'aeon3682-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'big.txt'), 'payload\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');

  const wtPath = path.join(home, 'worktrees', 'worker-killed');
  // Upstream 0.6.0's guarded git does not run a repo's smudge filter, so a slow filter no
  // longer slows the add; a 1 ms limit stops it instead.
  const res = await addWorktree(repo, wtPath, 'main', 1);

  assert.equal(res.ok, false);
  // A limit this short can stop the guarded config read before git runs at all; either way it fails closed.
  assert.match(res.error, /did not answer in time|could not be read safely/);
  const list = git(repo, 'worktree', 'list', '--porcelain');
  assert.doesNotMatch(list, /^locked/m, `the killed add left a lock:\n${list}`);
  assert.doesNotMatch(list, /worker-killed/, `the killed add left its tree registered:\n${list}`);
});
