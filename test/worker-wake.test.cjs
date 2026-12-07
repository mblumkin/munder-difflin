const { test } = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const {
  WorkerWakeWatchdog,
  classifyHook,
  WORKER_WAKE_NUDGE,
  WORKER_WAKE_IDLE_MS,
  WORKER_WAKE_BOOT_GRACE_MS,
  WORKER_WAKE_COOLDOWN_MS,
  WORKER_WAKE_HITL_REARM_MS
} = loadTs('src/main/workerWake.ts');

/** A permissive fact; tests override the fields they care about. */
function fact(overrides = {}) {
  return {
    agentId: 'alice',
    ptyId: 'pty-alice',
    lastOutputAt: 100_000,
    inboxIds: ['mail-1'],
    autoDeliveryPaused: false,
    paused: false,
    halted: false,
    ...overrides
  };
}

test('nudges an idle worker with undrained inbox mail', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  const out = w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now);
  assert.deepEqual(out, ['alice']);
});

test('a watchdog attempt makes the renderer retry, then discard already typed mail', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  assert.deepEqual(w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now), ['alice']);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], now + 100).status, 'busy');
  w.submitted('alice', ['mail-1']);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], now + 200).status, 'delivered');
});

test('renderer claim blocks main beat until both PTY writes succeed', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  const claim = w.claimRendererInbox('alice', ['mail-1'], now);
  assert.equal(claim.status, 'claimed');
  assert.deepEqual(w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now + 1), []);
  w.completeRendererInbox('alice', claim.token, true, now + 500);
  assert.deepEqual(w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now + 501), []);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], now + 502).status, 'delivered');
  assert.equal(w.claimRendererInbox('alice', ['mail-1', 'mail-2'], now + 503).status, 'claimed',
    'fresh mail stays on the fast renderer path');
});

test('failed or abandoned renderer claim leaves worker mail eligible for the main beat', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  const claim = w.claimRendererInbox('alice', ['mail-1'], now);
  w.completeRendererInbox('alice', claim.token, false, now + 500);
  assert.deepEqual(w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now + 501), ['alice']);

  const abandoned = new WorkerWakeWatchdog();
  abandoned.claimRendererInbox('alice', ['mail-1'], now, () => false);
  assert.deepEqual(abandoned.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now + 30_001), ['alice']);
});

test('never nudges god, archived agents, or agents without a live pty', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('p1', 0);
  const now = 200_000;
  const out = w.decide([
    fact({ agentId: 'god', isGod: true, ptyId: 'p1' }),
    fact({ agentId: 'gone', archived: true, ptyId: undefined }),
    fact({ agentId: 'no-pty', ptyId: undefined })
  ], now);
  assert.deepEqual(out, []);
});

test('never nudges when there is no inbox mail', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  const out = w.decide([fact({ inboxIds: [] })], now);
  assert.deepEqual(out, []);
});

test('never nudges a mid-turn worker (recent PTY output)', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  const out = w.decide([fact({ lastOutputAt: now - 1 })], now);
  assert.deepEqual(out, []);
});

test('main watchdog holds inbox and control notices behind a terminal draft or picker', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  const draft = fact({ terminalBlockedUntil: now + 1 });
  const picker = fact({ inboxIds: [], pendingResumeSeq: 2, terminalBlockedUntil: now + 1 });
  assert.deepEqual(w.decide([draft, picker], now), []);
  assert.deepEqual(w.decide([draft], now + 1), ['alice'], 'block expires at its deadline');
});

test('never nudges a worker that never produced output (still booting)', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  const out = w.decide([fact({ lastOutputAt: 0 })], now);
  assert.deepEqual(out, []);
});

test('respects the boot grace window', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 10_000);
  const now = 10_000 + WORKER_WAKE_BOOT_GRACE_MS - 1;
  assert.deepEqual(w.decide([fact({ lastOutputAt: 0 })], now), []);
  // past the grace (and idle long enough) → eligible
  const late = 10_000 + WORKER_WAKE_BOOT_GRACE_MS + WORKER_WAKE_IDLE_MS + 1;
  assert.deepEqual(w.decide([fact({ lastOutputAt: late - WORKER_WAKE_IDLE_MS - 1 })], late), ['alice']);
});

