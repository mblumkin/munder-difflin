'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const tempDir = require('./temp-dir.cjs');
const { SlackSocketClient } = require('./load-ts.cjs')('src/main/slackSocket.ts');

for (const phase of ['socket auth', 'poller auth', 'connection address']) {
  test('Stop during ' + phase + ' cancels the old start and permits an immediate new start', async () => {
    let release, entered, count = 0, sockets = 0;
    const waiting = new Promise(resolve => { entered = resolve; });
    const armed = new Set();
    const client = new SlackSocketClient({
      appToken: 'fixture', botToken: 'fixture', catchupMs: 60000, channelId: 'C',
      stateFile: path.join(tempDir(path.join(os.tmpdir(), 'socket-start-')), 'poll.json'), onMessage() {},
      timers: { setTimeout: fn => { armed.add(fn); return fn; }, clearTimeout: fn => armed.delete(fn) },
      api: async method => {
        const reply = { ok: true, json: method === 'apps.connections.open' ? { url: 'wss://fixture' } : {} };
        if (method === 'auth.test') count++;
        if (!release && ((phase === 'socket auth' && method === 'auth.test' && count === 1) ||
            (phase === 'poller auth' && method === 'auth.test' && count === 2) ||
            (phase === 'connection address' && method === 'apps.connections.open'))) {
          entered();
          await new Promise(resolve => { release = resolve; });
        }
        return reply;
      },
      wsFactory: () => { sockets++; return Object.assign(new EventEmitter(), { close() {} }); }
    });
    const first = client.start();
    await waiting;
    client.stop();
    assert.equal(armed.size, 0);
    const next = await client.start();
    assert.equal(next.ok, true);
    assert.equal(sockets, 1);
    release();
    assert.equal((await first).ok, false);
    assert.equal(sockets, 1);
    assert.equal(client.status().running, true);
    assert.equal(armed.size, 1);
    client.stop();
    assert.equal(armed.size, 0);
  });
}
