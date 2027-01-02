'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-2495: `hive: register <id>` (every spawn) and `hive: settle inbox of <id>` committed with a bare
 * `git add -A`, which stages the whole shared hive. With 594 untracked files the router guard's unstage took 7.72 s
 * against gitTimeoutMs 8000, and the kill left 172-305 files staged. Both now stage only what they wrote, and a git
 * timeout is recorded in log.jsonl with the command.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const git = (root, ...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout;

async function hiveWithStrays(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'aeon2495-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  hive.ensureHive();
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const binFile = 'bin/foreign.cjs';
  fs.writeFileSync(path.join(root, binFile), '// baseline\n');
  git(root, 'add', '--', binFile);
  assert.equal(spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'fixture baseline', '--', binFile], { cwd: root }).status, 0);
  fs.appendFileSync(path.join(root, binFile), '// dirty\n');
  // Another seat's work in progress, which a commit about this agent must not sweep in.
  fs.writeFileSync(path.join(root, 'stray-root.txt'), 'not mine\n');
  fs.mkdirSync(path.join(root, 'agents', 'someone-else'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'someone-else', 'draft.md'), 'not mine either\n');
  return { hive, root };
}

const committed = (root) => git(root, 'show', '--name-only', '--format=%s', 'HEAD').trim().split('\n').filter(Boolean);
const staged = (root) => git(root, 'diff', '--cached', '--name-only').trim();

test('registering an agent commits its own files and registry.json, not the rest of the hive', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  git(root, 'add', '--', 'stray-root.txt');
  await hive.ensureAgent({ id: 'worker-a', name: 'A', cwd: os.tmpdir() });
  await hive.flushGit();
  assert.match(git(root, 'status', '--porcelain', '--', 'bin/foreign.cjs'), /^ M bin\/foreign.cjs/m);
  const [subject, ...files] = committed(root);
  assert.equal(subject, 'hive: register worker-a');
  assert.ok(files.includes('registry.json'), files.join(', '));
  assert.ok(files.some((f) => f.startsWith('agents/worker-a/')), files.join(', '));
  assert.deepEqual(files.filter((f) => /stray-root|someone-else/.test(f)), [], `swept in other files: ${files.join(', ')}`);
  assert.equal(staged(root), 'stray-root.txt');
});

test('settling an inbox commits its log line, not the rest of the hive', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  await hive.ensureAgent({ id: 'worker-b', name: 'B', cwd: os.tmpdir() });
  await hive.flushGit();
  // Fresh strays after the register commit, so this test does not lean on the register scope.
  fs.writeFileSync(path.join(root, 'stray-later.txt'), 'not mine\n');
  fs.writeFileSync(path.join(root, 'agents', 'someone-else', 'later.md'), 'not mine either\n');
  const inbox = path.join(root, 'agents', 'worker-b', 'inbox');
  fs.writeFileSync(path.join(inbox, 'm1.json'), JSON.stringify({ id: 'm1', from: 'god', act: 'inform', subject: 's', created_at: '2026-10-21T04:00:00Z' }));
  git(root, 'add', '--', 'stray-later.txt');
  const settled = hive.settleInbox('worker-b');
  assert.equal(settled.moved, 1);
  await hive.flushGit();
  assert.match(git(root, 'status', '--porcelain', '--', 'bin/foreign.cjs'), /^ M bin\/foreign.cjs/m);
  const [subject, ...files] = committed(root);
  assert.match(subject, /^hive: settle inbox of worker-b/);
  // Inbox files are git-ignored per agent dir, so the settle is recorded by its log line alone.
  assert.deepEqual(files, ['log.jsonl'], `swept in other files: ${files.join(', ')}`);
  assert.match(git(root, 'show', 'HEAD', '--', 'log.jsonl'), /inbox-settled/);
  assert.equal(staged(root), 'stray-later.txt');
});

