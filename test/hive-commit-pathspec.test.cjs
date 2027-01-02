'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-1522 — the pathspec-add follow-up `gitQueue`'s own doc comment
 * flagged as separate, larger work (originally noted in AEON-1493/1510's
 * notes too): `doCommit`'s `git add -A` stages whatever is on disk at the
 * moment its QUEUED TURN runs, not at the moment `commit()` was called. Two
 * `commit()` calls fired in the same synchronous burst (the common shape —
 * no call site awaits `commit()`) both enqueue before either's `add`
 * executes, so with `-A` the FIRST commit's turn sweeps up the SECOND
 * call's already-written file too, leaving the second call's own
 * `git commit` with nothing left to stage — it silently no-ops on "nothing
 * to commit", and the second call's message never appears in the log at
 * all.
 *
 * `commit()` now accepts an optional `paths` array; `setArchived` and
 * `writeTasks` (among others) pass their own exact write-set instead of
 * relying on `-A`. This proves the fix directly: fire both in the SAME
 * synchronous burst (no await between them) and confirm BOTH commit
 * messages land as separate commits, each staging only its own file — not
 * one message swallowing the other's file, and not one call silently
 * producing no commit at all.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function tmpHome() {
  return makeTempDir(path.join(os.tmpdir(), 'md-hive-pathspec-'));
}

function commitLog(root) {
  const r = spawnSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean);
}

function commitFiles(root, subject) {
  const rev = spawnSync('git', ['log', '--format=%H', '--grep', subject, '-F'], { cwd: root, encoding: 'utf8' })
    .stdout.trim().split('\n')[0];
  const r = spawnSync('git', ['show', '--name-only', '--format=', rev], { cwd: root, encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean);
}

test('two migrated commit() calls in the same synchronous burst land as two separate commits, each staging only its own file', async (t) => {
  const home = tmpHome();
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const hive = new HiveManager(() => home);
  hive.ensureHive();
  await hive.flushGit();

  await hive.ensureAgent({ id: 'a1', name: 'A1', provider: 'claude', cwd: home });
  await hive.flushGit(); // isolate registration's own -A commit from the burst below

  // The burst: two calls, each migrated to pass its own pathspec, fired with
  // NO await between them — both their doCommit() closures enqueue before
  // either's `git add` actually runs, exactly the shape that used to blur.
  hive.setArchived('a1', true); // touches registry.json only
  hive.writeTasks([{ id: 't1', title: 'burst task', status: 'todo', dependsOn: [], priority: 0, createdAt: new Date().toISOString() }]); // touches tasks.json only

  await hive.flushGit();

  const root = path.join(home, 'hive');
  const log = commitLog(root);
  assert.ok(log.includes('hive: archive a1'), `the archive commit must appear on its own — saw: ${JSON.stringify(log)}`);
  assert.ok(log.some((s) => s.startsWith('hive: tasks (')), `the tasks commit must appear on its own — saw: ${JSON.stringify(log)}`);
  assert.notEqual(log[0], log[1], 'the two burst calls must not have collapsed into a single commit');

  // The real property under test: neither commit's diff contains the OTHER
  // call's file — that cross-contamination is exactly what `-A` would have
  // produced had the fix not applied (the first-queued commit sweeping up
  // the second call's already-written file). Whether `log.jsonl` itself
  // shows up in a given commit's diff is incidental: both calls' appendLog
  // writes happen synchronously before either commit's queued turn runs, so
  // whichever commit runs first legitimately captures the whole file and
  // the second has nothing new left in it to stage — not a bug, just `git
  // add` correctly seeing no change.
  const archiveFiles = commitFiles(root, 'hive: archive a1');
  assert.ok(archiveFiles.includes('registry.json'), `the archive commit must stage registry.json — saw: ${JSON.stringify(archiveFiles)}`);
  assert.ok(!archiveFiles.includes('tasks.json'), `the archive commit must NOT stage tasks.json — saw: ${JSON.stringify(archiveFiles)}`);

  const tasksFiles = commitFiles(root, 'hive: tasks (1)');
  assert.ok(tasksFiles.includes('tasks.json'), `the tasks commit must stage tasks.json — saw: ${JSON.stringify(tasksFiles)}`);
  assert.ok(!tasksFiles.includes('registry.json'), `the tasks commit must NOT stage registry.json — saw: ${JSON.stringify(tasksFiles)}`);
});

// AEON-1522 round 3 (Dwight's review, 2026-09-14, SEVERE): pins the fact that made round 2's
// own `written` accumulator unusable in production — `git add` on an EXISTING-but-ignored path
// is refused. Probed directly here (the same instrument Dwight used, not read out of docs)
// rather than assumed, since relying on ignore semantics without checking is exactly how this
// slipped through round 2 in the first place.
test('AEON-1522 round 3 fact-check: `git add` refuses an existing path under a gitignored tree', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.gitignore'), 'ignored/\n');
  fs.mkdirSync(path.join(home, 'ignored'));
  fs.writeFileSync(path.join(home, 'ignored', 'x.json'), '{}');
  fs.writeFileSync(path.join(home, 'log.jsonl'), 'line\n');
  spawnSync('git', ['init', '-q'], { cwd: home });
  spawnSync('git', ['add', '.gitignore'], { cwd: home });
  spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: home });

  const r = spawnSync('git', ['add', '--', path.join(home, 'log.jsonl'), path.join(home, 'ignored', 'x.json')], { cwd: home, encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'git must refuse when an ignored-but-existing path is named explicitly — this is the fact commit()\'s two-signal `paths` contract exists to route around, not paper over');
  assert.match(r.stderr, /ignored by one of your \.gitignore files/i, `expected git's own ignored-path refusal: ${r.stderr}`);

  fs.rmSync(home, { recursive: true, force: true });
});

