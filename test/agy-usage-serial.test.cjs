const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { AgyUsageScheduler } = require('./load-ts.cjs')('src/main/agyUsage.ts');

test('a busy agent coalesces hooks while another agent reads independently', async () => {
  const calls = [], reports = [];
  const reader = {
    read: (agent, session) => new Promise(resolve => calls.push({ agent, session, finish: input => resolve({ input }) })),
    forget() {}
  };
  const scheduler = new AgyUsageScheduler({ delayMs: 0, reader, isAgy: () => true, ingest: s => reports.push(s.input) });
  scheduler.schedule('pam', 'session-1', 'm');
  await wait(10);
  scheduler.schedule('pam', 'session-2', 'm');
  scheduler.schedule('pam', 'session-3', 'm');
  scheduler.schedule('jim', 'session-4', 'm');
  await wait(10);
  assert.deepEqual(calls.map(c => c.agent), ['pam', 'jim']);
  calls[1].finish(10);
  calls[0].finish(100);
  await wait(10);
  assert.equal(calls[2].session, 'session-3');
  calls[2].finish(200);
  await wait(10);
  assert.deepEqual(reports, [10, 100, 200]);
});

test('forget discards queued and in-flight reports before the next run', async () => {
  const calls = [], published = [];
  const reader = {
    read: (agent, session) => new Promise(resolve => calls.push({ session, resolve })),
    forget() {}
  };
  const scheduler = new AgyUsageScheduler({ delayMs: 0, reader, isAgy: () => true, ingest: s => published.push(s.sessionId) });
  scheduler.schedule('pam', 'session-a', 'm');
  await wait(10);
  scheduler.schedule('pam', 'session-b', 'm');
  await wait(10);
  scheduler.forget('pam');
  scheduler.schedule('pam', 'session-c', 'm');
  await wait(10);
  calls[0].resolve({ input: 100 });
  await wait(10);
  assert.deepEqual(calls.map(c => c.session), ['session-a', 'session-c']);
  calls[1].resolve({ input: 1 });
  await wait(10);
  assert.deepEqual(published, ['session-c']);
});
