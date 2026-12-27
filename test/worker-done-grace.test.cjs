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

const NAMES = ['WORKER_DONE_GRACE_MS', 'workerFollowUpAfter', 'workerUnreadGodRequests', 'workerSignaledDone', 'reapWorkerPty', 'ephemeralWorkerTick'];

function liveBodies() {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.ES2022, true);
  const found = NAMES.map((name) => ast.statements.find((node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === name)
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(ast) === name))));
  const missing = NAMES.filter((_, i) => !found[i]);
  assert.deepEqual(missing, [], 'act:done releases at once: no grace window or follow-up check in the live tick');
  return ts.transpileModule(`${found.map((n) => n.getText(ast)).join('\n')}\n({ ephemeralWorkerTick, WORKER_DONE_GRACE_MS })`,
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
  const rec = { workerId: id, reqId: 'r1', name: 'wcov', spawnedAt: clock - 600_000, releasing: false };
  const liveWorkers = new Map([[id, rec]]);
  const calls = { kill: [], teardown: [], notices: [], nudges: [] };
  const context = {
    workerMailSummary: dir => require('./load-ts.cjs')('src/main/workerMailSummary.ts').workerMailSummary(dir),
    adoptRestoredWorkers: async () => {},   // AEON-3764 restart adoption: covered by worker-restart-adopt.test.cjs
    liveWorkers, workerTickRunning: false, preservedWorktrees: new Map(), lastGcSweepAt: clock, GC_SWEEP_MS: 60_000,
    process, Date: FakeDate, Set, Math, JSON,
    console: { log() {}, warn() {}, error(...a) { throw a.find((x) => x instanceof Error) ?? new Error(a.join(' ')); } },
    readConfig: () => ({ maxConcurrentWorkers: 4, workerIdleTimeoutMinutes: 20, orchestratorMaySpawn: false }),
    hive: { root: () => root, registry: () => ({ agents: {} }), settleInbox: () => ({ moved: 0, kept: 0, unanswered: [] }) },
    ptyManager: { idleFor: () => 0, queueWaitState: () => 'other', kill: (pid) => { calls.kill.push(pid); return { ok: true }; } },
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
  const { ephemeralWorkerTick, WORKER_DONE_GRACE_MS } = vm.runInNewContext(liveBodies(), context);
  const write = (dir, name, msg) => fs.writeFileSync(path.join(root, 'agents', id, dir, `${name}.json`), JSON.stringify(msg));
  const at = (ms) => new Date(ms).toISOString();
  return {
    rec, calls, context, GRACE: WORKER_DONE_GRACE_MS, tick: ephemeralWorkerTick,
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