test('a housekeeping deletion commits while another seat keeps its staged blob', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  const ledger = path.join(root, 'cost-ledger.jsonl');
  fs.writeFileSync(ledger, 'historical ledger\n');
  git(root, 'add', '-f', '--', 'cost-ledger.jsonl');
  git(root, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'legacy ledger');
  git(root, 'add', '--', 'stray-root.txt');
  fs.appendFileSync(path.join(root, 'stray-root.txt'), 'still editing\n');
  const original = git(root, 'rev-parse', ':stray-root.txt');
  const restarted = new HiveManager(() => path.dirname(root));
  t.after(() => restarted.flushGit());
  fs.unlinkSync(path.join(root, 'board.md'));
  // A private-index migration must honor the partial-commit restriction during a merge.
  const mergeHead = path.join(root, '.git', 'MERGE_HEAD');
  const before = git(root, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(mergeHead, before + '\n');
  restarted.commit('housekeeping during merge', [path.join(root, 'board.md')]);
  await restarted.flushGit();
  assert.equal(git(root, 'rev-parse', 'HEAD').trim(), before);
  assert.equal(staged(root).includes('stray-root.txt'), true);
  fs.unlinkSync(mergeHead);
  restarted.commit('housekeeping deletion', [path.join(root, 'board.md')]);
  await restarted.flushGit();
  assert.deepEqual(committed(root), ['housekeeping deletion', 'board.md', 'cost-ledger.jsonl', 'log.jsonl']);
  assert.equal(fs.readFileSync(ledger, 'utf8'), 'historical ledger\n');
  assert.equal(staged(root), 'stray-root.txt');
  assert.equal(git(root, 'rev-parse', ':stray-root.txt'), original);
  assert.match(fs.readFileSync(path.join(root, 'stray-root.txt'), 'utf8'), /still editing/);
});

test('a git command that times out is recorded in log.jsonl with the command', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  const slow = path.join(root, '..', 'slow-git.js');
  fs.writeFileSync(slow, `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a.includes('commit-tree')) setTimeout(() => {}, 30000);\nelse process.exit(require('child_process').spawnSync('git', a, { stdio: 'inherit' }).status ?? 1);\n`);
  fs.chmodSync(slow, 0o755);
  hive.gitBin = slow;
  // Only commit hangs; the real git add before it must fit the window on a loaded box too (AEON-3398).
  hive.gitTimeoutMs = 2000;
  hive.gitKillGraceMs = 200;
  hive.commit('hive: slow one', [path.join(root, 'stray-root.txt')]);
  await hive.flushGit();
  const events = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const timeout = events.find((e) => e.kind === 'git-timeout');
  assert.ok(timeout, `no git-timeout event in log.jsonl: ${events.map((e) => e.kind).join(', ')}`);
  assert.match(timeout.message, /git timed out after 2000 ms: git commit-tree .* -F /);
});

