'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const makeTempDir = require('./temp-dir.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

function fixture(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-timing-'));
  const hive = new HiveManager(() => home);
  t.after(() => hive.flushGit());
  return { home, hive, root: hive.root() };
}

test('sample fires while queued, and completion cancels outstanding timers', async t => {
  const { hive } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sample = t.mock.method(require('node:child_process'), 'execFile', () => {});
  const events = [];
  hive.appendLog = e => events.push(e);
  let release;
  hive.enqueueGit(() => new Promise(resolve => { release = resolve; }));
  hive.doCommit = async () => {};
  hive.commit('pending', []);
  await Promise.resolve();
  try {
    t.mock.timers.tick(999);
    assert.equal(sample.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(sample.mock.callCount(), 1);
    assert.deepEqual(events, []);
  } finally { release(); }
  await hive.flushGit();
  hive._lastCommitSampleAt = -Infinity;
  hive.commit('fast', []);
  await hive.flushGit();
  t.mock.timers.tick(2000);
  assert.equal(sample.mock.callCount(), 1);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'hive-commit-timing');
});

test('real post-commit mirror is nested in git, scoped and counted exactly once', async t => {
  const { hive, home, root } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  hive.ensureHive();
  await hive.flushGit();
  const mirror = path.join(home, 'private-target.git');
  git('init', '-q', '--bare', mirror);
  git('branch', '-M', 'main');
  git('config', 'core.hooksPath', '.git/hooks');
  const hook = path.join(root, '.git/hooks/post-commit');
  fs.writeFileSync(hook, '#!/bin/sh\ngit push -q ../private-target.git refs/heads/main:refs/heads/hive-main\n');
  fs.chmodSync(hook, 0o755);
  const file = path.join(root, 'sensitive-filename');
  fs.writeFileSync(file, 'v1');
  const prior = process.env.GIT_TRACE2_EVENT;
  hive.commit('private-message', [file]);
  await hive.flushGit();
  assert.equal(process.env.GIT_TRACE2_EVENT, prior);
  assert.equal(git('--git-dir', mirror, 'rev-parse', 'hive-main'), git('rev-parse', 'HEAD'));
  const rows = hive.logTail().filter(e => e.kind === 'hive-commit-timing');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].mirrorMs, 0);
  const r = rows[1];
  assert.equal(r.outcome, 'committed');
  assert.ok(r.mirrorMs > 0 && r.gitMs > 0 && r.queuedMs >= 0);
  assert.equal(r.mirrorExit, 0);
  assert.ok(r.commands.commit >= r.mirrorMs && r.commands.add > 0);
  assert.ok(Math.abs(r.totalMs - r.queuedMs - r.lockWaitMs - r.retryMs - r.gitMs - r.mirrorMs - r.otherMs) < 0.01);
  assert.doesNotMatch(JSON.stringify(rows), /private-target|sensitive-filename|private-message/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.git')).filter(x => x.startsWith('md-hive-index-')), []);
  fs.writeFileSync(hook, '#!/bin/sh\ngit push -q ../missing.git refs/heads/main:refs/heads/hive-main\n');
  fs.writeFileSync(file, 'v2');
  hive.commit('another', [file]);
  await hive.flushGit();
  const failed = hive.logTail().filter(e => e.kind === 'hive-commit-timing').at(-1);
  assert.equal(failed.outcome, 'committed');
  assert.ok(failed.mirrorExit > 0 && failed.mirrorMs > 0);
});

test('a throwing operation still reports once and releases the next slot', async t => {
  const { hive } = fixture(t);
  const events = [];
  hive.appendLog = e => events.push(e);
  hive.doCommit = async msg => { if (msg === 'first') throw Error('private'); };
  hive.commit('first', []);
  hive.commit('second', []);
  await hive.flushGit();
  assert.equal(events[0].kind, 'hive-commit-failed');
  assert.deepEqual(events.filter(e => e.kind === 'hive-commit-timing').map(e => e.outcome), ['failed', 'noop']);
});

test('missing, truncated or malformed Trace2 is unknown. Ignore unrelated pushes', t => {
  const { mirrorTime } = loadTs('src/main/commit-timing.ts');
  const file = path.join(makeTempDir(path.join(os.tmpdir(), 'md-trace-')), 'trace');
  assert.equal(mirrorTime(file), null);
  const start = { event: 'start', sid: 'p', argv: ['git', 'commit'] };
  const push = { event: 'start', sid: 'p/q', argv: ['git', 'push', 'remote', 'refs/heads/main:refs/heads/hive-main'] };
  const exit = { event: 'exit', sid: 'p', code: 0, t_abs: 1 };
  const parse = (...rows) => {
    fs.writeFileSync(file, rows.map(x => JSON.stringify(x)).join('\n'));
    return mirrorTime(file);
  };
  assert.equal(parse(start, push, exit), null);
  assert.equal(parse(start, push), null);
  assert.deepEqual(parse(start, { ...push, argv: ['git', 'push', 'other'] }, exit), { ms: 0, code: null });
  assert.deepEqual(parse(start, push, { ...exit, sid: 'p/q', t_abs: 0.123 }, exit), { ms: 123, code: 0 });
  fs.appendFileSync(file, '\n{');
  assert.equal(mirrorTime(file), null);
});