// AEON-1522 round 3 (Dwight's review, 2026-09-14): the fix — `deliver()`/`routeOnce()` no
// longer collect ANY inbox/outbox path into a pathspec at all, since both are gitignored by
// design in every real agent's own `.gitignore` (`ensureMineIgnore`) and were never valid `git
// add` targets in production. `send()` and `routeOnce()` now pass `[]` explicitly, scoping the
// commit to exactly `log.jsonl`. Proven against a REAL `ensureAgent`/`ensureMineIgnore`-built
// hive (not a hand-created fixture — that gap is exactly how round 2's own bug survived), for
// BOTH call sites this round touched.
test('AEON-1522 round 3: send() and routeOnce() commit cleanly against a REAL ensureAgent hive with .gitignore in effect', async (t) => {
  const home = tmpHome();
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  await hive.flushGit();

  const root = path.join(home, 'hive');
  // Sanity: confirm the real .gitignore this hive actually produces DOES ignore inbox/outbox —
  // if this ever stops being true, the whole premise of this test (and the production fix)
  // changes, and it should fail loudly here rather than pass for an unrelated reason.
  const ignoreCheck = spawnSync('git', ['check-ignore', '-q', path.join(root, 'agents', 'worker-1', 'inbox', 'probe.json')], { cwd: root });
  assert.equal(ignoreCheck.status, 0, 'sanity: a real hive must gitignore inbox/ — if this fails, the fixture no longer matches production');

  hive.send({ to: 'worker-1', act: 'inform', subject: 'hi', body: 'test' }, 'god-1');
  await hive.flushGit();
  const sendFiles = commitFiles(root, 'hive: msg god-1→worker-1 (inform)');
  assert.deepEqual(sendFiles, ['log.jsonl'], `send() must commit exactly log.jsonl, never an inbox path — saw: ${JSON.stringify(sendFiles)}`);

  fs.writeFileSync(path.join(root, 'agents', 'worker-1', 'outbox', 'm2.json'), JSON.stringify({ to: 'god', act: 'done', subject: 'x', body: 'y' }));
  assert.equal(hive.routeOnce(), 1);
  await hive.flushGit();
  const routeFiles = commitFiles(root, 'hive: routed 1 message(s)');
  assert.deepEqual(routeFiles, ['log.jsonl'], `routeOnce() must commit exactly log.jsonl, never an outbox/inbox path — saw: ${JSON.stringify(routeFiles)}`);
});

