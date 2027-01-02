'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-3764: liveWorkers lived in memory only, so after an app restart a worker whose card the renderer restored was a
 * plain agent: its act:done never released it, the idle reaper and token cap never fired, and it did not count toward
 * maxConcurrentWorkers (2026-11-22: four done workers stayed registered for up to 2 h until god culled them by hand).
 * Simulates a restart: liveWorkers starts EMPTY, the restored ptys are live, the hirings sit in spawn-requests/.done.
 * Drives the live ephemeralWorkerTick (and its adoption step, when there is one) against real files.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// AEON-3727's ephemeralWorkerTick calls workerUnreadRequests; a body the vm lacks throws as '[worker] tick error:'.
const REQUIRED = ['WORKER_DONE_GRACE_MS', 'workerFollowUpAfter', 'workerUnreadRequests', 'workerSignaledDone', 'reapWorkerPty', 'ephemeralWorkerTick', 'nudgeWorkerNotice'];
const OPTIONAL = ['adoptChecked', 'adoptRestoredWorkers'];
const rehydratePath = path.resolve(__dirname, '..', 'src/main/workerRehydrate.ts');

function liveBodies() {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.ES2022, true);
  const find = (name) => ast.statements.find((node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === name)
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(ast) === name)));
  const missing = REQUIRED.filter((name) => !find(name));
  assert.deepEqual(missing, [], 'the live tick bodies moved');
  const found = [...REQUIRED, ...OPTIONAL].map(find).filter(Boolean);
  return ts.transpileModule(`${found.map((n) => n.getText(ast)).join('\n')}\n({ ephemeralWorkerTick, WORKER_DONE_GRACE_MS })`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function harness(t, { idleMs = 0, used = 0, registry } = {}) {
  const root = makeTempDir(path.join(os.tmpdir(), 'aeon3764-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-22T19:00:00Z');
  const FakeDate = class extends Date { static now() { return clock; } };
  const done = path.join(root, 'spawn-requests', '.done');
  fs.mkdirSync(done, { recursive: true });
  const hire = (reqId, extra = {}, file = `${reqId}.json`, at = clock - 3_600_000) => {
    const id = `worker-${reqId}`;
    for (const d of ['outbox/.sent', 'inbox/.done']) fs.mkdirSync(path.join(root, 'agents', id, d), { recursive: true });
    const fp = path.join(done, file);
    fs.writeFileSync(fp, JSON.stringify({ name: id, cwd: root, objective: 'o', ...extra }));
    fs.utimesSync(fp, at / 1000, at / 1000);   // the archive rename keeps the request's write time
    return id;
  };
  const ptys = [];
  const liveWorkers = new Map();   // a restart: nothing in memory
  const calls = { kill: [], teardown: [], notices: [], submits: [], inbox: [], askers: {} };
  const rehydrate = fs.existsSync(rehydratePath) ? require('./load-ts.cjs')(rehydratePath) : {};
  const context = {
    ...require('./load-ts.cjs')('src/main/workerMailSummary.ts'),
    processSnapshot: () => [], descendantsOf: require('./load-ts.cjs')('src/main/workerProcesses.ts').descendantsOf,
    liveWorkers, workerTickRunning: false, preservedWorktrees: new Map(), lastGcSweepAt: clock, GC_SWEEP_MS: 60_000,
    process, Date: FakeDate, Set, Map, Math, JSON, Object,
    // The tick logs '[worker] tick error:', e: throw e itself, or a body missing from the vm hides behind that label.
    console: { log() {}, warn() {}, error(label, e) { throw e ?? label; } },
    readConfig: () => ({ maxConcurrentWorkers: 4, workerIdleTimeoutMinutes: 20, orchestratorMaySpawn: false, defaultWorkerTokenCap: 0 }),
    hive: { root: () => root, registry: () => ({ agents: registry ?? Object.fromEntries(ptys.map((id) => [id, { id, archived: false }])) }),
      settleInbox: () => ({ moved: 0, kept: 0, unanswered: [] }) },
    ptyManager: { pidOf: () => 77, list: () => ptys.map((id) => ({ id })), idleFor: () => idleMs, queueWaitState: () => 'other',
      kill: (pid) => { calls.kill.push(pid); return { ok: true }; } },
    workerTokensUsed: () => used,
    shouldReapIdleWorker: (_root, _id, _spawnedAt, idle, timeout) => idle > timeout,
    spawnRequestsDir: () => path.join(root, 'spawn-requests'),
    findWorkerHiring: rehydrate.findWorkerHiring, getBranch: async () => ({ current: 'main' }),
    existsSync: fs.existsSync, readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, statSync: fs.statSync, join: path.join,
    workerFloorTickets: require('./load-ts.cjs')('src/main/workerProcesses.ts').workerFloorTickets, workerQueueOwners: () => [], workerTicketName: () => 't', releaseWorkerQueueTickets: () => 0,
    signalDescendants() {}, forceRemainingDescendants() {}, setTimeout: () => ({ unref() {} }),
    teardownPty: (pid) => { calls.teardown.push(pid); liveWorkers.delete(pid); }, informGod: (...a) => calls.notices.push(a),
    describeUnpushed: () => '', unpushedWorkerBranches: () => [], workerWorktreesRoot: () => root,
    // AEON-3837: the cap's WRAP state machine is the real one; the worker has no worktree here, so its check fails.
    ...(({ capTick, capReapDetail }) => ({ capTick, capReapDetail }))(require('./load-ts.cjs')('src/main/workerWrap.ts')), worktreePaths: new Map(),
    wrapCheck: async () => false, autosaveWip: async () => [], sentHandoffInform: () => false,
    // 0.6.0 merged tick: refusals go through nudgeWorkerNotice; releases tell the temp's asker and card; the spawn
    // queue is idle here (worker-launch covers it).
    ptyToAgent: { get: (id) => ptys.includes(id) ? id : undefined },
    inferAgentProvider: () => 'claude',
    ptySubmitter: { submit: async (req) => { calls.submits.push(req); return { outcome: 'submitted' }; } },
    resolveMaxTempsPerAgent: () => 4,
    onTempFinished() {}, noteCloneSource() {},
    // Record the restored asker per subject for coordinator and agent hires.
    informTempAsker: (from, ...a) => { calls.askers[a[0]] = from; calls.notices.push(a); },
    ORCHESTRATOR_ASKER: 'god', tempQueues: () => [], tempsStartedBy: () => 0, processSpawnRequest: async () => {},
    sendWaitingInboundToOrchestrator() {}, spawnRequestOrigin: () => null, gcPreservedWorktrees: async () => {},
  };
  context.hive.send = (m) => calls.inbox.push(m);
  context.hive.appendLog = () => {};
  const { ephemeralWorkerTick, WORKER_DONE_GRACE_MS } = vm.runInNewContext(liveBodies(), context);
  return {
    context, root, liveWorkers, calls, ptys, hire, GRACE: WORKER_DONE_GRACE_MS, tick: ephemeralWorkerTick,
    setUsed: (tokens) => { used = tokens; },
    advance: (ms) => { clock += ms; }, now: () => clock,
    doneAt: (id, ms) => fs.writeFileSync(path.join(root, 'agents', id, 'outbox', '.sent', `d${ms}.json`),
      JSON.stringify({ from: id, to: 'god', act: 'done', created_at: new Date(ms).toISOString() })),
  };
}

test('after a restart, a restored worker that sent done before it is released once the grace has passed', async (t) => {
  const h = harness(t);
  const id = h.hire('w22-verify5');
  h.ptys.push(id);
  h.doneAt(id, h.now() - h.GRACE - 60_000);   // done before the restart, the grace already over
  await h.tick();
  assert.deepEqual(h.calls.kill, [id], 'a worker that signaled done before the restart was never released');
});

test('after a restart, a restored worker idle past the timeout is reaped, and one inside its grace is kept', async (t) => {
  const h = harness(t, { idleMs: 25 * 60_000 });
  const idle = h.hire('w22-floor');
  const recent = h.hire('w22-member');
  h.ptys.push(idle, recent);
  h.doneAt(recent, h.now() - 10_000);   // still inside its grace window: reachable, not reaped
  await h.tick();
  assert.deepEqual(h.calls.kill, [idle], 'only the idle worker is killed');
  assert.ok(h.calls.notices.some(([subject]) => subject === `[worker reaped — idle] ${idle}`),
    'a worker idle past the timeout after a restart was never reaped');
  assert.equal(h.calls.askers[`[worker reaped — idle] ${idle}`], 'god', 'an adopted worker\'s reap notice went to someone other than god');
  assert.ok(!h.calls.notices.some(([subject]) => subject.includes(recent)), 'a worker inside its done grace was reaped');
});

test('a working temp gets each token-cap page through its PTY and inbox once', async (t) => {
  const h = harness(t);
  const id = h.hire('budget', { tokenCap: 1000 });
  h.ptys.push(id);
  for (const tokens of [699, 700, 701, 900, 999, 1001, 1002]) {
    h.setUsed(tokens);
    await h.tick();
  }
  assert.deepEqual(h.calls.inbox.map((m) => m.subject), [
    'Token cap 70%: wrap as you go', 'Token cap 90%: wrap as you go', 'Token cap reached: wrap now'
  ]);
  assert.match(h.calls.inbox[0].body, /commit and push your branch/);
  assert.match(h.calls.inbox[2].body, /your commits are pushed/);
  assert.equal(h.calls.submits.length, 3, 'all three pages reach the PTY submitter');
  for (const [i, req] of h.calls.submits.entries()) {
    assert.equal(req.ptyId, id);
    assert.equal(req.source, 'nudge');
    assert.equal(req.idle, false);
    assert.ok(req.text.includes(h.calls.inbox[i].subject));
    assert.ok(req.text.includes(h.calls.inbox[i].body));
  }
  assert.deepEqual(h.calls.kill, []);
});

test('after a restart, the token cap from the spawn request is enforced', async (t) => {
  const h = harness(t, { used: 2_000_000 });
  const capped = h.hire('w22-guards2', { tokenCap: 1_000_000 });
  h.ptys.push(capped);
  await h.tick();
  assert.deepEqual(h.calls.kill, [], 'AEON-3837: at the cap the worker gets a WRAP grace, not an instant kill');
  assert.ok(h.calls.inbox.some((m) => m.to === capped && m.subject === 'Token cap reached: wrap now'),
    'the per-request token cap was not enforced after a restart');
  h.advance(20 * 60_000);
  await h.tick();
  assert.ok(h.calls.notices.some(([subject]) => subject === `[worker reaped — token cap] ${capped}`),
    'the per-request token cap was not enforced once the grace ran out');
  assert.equal(h.calls.askers[`[worker reaped — token cap] ${capped}`], 'god', 'an adopted worker\'s cap notice went to someone other than god');
});

test('control: only hired, unarchived worker ptys are adopted, with the spawn request\'s own time as spawnedAt', async (t) => {
  const h = harness(t, { registry: { 'worker-gone': { archived: true }, 'worker-hired': {}, 'worker-nohire': {}, 'pam-x': {} } });
  h.hire('gone');
  const hired = h.hire('hired', { id: 'hired', slack: { channel: 'C1', thread_ts: '1.2' } }, 'renamed-file.json');
  h.ptys.push('worker-gone', hired, 'worker-nohire', 'pam-x');
  await h.tick();
  if (!h.liveWorkers.has(hired)) assert.fail('a hired worker\'s restored pty was not adopted');
  assert.deepEqual([...h.liveWorkers.keys()], [hired], 'an archived, unhired or non-worker pty was adopted');
  // liveWorkers.size is what maxConcurrentWorkers counts, so an adopted worker holds a seat again.
  const rec = h.liveWorkers.get(hired);
  assert.equal(rec.reqId, 'hired');
  assert.equal(rec.spawnedAt, h.now() - 3_600_000, 'spawnedAt is not the hiring\'s time, so a pre-restart done is missed');
  assert.deepEqual(rec.slack, { channel: 'C1', thread_ts: '1.2' });
  assert.equal(rec.baseBranch, 'main');
});

test('patch handoff survives restart in both the warning and the final wrap notice', async (t) => {
  const h = harness(t, { used: 700 });
  h.ptys.push(h.hire('patch-wrap', { tokenCap: 1000, handoff: 'patch' }));
  await h.tick();
  h.setUsed(1001);
  await h.tick();
  const notices = h.calls.inbox.filter(n => n.subject.startsWith('Token cap'));
  assert.equal(notices.length, 2);
  for (const notice of notices) {
    assert.match(notice.body, /patch/i);
    assert.match(notice.body, /HANDOFF\.md/);
    assert.doesNotMatch(notice.body, /commit and push|your commits are pushed/i);
  }
});

function capped(t, used = 1001) {
  const h = harness(t, { used });
  const id = h.hire('floor', { tokenCap: 1000 });
  h.ptys.push(id);
  h.context.worktreePaths.set(id, h.root);
  h.context.wrapCheck = async () => true;
  const dir = path.join(h.root, 'locks', 'gate-queue');
  fs.mkdirSync(dir, { recursive: true });
  function ticket(name, why = '', seat = id, pid = process.pid) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `pid=${pid}\nagent=t\nseat=${seat}\nat=${new Date(h.now()).toISOString()}\n${why ? '' : 'granted=123\n'}why=${why}\n`);
    return file;
  }
  return { h, id, ticket };
}

