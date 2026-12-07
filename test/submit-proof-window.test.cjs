const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const { typeAndSubmit, submitEncodingFor } = load('src/shared/providerAutomation.ts');

function deliver(text, event, afterReturn) {
  let now = 1000;
  let eventAt;
  const io = {
    now: () => now, sleep: async ms => { now += ms; },
    safeToType: async () => true, safeToPress: async () => true,
    write: async data => {
      if (afterReturn === (data === '\r')) eventAt = now;
      now += 1;
    },
    hookChannel: () => false, screen: async () => null, promptSeen: () => false,
    activitySeen: since => eventAt >= since,
    eventSeen: (since, events) => events.includes(event) && eventAt >= since
  };
  return typeAndSubmit(io, { text, idle: true, encoding: submitEncodingFor('grok', text) });
}
test('a generic prompt before Return does not prove the delivery', async () => {
  assert.equal((await deliver('hello', 'UserPromptSubmit', false)).outcome, 'unconfirmed');
  assert.equal((await deliver('hello', 'UserPromptSubmit', true)).proof, 'activity');
});
test('a new-session command requires a session event at or after Return', async () => {
  assert.equal((await deliver('/new', 'SessionStart', true)).proof, 'hook');
  assert.equal((await deliver('/new', 'SessionStart', false)).outcome, 'unconfirmed');
  assert.equal((await deliver('/new', 'Stop', true)).outcome, 'unconfirmed');
});
