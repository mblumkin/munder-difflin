const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const { TokenUsage } = require('./load-ts.cjs')('src/main/tokenUsage.ts');

function fixture(t) {
  const dir = tempDir(path.join(os.tmpdir(), 'token-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return name => path.join(dir, name);
}
const sample = (input, sessionId = 's') => ({ agentId: 'pam', sessionId, input });

test('read failure preserves the ledger and replays samples across a session change', t => {
  const file = fixture(t)('ledger');
  const original = JSON.stringify({ v: 1, last: { pam: { session: 's', value: 90 } }, buckets: { pam: { 0: 450 } } });
  fs.writeFileSync(file, original);
  const usage = new TokenUsage(() => file);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', function (p, ...args) {
    if (p === file) throw Object.assign(new Error('read failed'), { code: 'EIO' });
    return read.call(this, p, ...args);
  });
  usage.record(sample(100), 1);
  usage.record(sample(5, 'next'), 900000);
  usage.flush(900001, true);
  assert.equal(read(file, 'utf8'), original);
  mock.mock.restore();
  usage.flush(900002, true);
  const reopened = new TokenUsage(() => file);
  assert.equal(reopened.usedSince('pam', 0), 465);
  assert.equal(reopened.usedSince('pam', 900000), 5);
});

test('dirty usage survives a hive switch and a failed write to the original path', t => {
  const pathFor = fixture(t);
  const a = pathFor('a'), b = pathFor('b');
  let current = a;
  const usage = new TokenUsage(() => current);
  usage.record(sample(10), 1);
  usage.record(sample(30), 2);
  fs.mkdirSync(a); // First rename to A will fail.
  current = b;
  usage.record(sample(8), 3);
  usage.record(sample(12), 4);
  usage.flush(5, true);
  fs.rmdirSync(a);
  usage.flush(6, true);
  assert.equal(new TokenUsage(() => a).usedSince('pam', 0), 20);
  assert.equal(new TokenUsage(() => b).usedSince('pam', 0), 4);
});

for (const [name, bytes] of [
  ['invalid JSON', Buffer.from([0x7b, 0xff, 0x0a])],
  ['array', Buffer.from('[]\n')],
  ['null', Buffer.from('null')]
]) {
  test(name + ' ledger is preserved byte-for-byte and counting resumes', t => {
    const file = fixture(t)('ledger');
    fs.writeFileSync(file, bytes);
    const usage = new TokenUsage(() => file);
    usage.record(sample(10), 1);
    usage.record(sample(30), 2);
    usage.flush(3, true);
    const copies = fs.readdirSync(path.dirname(file)).filter(n => n.startsWith('ledger.damaged-'));
    assert.equal(copies.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), copies[0])), bytes);
    assert.equal(new TokenUsage(() => file).usedSince('pam', 0), 20);
  });
}

test('a failed quarantine preserves the source and retries with pending samples', t => {
  const file = fixture(t)('ledger');
  fs.writeFileSync(file, 'broken');
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, 'writeFileSync', function (p, ...args) {
    if (p.startsWith(file + '.damaged-')) throw new Error('copy failed');
    return write.call(this, p, ...args);
  });
  const usage = new TokenUsage(() => file);
  usage.record(sample(10), 1);
  usage.record(sample(30), 2);
  usage.flush(3, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
  mock.mock.restore();
  usage.flush(4, true);
  assert.equal(new TokenUsage(() => file).usedSince('pam', 0), 20);
});

test('office period cap acts when partial measurements prove the limit is exceeded', t => {
  const {overLimits} = require('./load-ts.cjs')('src/shared/tokenLimits.ts');
  const file = fixture(t)('ledger');
  const ledger = new TokenUsage(() => file);
  ledger.record(sample(10), 1);
  ledger.record(sample(20), 2);
  const notices = [];
  const evaluate = (cap = 5) => overLimits({
    limits: {office: {period:'day', cap}}, managed:['pam'], counted:['pam','god'],
    used: id => ledger.measuredSince(id, 0), partialOffice: message => notices.push(message)
  });
  assert.ok(evaluate().has('pam'));
  assert.equal(evaluate(10).size, 0);
  assert.match(notices[0], /10.*1 of 2/);
  ledger.record({...sample(0), agentId:'god'}, 3);
  assert.ok(evaluate().has('pam'));
  ledger.record({...sample(0), agentId:'god'}, 900001);
  ledger.flush(900002, true);
  const restarted = new TokenUsage(() => file);
  assert.equal(restarted.measuredSince('god', 900000), 0);
  assert.equal(restarted.measuredSince('pam', 900000), null);
});
