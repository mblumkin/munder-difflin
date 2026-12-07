'use strict';
const makeTempDir = require('./temp-dir.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = require('./load-ts.cjs');

function home(t) {
  const dir = makeTempDir(path.join(os.tmpdir(), 'classic-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function floor(t) {
  const dir = makeTempDir(path.join(os.tmpdir(), 'classic-parity-'));
  const { HiveManager } = load('src/main/hive.ts');
  const hive = new HiveManager(() => dir);
  // Drain the hive git queue before removing the home: an in-flight commit makes rmdir throw ENOTEMPTY.
  t.after(async () => { await hive.flushGit(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const id of ['god', 'pam']) {
    await hive.ensureAgent({ id, name: id, isGod: id === 'god', provider: 'claude', cwd: dir });
  }
  return { dir, hive };
}

test('a weekly slot routes mail offline, wakes its recipient, and preserves reply identity', async t => {
  const { hive } = await floor(t);
  const { createMissionScheduler } = load('src/main/automationArming.ts');
  const { WorkerWakeWatchdog } = load('src/main/workerWake.ts');
  const due = Date.parse('2026-12-07T09:00:00Z');
  let now = due - 60000, timer;
  const mission = { id: 'weekly-review', enabled: true, weekly: { days: [1], minute: 540, zone: 'UTC' },
    target: 'pam', message: 'Which image?' };
  const scheduler = createMissionScheduler({ readMissions: () => [mission],
    clock: { now: () => now, setTimeout(fn, delay) { timer = { fn, delay }; return timer; }, clearTimeout() {} },
    fire: m => hive.send({ to: m.target, act: 'request', subject: 'Review', body: m.message }, 'god') });
  scheduler.sync();
  assert.equal(timer.delay, 60000);
  assert.equal(hive.inbox('pam').length, 0);
  now = due;
  timer.fn();
  assert.equal(timer.delay, 7 * 86400000, 'next weekly slot was rearmed');
  const [question] = hive.inbox('pam');
  const wake = new WorkerWakeWatchdog();
  wake.noteSpawn('pty-pam', due - 600000);
  assert.deepEqual(wake.decide([{ agentId: 'pam', ptyId: 'pty-pam', lastOutputAt: due - 300000,
    inboxIds: [question.id], paused: false, halted: false, autoDeliveryPaused: false }], due), ['pam']);
  hive.send({ to: 'god', act: 'inform', conversation: question.conversation,
    in_reply_to: question.id, body: 'See diagram.png and clip.mp4' }, 'pam');
  const [reply] = hive.inbox('god');
  assert.equal(reply.in_reply_to, question.id);
  assert.equal(reply.conversation, question.conversation);
  assert.equal(reply.body, 'See diagram.png and clip.mp4');
});

test('session updates persist only for registered agents', async t => {
  const { hive } = await floor(t);
  hive.recordSession('pam', 'session-one');
  hive.refuseSession('pam', 'session-old');
  hive.recordSession('absent-seat', 'session-two');
  hive.refuseSession('absent-seat', 'session-three');
  const { agents } = hive.registry();
  assert.equal(agents.pam.sessionId, 'session-one');
  assert.equal(agents.pam.refusedSessions[0], 'session-old');
  assert.equal(Object.hasOwn(agents, 'absent-seat'), false);
});

test('unknown session IDs are checked for membership before reading an agent entry', async t => {
  const { hive } = await floor(t);
  const registry = hive.registry();
  const unknownReads = [];
  const entries = new Proxy(registry.agents, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) unknownReads.push(key);
      return Reflect.get(target, key);
    }
  });
  hive.registry = () => ({ ...registry, agents: entries });
  hive.recordSession('unregistered-seat', 'session-one');
  hive.refuseSession('unregistered-seat', 'session-two');
  assert.deepEqual(unknownReads, []);
});

function recorder(dir, calls) {
  const { MemoryManager } = load('src/main/memory.ts');
  const manager = new MemoryManager(() => dir, () => ({ enabled: true, model: 'minilm' }));
  const cli = path.join(dir, 'mempalace-test.cjs');
  fs.writeFileSync(cli, `const fs = require('node:fs'), path = require('node:path');
    const [action, stage, , wing] = process.argv.slice(2);
    if (action !== 'mine') process.exit(1);
    fs.appendFileSync(path.join(__dirname, 'mines.jsonl'), JSON.stringify([wing,
      fs.readFileSync(path.join(stage, 'memory.md'), 'utf8')]) + '\\n');`);
  manager.bin = () => process.execPath;
  // Isolate the external CLI and machine-wide lock; the manager owns every mining decision.
  manager.gatedSpawn = (bin, args) => ({ command: bin, args: [cli, ...args], env: process.env });
  const mine = manager.mineNow.bind(manager);
  manager.mineNow = async () => {
    const log = path.join(dir, 'mines.jsonl');
    const offset = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0;
    await mine();
    if (fs.existsSync(log)) {
      const added = fs.readFileSync(log, 'utf8').slice(offset).trim();
      if (added) calls.push(...added.split('\n').map(line => JSON.parse(line)));
    }
  };
  return manager;
}

test('plain files remain readable without MemPalace; changed notes reach the mining boundary once', async t => {
  const { dir, hive } = await floor(t);
  const file = path.join(hive.root(), 'agents/pam/memory.md');
  fs.writeFileSync(file, 'first note');
  const calls = [];
  const manager = recorder(dir, calls);
  manager.bin = () => null;
  await manager.mineNow();
  assert.equal(hive.memory('pam'), 'first note');
  assert.deepEqual(calls, []);
  manager.bin = () => process.execPath;
  await manager.mineNow();
  await manager.mineNow();
  fs.writeFileSync(file, 'changed note, longer');
  await manager.mineNow();
  assert.deepEqual(calls.filter(([id]) => id === 'pam'), [['pam', 'first note'], ['pam', 'changed note, longer']]);
});

test('restart skips successful unchanged mines and picks up later edits', async t => {
  const { dir, hive } = await floor(t);
  const calls = [];
  await recorder(dir, calls).mineNow();
  assert.ok(calls.some(([id]) => id === 'pam'));
  calls.length = 0;
  const restarted = recorder(dir, calls);
  await restarted.mineNow();
  assert.deepEqual(calls.map(([id]) => id), []);
  fs.appendFileSync(path.join(hive.root(), 'agents/pam/memory.md'), '\nupdated');
  await restarted.mineNow();
  assert.deepEqual(calls.map(([id]) => id), ['pam']);
});

test('archived notes stay on disk and only live agents are mined', async t => {
  const { dir, hive } = await floor(t);
  hive.setArchived('pam', true);
  const calls = [];
  await recorder(dir, calls).mineNow();
  assert.ok(fs.existsSync(path.join(hive.root(), 'agents/pam/memory.md')));
  assert.deepEqual(calls.map(([id]) => id), ['god']);
});

test('the broker lists only granted, enabled integrations and revokes the old capability', () => {
  const { IntegrationBroker } = load('src/main/integrationBroker.ts');
  const broker = new IntegrationBroker({ getRecord: id => ({ id, enabled: id !== 'disabled' }) });
  const token = broker.grant('pam', ['calendar', 'disabled']);
  const jim = broker.grant('jim', ['chat']);
  function list(token, url = '/i') {
    // Exercise the actual HTTP handler without a listener or vendor service.
    let status, body;
    broker.handle({ method: 'GET', url, socket: { remoteAddress: '127.0.0.1' },
      headers: { authorization: 'Bearer ' + token } }, {
      writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); }
    });
    return [status, body];
  }
  assert.deepEqual(list(token), [200, { ids: ['calendar'] }]);
  assert.deepEqual(list(jim), [200, { ids: ['chat'] }]);
  assert.equal(list(token, '/i/chat')[0], 403);
  assert.equal(list(token, '/i/disabled')[0], 403);
  broker.retargetEach(id => id === 'pam' ? ['files'] : []);
  assert.deepEqual(list(token), [200, { ids: ['files'] }]);
  broker.revoke('pam');
  assert.equal(list(token)[0], 401);
  assert.deepEqual(list(jim), [200, { ids: [] }]);
});

