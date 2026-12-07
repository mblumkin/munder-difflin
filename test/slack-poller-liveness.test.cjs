'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const { SlackPoller, SlackPollerSet, slackApi, DISCOVER_EVERY_MS, POLL_SET_MAX } = require('./load-ts.cjs')('src/main/slackPoller.ts');
const ok = json => ({ ok: true, json });
function options(api) {
  return { api, botToken: 'fixture', channelIds: ['C'], channelId: 'C', dms: false,
    intervalMs: 10000, onMessage() {}, now: () => 1000,
    stateFile: path.join(tempDir(path.join(os.tmpdir(), 'slack-poll-')), 'state.json'),
    timers: { setTimeout: () => ({}), clearTimeout() {} } };
}

for (const event of ['aborted', 'close', 'error', 'deadline']) {
  test('history sweep releases its lock after response ' + event, async t => {
    let response, destroyed = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(https, 'request', (_, callback) => {
      const req = new EventEmitter();
      Object.assign(req, { write() {}, destroy() { destroyed++; }, end() {
        response = Object.assign(new EventEmitter(), { headers: {}, statusCode: 200 });
        callback(response);
      } });
      return req;
    });
    const p = new SlackPoller({ ...options(slackApi), identity: {} });
    await p.start();
    const sweep = p.sweepNow();
    if (event === 'deadline') t.mock.timers.tick(60000);
    else response.emit(event, Error('connection lost'));
    assert.equal(await Promise.race([sweep.then(r => r.ok), new Promise(resolve => setImmediate(() => resolve('pending')))]), false);
    if (event === 'deadline') assert.equal(destroyed, 1);
    const again = p.sweepNow();
    response.emit('data', Buffer.from('{"ok":true,"messages":[]}'));
    response.emit('end');
    assert.equal((await again).ok, true);
  });
}

for (const Poller of [SlackPoller, SlackPollerSet]) {
  test(Poller.name + ' stop invalidates pending auth', async () => {
    let resume;
    const p = new Poller(options(() => new Promise(resolve => { resume = resolve; })));
    const pending = p.start();
    p.stop();
    resume(ok({}));
    assert.equal((await pending).ok, false);
    assert.equal(p.status().running, false);
    assert.equal(p.status().nextPollAt, undefined);
  });
}

test('set respects Retry-After through cadence changes and manual catch-up', async () => {
  let now = 1000, calls = 0;
  const p = new SlackPollerSet({ ...options(async method => {
    if (method === 'auth.test') return ok({});
    if (++calls === 1) return { ok: false, status: 429, retryAfterMs: 120000 };
    return ok({ messages: [] });
  }), now: () => now });
  await p.start();
  await p.sweepNow();
  assert.equal(p.status().nextPollAt, 121000);
  p.setCadence(500);
  assert.equal(p.status().nextPollAt, 121000);
  await p.sweepNow();
  assert.equal(calls, 1);
  now += 120000;
  assert.equal((await p.sweepNow()).ok, true);
  assert.equal(calls, 2);
});

test('discovery replaces departed channels within the cap and retains DMs on transient failure', async () => {
  let generation = 0;
  const ids = () => Array.from({ length: POLL_SET_MAX - 1 }, (_, i) => 'C' + generation + '-' + i);
  const p = new SlackPollerSet({ ...options(async (method, token, args) => {
    if (method !== 'users.conversations') return ok({});
    if (args.types === 'im' && generation) return { ok: false, error: 'offline' };
    const channels = args.types === 'im' ? ['D'] : args.types === 'mpim' ? [] : ids();
    return ok({ channels: channels.map(id => ({ id })) });
  }), channelIds: [], dms: true, now: () => 1000 + generation * DISCOVER_EVERY_MS });
  await p.start();
  assert.equal(p.conversations.length, POLL_SET_MAX);
  generation++;
  await p.sweepNow();
  assert.deepEqual(p.conversations.sort(), [...ids(), 'D'].sort());
});