test('index contention is separate from queue and Git time', async t => {
  const { hive, root } = fixture(t);
  hive.ensureHive();
  await hive.flushGit();
  const lock = path.join(root, '.git/index.lock');
  fs.writeFileSync(lock, 'occupied');
  hive.clearStaleLock = () => {};
  const backoff = hive.commitBackoff.bind(hive);
  hive.commitBackoff = (_, lock) => backoff(1, lock); // shorten only the simulated contention
  hive.commit('blocked', []);
  await hive.flushGit();
  const event = hive.logTail().filter(e => e.kind === 'hive-commit-timing').at(-1);
  assert.equal(event.outcome, 'failed');
  assert.ok(event.lockWaitMs > 0);
  assert.equal(event.gitMs, 0);
  assert.equal(event.retryMs, 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'occupied');
});

test('timing rows alone cannot create another commit, and real external log edits still land', async t => {
  const { hive, root } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  hive.ensureHive();
  await hive.flushGit();
  const head = git('rev-parse', 'HEAD');
  hive.commit('nothing new', []);
  hive.commit('still nothing', []);
  await hive.flushGit();
  assert.equal(git('rev-parse', 'HEAD'), head);
  const events = hive.logTail().filter(e => e.kind === 'hive-commit-timing');
  assert.deepEqual(events.map(e => e.outcome), ['committed', 'noop', 'noop']);
  fs.appendFileSync(path.join(root, 'log.jsonl'), '{"kind":"external"}\n');
  hive.commit('external log', []);
  await hive.flushGit();
  assert.match(git('show', 'HEAD:log.jsonl'), /"kind":"external"/);
});

test('a running operation is sampled before it resolves and never again after completion', async t => {
  const { hive } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sample = t.mock.method(require('node:child_process'), 'execFile', () => {});
  let release;
  hive.doCommit = () => new Promise(resolve => { release = resolve; });
  hive.commit('running', []);
  await Promise.resolve();
  try {
    assert.equal(typeof release, 'function');
    t.mock.timers.tick(1000);
    assert.equal(sample.mock.callCount(), 1);
  } finally { release(); }
  await hive.flushGit();
  t.mock.timers.tick(3600000);
  assert.equal(sample.mock.callCount(), 1);
});

test('after restart the router guard still rejects unrelated work, but real log edits land', t => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-restart-'));
  const root = path.join(home, 'hive');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const run = phase => execFileSync(process.execPath, ['-e', `
    const { HiveManager } = require('./test/load-ts.cjs')('src/main/hive.ts');
    const h = new HiveManager(() => process.argv[1]);
    if (process.argv[2] === 'init') h.ensureHive();
    else h.commit('guarded edit', [require('node:path').join(h.root(), 'board.md')]);
    h.flushGit().then(() => console.log(h.logTail().at(-1).outcome));
  `, home, phase], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', stdio: 'pipe' }).trim();
  assert.equal(run('init'), 'committed');
  git('config', 'core.hooksPath', '.git/hooks');
  const hook = path.join(root, '.git/hooks/pre-commit');
  fs.writeFileSync(hook, "#!/bin/sh\ngit reset -q HEAD -- . ':(exclude)log.jsonl'\ngit diff --cached --quiet HEAD -- && exit 1\nexit 0\n");
  fs.chmodSync(hook, 0o755);
  const head = git('rev-parse', 'HEAD');
  fs.appendFileSync(path.join(root, 'board.md'), 'guarded edit\n');
  assert.equal(run('restart'), 'failed');
  assert.equal(git('rev-parse', 'HEAD'), head);
  const log = path.join(root, 'log.jsonl');
  fs.appendFileSync(log, '{"kind":"external"}\n{"kind":"hive-commit-timing"}\n');
  assert.equal(run('external'), 'committed');
  assert.match(git('show', 'HEAD:log.jsonl'), /"kind":"external"/);
  assert.equal(git('diff', '--name-only', head, 'HEAD'), 'log.jsonl');
  assert.match(git('diff', '--name-only'), /board.md/);
});

test('a metadata change alone stays a no-op, a normal append needs no extra Git diff', async t => {
  const { hive, root } = fixture(t);
  hive.ensureHive();
  await hive.flushGit();
  const log = path.join(root, 'log.jsonl');
  const original = fs.readFileSync(log);
  fs.utimesSync(log, 1000, 1000);
  assert.deepEqual(fs.readFileSync(log), original);
  const git = t.mock.method(hive, 'git');
  hive.commit('metadata change', []);
  await hive.flushGit();
  assert.equal(hive.logTail().at(-1).outcome, 'noop');
  const diffs = () => git.mock.calls.filter(c => c.arguments[0].includes('-U0')).length;
  assert.equal(diffs(), 1);
  hive.appendLog({ kind: 'message' });
  hive.commit('real event', []);
  await hive.flushGit();
  assert.equal(hive.logTail().at(-1).outcome, 'committed');
  assert.equal(diffs(), 1);
  const history = execFileSync('git', ['show', 'HEAD:log.jsonl'], { cwd: root, encoding: 'utf8' });
  assert.match(history, /"kind":"message"/);
});