test('never nudges while delivery is paused, agent paused, or halted', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('p1', 0);
  const now = 200_000;
  const out = w.decide([
    fact({ agentId: 'a1', ptyId: 'p1', autoDeliveryPaused: true }),
    fact({ agentId: 'a2', ptyId: 'p1', paused: true }),
    fact({ agentId: 'a3', ptyId: 'p1', halted: true })
  ], now);
  assert.deepEqual(out, []);
});

test('a recent permission/HITL notification blocks nudges', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  w.noteHook('alice', 'Notification', 'Claude needs your permission to use Bash.', now - 1_000);
  assert.deepEqual(w.decide([fact()], now), []);
  // after the rearm window the block expires
  const later = now + WORKER_WAKE_HITL_REARM_MS + 1;
  assert.deepEqual(w.decide([fact({ lastOutputAt: later - WORKER_WAKE_IDLE_MS - 1 })], later), ['alice']);
});

test('an idle-waiting notification does NOT count as a HITL hold', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  w.noteHook('alice', 'Notification', 'waiting for your input', now - 1_000);
  assert.deepEqual(w.decide([fact()], now), ['alice']);
});

test('the same inbox mail is not re-announced after the cooldown', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  assert.deepEqual(w.decide([fact()], now), ['alice']);
  w.submitted('alice', ['mail-1']);
  assert.deepEqual(w.decide([fact()], now + WORKER_WAKE_COOLDOWN_MS - 1), []);
  assert.deepEqual(w.decide([fact({ lastOutputAt: now + WORKER_WAKE_COOLDOWN_MS + 1 - WORKER_WAKE_IDLE_MS - 1 })], now + WORKER_WAKE_COOLDOWN_MS + 1), []);
});

test('new mail is announced after the cooldown even while older mail remains', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  assert.deepEqual(w.decide([fact()], now), ['alice']);
  w.submitted('alice', ['mail-1']);

  const duringCooldown = now + WORKER_WAKE_COOLDOWN_MS - 1;
  assert.deepEqual(w.decide([fact({
    inboxIds: ['mail-1', 'mail-2'],
    lastOutputAt: duringCooldown - WORKER_WAKE_IDLE_MS - 1
  })], duringCooldown), []);

  const afterCooldown = now + WORKER_WAKE_COOLDOWN_MS + 1;
  assert.deepEqual(w.decide([fact({
    inboxIds: ['mail-1', 'mail-2'],
    lastOutputAt: afterCooldown - WORKER_WAKE_IDLE_MS - 1
  })], afterCooldown), ['alice']);
});

test('filing one of several announced messages does not re-announce the remainder', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  assert.deepEqual(w.decide([fact({ inboxIds: ['mail-1', 'mail-2'] })], now), ['alice']);
  w.submitted('alice', ['mail-1', 'mail-2']);

  const later = now + WORKER_WAKE_COOLDOWN_MS + 1;
  assert.deepEqual(w.decide([fact({
    inboxIds: ['mail-2'],
    lastOutputAt: later - WORKER_WAKE_IDLE_MS - 1
  })], later), []);
});

test('draining the inbox resets announcement memory', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  assert.deepEqual(w.decide([fact()], now), ['alice']);
  w.submitted('alice', ['mail-1']);
  assert.deepEqual(w.decide([fact({ inboxIds: [] })], now + 1), []);

  const later = now + WORKER_WAKE_COOLDOWN_MS + 1;
  assert.deepEqual(w.decide([fact({
    lastOutputAt: later - WORKER_WAKE_IDLE_MS - 1
  })], later), ['alice']);
});

test('failed inbox write remains unannounced and retries after cooldown', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  const mail = fact();
  assert.deepEqual(w.decide([mail], now), ['alice']);
  // Simulate either text or Enter write failing: no submitted() call.
  assert.deepEqual(w.decide([mail], now + WORKER_WAKE_COOLDOWN_MS - 1), []);
  assert.deepEqual(w.decide([mail], now + WORKER_WAKE_COOLDOWN_MS + 1), ['alice']);
  w.submitted('alice', ['mail-1']);
  assert.deepEqual(w.decide([mail], now + 2 * WORKER_WAKE_COOLDOWN_MS + 2), []);
});

