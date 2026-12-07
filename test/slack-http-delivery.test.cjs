'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHmac } = require('node:crypto');
const http = require('node:http'), https = require('node:https');
const load = require('./load-ts.cjs');
const { SlackWebhookServer, postSlackReply, postSlackDm } = load('src/main/slack.ts');
const { WebhookServer } = load('src/main/webhook.ts');
const flush = () => new Promise(resolve => setImmediate(resolve));

for (const mode of ['throw', 'reject', 'overlap']) {
  test('HTTP handoff ' + mode + ' is acknowledged only on success', async () => {
    let calls = 0, release;
    const s = new SlackWebhookServer({ signingSecret: 'fixture', onMessage() {
      if (++calls !== 1) return;
      if (mode === 'throw') throw Error('busy');
      if (mode === 'overlap') return new Promise(resolve => { release = resolve; });
      const p = Promise.reject(Error('busy')); p.catch(() => {}); return p;
    } });
    const body = JSON.stringify({ type: 'event_callback', event: { type: 'message', text: 'x', channel_type: 'im', channel: 'D1', ts: '2.01', user: 'U' } });
    const ts = String(Math.floor(Date.now()/1000));
    const headers = { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=' + createHmac('sha256','fixture').update('v0:' + ts + ':' + body).digest('hex') };
    function send() {
      let status;
      const req = Object.assign(new EventEmitter(), { headers, method: 'POST' });
      s.handleRequest(req, { writeHead(code) { status = code; }, end() {} });
      req.emit('data', Buffer.from(body)); req.emit('end');
      return () => status;
    }
    const first = send();
    if (mode === 'overlap') {
      const again = send();
      await flush();
      assert.equal(first(), undefined); assert.equal(again(), undefined);
      release(); await flush(); assert.equal(again(), 200);
    } else {
      await flush(); assert.ok(first() >= 500);
    }
    const last = send(); await flush(); assert.equal(last(), 200);
    assert.equal(calls, mode === 'overlap' ? 1 : 2);
  });
}

for (const Server of [WebhookServer, SlackWebhookServer]) {
  for (const fallback of [false, true]) {
    test(Server.name + ' stop during ' + (fallback ? 'fallback' : 'first') + ' bind wins', async t => {
      const binds = []; let opened = 0;
      t.mock.method(http, 'createServer', () => {
        const s = Object.assign(new EventEmitter(), { close() { this.closed = true; }, address: () => ({ port: 1234 }),
          listen(port, cb) { binds.push({ s, cb }); } });
        return s;
      });
      const s = new Server({ endpoints: [{ id: 'test', secret: 'test' }], signingSecret: 'test', port: 1234, openTunnel: async () => { opened++; return 'fixture'; } });
      const start = s.start();
      if (fallback) { binds[0].s.emit('error', Object.assign(Error('busy'), { code: 'EADDRINUSE' })); await flush(); }
      const last = binds.at(-1);
      s.stop(); last.cb();
      assert.equal((await start).ok, false); assert.equal(opened, 0); assert.equal(last.s.closed, true);
      assert.deepEqual(s.boundPort(), {});
    });
  }
}

for (const send of [postSlackReply, postSlackDm]) {
  for (const event of ['aborted', 'close', 'error', 'deadline']) {
    test(send.name + ' settles on ' + event, async t => {
      let response, destroyed = false;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.mock.method(https, 'request', (_, cb) => Object.assign(new EventEmitter(), {
        setTimeout() {}, write() {}, end() { response = new EventEmitter(); cb(response); }, destroy() { destroyed = true; }
      }));
      const result = send({ botToken: 'fixture', channel: 'C1', thread_ts: '1.01', user: 'U12345678', text: 'text' });
      if (event === 'deadline') t.mock.timers.tick(60000);
      else response.emit(event, Error('offline'));
      assert.equal(await Promise.race([result.then(r => r.ok), flush().then(() => 'pending')]), false);
      if (event === 'deadline') assert.equal(destroyed, true);
    });
  }
}

for (const failsLate of [false, true]) {
  test('slow handoff is acknowledged once per request, late failure=' + failsLate, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0, succeed, fail;
    const logs = [];
    t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
    const server = new SlackWebhookServer({ signingSecret: 'fixture', onMessage() {
      if (++calls === 1) return new Promise((resolve, reject) => { succeed = resolve; fail = reject; });
    } });
    const ts = String(Math.floor(Date.now()/1000));
    const raw = JSON.stringify({ type: 'event_callback', event: { type: 'message', text: 'hello', channel_type: 'im', channel: 'D3', ts: '3.01', user: 'U' } });
    const sig = createHmac('sha256','fixture').update('v0:' + ts + ':' + raw).digest('hex');
    function submit() {
      const statuses = [];
      const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { 'x-slack-signature': 'v0=' + sig, 'x-slack-request-timestamp': ts } });
      server.handleRequest(req, { writeHead(code) { statuses.push(code); }, end() {} });
      req.emit('data', Buffer.from(raw)); req.emit('end');
      return statuses;
    }
    const first = submit();
    await flush();
    t.mock.timers.tick(1900);
    const second = submit();
    assert.deepEqual(first, []);
    t.mock.timers.tick(100);
    await flush();
    assert.deepEqual(first, [200]);
    assert.deepEqual(second, [200]);
    const third = submit();
    await flush();
    assert.deepEqual(third, [200]);
    assert.equal(calls, 1);
    if (failsLate) fail(Error('late queue failure')); else succeed();
    await flush();
    const last = submit();
    await flush();
    assert.equal(calls, failsLate ? 2 : 1);
    assert.deepEqual(last, [200]);
    assert.equal(logs.filter(line => line.includes('D3:3.01') && line.includes('late queue failure')).length, failsLate ? 1 : 0);
    assert.deepEqual(first, [200]);
  });
}

test('loopback Stop cancels a pending bind without disturbing the next listener', async t => {
  const { SlackReplyServer } = load('src/main/slack.ts');
  const binds = [];
  t.mock.method(http, 'createServer', () => {
    const socket = Object.assign(new EventEmitter(), {
      listen() { binds.push(socket); }, close() { this.closed = true; }, address: () => ({ port: 5000 })
    });
    return socket;
  });
  const s = new SlackReplyServer({ getBotToken: () => 'fixture' });
  const first = s.start();
  s.stop();
  const next = s.start();
  binds[1].emit('listening');
  assert.equal((await next).ok, true);
  binds[0].emit('listening');
  assert.equal((await first).ok, false);
  assert.equal(binds[0].closed, true);
  assert.equal(binds[1].closed, undefined);
  s.stop();
  assert.equal(binds[1].closed, true);
});