test('cap lets the floor run finish, suppresses wrap prompts and reports both waits to god', async t => {
  const { h, id, ticket } = capped(t);
  // A real child owns and removes its ticket. Reaping the PTY would end it.
  const child = require('node:child_process').spawn(process.execPath, ['-e', `
    process.stdin.once('data', file => {
      require('node:fs').unlinkSync(String(file));
      process.exit(0);
    });
  `]);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const kill = h.context.ptyManager.kill;
  h.context.ptyManager.kill = pid => { if (child.exitCode === null) child.kill(); return kill(pid); };
  const run = ticket('1-1.member', '', id, child.pid);
  ticket('2-2.member', 'floor hold');
  ticket('3-3.member', 'another check');
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  assert.ok(h.liveWorkers.get(id).capFloor);
  h.doneAt(id, h.now());
  h.advance(47 * 60_000);
  h.setUsed(null);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  const finished = require('node:events').once(child, 'exit');
  child.stdin.end(run);
  assert.deepEqual(await finished, [0, null]);
  assert.equal(fs.existsSync(run), false);
  await h.tick();
  assert.deepEqual(h.calls.kill, [id]);
  assert.deepEqual(h.calls.submits, []);
  const [subject, body] = h.calls.notices.at(-1);
  assert.equal(h.calls.askers[subject], 'god');
  for (const name of ['2-2.member', '3-3.member']) assert.ok(body.includes(name));
});