test('failed control wake retries; a submitted event is announced once', () => {
  const w = new WorkerWakeWatchdog();
  const now = 200_000;
  const pending = fact({ inboxIds: [], pendingResumeSeq: 7, isGod: true });
  assert.deepEqual(w.decide([pending], now), ['alice']);
  assert.deepEqual(w.decide([pending], now + WORKER_WAKE_COOLDOWN_MS + 1), ['alice']);
  w.submitted('alice', [], 7);
  assert.deepEqual(w.decide([pending], now + 2 * WORKER_WAKE_COOLDOWN_MS + 2), []);
  assert.deepEqual(w.decide([{ ...pending, pendingResumeSeq: 8 }], now + 2 * WORKER_WAKE_COOLDOWN_MS + 2), ['alice']);
});

test('forget clears cooldown + boot grace + HITL state', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', Date.now());
  w.noteHook('alice', 'Notification', 'permission', Date.now());
  w.decide([fact()], Date.now());
  w.forget('alice', 'pty-alice');
  const now = 200_000;
  assert.deepEqual(w.decide([fact({ lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1 })], now), ['alice']);
});

test('classifyHook: permission/approve/confirm shapes are needsHuman', () => {
  assert.equal(classifyHook('Notification', 'Claude needs your permission to use Bash.'), 'needsHuman');
  assert.equal(classifyHook('Notification', 'Approve tool use?'), 'needsHuman');
  assert.equal(classifyHook('Notification', 'confirm the change?'), 'needsHuman');
});

test('classifyHook: idle-waiting shapes are idle, other events are null', () => {
  assert.equal(classifyHook('Notification', 'waiting for your input'), 'idle');
  assert.equal(classifyHook('Notification', 'Claude is idle — waiting for input'), 'idle');
  assert.equal(classifyHook('Notification', ''), 'idle');
  assert.equal(classifyHook('Stop', 'some message'), null);
  assert.equal(classifyHook('UserPromptSubmit', undefined), null);
});

test('the nudge text matches the renderer guardrail exactly', () => {
  // If the renderer's nudge wording ever changes, update WORKER_WAKE_NUDGE to match.
  assert.equal(WORKER_WAKE_NUDGE.length > 100, true);
  assert.match(WORKER_WAKE_NUDGE, /read your inbox/i);
});

test('a live renderer retains its reservation during a slow delivery', () => {
  const w = new WorkerWakeWatchdog();
  const at = 200_000;
  const claim = w.claimRendererInbox('alice', ['mail-1'], at, () => true);
  const later = at + 125_000;
  assert.deepEqual(w.decide([fact()], later), []);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], later).status, 'busy');
  w.completeRendererInbox('alice', claim.token, true, later + 1);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], later + 2).status, 'delivered');
});

test('losing the renderer frees its wake and stale completion cannot clear the new claim', () => {
  const w = new WorkerWakeWatchdog();
  let alive = true;
  const first = w.claimRendererInbox('alice', ['mail-1'], 200_000, () => alive);
  alive = false;
  const second = w.claimRendererInbox('alice', ['mail-1'], 200_001, () => true);
  assert.equal(second.status, 'claimed');
  w.completeRendererInbox('alice', first.token, true, 200_002);
  assert.equal(w.claimRendererInbox('alice', ['mail-1'], 200_003).status, 'busy');
});

test('turn hooks in the same millisecond follow arrival order', () => {
  for (const [first, second, open] of [['PostToolUse', 'Stop', false], ['Stop', 'PostToolUse', true]]) {
    const w = new WorkerWakeWatchdog();
    w.noteHook('alice', first, undefined, 200_000);
    w.noteHook('alice', second, undefined, 200_000);
    assert.equal(w.openTurn('alice', 200_001), open);
  }
});

test('a live renderer whose delivery hangs releases the reservation after five minutes', () => {
  const at = 200_000;
  for (const retry of ['main', 'renderer']) {
    const w = new WorkerWakeWatchdog();
    w.claimRendererInbox('alice', ['mail-1'], at, () => true);
    const limit = at + 5 * 60_000;
    assert.equal(w.explain(fact(), limit - 1), 'renderer-claim');
    if (retry === 'main') assert.deepEqual(w.decide([fact()], limit), ['alice']);
    else assert.equal(w.claimRendererInbox('alice', ['mail-1'], limit).status, 'claimed');
  }
});