test('a recreated ignored log does not block tracked changes or deletions', async (t) => {
  const home = tmpHome();
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  await hive.ensureHive();
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const log = path.join(root, 'log.jsonl');
  const board = path.join(root, 'board.md');
  const tasks = path.join(root, 'tasks.json');
  fs.appendFileSync(path.join(root, '.gitignore'), '\nlog.jsonl\nboard.md\n');
  fs.unlinkSync(log);
  hive.commit('rotate log', []);
  await hive.flushGit();
  fs.writeFileSync(log, 'recreated\n');
  fs.appendFileSync(board, 'tracked edit\n');
  fs.unlinkSync(tasks);
  hive.commit('mixed changes', [board, tasks]);
  await hive.flushGit();
  assert.deepEqual(commitFiles(root, 'mixed changes').sort(), ['board.md', 'tasks.json']);
});

test('three failed commits page god once, and a successful commit rearms the alert', async (t) => {
  const home = tmpHome();
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  await hive.ensureAgent({ id: 'chief', name: 'Chief', provider: 'claude', cwd: home, isGod: true });
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const inbox = path.join(root, 'agents', 'chief', 'inbox');
  const board = path.join(root, 'board.md');
  const git = hive.git.bind(hive);
  let fail = true;
  hive.git = (args, ...rest) => fail && args[0] === 'commit-tree'
    ? Promise.resolve({ ok: false, out: '', err: 'fixture hook refusal' }) : git(args, ...rest);
  async function attempt() {
    fs.appendFileSync(board, 'edit\n');
    hive.commit('board changed', [board]);
    await hive.flushGit();
  }
  function countAlerts() {
    const events = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const mail = fs.readdirSync(inbox).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
    return [events.filter(e => e.kind === 'hive-commit-failed').length,
      mail.filter(m => m.subject === 'Hive Git commits are failing').length];
  }
  await attempt();
  await attempt();
  assert.deepEqual(countAlerts(), [2, 0]);
  await attempt();
  await attempt();
  assert.deepEqual(countAlerts(), [4, 1]);
  fail = false;
  await attempt();
  fail = true;
  await attempt();
  await attempt();
  await attempt();
  assert.deepEqual(countAlerts(), [7, 2]);
});

test('scoped staging failures retain the final sanitized reason in the event and inbox', async (t) => {
  const home = tmpHome();
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  await hive.ensureAgent({ id: 'chief', name: 'Chief', provider: 'claude', cwd: home, isGod: true });
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const board = path.join(root, 'board.md');
  const realGit = hive.git.bind(hive);
  let attempts = 0;
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  let failure = 'cannot lock index';
  hive.git = (args, ...rest) => failure && args[0] === 'add'
    ? Promise.resolve({ ok: false, out: '', err: ++attempts % 5 === 0
      ? 'fatal: ' + failure + ' token=fixture_private_value\n' : 'earlier failure' })
    : realGit(args, ...rest);
  async function write() {
    fs.appendFileSync(board, 'edit\n');
    hive.commit('scoped board edit', [board]);
    await hive.flushGit();
  }
  for (const reason of ['cannot lock index', 'pathspec failed']) {
    failure = reason;
    attempts = 0;
    for (let i = 0; i < 3; i++) await write();
    const events = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const event = events.filter(e => e.kind === 'hive-commit-failed').at(-1);
    const expected = 'git add: fatal: ' + reason + ' token=[redacted]';
    assert.equal(event.reason, expected);
    assert.ok(warnings.some(line => line.includes(expected)));
    assert.ok(!warnings.join(' ').includes('fixture_private_value'));
    const inbox = path.join(root, 'agents/chief/inbox');
    const alerts = fs.readdirSync(inbox).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')))
      .filter(m => m.subject === 'Hive Git commits are failing');
    assert.ok(alerts.some(m => m.body.includes(expected)));
    assert.ok(!JSON.stringify([event, alerts]).includes('fixture_private_value'));
    failure = '';
    await write();
  }
});

