const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const { readLinesForward, readLinesBackward } = require('./load-ts.cjs')('src/main/historyTail.ts');
for (const direction of ['forward', 'backward']) {
  test(direction + ' scan retries a truncation without returning stale buffer contents', t => {
    const dir = tempDir(path.join(os.tmpdir(), 'history-tail-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(file, 'a\nb\nc\nd\n');
    const read = fs.readSync;
    let calls = 0;
    t.mock.method(fs, 'readSync', function (...args) {
      if (++calls === 2) fs.truncateSync(file, 2);
      return read.apply(this, args);
    });
    const res = direction === 'forward' ? readLinesForward(file, 0, { chunk: 4 })
      : readLinesBackward(file, null, () => false, { chunk: 4 });
    assert.equal(res.size, 2);
    assert.deepEqual(res.lines, [{ offset: 0, text: 'a' }]);
  });
}

test('the turn reader reevaluates the surviving prompt after a retry', t => {
  const { sessionTurnRead } = require('./load-ts.cjs')('src/main/sessionTurn.ts');
  const dir = tempDir(path.join(os.tmpdir(), 'session-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'chat.jsonl');
  const prompt = '{"type":"user","message":{"content":"hello"}}\n';
  fs.writeFileSync(file, prompt + 'x'.repeat(66000) + '\n{}\n');
  const read = fs.readSync;
  let calls = 0;
  t.mock.method(fs, 'readSync', function (...args) {
    if (++calls === 2) fs.truncateSync(file, Buffer.byteLength(prompt));
    return read.apply(this, args);
  });
  assert.equal(sessionTurnRead(file, 0), 'open');
});