test('waiting alone and a different seat do not hold a wrapped worker', async t => {
  const { h, id, ticket } = capped(t);
  ticket('1-1.member', '', 'worker-other');
  ticket('2-2.member', 'waiting');
  await h.tick();
  assert.deepEqual(h.calls.kill, [id]);
  assert.match(h.calls.notices.at(-1)[1], /2-2.member/);
});

test('exact cap starts a fixed two-hour limit, then saves unfinished work', async t => {
  const { h, id, ticket } = capped(t, 1000);
  h.context.wrapCheck = async () => false;
  let saves = 0;
  h.context.autosaveWip = async () => { saves++; return []; };
  ticket('1-1.member');
  await h.tick();
  h.advance(119 * 60_000);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  h.advance(60_000);
  await h.tick();
  assert.equal(saves, 1);
  assert.deepEqual(h.calls.kill, [id]);
  assert.match(h.calls.notices.at(-1)[1], /limit/);
});

for (const [pause, fields] of [
  ['floor hold', 'granted=123\nwhy=floor hold: an apply chain is running\nstep=node tests/x.mjs'],
  ['group pause', 'granted=\ngroupPause=1\nwhy=queue: group paused for another member'],
]) {
  test('a started run survives a ' + pause + ' between steps, including at first observation', async t => {
    const { h, id, ticket } = capped(t);
    const file = ticket('1-1.member');
    const active = fs.readFileSync(file, 'utf8');
    const parked = active.replace('granted=123\nwhy=', fields);
    ticket('2-2.member', 'waiting for admission');
    for (const row of [parked, active, parked]) {
      fs.writeFileSync(file, row);
      await h.tick();
      assert.deepEqual(h.calls.kill, []);
      h.advance(10 * 60_000);
    }
    fs.unlinkSync(file);
    await h.tick();
    assert.deepEqual(h.calls.kill, [id]);
    const body = h.calls.notices.at(-1)[1];
    assert.match(body, /2-2.member/);
    assert.doesNotMatch(body, /1-1.member/);
  });
}

