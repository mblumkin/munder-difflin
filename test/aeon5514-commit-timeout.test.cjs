'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const makeTempDir = require('./temp-dir.cjs');
const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');

async function fixture(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-5514-'));
  const h = new HiveManager(() => home);
  t.after(() => h.flushGit());
  h.ensureHive();
  await h.flushGit();
  const root = h.root();
  const git = (...args) => cp.execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const file = path.join(root, 'memory.md');
  fs.writeFileSync(path.join(root, 'another'), 'staged');
  git('add', 'another');
  const staged = git('rev-parse', ':another');
  const clean = () => {
    assert.equal(git('diff', '--cached', '--name-only'), 'another');
    assert.equal(git('rev-parse', ':another'), staged);
    assert.deepEqual(fs.readdirSync(path.join(root, '.git')).filter(n => /^index\.lock|^md-hive-index-/.test(n)), []);
  };
  return { h, root, file, git, clean };
}

test('real add, commit, status and reconciliation survive 15 seconds on the child timer', async t => {
  const { h, root, file, git, clean } = await fixture(t);
  const spawn = cp.spawn;
  const observed = [];
  // Drive only the child deadline. The real Git process still runs to close,
  // and the queue, retry backoff and watchdog retain their normal clocks.
  const timer = global.setTimeout;
  let next;
  t.mock.method(cp, 'spawn', (bin, args, options) => {
    const proc = spawn(bin, args, options);
    if (bin === h.gitBin) next = args.find(arg => ['add','update-ref','status','reset'].includes(arg));
    return proc;
  });
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    const command = next;
    next = undefined;
    if (command) {
      observed.push([command, ms]);
      if (ms <= 15000) queueMicrotask(fn);
    }
    return timer(fn, ms, ...args);
  });
  fs.writeFileSync(file, 'memory');
  h.commit('save memory', [file], { exact: true, seat: { id: 'worker-test', name: 'Test' } });
  await h.flushGit();
  h.appendLog({kind: 'message'});
  h.commit('routed', []);
  await h.flushGit();
  const status = await h.git(['status', '--porcelain'], root);
  assert.equal(status.ok, true);
  assert.deepEqual(observed.map(([name]) => name), ['add','update-ref','reset','add','update-ref','reset','status']);
  for (const [,ms] of observed) assert.ok(ms > 15000 && ms <= 30000);
  assert.equal(git('show','HEAD:memory.md'), 'memory');
  assert.equal(git('log','-2','--format=%s'), 'routed\nsave memory');
  assert.equal(h.logTail().some(e => e.kind === 'git-timeout'), false);
  clean();
});

test('a timeout after the ref moved is never retried even if a hook printed a lock error', async t => {
  const { h, file, git, clean } = await fixture(t);
  fs.writeFileSync(file, 'once');
  const real = h.git.bind(h);
  let calls = 0;
  t.mock.method(h, 'git', async (args,...rest) => {
    const result = await real(args,...rest);
    if (args[0] !== 'update-ref') return result;
    ++calls;
    return { ok: false, timedOut: true, out: '', err: 'fatal: cannot lock ref' };
  });
  h.commit('once', [file]);
  await h.flushGit();
  assert.equal(calls, 1);
  assert.equal(git('show', 'HEAD:memory.md'), 'once');
  assert.equal(h.logTail().at(-1).outcome, 'committed');
  clean();
});

test('a 15-second-old competing index lock is left alone', async t => {
  const { h, root } = await fixture(t);
  const lock = path.join(root,'.git/index.lock');
  fs.writeFileSync(lock,'not ours');
  const at = new Date(Date.now()-15000);
  fs.utimesSync(lock,at,at);
  h.clearStaleLock(root);
  assert.equal(fs.readFileSync(lock,'utf8'),'not ours');
});

test('a timeout before the ref moved leaves staging and HEAD alone', async t => {
  const { h, file, git, clean } = await fixture(t);
  const before = git('rev-parse', 'HEAD');
  fs.writeFileSync(file, 'unsaved');
  const real = h.git.bind(h);
  let calls = 0;
  t.mock.method(h, 'git', async (args, ...rest) => {
    if (args[0] !== 'update-ref') return real(args, ...rest);
    ++calls;
    return { ok: false, timedOut: true, out: 'nothing to commit', err: 'fatal: cannot lock ref' };
  });
  h.commit('uncertain', [file]);
  await h.flushGit();
  assert.equal(calls, 1);
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.equal(h.logTail().at(-1).outcome, 'failed');
  clean();
});
