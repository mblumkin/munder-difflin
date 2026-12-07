'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const loadTs = require('./load-ts.cjs');
const { SlackPoller } = loadTs('src/main/slackPoller.ts');

const row = n => ({ ts: n + '.000000', type: 'message', user: 'U', text: 'row ' + n });
const ok = (messages, extra) => ({ ok: true, json: { messages, ...extra } });
function fixture(history, onMessage, log) {
  const file = path.join(tempDir(path.join(os.tmpdir(), 'slack-delivery-')), 'state.json');
  const p = new SlackPoller({ stateFile: file, botToken: 'fixture', channelId: 'D1', channelType: 'im',
    identity: { botUserId: 'B' }, intervalMs: 0, now: () => 1000,
    api: async (method, token, params) => method === 'conversations.history' ? history(params) : ok([]),
    onMessage, log });
  return { p, file };
}

test('drains unread pages oldest first, resuming a rate-limited next page', async () => {
  const seen = [], pages = [];
  let limited = false;
  const { p } = fixture(({ oldest, cursor }) => {
    pages.push([oldest, cursor]);
    if (oldest === row(4).ts) return ok([]);
    if (!cursor) return ok([row(4), row(3)], { has_more: true, response_metadata: { next_cursor: 'older' } });
    if (!limited) { limited = true; return { ok: false, status: 429, retryAfterMs: 120000 }; }
    return ok([row(2)]);
  }, m => seen.push(m.ts));
  await p.start();
  assert.equal((await p.sweepNow()).error, 'ratelimited');
  assert.deepEqual(seen, []);
  assert.equal((await p.sweepNow()).delivered, 3);
  assert.deepEqual(seen, [2, 3, 4].map(n => row(n).ts));
  await p.sweepNow();
  assert.deepEqual(pages, [[row(1).ts, undefined], [row(1).ts, 'older'], [row(1).ts, 'older'], [row(4).ts, undefined]]);
});

for (const failure of ['throw', 'reject']) {
  test('a consumer ' + failure + ' preserves the failed and later rows for retry', async () => {
    let fail = true;
    const calls = [];
    const { p, file } = fixture(({ oldest }) => ok([4, 3, 2].map(row).filter(m => m.ts > oldest)), m => {
      calls.push(m.ts);
      if (m.ts === row(3).ts && fail) {
        fail = false;
        if (failure === 'throw') throw Error('busy');
        const rejection = Promise.reject(Error('busy'));
        rejection.catch(() => {}); // v1 ignores this promise
        return rejection;
      }
    });
    await p.start();
    assert.equal((await p.sweepNow()).ok, false);
    assert.equal(JSON.parse(fs.readFileSync(file)).cursor, row(2).ts);
    assert.equal((await p.sweepNow()).delivered, 2);
    assert.deepEqual(calls, [2, 3, 3, 4].map(n => row(n).ts));
  });
}

test('a temporary state read failure preserves existing bytes and retries before polling', async (t) => {
  const oldest = [];
  const { p, file } = fixture(params => { oldest.push(params.oldest); return ok([]); }, () => {});
  const original = JSON.stringify({ channel: 'D1', cursor: '0.500000', threads: {} });
  fs.writeFileSync(file, original);
  const read = fs.readFileSync;
  const fault = t.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === file) throw Object.assign(Error('io'), { code: 'EIO' });
    return read(...args);
  });
  await p.start();
  await p.sweepNow();
  assert.deepEqual(oldest, []);
  assert.equal(read(file, 'utf8'), original);
  fault.mock.restore();
  await p.sweepNow();
  assert.deepEqual(oldest, ['0.500000']);
});

for (const original of [Buffer.from([0xff, 0x7b]), Buffer.from('{"channel":"D1"}')]) {
  test('saves damaged state bytes and resumes polling for ' + original.toString('hex'), async () => {
    const oldest = [], logs = [];
    const { p, file } = fixture(params => { oldest.push(params.oldest); return ok([]); }, () => {}, line => logs.push(line));
    fs.writeFileSync(file, original);
    await p.start();
    await p.sweepNow();
    const copies = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('state.json.damaged-'));
    assert.equal(copies.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), copies[0])), original);
    assert.ok(logs.some(line => line.includes(copies[0])));
    assert.deepEqual(oldest, [row(1).ts]);
    assert.equal(JSON.parse(fs.readFileSync(file)).cursor, row(1).ts);
  });
}

test('keeps the source and retries when saving its damaged copy fails', async t => {
  const oldest = [];
  const { p, file } = fixture(params => { oldest.push(params.oldest); return ok([]); }, () => {});
  fs.writeFileSync(file, 'broken');
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).includes('.damaged-')) throw Error('disk full');
    return write(target, ...args);
  });
  await p.start();
  await p.sweepNow();
  assert.deepEqual(oldest, []);
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
  fault.mock.restore();
  await p.sweepNow();
  assert.deepEqual(oldest, [row(1).ts]);
});

test('skips a repeatedly failing event on attempt three and delivers the next row', async () => {
  const calls = [], logs = [];
  const { p, file } = fixture(({ oldest }) => ok([4, 3, 2].map(row).filter(m => m.ts > oldest)), m => {
    calls.push(m.ts);
    if (m.ts === row(3).ts) throw Error('invalid_auth');
  }, line => logs.push(line));
  await p.start();
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await p.sweepNow()).ok, false);
    assert.equal(p.status().running, true);
    assert.equal(JSON.parse(fs.readFileSync(file)).cursor, row(2).ts);
  }
  assert.equal((await p.sweepNow()).delivered, 1);
  await p.sweepNow();
  assert.deepEqual(calls, [2, 3, 3, 3, 4].map(n => row(n).ts));
  assert.equal(JSON.parse(fs.readFileSync(file)).cursor, row(4).ts);
  assert.ok(logs.some(line => line.includes('D1:' + row(3).ts) && line.includes('invalid_auth')));
});
