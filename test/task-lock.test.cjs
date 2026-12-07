const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');

test('a cooperating agent can publish under its task lock without erasing an acknowledged app edit', t => {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'md-task-lock-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'hive');
  const lock = path.join(root, 'tasks.json.lock');
  const tasks = path.join(root, 'tasks.json');
  fs.mkdirSync(lock, {recursive:true});
  fs.writeFileSync(path.join(lock,'holder'), 'fixture owner=' + process.pid + '\n');
  fs.writeFileSync(tasks, '{"tasks":[]}');
  const hive = new HiveManager(() => home);
  hive.commit = hive.ensureHive = hive.appendLog = () => {};
  const started = Date.now();
  assert.throws(() => hive.addTask({id:'app'}), /nothing was written/i);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(JSON.parse(fs.readFileSync(tasks)).tasks, []);
  fs.writeFileSync(tasks, '{"tasks":[{"id":"agent"}]}');
  fs.rmSync(lock, {recursive:true});
  assert.equal(hive.addTask({id:'app'}), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(tasks)).tasks.map(t => t.id), ['agent','app']);
  assert.equal(fs.existsSync(lock),false);
});

test('unavailable verification data restores the lock and refuses the write', t => {
  const root = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'md-task-lock-'));
  const lock = path.join(root, 'tasks.json.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'holder'), 'owner=2147483647');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (String(file).includes('.stale.')) throw Object.assign(new Error('fixture'), {code:'ENOENT'});
    return read.call(fs, file, ...args);
  });
  const { withTaskLock } = require('./load-ts.cjs')('src/main/taskLock.ts');
  assert.throws(() => withTaskLock(root, () => assert.fail('write admitted')), /ledger is busy/i);
  assert.deepEqual(fs.readdirSync(root), ['tasks.json.lock']);
});
