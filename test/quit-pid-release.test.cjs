const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const kill = load('src/main/procKill.ts');
const { PtyManager } = load('src/main/pty.ts');

test('quit lets Git remove its index lock and reaps a HUP-ignoring group', { skip: process.platform === 'win32' }, async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { execFileSync, spawn } = require('node:child_process');
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'quit-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* filter=slow\n');
  fs.writeFileSync(path.join(dir, 'file'), 'content');
  const git = spawn('git', ['-c', 'filter.slow.clean=sleep 30; cat', 'add', 'file'], { cwd: dir, detached: true, stdio: 'ignore' });
  const stubborn = spawn('sh', ['-c', 'trap "" HUP; touch ready; exec sleep 30'], { cwd: dir, detached: true, stdio: 'ignore' });
  const manager = new PtyManager();
  for (const child of [git, stubborn]) {
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
    manager.sessions.set(String(child.pid), { proc: { pid: child.pid, kill() { child.kill('SIGHUP'); } }, pending: '' });
  }
  const lock = path.join(dir, '.git/index.lock');
  const ready = () => fs.existsSync(lock) && fs.existsSync(path.join(dir, 'ready'));
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(ready(), 'Git holds its lock and the second group ignores HUP');
  manager.killAll();
  assert.equal(fs.existsSync(lock), false);
  for (let i = 0; i < 100 && kill.isAlive(-stubborn.pid); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(kill.isAlive(-stubborn.pid), false);
});

test('a gone process group and leader receive only existence probes', { skip: process.platform === 'win32' }, t => {
  const calls = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    calls.push([pid, signal]);
    throw Object.assign(Error('gone'), {code: 'ESRCH'});
  });
  kill.hardKillTree(12345);
  assert.deepEqual(calls, [[-12345, 0], [12345, 0]]);
});
