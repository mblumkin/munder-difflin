'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { RealtimeCompletionWatcher } = loadTs('src/main/realtimeCompletionWatcher.ts');

const start = Date.parse('2026-12-01T12:00:00Z');
function fixture() {
  const tasks = [], inbox = [], events = [], reads = { tasks: 0, inbox: 0 };
  const watcher = new RealtimeCompletionWatcher({
    now: () => start + 30000,
    readTasks: () => { reads.tasks++; return tasks; },
    readInbox: () => { reads.inbox++; return inbox; }
  });
  watcher.setSessionLive(true);
  watcher.onCompletion(event => events.push(event));
  function track(id, agent = 'pam') {
    watcher.track({ correlationId: id, dispatchMessageId: id, kind: 'task', taskId: id, targetAgentId: agent, dispatchedAt: start });
  }
  function reply(id, act, thread, from = 'pam') {
    inbox.push({ id, from, act, in_reply_to: thread, created_at: new Date(start + 10000).toISOString() });
  }
  return { tasks, events, reads, watcher, track, reply };
}

test('a query, a foreign thread and an ambiguous done never announce two jobs', () => {
  const { watcher, events, track, reply } = fixture();
  track('a'); track('b');
  reply('question', 'query', 'a');
  reply('update', 'inform', null);
  reply('wrong', 'done', 'another-thread');
  reply('ambiguous', 'done', null);
  watcher.poll();
  assert.equal(watcher.pendingCount, 2);
  reply('finished-a', 'done', 'a');
  watcher.poll();
  watcher.poll();
  assert.deepEqual(events.map(e => [e.taskId, e.messageId]), [['a', 'finished-a']]);
  track('c', 'jim');
  reply('solo', 'done', null, 'jim');
  watcher.poll();
  assert.equal(events.at(-1).taskId, 'c');
});

test('an unthreaded inform completes the only pending dispatch for its sender', () => {
  const { watcher, events, track, reply } = fixture();
  track('a');
  // A lone dispatch can also complete on an unthreaded inform that reports progress.
  reply('landed', 'inform', null);
  watcher.poll();
  assert.deepEqual(events.map(e => [e.taskId, e.messageId]), [['a', 'landed']]);
});

test('threaded questions and other non-completion acts leave the dispatch pending', () => {
  const { watcher, events, track, reply } = fixture();
  track('a');
  for (const act of ['query', 'request', 'propose', 'agree', 'refuse']) {
    reply(act, act, 'a');
    watcher.poll();
    assert.equal(watcher.pendingCount, 1, act);
  }
  assert.deepEqual(events, []);
});

test('untracked card waiters resolve on a later poll without an unsolicited announcement', async () => {
  const { watcher, events, tasks } = fixture();
  const card = { id: 'old', status: 'doing' };
  tasks.push(card);
  const waits = [watcher.waitFor('old', 1000), watcher.waitFor('old', 1000)];
  card.status = 'done';
  watcher.poll();
  // A poll resolves both before another turn of the event loop.
  const result = await Promise.race([Promise.all(waits), new Promise(resolve => setImmediate(() => resolve([])))]);
  assert.deepEqual(result.map(e => e.taskId), ['old', 'old']);
  assert.equal(events.length, 0);
});

test('one active poll shares both readers among 100 pending jobs; idle polls do no I/O', () => {
  const { watcher, reads, tasks, events, track } = fixture();
  watcher.poll();
  assert.deepEqual(reads, { tasks: 0, inbox: 0 });
  for (let i=0; i<100; i++) track(String(i));
  tasks.push({ id: '19', status: 'done' });
  watcher.poll();
  assert.deepEqual(reads, { tasks: 1, inbox: 1 });
  assert.deepEqual(events.map(e => e.taskId), ['19']);
});

test('completedAt prefers a valid card timestamp and otherwise uses the observation clock', async () => {
  const { watcher, tasks, events, track } = fixture();
  track('dated'); track('undated');
  tasks.push({ id: 'dated', status: 'done', completedAt: new Date(start + 10000).toISOString() },
    { id: 'undated', status: 'done' }, { id: 'older', status: 'done', doneAt: 'invalid' });
  watcher.poll();
  const immediate = await watcher.waitFor('older', 1000);
  assert.deepEqual([...events, immediate].map(e => e.completedAt), [start + 10000, start + 30000, start + 30000]);
});
