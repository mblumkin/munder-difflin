const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const load = require('./load-ts.cjs');
const { saveLastSessionAt } = load('src/core/lastSessionSave.ts');
const { earlierTranscripts } = load('src/shared/lastSession.ts');

function fixture(t) {
  const dir = tempDir(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'last-session.md');
  const transcript = name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '{}\n');
    return file;
  };
  const save = (file, dest = target) => saveLastSessionAt(dest, { reason: 'asked', transcriptPath: file });
  return { target, transcript, save };
}

test('a transient handoff read failure preserves earlier links through retry', async t => {
  const { target, transcript, save } = fixture(t);
  const first = transcript('one'), second = transcript('two');
  await save(first);
  const read = fsp.readFile;
  let attempts = 0;
  t.mock.method(fsp, 'readFile', async function (file, ...args) {
    if (file === target && ++attempts === 1) throw Object.assign(new Error('read failed'), { code: 'EIO' });
    return read.call(this, file, ...args);
  });
  await save(second);
  assert.deepEqual(earlierTranscripts(fs.readFileSync(target, 'utf8')), [second, first]);
  assert.equal(attempts, 2);
});

test('persistent EIO logs the code and still writes the current handoff', async t => {
  const { target, transcript, save } = fixture(t);
  const first = transcript('one'), second = transcript('two');
  await save(first);
  const read = fsp.readFile;
  let attempts = 0;
  t.mock.method(fsp, 'readFile', async function (file, ...args) {
    if (file !== target) return read.call(this, file, ...args);
    attempts++;
    throw Object.assign(new Error('read failed'), { code: 'EIO' });
  });
  const warn = t.mock.method(console, 'warn', () => {});
  await save(second);
  assert.deepEqual(earlierTranscripts(fs.readFileSync(target, 'utf8')), [second]);
  assert.equal(attempts, 3);
  assert.match(warn.mock.calls.map(c => c.arguments.join(' ')).join(' '), /EIO/);
});

test('overlapping saves retain both transcripts in clear order', async t => {
  const { target, transcript, save } = fixture(t);
  const first = transcript('one'), second = transcript('two');
  fs.writeFileSync(target, '');
  let started, resume;
  const reading = new Promise(r => { started = r; });
  const hold = new Promise(r => { resume = r; });
  const read = fsp.readFile;
  let firstRead = true;
  t.mock.method(fsp, 'readFile', async function (file, ...args) {
    const contents = await read.call(this, file, ...args);
    if (file === target && firstRead) {
      firstRead = false;
      started();
      await hold;
    }
    return contents;
  });
  const a = save(first);
  await reading;
  const b = save(second);
  try { await save(second, target + '.other'); } finally { resume(); }
  await Promise.all([a, b]);
  assert.deepEqual(earlierTranscripts(fs.readFileSync(target, 'utf8')), [second, first]);
});

test('a clear without a transcript carries only real paths from old handoffs', async t => {
  const { target, transcript, save } = fixture(t);
  const old = transcript('old');
  const placeholder = 'the app was not told where this session was kept.';
  fs.writeFileSync(target, '- Full conversation: ' + placeholder + '\n## Earlier sessions\n- ' + placeholder + '\n- ' + old + '\n');
  await save(undefined);
  const text = fs.readFileSync(target, 'utf8');
  assert.doesNotMatch(text, /^- Full conversation:/m);
  assert.deepEqual(earlierTranscripts(text), [old]);
});
