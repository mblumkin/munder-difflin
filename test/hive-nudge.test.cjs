'use strict';

/**
 * Regression for the repeated empty-inbox wake.
 *
 * The inbox nudge is QUEUED the moment fresh mail is seen and TYPED only once the
 * agent is idle and off cooldown, and it persists across a renderer reload. Mail
 * arriving while an agent is mid-turn therefore queues one nudge per 4s poll,
 * the agent drains its whole inbox on the first one, and every nudge behind it
 * lands on a directory the agent has already emptied — a delivery slot and a
 * model round-trip each, to be told there is nothing new. Three agents reported
 * it; one checked immediately and again at +2s and never found a file.
 *
 * The queue already holds exactly this invariant for `/compact`, for exactly this
 * reason ("idempotent in the worst way"). The nudge is the second command with
 * that property. These tests pin the predicate the invariant depends on, in the
 * spirit of the isCompactionCommand tests in provider-automation.test.cjs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { inboxNudgeText, isInboxNudge } = loadTs('src/shared/hiveNudge.ts');

// — the queue's one-pending-nudge invariant depends entirely on this predicate —

test('every nudge the app builds is recognised as one, whatever ids it carries', () => {
  for (const ids of [[], ['a'], ['2026-08-19T18-01-00-000Z-ryan-notify-race', 'b-2']]) {
    assert.equal(isInboxNudge(inboxNudgeText(ids)), true, JSON.stringify(ids));
  }
});

test('two nudges with different ids both match, so the duplicate is dropped', () => {
  // The real queued shape: a second poll names different mail. Matching the whole
  // string instead of the fixed head would never dedupe, which is the bug.
  const first = inboxNudgeText(['msg-1']);
  const second = inboxNudgeText(['msg-2', 'msg-3']);
  assert.notEqual(first, second);
  assert.equal([first].some((t) => isInboxNudge(t)) && isInboxNudge(second), true);
});

test('prose that merely mentions the inbox is NOT a nudge', () => {
  // The queue carries operator instructions too; dropping one as a duplicate
  // nudge would silently lose real work.
  assert.equal(isInboxNudge('Please check whether you have new hive inbox message(s)'), false);
  assert.equal(isInboxNudge('summarise your inbox'), false);
  assert.equal(isInboxNudge(''), false);
});

// — the payload —

test('the nudge names the messages that prompted it', () => {
  // 0.6.0: the wake takes the messages themselves (WakeMessage), not bare ids.
  const text = inboxNudgeText([{ id: '2026-08-19T17-10-00-000Z-broadcast-retro-rule', from: 'god', act: 'inform', subject: 's', body: 'b' }]);
  assert.match(text, /2026-08-19T17-10-00-000Z-broadcast-retro-rule/);
});

test('a self-filing wake tells the agent to file its own mail to inbox/.done/', () => {
  // 0.6.0 rewrites a queued wake from the mail pending when it is typed (hive:wakeText), which replaced the
  // fork's "the inbox is authoritative" line. The fork keeps turn-end filing off, so main passes selfFile and the
  // agent, not the app, moves each file (hiveWakeOptions in index.ts).
  const text = inboxNudgeText([{ id: 'msg-1', from: 'god', act: 'request', subject: 's', body: 'b' }], '/h/agents/x/inbox', { selfFile: true });
  assert.match(text, /msg-1/);
  assert.match(text, /inbox\/\.done\//);
  assert.doesNotMatch(text, /filed for you/);
});

test('a nudge with no ids is still a well-formed nudge', () => {
  const text = inboxNudgeText([]);
  assert.equal(isInboxNudge(text), true);
  assert.doesNotMatch(text, /at least:/);
});

test('main builds every typed wake with hiveWakeOptions, which self-files while turn-end filing is off', () => {
  const src = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(src, /readConfig\(\)\.fileWakeMailAtTurnEnd === true \? opts : \{ \.\.\.opts, selfFile: true \}/);
  assert.doesNotMatch(src, /inboxNudgeText\([^)]*wakeOptionsFor\(/, 'a main-side wake bypasses hiveWakeOptions');
  assert.equal(src.split('inboxNudgeText(').length - 1, 3, 'a new main-side wake site must use hiveWakeOptions too');
});

test('a queued wake is rewritten from the mail pending when it is typed (hive:wakeText, both ends)', () => {
  // The guard the old "inbox is authoritative" case held now lives here: what the agent reads is the
  // pending mail at typing time, not the ids the queued copy named. Pinned on both ends.
  const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', f), 'utf8');
  const main = read('src/main/index.ts');
  assert.match(main, /ipcMain\.handle\('hive:wakeText', \(_evt, id: unknown\) => \(typeof id === 'string' \? inboxWakeFor\(id\) : null\)\)/);
  assert.match(main, /function inboxWakeFor\(agentId: string\): string \| null \{\s*const mail = wakeFiling\.pending\(agentId, hive\.inbox\(agentId\)\);\s*if \(!mail\.length\) return null;/);
  const drain = read('src/renderer/src/hooks/useHive.ts');
  assert.match(drain, /if \(!stuck && next\.precondition === 'inbox-nonempty' && isInboxNudge\(next\.text\)\) \{\s*wake = await window\.cth\.hiveWakeText\(srcId\)[^\n]*\n\s*if \(wake === null\) \{\s*removeQueuedMessage\(srcId, next\.id\);/);
  assert.match(drain, /const typed = withStandingContext\(target, wrap \? wrap\(next\) : \(wake \?\? next\.instruction \?\? next\.text\)/, 'the fresh wake is what gets typed');
});

test('an ASK ME answer separates app guidance from the exact words of the person', () => {
  const { buildInboxWake } = loadTs('src/shared/hiveNudge.ts');
  const wake = from => buildInboxWake([{ id: 'reply-1', from, act: 'inform',
    subject: 'ASK ME answer', body: 'Use the smaller size.' }]).text;
  const text = wake('human');
  assert.match(text, /App instruction[^\n]*screen only\.\nbody:.*\n> Use the smaller size\./);
  assert.doesNotMatch(text, /send it to them by mail/);
  assert.doesNotMatch(wake('jim-1'), /App instruction/);
});