test('AEON-5337: the private commit index keeps file times and drops what others staged', async (t) => {
  const home = tmpHome();
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  hive.ensureHive();
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const git = (args, env = process.env) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter(Boolean);
  };
  fs.writeFileSync(path.join(root, 'unchanged.txt'), 'unchanged\n');
  git(['add', 'unchanged.txt']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture']);
  fs.writeFileSync(path.join(root, 'theirs.txt'), 'staged by another seat\n');
  git(['add', 'theirs.txt']);

  // diff-files never refreshes: it lists every entry whose recorded file time does not match, and
  // git commit re-reads each of those. A small fixture is fast either way, so count, do not time.
  let seen;
  const original = hive.git.bind(hive);
  hive.git = async (args, cwd, timeoutMs, env) => {
    const result = await original(args, cwd, timeoutMs, env);
    if (args[0] === 'read-tree') {
      seen = { stale: git(['diff-files', '--name-only'], env), staged: git(['diff', '--cached', '--name-only'], env) };
    }
    return result;
  };
  hive.writeTasks([{ id: 't1', title: 'one', status: 'todo', dependsOn: [], priority: 0, createdAt: new Date().toISOString() }]);
  await hive.flushGit();

  assert.ok(seen, 'the commit must build its private index with read-tree');
  assert.ok(!seen.stale.includes('unchanged.txt'), `an unchanged file must keep its time, saw stale: ${seen.stale}`);
  assert.deepEqual(seen.staged, [], 'the private index must start equal to HEAD');
  assert.ok(commitLog(root)[0].startsWith('hive: tasks ('), 'the commit must land');
  assert.deepEqual(git(['diff', '--cached', '--name-only']), ['theirs.txt'], 'the other seat keeps its staged file');
});

for (const flags of [['--assume-unchanged'], ['--skip-worktree'], ['--assume-unchanged', '--skip-worktree']]) {
  for (const scoped of [true, false]) {
    test(`AEON-5337: a file marked ${flags.join(' and ')} is still committed (${scoped ? 'scoped' : 'unscoped'})`, async (t) => {
      const home = tmpHome();
      const hive = new HiveManager(() => home);
      t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
      hive.ensureHive();
      await hive.flushGit();
      const root = path.join(home, 'hive');
      const file = path.join(root, 'marked file.txt');
      const git = (args) => {
        const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
      };
      fs.writeFileSync(file, 'old');
      git(['add', 'marked file.txt']);
      git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture']);
      for (const flag of flags) git(['update-index', flag, 'marked file.txt']);
      fs.writeFileSync(file, 'new');
      fs.writeFileSync(path.join(root, 'theirs.txt'), 'staged by another seat');
      git(['add', 'theirs.txt']);
      await hive.doCommit('marked', scoped ? [file] : undefined, scoped);
      assert.equal(git(['show', 'HEAD:marked file.txt']), 'new');
      if (scoped) assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'theirs.txt');
    });
  }
}

async function committedHive(t) {
  const home = tmpHome();
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  await hive.ensureAgent({ id: 'chief', name: 'Chief', provider: 'claude', cwd: home, isGod: true });
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const events = (kind) => fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter((e) => e.kind === kind);
  const failures = () => [...events('hive-commit-failed'), ...events('hive-commit-refused')];
  return { hive, root, git, events, failures };
}

test('AEON-5338: a commit restores a shared index that was deleted', async (t) => {
  const { hive, root, git, failures } = await committedHive(t);
  const file = path.join(root, 'one.txt');
  fs.writeFileSync(file, 'old');
  await hive.doCommit('one', [file], true);
  fs.rmSync(path.join(root, '.git', 'index'));
  fs.writeFileSync(file, 'new');
  await hive.doCommit('one again', [file], true);
  assert.equal(git(['show', 'HEAD:one.txt']), 'new');
  assert.ok(fs.existsSync(path.join(root, '.git', 'index')), 'the shared index is back');
  assert.equal(git(['diff', '--cached', '--name-only']), '', 'and equals HEAD');
  assert.ok(!fs.existsSync(path.join(root, '.git', 'index.lock')));
  assert.deepEqual(failures(), []);
});

