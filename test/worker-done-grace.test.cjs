'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-2494: a worker's act:done archived it at once, so god's follow-up a few seconds later bounced with "no one is
 * there to answer" (worker-wcov at 04:24Z, the third time that night). A worker that signals done now stays reachable
 * for WORKER_DONE_GRACE_MS; a god message newer than the done re-engages it, and its next done starts a new window.
 * Drives the live ephemeralWorkerTick, workerSignaledDone (fork: workerDoneAt) and workerFollowUpAfter bodies against real message files.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const NAMES = ['processSpawnRequest', 'teardownPty', 'WORKER_DONE_GRACE_MS', 'workerFollowUpAfter', 'workerSignaledDone', 'reapWorkerPty', 'ephemeralWorkerTick'];

function liveBodies() {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.ES2022, true);
  // Load the old name too when replaying these cases on the parent tree.
  const names = [...NAMES, source.includes('function workerUnreadRequests(') ? 'workerUnreadRequests' : 'workerUnreadGodRequests'];
  const found = names.map((name) => ast.statements.find((node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === name)
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(ast) === name))));
  const missing = names.filter((_, i) => !found[i]);
  assert.deepEqual(missing, [], 'act:done releases at once: no grace window or follow-up check in the live tick');
  // Expose real teardown separately so the tick and spawn tests can spy on their boundary.
  const bodies = found.map(n => n.getText(ast)).join('\n').replace('function teardownPty(', 'function realTeardown(');
  return ts.transpileModule(`${bodies}\n({ ephemeralWorkerTick, WORKER_DONE_GRACE_MS, processSpawnRequest, teardownPty: realTeardown })`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function harness(t) {
  const root = makeTempDir(path.join(os.tmpdir(), 'aeon2494-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'worker-wcov';
  const dirs = ['outbox', 'outbox/.sent', 'inbox', 'inbox/.done'].map((d) => path.join(root, 'agents', id, d));
  dirs.forEach((d) => fs.mkdirSync(d, { recursive: true }));
  fs.mkdirSync(path.join(root, 'spawn-requests'));
  let clock = Date.parse('2026-10-21T04:24:00Z');
  const FakeDate = class extends Date { static now() { return clock; } };
  const rec = { workerId: id, reqId: 'r1', name: 'wcov', from: 'god', spawnedAt: clock - 600_000, releasing: false };
  const liveWorkers = new Map([[id, rec]]);
  const calls = { kill: [], teardown: [], notices: [], nudges: [] };
  const context = {
    ...require('./load-ts.cjs')('src/main/workerMailSummary.ts'),
    ...require('./load-ts.cjs')('src/main/workerProcesses.ts'),
    basename: path.basename, processSnapshot: () => [],
    adoptRestoredWorkers: async () => {},   // AEON-3764 restart adoption: covered by worker-restart-adopt.test.cjs
    liveWorkers, workerTickRunning: false, preservedWorktrees: new Map(), lastGcSweepAt: clock, GC_SWEEP_MS: 60_000,
    process, Date: FakeDate, Set, Math, JSON,
    console: { log() {}, warn() {}, error(...a) { throw a.find((x) => x instanceof Error) ?? new Error(a.join(' ')); } },
    readConfig: () => ({ maxConcurrentWorkers: 4, workerIdleTimeoutMinutes: 20, orchestratorMaySpawn: false }),
    hive: { root: () => root, registry: () => ({ agents: {} }), settleInbox: () => ({ moved: 0, kept: 0, unanswered: [] }) },
    ptyManager: { pidOf: () => 77, idleFor: () => 0, queueWaitState: () => 'other', kill: (pid) => { calls.kill.push(pid); return { ok: true }; } },
    workerTokensUsed: () => 0, shouldReapIdleWorker: () => false,
    spawnRequestsDir: () => path.join(root, 'spawn-requests'),
    existsSync: fs.existsSync, readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, statSync: fs.statSync, join: path.join,
    workerQueueOwners: () => [], workerTicketName: () => 'wcov', releaseWorkerQueueTickets: () => 0,
    signalDescendants() {}, forceRemainingDescendants() {}, setTimeout: () => ({ unref() {} }),
    teardownPty: (pid) => calls.teardown.push(pid), informGod: (...a) => calls.notices.push(a),
    nudgeWorker: (pid, provider, ids, notice) => calls.nudges.push({ pid, ids, notice }),
    // 0.6.0 merged tick: the refusal goes through nudgeWorkerNotice, and the release path tells the temp's asker and card.
    nudgeWorkerNotice: (pid, notice) => calls.nudges.push({ pid, notice }),
    worktreePaths: new Map(), resolveMaxTempsPerAgent: () => 4,
    onTempFinished() {}, noteCloneSource() {}, informTempAsker: (...a) => calls.notices.push(a),
    // The spawn queue and the token-cap wrap are other files' cases (worker-launch, token-cap tests): idle here.
    ORCHESTRATOR_ASKER: 'god', tempQueues: () => [], tempsStartedBy: () => 0, processSpawnRequest: async () => {},
    sendWaitingInboundToOrchestrator() {}, spawnRequestOrigin: () => null, gcPreservedWorktrees: async () => {},
    capTick: () => false, wrapCheck: async () => false, autosaveWip: async () => [], capReapDetail: () => '',
    sentHandoffInform: () => false,
    describeUnpushed: () => '', unpushedWorkerBranches: () => [], workerWorktreesRoot: () => root,
  };
  const { ephemeralWorkerTick, WORKER_DONE_GRACE_MS, processSpawnRequest, teardownPty } = vm.runInNewContext(liveBodies(), context);
  const write = (dir, name, msg) => fs.writeFileSync(path.join(root, 'agents', id, dir, `${name}.json`), JSON.stringify(msg));
  const at = (ms) => new Date(ms).toISOString();
  return {
    rec, calls, context, write, processSpawnRequest, teardownPty, GRACE: WORKER_DONE_GRACE_MS, tick: ephemeralWorkerTick,
    now: () => clock, advance: (ms) => { clock += ms; },
    done: (name) => write('outbox/.sent', name, { from: id, to: 'god', act: 'done', created_at: at(clock) }),
    fromGod: (name, dir = 'inbox', conversation = 'c-followup') =>
      write(dir, name, { id: name, from: 'god', to: id, act: 'request', conversation, subject: `do ${name}`, created_at: at(clock) }),
    file: (name) => fs.renameSync(path.join(root, 'agents', id, 'inbox', `${name}.json`),
      path.join(root, 'agents', id, 'inbox', '.done', `${name}.json`)),
  };
}

test('a done worker stays reachable through the grace window, then is released', async (t) => {
  const h = harness(t);
  assert.ok(h.GRACE >= 60_000, `grace ${h.GRACE} ms is too short for god to answer a report`);
  h.done('d1');
  h.advance(12_000);
  await h.tick();
  assert.equal(h.rec.releasing, false, 'released 12 s after its done, so a follow-up would bounce');
  assert.deepEqual(h.calls.kill, []);
  h.advance(h.GRACE);
  await h.tick();
  assert.equal(h.rec.releasing, true, 'released once the window passes with no follow-up');
  assert.deepEqual(h.calls.kill, ['worker-wcov']);
});

test('a god message inside the window reaches the worker and keeps it until its next done', async (t) => {
  const h = harness(t);
  h.done('d1');
  h.advance(21_000);
  h.fromGod('followup');   // the 04:25:06Z follow-up, 21 s after done
  await h.tick();
  h.advance(h.GRACE + 60_000);
  await h.tick();
  assert.equal(h.rec.releasing, false, 'the follow-up re-engaged it; the old done does not release it');
  assert.deepEqual(h.calls.kill, []);
  h.file('followup');   // it read the follow-up (filed on read) and answered it
  h.done('d2');   // it answered the follow-up and is done again
  h.advance(h.GRACE + 1000);
  await h.tick();
  assert.equal(h.rec.releasing, true, 'its second done releases it after a fresh window');
});

test('a follow-up the worker already filed under inbox/.done still counts', async (t) => {
  const h = harness(t);
  h.done('d1');
  h.advance(5_000);
  h.fromGod('followup', 'inbox/.done');
  h.advance(h.GRACE + 1000);
  await h.tick();
  assert.equal(h.rec.releasing, false);
});

// AEON-3727: god queues more work, and the worker's done lands 1 s later, before it read the request. The request
// predates the done, so the created_at check alone let the release file it unread (five lost on 2026-11-22).
test('a god request queued just before the done keeps the worker until it is read and a new done is sent', async (t) => {
  const h = harness(t);
  h.fromGod('late');
  h.advance(1_000);
  h.done('d1');
  h.advance(h.GRACE + 1000);
  await h.tick();
  assert.equal(h.rec.releasing, false, 'released with god\'s request unread in its inbox');
  assert.deepEqual(h.calls.kill, []);
  assert.equal(h.calls.nudges.length, 1, 'the worker was not told its done was refused');
  // 0.6.0: nudgeWorkerNotice carries no id list; the notice text names the unread request instead.
  assert.match(h.calls.nudges[0].notice, /\blate\b/);
  assert.match(h.calls.nudges[0].notice, /not accepted.*late "do late".*act:done again/);
  await h.tick();
  assert.equal(h.calls.nudges.length, 1, 'the refusal is typed once per done, not every tick');
  h.file('late');   // the wake watchdog delivered it; the worker read and filed it
  h.advance(30_000);
  await h.tick();
  assert.equal(h.rec.releasing, false, 'the done that raced the request still released it once the request was filed');
  h.done('d2');
  h.advance(h.GRACE + 1000);
  await h.tick();
  assert.equal(h.rec.releasing, true, 'its done after answering releases it after a fresh window');
});

test('its own unread work order does not hold a done worker', async (t) => {
  const h = harness(t);
  h.rec.orderId = 'order';
  h.fromGod('order', 'inbox', 'worker-r1');
  h.advance(60_000);
  h.done('d1');
  h.advance(h.GRACE + 1000);
  await h.tick();
  assert.equal(h.rec.releasing, true);
});

test('inspection failure holds a done worker and reports once until recovery', async t => {
  const h = harness(t);
  h.done('done');
  h.advance(h.GRACE + 1);
  h.context.readdirSync = dir => {
    if (path.basename(dir) === 'inbox') throw Error('EACCES');
    return fs.readdirSync(dir);
  };
  await h.tick();
  await h.tick();
  assert.equal(h.calls.kill.length, 0);
  assert.equal(h.calls.notices.length, 1);
  h.context.readdirSync = fs.readdirSync;
  await h.tick();
  assert.equal(h.calls.kill.length, 1);
});

test('a standing temp stays live after done and idle, and releases after god authorizes a fresh done', async t => {
  const h = harness(t);
  h.rec.standing = true;
  const hold = require('./load-ts.cjs')('src/main/workerHold.ts');
  Object.assign(h.context, hold);
  h.context.ptyManager.idleFor = () => 3_600_000;
  h.done('early');
  h.advance(h.GRACE + 1);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  const directory = path.join(h.context.hive.root(), 'agents', 'god', 'releases');
  fs.mkdirSync(directory, { recursive: true });
  const release = path.join(directory, h.rec.workerId);
  fs.writeFileSync(release, '');
  fs.utimesSync(release, h.now() / 1000, h.now() / 1000);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  h.advance(1000);
  h.done('released');
  h.advance(h.GRACE + 1);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
});

function mail(h, from, act, id, conversation = 'thread', dir = 'inbox') {
  h.write(dir, id, { id, from, act, conversation, subject: id, created_at: new Date(h.now()).toISOString() });
}

for (const [from, act] of [['pam', 'request'], ['human', 'query']]) {
  test(`a filed ${act} from ${from} after done re-engages the temp until a fresh done`, async t => {
    const h = harness(t);
    h.done('first');
    h.advance(1000);
    mail(h, from, act, 'follow', 'worker-r1', 'inbox/.done');
    h.advance(h.GRACE);
    await h.tick();
    assert.deepEqual(h.calls.kill, []);
    h.done('second');
    h.advance(h.GRACE);
    await h.tick();
    assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  });

  test(`an unread ${act} from ${from} before done spends that done even after filing`, async t => {
    const h = harness(t);
    mail(h, from, act, 'pending');
    h.advance(1000);
    h.done('first');
    h.advance(h.GRACE);
    await h.tick();
    assert.deepEqual(h.calls.kill, []);
    assert.equal(h.calls.nudges.length, 1);
    assert.match(h.calls.nudges[0].notice, new RegExp(from));
    h.file('pending');
    await h.tick();
    assert.deepEqual(h.calls.kill, []);
    h.done('second');
    h.advance(h.GRACE);
    await h.tick();
    assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  });
}

test('an agent work order and a peer inform do not hold release', async t => {
  const h = harness(t);
  h.rec.from = 'pam';
  h.done('first');
  h.advance(1000);
  h.rec.orderId = 'order';
  mail(h, 'pam', 'request', 'order', 'worker-r1');
  mail(h, 'jim', 'inform', 'info');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
});

test('teardown informs each unread sender in thread, excluding the order and informational mail', t => {
  const h = harness(t);
  const sent = [];
  Object.assign(h.context, {
    codexLaunchWatches: new Map(), ptyAutomationBlockedUntil: new Map(), ptyOwners: new Map(),
    loginWatcher: { forget() {} }, ptyToAgent: new Map(), plainCloneFolders: new Map(),
    recordWorkerTeardown() {}, outstandingCardNotice() {}, liveWebContents() {}, syncKeepAwake() {},
  });
  h.context.hive.send = m => sent.push(m);
  h.rec.orderId = 'order';
  mail(h, 'god', 'request', 'order', 'worker-r1');
  mail(h, 'pam', 'request', 'review');
  mail(h, 'jim', 'query', 'check', 'other');
  mail(h, 'stanley', 'inform', 'info');
  h.teardownPty(h.rec.workerId, 'worker');
  assert.deepEqual(sent.map(m => [m.to, m.in_reply_to, m.conversation]).sort(),
    [['jim', 'check', 'other'], ['pam', 'review', 'thread']]);
  for (const m of sent) {
    assert.match(m.subject, /no one is there to answer/);
    assert.equal(m.act, 'inform');
    assert.equal(m.requires_reply, false);
  }
});

function ticket(h, name, fields) {
  const dir = path.join(h.context.hive.root(), 'locks', 'gate-queue');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `agent=${h.rec.workerId}\nat=${new Date(h.now()).toISOString()}\npid=${process.pid}\n${fields}\n`);
  return file;
}

test('done holds a granted run through a park, then reports programs and tickets to its asker at a fixed deadline', async t => {
  const h = harness(t);
  h.rec.from = 'pam';
  h.context.processSnapshot = () => [
    { pid: 80, ppid: 77, command: '/bin/bash -lc private-args' },
    { pid: 81, ppid: 80, command: 'node job.js' },
    { pid: process.pid, ppid: 1, command: '/bin/detached' },
    { pid: 82, ppid: 1, command: 'unrelated' },
  ];
  h.done('first');
  const first = ticket(h, 'first.member', 'granted=123\nwhy=floor hold');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  h.advance(179999);
  fs.unlinkSync(first);
  ticket(h, 'second.chain', 'groupPause=1\nwhy=paused');
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  h.advance(1);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  assert.equal(h.calls.notices.length, 1);
  const [[to, , body]] = h.calls.notices;
  assert.equal(to, 'pam');
  for (const text of ['second.chain', 'bash', 'node', 'detached']) assert.ok(body.includes(text), text);
  assert.doesNotMatch(body, /private-args|unrelated|first.member/);
});

test('a cleared grant releases on the next poll, a waiting ticket alone is reported without a hold', async t => {
  const h = harness(t);
  h.done('first');
  const file = ticket(h, 'active.member', 'why=');
  ticket(h, 'waiting.member', 'why=queue');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  fs.unlinkSync(file);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  assert.match(h.calls.notices[0][2], /waiting.member/);
});

test('done with a child and no ticket reports the child without blocking', async t => {
  const h = harness(t);
  h.context.processSnapshot = () => [{ pid: 80, ppid: 77, command: '/bin/sleep 90' }];
  h.done('first');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  assert.ok(h.calls.notices.some(([to, , body]) => to === 'god' && body.includes('sleep')));
});

function spawnHarness(t) {
  const h = harness(t);
  const c = h.context;
  const file = path.join(c.hive.root(), 'spawn-requests', 'job.json');
  fs.writeFileSync(file, JSON.stringify({ cwd: c.hive.root(), objective: 'job' }));
  const events = [];
  Object.assign(c, {
    launchEnvReady: async () => {}, spawnRequestId: () => 'job', TEMP_ID_PREFIX: 'worker-',
    tempIdFiled: () => false, cloneSourceOf: () => null, expandTilde: x => x, inHiveProjects: () => false,
    cloneEngine: () => ({}), buildWorkerLaunch: () => ({ bin: 'engine' }), isSafeCommandName: () => true,
    getBranch: async () => ({}), spawnAgentCore: async () => ({ ok: true }), liveWebContents() {},
    modelFromArgs() {}, effortFromArgs() {}, inboundTemps: new Set(), archiveRequest: (_, sub) => events.push(sub),
    onTempFinished: (_, result) => events.push(result.ok), console: { log() {}, error() {} },
  });
  c.ptyManager.isCommandAvailable = () => true;
  return { h, c, file, events };
}

test('dispatch write failure stops and tears down the started temp and rejects its spawn request', async t => {
  const { h, c, file, events } = spawnHarness(t);
  c.hive.send = m => { events.push(m.to); throw Error('ENOSPC'); };
  await h.processSpawnRequest(file, 'pam');
  assert.deepEqual(h.calls.kill, ['worker-job']);
  assert.deepEqual(h.calls.teardown, ['worker-job']);
  assert.deepEqual(events, ['worker-job', false, '.failed']);
  assert.equal(h.calls.notices[0][0], 'pam');
  assert.match(h.calls.notices[0][2], /ENOSPC/);
});

test('a follow-up by the hiring agent in the original thread is distinct from the order', async t => {
  const h = harness(t);
  h.rec.from = 'pam';
  h.rec.orderId = 'dispatch';
  mail(h, 'pam', 'request', 'dispatch', 'worker-r1');
  h.done('first');
  h.advance(1000);
  mail(h, 'pam', 'request', 'next', 'worker-r1', 'inbox/.done');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
});

test('a request filed unread during settlement gets a direct no-answer notice', async t => {
  const h = harness(t);
  const sent = [];
  h.context.hive.send = m => sent.push(m);
  h.rec.orderId = 'order';
  h.context.hive.settleInbox = () => ({ moved: 2, kept: 0, unanswered: [
    { id: 'order', act: 'request', from: 'god', conversation: 'worker-r1', subject: 'original' },
    { id: 'late', act: 'query', from: 'pam', conversation: 'thread', subject: 'status' },
  ] });
  h.done('first');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  assert.deepEqual(sent.map(m => [m.to, m.in_reply_to]), [['pam', 'late']]);
  assert.match(sent[0].subject, /no one is there to answer/);
});

test('a missing process snapshot is reported and cannot block release', async t => {
  const h = harness(t);
  h.context.processSnapshot = () => null;
  h.done('first');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
  assert.ok(h.calls.notices.some(([, , body]) => /unavailable/.test(body)));
});

test('restored worker with a follow-up by the hiring agent in the original thread is distinct from the order', async t => {
  const h = harness(t);
  h.rec.from = 'god';
  mail(h, 'god', 'request', 'dispatch', 'worker-r1');
  h.done('first');
  h.advance(1000);
  mail(h, 'god', 'request', 'next', 'worker-r1', 'inbox/.done');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
});

test('restored worker refuses done for a pending follow-up in the filed order’s thread', async t => {
  const h = harness(t);
  mail(h, 'god', 'request', 'dispatch', 'worker-r1', 'inbox/.done');
  h.done('first');
  h.advance(1000);
  mail(h, 'god', 'request', 'next', 'worker-r1');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  assert.equal(h.calls.nudges.length, 1);
  assert.match(h.calls.nudges[0].notice, /god: next/);
  h.file('next');
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  h.done('second');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
});

test('restored worker counts a filed follow-up even with no pending mail', async t => {
  const h = harness(t);
  mail(h, 'god', 'request', 'dispatch', 'worker-r1', 'inbox/.done');
  h.done('first');
  h.advance(1000);
  mail(h, 'god', 'request', 'next', 'worker-r1', 'inbox/.done');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  assert.equal(h.calls.nudges.length, 0);
  h.done('second');
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [h.rec.workerId]);
});

test('a dispatched order keeps its identity when only the persisted message survives', async t => {
  const { h, c, file, events } = spawnHarness(t);
  const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');
  const hive = new HiveManager(() => c.hive.root(), () => true);
  let order;
  c.hive.send = (m, from) => (order = hive.normalize(m, from));
  c.WORKER_COMPLETION_NOTE = 'done';
  await h.processSpawnRequest(file, 'god');
  assert.deepEqual(events, ['.done']);
  assert.equal(c.liveWorkers.get('worker-job').orderId, order.id);
  const restored = { reqId: 'job', from: 'god' };
  assert.ok(c.isWorkerOrder(order, restored));
  // The outbox router replaces even an explicitly copied dispatch id.
  const follow = hive.normalize(order, 'god', { harnessId: true });
  assert.equal(c.isWorkerOrder(follow, restored), false);
});

for (const present of [false,true]) test('direct dispatch requires its worker inbox, present=' + present, async t => {
  const { h, c, file, events } = spawnHarness(t);
  const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');
  const hive = new HiveManager(() => c.hive.root());
  hive.commit = () => {};
  hive.registry = () => ({ godId:'god', agents:{ god:{provider:'claude'}, 'worker-job':{provider:'claude',role:'temp'} } });
  for (const id of present ? ['god','worker-job'] : ['god']) {
    fs.mkdirSync(path.join(hive.root(),'agents',id,'inbox'),{recursive:true});
  }
  c.hive.send = hive.send.bind(hive);
  await h.processSpawnRequest(file,'pam');
  if (present) {
    assert.deepEqual(events,['.done']);
    assert.equal(hive.inbox('worker-job')[0].id,c.liveWorkers.get('worker-job').orderId);
  } else {
    assert.deepEqual(events,[false,'.failed']);
    assert.deepEqual(h.calls.teardown,['worker-job']);
    assert.equal(h.calls.notices[0][0],'pam');
    assert.match(h.calls.notices[0][2],/worker-job/);
    assert.equal(hive.inbox('god').length,1);
  }
});