test('repeated equal avatar settings do not invalidate the current portrait', () => {
  const { setCustomAvatars, avatarsVersion, subscribeAvatars } = load('src/renderer/src/scene/office/avatarRegistry.ts');
  setCustomAvatars([]);
  const version = avatarsVersion();
  let repaints = 0;
  const off = subscribeAvatars(() => repaints++);
  try {
    setCustomAvatars([]);
    assert.deepEqual([avatarsVersion(), repaints], [version, 0]);
  } finally { off(); }
});

test('a no-change settings save neither replaces the config file nor notifies windows', t => {
  const userData = home(t);
  const { setOfficePaths } = load('src/core/paths.ts');
  setOfficePaths({ userData: () => userData });
  t.after(() => setOfficePaths(null));
  const { writeConfig, readConfig, onConfigWritten } = load('src/main/config.ts');
  writeConfig({ orchestratorMaySpawn: true });
  readConfig();
  const file = path.join(userData, 'config.json');
  const before = fs.statSync(file, { bigint: true });
  let notices = 0;
  const off = onConfigWritten(() => notices++);
  try {
    writeConfig({ orchestratorMaySpawn: true });
    const after = fs.statSync(file, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs, notices], [before.ino, before.mtimeNs, 0]);
  } finally { off(); }
});

test('local semantic search passes query, limit and wing to the CLI and returns its result', async t => {
  const dir = home(t);
  const { MemoryManager } = load('src/main/memory.ts');
  const memory = new MemoryManager(() => dir, () => ({ enabled: true, model: 'minilm' }));
  const cli = path.join(dir, 'search.cjs');
  fs.writeFileSync(cli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  memory.bin = () => process.execPath;
  memory.gatedSpawn = (command, args) => ({ command, args: [cli, ...args], env: process.env });
  const result = await memory.search('release note', { results: 2, wing: 'pam' });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.output), ['search', 'release note', '--results', '2', '--wing', 'pam']);
});

test('the webhook history reopened from disk lists the latest delivery first', t => {
  const dir = home(t);
  const { setOfficePaths } = load('src/core/paths.ts');
  setOfficePaths({ userData: () => dir });
  t.after(() => setOfficePaths(null));
  const { appendTriggerHistory, listTriggerHistory } = load('src/main/triggerHistory.ts');
  for (const [id, at] of [['old', 10], ['new', 20]]) {
    appendTriggerHistory({ id, at, source: 'webhook', sourceId: 'hook', sourceName: 'hook',
      direction: 'inbound', peer: 'client', title: id, body: id, kind: 'communication', decision: 'auto' });
  }
  assert.deepEqual(listTriggerHistory().map(row => row.id), ['new', 'old']);
});