test('restart exempts only the original pending order while a filed follow-up requires another done', async t => {
  const h = harness(t);
  const id = h.hire('resume');
  h.ptys.push(id);
  const dir = path.join(h.root, 'agents', id, 'inbox');
  const first = h.now() - h.GRACE - 60_000;
  const request = (folder, key, at) => fs.writeFileSync(path.join(dir, folder, key + '.json'), JSON.stringify({
    from: 'god', to: id, act: 'request', id: key, conversation: id, created_at: new Date(at).toISOString(),
  }));
  request('.', h.context.workerOrderId(), first - 1000);
  request('.done', 'next', first + 1000);
  h.doneAt(id, first);
  await h.tick();
  assert.deepEqual(h.calls.kill, []);
  assert.deepEqual(h.calls.submits, [], 'the original order must not spend done');
  h.doneAt(id, h.now());
  h.advance(h.GRACE);
  await h.tick();
  assert.deepEqual(h.calls.kill, [id]);
});

test('a done still waiting in the outbox cannot release a restored worker', async t => {
  const h = harness(t);
  const id = h.hire('pending');
  h.ptys.push(id);
  const draft = path.join(h.root, 'agents', id, 'outbox', 'pending.json');
  fs.writeFileSync(draft, JSON.stringify({act:'done',created_at:new Date(h.now()-h.GRACE-1000).toISOString()}));
  await h.tick();
  assert(h.liveWorkers.has(id));
  fs.renameSync(draft, path.join(path.dirname(draft), '.sent', 'pending.json'));
  await h.tick();
  assert.deepEqual(h.calls.kill,[id]);
});

for (const standing of [false, true]) test('agent hire restores its watcher and asker, standing=' + standing, async t => {
  const registry = { pam: { id:'pam' }, 'worker-owned': { id:'worker-owned', standing } };
  const h = harness(t, { registry });
  const id = h.hire('owned');
  const dir = path.join(h.root,'agents','pam','spawn-requests','.done');
  fs.mkdirSync(dir,{recursive:true});
  fs.renameSync(path.join(h.root,'spawn-requests','.done','owned.json'),path.join(dir,'owned.json'));
  h.ptys.push(id);
  await h.tick();
  assert.equal(h.liveWorkers.get(id)?.from,'pam');
  if (!standing) {
    h.context.hive.settleInbox = () => ({moved:1,kept:0,unanswered:[
      {id:'other',act:'query',from:'jim',subject:'open question'}
    ]});
    h.doneAt(id,h.now()-h.GRACE-1000);
    await h.tick();
    assert.deepEqual(h.calls.kill,[id]);
    assert.deepEqual(Object.values(h.calls.askers),['pam']);
  }
});
