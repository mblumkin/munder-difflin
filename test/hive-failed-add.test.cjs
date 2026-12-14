'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HiveCommitQueue } = require('./load-ts.cjs')('src/main/hiveCommitQueue.ts');

for (const staged of [false, true]) {
  test('an unsuccessful add keeps the backup pending with ' + (staged ? 'prior staged work' : 'an empty index'), async t => {
    let fail = true;
    const commits = [];
    const result = (ok, out = '', err = '') => ({ ok, out, err });
    const queue = new HiveCommitQueue({
      hasRepo: () => true, clearStaleLock() {}, warn() {}, sleep: async () => {},
      setTimer: () => 1, clearTimer() {},
      git: async (_, args) => {
        if (args.includes('status')) return result(true, '?? new-file');
        if (args.includes('add')) return result(!fail, '', fail ? 'index write failed' : '');
        if (args.includes('commit')) {
          commits.push(args.at(-1));
          return !fail || staged ? result(true) : result(false, 'nothing to commit');
        }
        return result(true);
      }
    });
    t.after(() => queue.drop());
    queue.mark('hive', 'preserve this event');
    await queue.flush();
    assert.deepEqual(commits, []);
    assert.equal(queue.isIdle(), false);
    fail = false;
    await queue.flush();
    assert.deepEqual(commits, ['preserve this event']);
    assert.equal(queue.isIdle(), true);
  });
}

const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const temp = require('./temp-dir.cjs');

for (const staged of [false, true]) {
  test('HiveManager retries a failed add with ' + (staged ? 'prior staged work' : 'an empty index'), async () => {
    const home = temp(path.join(os.tmpdir(), 'md-add-retry-'));
    const hive = new HiveManager(() => home);
    hive.ensureHive();
    await hive.flushGit();
    const root = hive.root();
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('config', 'status.showUntrackedFiles', 'no');
    if (staged) {
      fs.writeFileSync(path.join(root, 'prior'), 'prior');
      git('add', '--', 'prior');
    }
    const file = path.join(root, 'requested');
    fs.writeFileSync(file, 'requested data');
    const run = hive.git.bind(hive);
    let adds = 0;
    hive.git = (args, ...rest) => {
      if (args[0] === 'add' && args.includes(file) && ++adds === 1)
        return Promise.resolve({ ok: false, out: '', err: 'index write failed' });
      return run(args, ...rest);
    };
    hive.commit('backup requested data', [file]);
    await hive.flushGit();
    assert.equal(adds, 2);
    assert.equal(git('show', 'HEAD:requested'), 'requested data');
    assert.equal(git('log', '-1', '--format=%s').trim(), 'backup requested data');
    if (staged) {
      assert.equal(git('ls-tree', '--name-only', 'HEAD', '--', 'prior'), '');
      assert.equal(git('show', ':prior'), 'prior');
    }
  });
}
