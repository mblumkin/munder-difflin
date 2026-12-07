'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDir = require('./temp-dir.cjs');
const transcript = require('./load-ts.cjs')('src/main/transcript.ts');
const { projectDir, readAgentUsage, resolveSessionCwd, seedSessionTranscript } = transcript;
const home = tempDir(path.join(os.tmpdir(), 'transcript-recovery-'));
process.env.HOME = process.env.USERPROFILE = home;
const record = n => JSON.stringify({type: 'assistant', message: { usage: { input_tokens: n } }}) + '\n';
function write(cwd, name, data) {
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, name + '.jsonl');
  fs.writeFileSync(file, data);
  return file;
}

test('failed append retains prior totals and retries only its unread tail', t => {
  const cwd = '/retry';
  const first = record(21);
  const file = write(cwd, 's', first);
  assert.equal(readAgentUsage(cwd).inputTokens, 21);
  fs.appendFileSync(file, record(18));
  const read = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (...args) => {
    positions.push(args[4]);
    if (positions.length === 1) throw new Error('transient EIO');
    return read(...args);
  });
  assert.equal(readAgentUsage(cwd).inputTokens, 21);
  assert.equal(readAgentUsage(cwd).inputTokens, 39);
  assert.deepEqual(positions, [first.length, first.length]);
});

test('same-size rewrite replaces totals and large rewrites go through the async reader', async () => {
  const cwd = '/rewrite';
  const file = write(cwd, 's', record(21));
  assert.equal(readAgentUsage(cwd).inputTokens, 21);
  fs.writeFileSync(file, record(87));
  fs.utimesSync(file, 1000, 1000);
  assert.equal(readAgentUsage(cwd).inputTokens, 87);
  const padding = ' '.repeat(2 * 1024 * 1024) + '\n';
  async function settled(expected) {
    for (let i = 0; i < 500; i++) {
      const usage = readAgentUsage(cwd);
      if (usage && usage.inputTokens === expected) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('async read did not publish replacement');
  }
  // Publish a fresh large transcript before testing an equal-size rewrite.
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, record(55) + padding);
  await settled(55);
  fs.writeFileSync(file, record(66) + padding);
  fs.utimesSync(file, 2000, 2000);
  assert.equal(readAgentUsage(cwd), null);
  await settled(66);
});

test('resume seeds the newest usable copy and preserves a live target', () => {
  const id = 'duplicate';
  const old = write('/a', id, '{"cwd":"/old"}\n');
  const newer = write('/b', id, '{"cwd":"/new"}\n');
  write('/empty', id, '');
  fs.utimesSync(old, 1000, 1000);
  fs.utimesSync(newer, 2000, 2000);
  assert.equal(resolveSessionCwd(id), '/new');
  assert.equal(seedSessionTranscript('/target', id), true);
  const target = path.join(projectDir('/target'), id + '.jsonl');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"cwd":"/new"}\n');
  fs.writeFileSync(target, 'live');
  assert.equal(seedSessionTranscript('/target', id), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'live');
});

test('equal mtimes use a stable source and unreadable copies are skipped', t => {
  const id = 'tie';
  const a = write('/a', id, '{"cwd":"/a"}\n');
  const b = write('/b', id, '{"cwd":"/b"}\n');
  fs.utimesSync(a, 1000, 1000);
  fs.utimesSync(b, 1000, 1000);
  assert.equal(resolveSessionCwd(id), '/a');
  const access = fs.accessSync;
  t.mock.method(fs, 'accessSync', (file, mode) => {
    if (file === a) throw new Error('unreadable');
    return access(file, mode);
  });
  assert.equal(resolveSessionCwd(id), '/b');
  assert.equal(seedSessionTranscript('/seed-tie', id), true);
  assert.equal(fs.readFileSync(path.join(projectDir('/seed-tie'), id + '.jsonl'), 'utf8'), '{"cwd":"/b"}\n');
});

test('a failed first read reports unavailable and the next call retries', t => {
  write('/first', 's', record(10));
  const fault = t.mock.method(fs, 'readSync', () => { throw new Error('transient EIO'); });
  assert.equal(readAgentUsage('/first'), null);
  fault.mock.restore();
  assert.equal(readAgentUsage('/first').inputTokens, 10);
});

for (const large of [false, true]) {
  test('persistent unreadable sibling is skipped until its stat changes: ' + (large ? 'async' : 'sync'), async t => {
    const cwd = '/persistent-' + large;
    write(cwd, 'good', record(15));
    const file = write(cwd, 'bad', record(20) + (large ? ' '.repeat(2 ** 20) + '\n' : ''));
    const api = large ? fs.promises : fs;
    const method = large ? 'open' : 'openSync';
    const original = api[method];
    let attempts = 0;
    const fault = t.mock.method(api, method, (...args) => {
      if (args[0] === file) { attempts++; throw new Error('EACCES'); }
      return original.apply(api, args);
    });
    const warn = t.mock.method(console, 'warn', () => {});
    for (let i = 0; i < 3; i++) {
      readAgentUsage(cwd);
      await new Promise(resolve => setImmediate(resolve));
    }
    for (let i = 0; i < 3; i++) assert.equal(readAgentUsage(cwd)?.inputTokens, 15);
    assert.equal(attempts, 3);
    assert.equal(warn.mock.calls.filter(c => c.arguments.join(' ').includes(file)).length, 1);
    fault.mock.restore();
    fs.writeFileSync(file, record(31));
    assert.equal(readAgentUsage(cwd)?.inputTokens, 46);
  });
}