test('AEON-4802: a router guard can drop the registered seat without leaving it staged', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  const hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(path.join(root, 'locks'), { recursive: true });
  git(root, 'config', 'core.hooksPath', '.git/hooks');
  // AEON-817 retains only log.jsonl for Hive commits. Allow replay with the
  // deployed hook as well as this self-contained version of its reset.
  const guard = process.env.AEON_817_GUARD;
  if (guard) fs.copyFileSync(guard, path.join(hooks, 'guard'));
  fs.writeFileSync(path.join(hooks, 'pre-commit'), guard ? '#!/bin/sh\n. .git/hooks/guard\n' :
    `#!/bin/sh
set -e
if [ "$GIT_AUTHOR_NAME" = Hive ]; then
  git reset -q HEAD -- . ':(exclude)log.jsonl'
  git diff --cached --quiet HEAD -- && exit 1
fi
exit 0
`, { mode: 0o755 });
  assert.equal(staged(root), '');
  await hive.ensureAgent({ id: 'guarded', name: 'Guarded', cwd: os.tmpdir() });
  await hive.flushGit();
  assert.deepEqual(committed(root), ['hive: register guarded', 'log.jsonl']);
  assert.equal(staged(root), '');
  assert.ok(fs.existsSync(path.join(root, 'agents', 'guarded', 'memory.md')));

  const alternate = path.join(root, '.git', 'alternate');
  fs.copyFileSync(path.join(root, '.git', 'index'), alternate);
  fs.appendFileSync(path.join(root, 'registry.json'), '\n');
  git(root, 'add', '--', 'registry.json', 'stray-root.txt');
  git(root, 'rm', '--cached', 'bin/foreign.cjs');
  const original = git(root, 'rev-parse', ':stray-root.txt');
  fs.appendFileSync(path.join(root, 'stray-root.txt'), 'later edit\n');
  const snapshot = () => git(root, 'diff', '--cached', '--no-renames', '--raw', '--no-abbrev');
  const before = snapshot();
  const inherited = process.env.GIT_INDEX_FILE;
  try {
    process.env.GIT_INDEX_FILE = alternate;
    await hive.ensureAgent({ id: 'second', name: 'Second', cwd: os.tmpdir() });
    await hive.flushGit();
  } finally {
    if (inherited === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = inherited;
  }
  assert.deepEqual(committed(root), ['hive: register second', 'log.jsonl']);
  assert.equal(snapshot(), before);
  const head = git(root, 'rev-parse', 'HEAD');
  fs.appendFileSync(path.join(root, 'board.md'), 'guarded edit\n');
  // Isolate this all-path refusal from the two deliberately refused seat
  // retries above. Each retry writes a real failure event the guard admits.
  const isolated = new HiveManager(() => path.dirname(root));
  isolated.commit('guard refuses all paths', [path.join(root, 'board.md')]);
  await isolated.flushGit();
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(snapshot(), before);
  assert.equal(git(root, 'rev-parse', ':stray-root.txt'), original);
});

test('AEON-4802: an earlier staged registry edit survives registration without staging other files', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  const registry = path.join(root, 'registry.json');
  fs.appendFileSync(registry, '\n');
  git(root, 'add', '--', 'registry.json');
  const saved = git(root, 'rev-parse', ':registry.json');
  assert.equal(staged(root), 'registry.json');
  await hive.ensureAgent({ id: 'overlap', name: 'Overlap', cwd: os.tmpdir() });
  await hive.flushGit();
  assert.equal(committed(root)[0], 'hive: register overlap');
  assert.equal(staged(root), 'registry.json');
  assert.equal(git(root, 'rev-parse', ':registry.json'), saved);
});

test('AEON-4555: a slow seat add cannot strand identity or memory and the floor gets one warning', async (t) => {
  const { hive, root } = await hiveWithStrays(t);
  // This hive opts memory into history. Fresh installs keep it local.
  fs.appendFileSync(path.join(root, '.gitignore'), '\n!/agents/*/memory.md\n');
  const dir = path.join(root, 'agents', 'slow-seat');
  fs.mkdirSync(path.join(dir, 'wip'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'wip', 'example.txt'), 'pending');
  fs.writeFileSync(path.join(dir, 'memory.md'), 'new memory');
  git(root, 'add', '--', 'stray-root.txt');
  const slow = path.join(root, '..', 'slow-add.cjs');
  fs.writeFileSync(slow, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`, { mode: 0o755 });
  const real = hive.git.bind(hive);
  let delayed = 0, first;
  hive.git = async (args, ...rest) => {
    if (args[0] !== 'add' || !args.includes(dir)) return real(args, ...rest);
    if (!delayed++) first = committed(root).slice(1).sort();
    const bin = hive.gitBin;
    try { hive.gitBin = slow; return await real(args, root, 150); }
    finally { hive.gitBin = bin; }
  };
  await hive.ensureAgent({ id: 'slow-seat', name: 'Slow', cwd: os.tmpdir() });
  await hive.flushGit();
  assert.ok(delayed);
  assert.deepEqual(first, ['identity.md', 'memory.md'].map(f => 'agents/slow-seat/' + f));
  assert.equal(git(root, 'show', 'HEAD:agents/slow-seat/memory.md'), 'new memory');
  assert.equal(staged(root), 'stray-root.txt');
  const notices = hive.takeDegraded().filter(n => n.reason === 'git-timeout');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].agentId, 'slow-seat');
  assert.match(notices[0].message, /timed out/i);
});
