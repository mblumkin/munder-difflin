'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SwitchClear } = require('./load-ts.cjs')('src/shared/switchClear.ts');

function fixture() {
  const s = new SwitchClear();
  const hook = (event, sessionId = 'current', extra = {}) => s.noteHook({ agentId: 'worker', event, sessionId, ...extra });
  const task = (event, background = true) => hook(event, 'current', { tool: 'Agent', toolInput: { run_in_background: background } });
  const gate = () => s.clearGate('worker');
  return { s, hook, task, gate };
}

test("a foreign parent hook cannot take another worker's session", () => {
  const { s, hook } = fixture();
  const other = { agentId: 'worker2' };
  hook('SessionStart');
  hook('SessionStart', 'W2', other);
  s.noteTyped('worker2', 'handoff', 'submitted');
  for (const event of ['PreToolUse', 'PostToolUse']) {
    hook(event, 'W2', { ...other, tool: 'Agent', toolInput: { run_in_background: true } });
  }
  hook('PreToolUse', 'W2', { tool: 'Bash' });
  assert.equal(s.clearGate('worker2'), 'hold');
  hook('SubagentStop', 'W2', { agentId: 'child-of-worker2', agentType: 'explorer' });
  assert.equal(s.clearGate('worker2'), 'go');
});

test('late stops from the old session cannot clear the current child', () => {
  const { s, hook, gate } = fixture();
  hook('SessionStart', 'old');
  hook('SessionStart');
  hook('SubagentStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  hook('SubagentStop', 'old', { agentType: 'child', agentId: 'old-child' });
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'old');
  assert.equal(gate(), 'hold');
  hook('SubagentStop');
  assert.equal(gate(), 'go');
});

for (const early of [true, false]) test('background child stops ' + (early ? 'before' : 'after') + ' tool success', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  if (early) hook('SubagentStop');
  task('PostToolUse');
  if (!early) {
    assert.equal(gate(), 'hold');
    hook('SubagentStop');
  }
  assert.equal(gate(), 'go');
});

test('a pending child holds clear, then a failed launch releases it', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  assert.equal(gate(), 'hold');
  task('PostToolUseFailure');
  assert.equal(gate(), 'go');
});

test('turn Stop releases a pending launch when its result hook is lost', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  assert.equal(gate(), 'hold');
  hook('Stop');
  assert.equal(gate(), 'go');
});

test('turn Stop preserves a confirmed child when another launch loses its result', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  task('PostToolUse');
  task('PreToolUse');
  hook('Stop');
  assert.equal(gate(), 'hold');
  hook('SubagentStop');
  assert.equal(gate(), 'go');
});

test('a new session can start a child when SessionStart was lost', () => {
  const { s, hook, gate } = fixture();
  hook('SessionStart', 'old');
  s.noteTyped('worker', 'handoff', 'submitted');
  hook('SubagentStart', 'current');
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current');
  assert.equal(gate(), 'go');
});

test('delayed hooks from a retired session cannot reclaim ownership', () => {
  const { s, hook, gate } = fixture();
  hook('SessionStart', 'old');
  hook('SessionStart', 'middle');
  s.noteTyped('worker', 'handoff', 'submitted');
  hook('SubagentStart', 'current');
  hook('SubagentStart', 'old');
  hook('SubagentStop', 'old');
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current');
  assert.equal(gate(), 'go');
});

test('a stray parent hook preserves both launches from the displaced session', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  task('PostToolUse');
  hook('PreToolUse', 'stray', { tool: 'Bash' });
  assert.equal(gate(), 'hold');
  task('PreToolUse');
  task('PostToolUse');
  hook('Stop');
  assert.equal(gate(), 'hold');
  hook('SubagentStop');
  assert.equal(gate(), 'hold');
  hook('SubagentStop');
  assert.equal(gate(), 'go');

  hook('SubagentStart', 'stray');
  assert.equal(gate(), 'hold');
  hook('PreToolUse', 'current', { tool: 'Bash' });
  hook('SubagentStop', 'stray', { agentId: 'child', agentType: 'worker' });
  assert.equal(gate(), 'go');
});