test('AEON-5339: a save with nothing changed is a no-op, and a refusing hook is still reported', async (t) => {
  const { hive, root, git, events, failures } = await committedHive(t);
  const [mine, theirs] = ['mine.txt', 'theirs.txt'].map((f) => path.join(root, f));
  for (const f of [mine, theirs]) fs.writeFileSync(f, 'old');
  await hive.doCommit('both', [mine, theirs], true);
  fs.writeFileSync(theirs, 'edited by another seat');
  const head = git(['rev-parse', 'HEAD']);
  await hive.doCommit('nothing changed', [mine], true);
  assert.equal(git(['rev-parse', 'HEAD']), head);
  assert.deepEqual(failures(), []);
  const inbox = path.join(root, 'agents', 'chief', 'inbox');
  const refusalMail = () => fs.readdirSync(inbox).filter((f) => f.endsWith('.json'))
    .filter((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')).subject === 'A hive Git commit was refused').length;
  assert.equal(refusalMail(), 0);

  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho REFUSED >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(mine, 'new');
  await hive.doCommit('refused by the hook', [mine], true);
  assert.equal(events('hive-commit-refused').length, 1);
  assert.equal(refusalMail(), 1);
});

for (const scoped of [true, false]) {
  test(`AEON-5339: a file that arrives just after git add is still committed (${scoped ? 'scoped' : 'unscoped'})`, async (t) => {
    const { hive, root, git, failures } = await committedHive(t);
    const dir = path.join(root, 'late');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'early.txt'), 'early');
    await hive.doCommit('early', undefined);
    const original = hive.git.bind(hive);
    let adds = 0;
    hive.git = async (args, ...rest) => {
      const result = await original(args, ...rest);
      if (args[0] === 'add' && ++adds === 1) fs.writeFileSync(path.join(dir, 'late.txt'), 'late');
      return result;
    };
    await hive.doCommit('late', scoped ? [dir] : undefined, scoped);
    assert.equal(git(['show', 'HEAD:late/late.txt']), 'late');
    assert.equal(adds, 2);
    assert.deepEqual(failures(), []);
  });
}

test('AEON-5340: a nested repository is found whatever its name, and an ordinary folder is never left out for it', async (t) => {
  const { hive, root, git, events, failures } = await committedHive(t);
  const seat = path.join(root, 'agents', 'chief');
  const names = ['line\nbreak', "mine' does not have a commit checked out\nrest"];
  for (const name of names) assert.equal(spawnSync('git', ['init', '-q', path.join(seat, name)]).status, 0);
  fs.mkdirSync(path.join(seat, 'mine'));
  fs.writeFileSync(path.join(seat, 'mine', 'note.md'), 'kept');
  await hive.doCommit('seat', [seat], true);
  assert.equal(git(['show', 'HEAD:agents/chief/mine/note.md']), 'kept');
  assert.deepEqual(failures(), []);
  assert.deepEqual(events('hive-commit-skipped').map((e) => e.path).sort(), names.map((n) => 'agents/chief/' + n).sort());
});

for (const scoped of [true, false]) {
  test(`AEON-5340: a nested repository without a commit does not block the rest (${scoped ? 'scoped' : 'unscoped'})`, async (t) => {
    const { hive, root, git, events, failures } = await committedHive(t);
    const seat = path.join(root, 'agents', 'chief');
    const nested = ['empty é', path.join('wip', 'empty two')].map((d) => path.join(seat, d));
    for (const dir of nested) {
      fs.mkdirSync(dir, { recursive: true });
      assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
      fs.writeFileSync(path.join(dir, 'file'), 'x');
    }
    for (const text of ['one', 'two']) {
      fs.writeFileSync(path.join(seat, 'note.md'), text);
      await hive.doCommit('seat', scoped ? [seat] : undefined, scoped);
      assert.equal(git(['show', 'HEAD:agents/chief/note.md']), text);
    }
    assert.deepEqual(failures(), []);
    assert.deepEqual(events('hive-commit-skipped').map((e) => e.path).sort(),
      ['agents/chief/empty é', 'agents/chief/wip/empty two'], 'each skipped folder is logged once');
    assert.equal(git(['ls-files', '--', 'agents/chief/empty é', 'agents/chief/wip/empty two']), '');
  });
}
