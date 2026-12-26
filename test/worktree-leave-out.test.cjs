'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-5039: an isolated work tree of the hive was a full checkout (1,622 MB, 1,473 MB of it agents/, other
 * seats' folders a temp never reads there). A tree made with leaveOut has the folder left out (skip-worktree,
 * so git still knows the files and no commit deletes them), the kept seat folder in, and reads clean.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { addWorktree, getStatus, commitAllInWorktree } = loadTs('src/main/git.ts');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function hiveLike(t, worktreeConfig) {
  const home = makeTempDir(path.join(os.tmpdir(), 'aeon5039-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'hive');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  if (worktreeConfig) git(repo, 'config', 'extensions.worktreeConfig', 'true');
  for (const f of ['tasks.json', 'bin/tool.sh', 'agents/god/memory.md', 'agents/god/wip/scratch.txt', 'agents/worker-a/memory.md', 'agents/worker-x/notes.md']) {
    fs.mkdirSync(path.join(repo, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), `${f}\n`);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return { repo, wtPath: path.join(home, 'worktrees', 'worker-x') };
}

const leaveOut = { dir: 'agents', keep: ['agents/worker-x'], keepFilesIn: ['agents/god'] };
// AEON-5253: files a slim tree leaves out, so only a whole tree has them (agents/god/memory.md is in both).
const assertWhole = (wtPath) => { for (const f of ['agents/worker-a/memory.md', 'agents/god/wip/scratch.txt']) assert.ok(fs.existsSync(path.join(wtPath, f)), `${f} is missing: the tree is not whole`); };

test('a hive work tree made with leaveOut has no other seat folders, keeps its own, and reads clean', async (t) => {
  const { repo, wtPath } = hiveLike(t, true);
  const res = await addWorktree(repo, wtPath, 'main', undefined, leaveOut);
  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  assert.ok(fs.existsSync(path.join(wtPath, 'tasks.json')));
  assert.ok(fs.existsSync(path.join(wtPath, 'bin', 'tool.sh')));
  assert.ok(fs.existsSync(path.join(wtPath, 'agents', 'worker-x', 'notes.md')), 'its own seat folder is kept');
  assert.ok(fs.existsSync(path.join(wtPath, 'agents', 'god', 'memory.md')), "god's own files are kept (hive tests read them)");
  assert.equal(fs.existsSync(path.join(wtPath, 'agents', 'god', 'wip')), false, "god's sub folders were checked out");
  assert.equal(fs.existsSync(path.join(wtPath, 'agents', 'worker-a')), false, 'another seat folder was checked out');
  assert.equal(git(wtPath, 'status', '--porcelain'), '', 'the left out files read as deleted');
  // And through the app's own git, which takes the tree's settings from config.worktree by name.
  const st = await getStatus(wtPath);
  assert.deepEqual([st.staged, st.unstaged, st.untracked], [[], [], []], `the app reads the tree as changed: ${JSON.stringify(st)}`);
  // Still tracked, as skip-worktree ("S"): an `add -A` and commit in the tree keeps them.
  assert.match(git(wtPath, 'ls-files', '-t', 'agents/worker-a/memory.md'), /^S /);
  git(wtPath, 'add', '-A');
  git(wtPath, 'commit', '-q', '--allow-empty', '-m', 'temp work');
  assert.equal(git(wtPath, 'ls-tree', '-r', '--name-only', 'HEAD', 'agents/worker-a'), 'agents/worker-a/memory.md');
  // The main checkout is not made sparse.
  assert.throws(() => git(repo, 'config', '--get', 'core.sparseCheckout'), 'the main checkout has core.sparseCheckout set');
  assert.ok(fs.existsSync(path.join(repo, 'agents', 'god', 'memory.md')));
});

test('without per work tree settings the tree is filled whole, as before, and the main checkout is untouched', async (t) => {
  const { repo, wtPath } = hiveLike(t, false);
  const res = await addWorktree(repo, wtPath, 'main', undefined, leaveOut);
  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  assertWhole(wtPath);
  assert.ok(fs.existsSync(path.join(wtPath, 'agents', 'god', 'memory.md')));
  assert.equal(git(wtPath, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'info', 'sparse-checkout')), false);
});

test('without leaveOut a work tree is filled whole', async (t) => {
  const { repo, wtPath } = hiveLike(t, true);
  const res = await addWorktree(repo, wtPath, 'main');
  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  assert.ok(fs.existsSync(path.join(wtPath, 'agents', 'god', 'memory.md')));
  assertWhole(wtPath);
});

test("a temp's teardown commits a file it left in the left out folder and keeps the rest of it", async (t) => {
  const { repo, wtPath } = hiveLike(t, true);
  const res = await addWorktree(repo, wtPath, 'main', undefined, leaveOut);
  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  fs.mkdirSync(path.join(wtPath, 'agents', 'worker-a'), { recursive: true });
  fs.writeFileSync(path.join(wtPath, 'agents', 'worker-a', 'left.txt'), 'left by the temp\n');
  fs.writeFileSync(path.join(wtPath, 'tasks.json'), 'changed\n');
  const done = await commitAllInWorktree(wtPath, 'temp worker-x: work left at teardown');
  assert.equal(done.ok, true, `teardown commit failed: ${done.error}`);
  const files = git(wtPath, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  for (const f of ['agents/worker-a/left.txt', 'agents/worker-a/memory.md', 'agents/god/wip/scratch.txt', 'tasks.json']) {
    assert.ok(files.includes(f), `${f} is not in the teardown commit's tree`);
  }
  assert.equal(git(wtPath, 'show', 'HEAD:tasks.json'), 'changed');
});

test('a git before 2.34 (no add --sparse) still commits a temp\'s work at teardown', async (t) => {
  const { repo, wtPath } = hiveLike(t, false);
  const res = await addWorktree(repo, wtPath, 'main', undefined, leaveOut);
  assert.equal(res.ok, true, `addWorktree failed: ${res.error}`);
  // A git on PATH that answers --sparse as git 2.33 does, and is the real git otherwise.
  const shim = path.join(path.dirname(path.dirname(wtPath)), 'old-git');
  fs.mkdirSync(shim);
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = --sparse ] && { echo "error: unknown option \\\`sparse'" >&2; exit 129; }; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${shim}:${before}`;
  t.after(() => { process.env.PATH = before; });
  fs.writeFileSync(path.join(wtPath, 'agents', 'worker-x', 'left.txt'), 'left\n');
  const done = await commitAllInWorktree(wtPath, 'temp worker-x: work left at teardown');
  assert.equal(done.ok, true, `teardown commit failed: ${done.error}`);
  assert.equal(git(wtPath, 'show', 'HEAD:agents/worker-x/left.txt'), 'left');
});
