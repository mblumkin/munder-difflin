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

test('a confirmed anonymous child keeps an activity lease after a lost or misrouted stop', () => {
  let now = 0;
  const s = new SwitchClear(() => now);
  const hook = (event, sessionId = 'A', extra = {}) => s.noteHook({ event, sessionId, agentId: 'worker', ...extra });
  const child = { agentId: 'unpaired', agentType: 'explorer' };
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  for (const event of ['PreToolUse', 'PostToolUse']) {
    hook(event, 'A', { tool: 'Agent', toolInput: { run_in_background: true } });
  }
  hook('Stop');
  hook('PreToolUse', 'B', { tool: 'Bash' });
  hook('SubagentStop', 'B', child);
  hook('PreToolUse', 'A', child);
  now += 30 * 60_000;
  assert.equal(s.clearGate('worker'), 'hold');
  hook('PostToolUse', 'A', child);
  now += 29 * 60_000;
  assert.equal(s.clearGate('worker'), 'hold');
  now += 2 * 60_000;
  assert.equal(s.clearGate('worker'), 'go');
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

test('Codex child hooks name the child and share the session with the hive worker', () => {
  const { s, hook, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  const child = { agentId: 'child-thread-id', agentType: 'explorer' };
  hook('SubagentStart', 'current', child);
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current', child);
  assert.equal(gate(), 'go');
});

test('an interrupted native child expires, while tool and other activity extend its hold', () => {
  let now = 0;
  const s = new SwitchClear(() => now);
  const root = event => s.noteHook({ event, agentId: 'worker', sessionId: 'root' });
  const child = event => s.noteHook({ event, agentId: 'X', agentType: 'explorer', sessionId: 'root' });
  const minute = 60_000;
  root('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  child('SubagentStart');
  root('Stop');
  root('Stop');
  now += 29 * minute;
  child('PreToolUse');
  child('PreToolUse');
  now += 30 * minute;
  child('PostToolUse');
  now += 30 * minute;
  assert.equal(s.clearGate('worker'), 'hold');
  child('PostToolUse');
  now += 29 * minute;
  child('Notification');
  now += 29 * minute;
  assert.equal(s.clearGate('worker'), 'hold');
  now += 2 * minute;
  assert.equal(s.clearGate('worker'), 'go');
  child('PreToolUse');
  assert.equal(s.clearGate('worker'), 'hold');
  now += 121 * minute;
  assert.equal(s.clearGate('worker'), 'go');
});

test('an unmatched Claude child stop cannot release a confirmed sibling after a lost tool result', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  hook('PostToolUse', 'current', { tool: 'Agent', toolInput: { run_in_background: true }, launchedChildId: 'A' });
  task('PreToolUse');
  hook('Stop');
  hook('SubagentStop', 'current', { agentId: 'B', agentType: 'Explore' });
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current', { agentId: 'A', agentType: 'Explore' });
  assert.equal(gate(), 'go');
});

test('a named child can finish before the launch result identifies it', () => {
  const { s, hook, task, gate } = fixture();
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  task('PreToolUse');
  hook('PostToolUse', 'current', { tool: 'Agent', toolInput: { run_in_background: true }, launchedChildId: 'B' });
  task('PreToolUse');
  hook('SubagentStop', 'current', { agentId: 'A', agentType: 'Explore' });
  hook('PostToolUse', 'current', { tool: 'Agent', toolInput: { run_in_background: true }, launchedChildId: 'A' });
  hook('SubagentStop', 'current', { agentId: 'A', agentType: 'Explore' });
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current', { agentId: 'B', agentType: 'Explore' });
  assert.equal(gate(), 'go');
});

test('a mismatched Claude stop keeps its sibling safe but the silent child eventually expires', () => {
  let now = 0;
  const s = new SwitchClear(() => now);
  const hook = (event, extra = {}) => s.noteHook({ event, agentId: 'worker', sessionId: 'root', ...extra });
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  const launch = { tool: 'Agent', toolInput: { run_in_background: true } };
  hook('PreToolUse', launch);
  hook('PostToolUse', { ...launch, launchedChildId: 'X' });
  hook('SubagentStop', { agentId: 'wrong-id', agentType: 'explorer' });
  assert.equal(s.clearGate('worker'), 'hold');
  now += 31 * 60_000;
  assert.equal(s.clearGate('worker'), 'go');
});

for (const [tool, field] of [['multi_agent_v1send_input', 'target'], ['send_input', 'target'], ['followup_task', 'target']]) {
  test(tool + ' holds a known child for its follow-up turn', () => {
    const { s, hook, gate } = fixture();
    const child = { agentId: 'thread-X', agentType: 'explorer' };
    const send = (event, id = child.agentId) => hook(event, 'current', { tool, toolInput: { [field]: id } });
    hook('SessionStart');
    s.noteTyped('worker', 'handoff', 'submitted');
    hook('SubagentStart', 'current', child);
    hook('SubagentStop', 'current', child);
    send('PreToolUse', 'other');
    send('PostToolUse', 'other');
    assert.equal(gate(), 'go');
    send('PreToolUse');
    assert.equal(gate(), 'hold');
    send('PreToolUse');
    send('PostToolUseFailure');
    assert.equal(gate(), 'hold');
    send('PostToolUse');
    hook('Stop');
    assert.equal(gate(), 'hold');
    hook('SubagentStop', 'current', child);
    assert.equal(gate(), 'go');
    send('PreToolUse');
    hook('PreToolUse', 'current', child);
    hook('SubagentStop', 'current', child);
    send('PostToolUse');
    assert.equal(gate(), 'go');
    send('PostToolUse');
    assert.equal(gate(), 'hold');
    hook('SubagentStop', 'current', child);
    send('PreToolUse');
    send('PostToolUseFailure');
    assert.equal(gate(), 'go');
    send('PreToolUse');
    hook('Stop');
    assert.equal(gate(), 'go');
  });
}

// AEON-4100: multi agent v2 spawn_agent returns only the task name, so a
// followup_task names its child by that name more often than by thread id.
function v2Fixture() {
  const { s, hook, gate } = fixture();
  const spawn = (event, name) => hook(event, 'current', { tool: 'spawn_agent', toolInput: { task_name: name, message: 'go' } });
  const follow = (event, target) => hook(event, 'current', { tool: 'followup_task', toolInput: { target, message: 'more' } });
  const child = id => ({ agentId: id, agentType: 'default' });
  hook('SessionStart');
  s.noteTyped('worker', 'handoff', 'submitted');
  return { hook, gate, spawn, follow, child };
}

test('followup_task by task name holds the child its spawn started, by absolute or relative name', () => {
  const { hook, gate, spawn, follow, child } = v2Fixture();
  spawn('PreToolUse', 'review');
  hook('SubagentStart', 'current', child('thread-X'));
  spawn('PostToolUse', 'review');
  hook('SubagentStop', 'current', child('thread-X'));
  assert.equal(gate(), 'go');
  for (const target of ['/root/review', 'review']) {
    follow('PreToolUse', target);
    assert.equal(gate(), 'hold', target);
    follow('PostToolUse', target);
    hook('Stop');
    assert.equal(gate(), 'hold', target);
    hook('SubagentStop', 'current', child('thread-X'));
    assert.equal(gate(), 'go', target);
  }
  follow('PreToolUse', '/root/unknown');
  follow('PostToolUse', '/root/unknown');
  assert.equal(gate(), 'go');
});

test("a failed spawn's task name is not bound to the next child", () => {
  const { hook, gate, spawn, follow, child } = v2Fixture();
  spawn('PreToolUse', 'a');
  spawn('PostToolUseFailure', 'a');
  spawn('PreToolUse', 'b');
  hook('SubagentStart', 'current', child('thread-B'));
  hook('SubagentStop', 'current', child('thread-B'));
  follow('PreToolUse', 'a');
  follow('PostToolUse', 'a');
  assert.equal(gate(), 'go');
  follow('PreToolUse', 'b');
  follow('PostToolUse', 'b');
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current', child('thread-B'));
  assert.equal(gate(), 'go');
});

test('a known child that calls a tool after its stop is held again until its next stop', () => {
  const { hook, gate, child } = v2Fixture();
  hook('SubagentStart', 'current', child('thread-X'));
  hook('SubagentStop', 'current', child('thread-X'));
  assert.equal(gate(), 'go');
  // A turn no follow-up matched (resume_agent, an unmatched target) still calls tools.
  hook('PostToolUse', 'current', child('thread-X'));
  assert.equal(gate(), 'go');
  hook('PreToolUse', 'current', child('thread-X'));
  assert.equal(gate(), 'hold');
  hook('SubagentStop', 'current', child('thread-X'));
  assert.equal(gate(), 'go');
  hook('PreToolUse', 'current', child('thread-unknown'));
  assert.equal(gate(), 'go');
});

for (const stale of ['stopped spawn', 'unrelated MCP tool']) {
  test(stale + ' cannot assign its name to the next native child', () => {
    const { hook, spawn, follow, gate, child } = v2Fixture();
    if (stale === 'stopped spawn') {
      spawn('PreToolUse', 'old');
      hook('Stop');
    } else {
      hook('PreToolUse', 'current', { tool: 'mcp__custom__spawn_agent', toolInput: { task_name: 'old' } });
    }
    hook('PreToolUse', 'current', { tool: 'multi_agent_v2spawn_agent', toolInput: { task_name: 'fresh' } });
    hook('SubagentStart', 'current', child('thread'));
    hook('SubagentStop', 'current', child('thread'));
    follow('PreToolUse', 'old');
    assert.equal(gate(), 'go');
    follow('PreToolUse', 'fresh');
    assert.equal(gate(), 'hold');
  });
}

test('collaborationfollowup_task holds the child named by collaborationspawn_agent', () => {
  const { hook, gate, child } = v2Fixture();
  hook('PreToolUse', 'current', { tool: 'collaborationspawn_agent', toolInput: { task_name: 'review' } });
  hook('SubagentStart', 'current', child('thread-X'));
  hook('SubagentStop', 'current', child('thread-X'));
  assert.equal(gate(), 'go');
  hook('PreToolUse', 'current', { tool: 'collaborationfollowup_task', toolInput: { target: 'review' } });
  assert.equal(gate(), 'hold');
});

for (const tool of ['mcp__custom__send_input', 'mcp__custom__followup_task']) {
  test(tool + ' cannot reopen a stopped child', () => {
    const { hook, gate, child } = v2Fixture();
    hook('SubagentStart', 'current', child('thread-X'));
    hook('SubagentStop', 'current', child('thread-X'));
    hook('PreToolUse', 'current', { tool, toolInput: { target: 'thread-X' } });
    assert.equal(gate(), 'go');
  });
}
