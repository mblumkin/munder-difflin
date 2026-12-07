'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDir = require('./temp-dir.cjs');
const { SlackSocketClient } = require('./load-ts.cjs')('src/main/slackSocket.ts');
const flush = () => new Promise(resolve => setImmediate(resolve));
const row = n => ({ type: 'message', ts: n + '.000000', user: 'U', text: 'message', channel: 'D', channel_type: 'im' });

async function fixture(onMessage, history = [], catchupMs = 60000) {
  const ws = new EventEmitter(), acks = [], logs = [];
  ws.send = text => acks.push(JSON.parse(text).envelope_id);
  ws.close = () => {};
  const stateFile = path.join(tempDir(path.join(os.tmpdir(), 'socket-delivery-')), 'poll.json');
  const retryTimers = [];
  const client = new SlackSocketClient({ appToken: 'fake', botToken: 'fake', stateFile, channelId: 'D', catchupMs,
    onMessage, wsFactory: () => ws, timers: { setTimeout: (fn, ms) => { if ([500, 2000].includes(ms)) retryTimers.push({ fn, ms }); return {}; }, clearTimeout() {} }, now: () => 1000,
    log: line => logs.push(line), api: async method => ({ ok: true, json: method === 'conversations.history' ? { messages: history } : { user_id: 'B', url: 'wss://fixture' } }) });
  await client.start();
  const send = (n, envelope) => ws.emit('message', JSON.stringify({ type: 'events_api', envelope_id: envelope, payload: { event: row(n) } }));
  const retry = async ms => { await flush(); const timer = retryTimers.shift(); assert.equal(timer?.ms, ms); timer.fn(); await flush(); };
  return { retry, send, ws, acks, logs, cursor: () => JSON.parse(fs.readFileSync(stateFile)).cursor };
}

for (const mode of ['throw', 'reject']) {
  test(mode + ' retries, holds the cursor and deduplicates overlapping live and swept events', async () => {
    let finish;
    const calls = [];
    const { retry, send, ws, acks, cursor } = await fixture(m => {
      calls.push(m.ts);
      if (calls.length === 1) {
        if (mode === 'throw') throw Error('busy');
        const failure = Promise.reject(Error('busy'));
        failure.catch(() => {}); // the original consumer promise can be left unobserved
        return failure;
      }
      if (calls.length === 2) return new Promise(resolve => { finish = resolve; });
    }, [row(2)]);
    send(2, 'first');
    send(2, 'duplicate');
    send(3, 'next');
    assert.deepEqual(acks, ['first', 'duplicate', 'next']);
    ws.emit('message', JSON.stringify({ type: 'hello' }));
    await flush();
    assert.equal(cursor(), row(1).ts);
    assert.deepEqual(calls, [row(2).ts]);
    await retry(500);
    assert.deepEqual(calls, [row(2).ts, row(2).ts]);
    finish();
    await flush();
    assert.deepEqual(calls, [row(2).ts, row(2).ts, row(3).ts]);
    assert.equal(cursor(), row(3).ts);
  });
}

test('catch-up recovers the exhausted live event even after a later live success', async () => {
  const history = [row(2)];
  const calls = [];
  const { send, ws, logs, cursor, retry } = await fixture(m => {
    calls.push(m.ts);
    if (m.ts === row(2).ts && calls.length <= 3) throw Error('bad row');
  }, history);
  send(2, 'first');
  send(3, 'next');
  await retry(500);
  await retry(2000);
  assert.deepEqual(calls, [2, 2, 2, 3].map(n => row(n).ts));
  assert.equal(cursor(), row(1).ts);
  assert.equal(logs.filter(line => line.includes('D:2.000000') && line.includes('bad row') && line.includes('3')).length, 1);
  history.unshift(row(3));
  ws.emit('message', JSON.stringify({ type: 'hello' }));
  await flush();
  // Let the actual filesystem work in the sweep finish.
  for (let i = 0; cursor() !== row(3).ts && i < 100; i++) await flush();
  assert.deepEqual(calls, [2, 2, 2, 3, 2].map(n => row(n).ts));
  assert.equal(cursor(), row(3).ts);
});

test('without catch-up an exhausted live event stays skipped on repeat', async () => {
  let calls = 0;
  const { send, retry } = await fixture(() => { calls++; throw Error('busy'); }, [], 0);
  send(2, 'first');
  await retry(500);
  await retry(2000);
  send(2, 'repeat');
  await flush();
  assert.equal(calls, 3);
});
