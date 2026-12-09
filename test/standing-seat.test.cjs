'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const load = require('./load-ts.cjs');

const { HiveManager } = load('src/main/hive.ts');
const source = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8');
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
const functions = ['processSpawnRequest', 'spawnRequestId'];
const code = ts.transpileModule(ast.statements.filter(n => ts.isFunctionDeclaration(n) && functions.includes(n.name?.text))
  .map(n => n.getText(ast)).join('\n') + '\nprocessSpawnRequest', {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;

async function floor(t, maySpawn = true) {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'standing-seat-'));
  t.mock.method(os, 'homedir', () => home);
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, {recursive: true, force: true}); });
  const liveWorkers = new Map(), cards = [], messages = [], archived = [];
  const dispatch = vm.runInNewContext(code, {
    ...path, ...fs, ...load('src/main/workerLaunch.ts'), console, Date, ORCHESTRATOR_ASKER: 'god', TEMP_ID_PREFIX: 'worker-',
    launchEnvReady: async () => {}, tempIdFiled: () => false, cloneSourceOf: () => null,
    expandTilde: p => p, inHiveProjects: () => false, readConfig: () => ({defaultCommand: 'codex', orchestratorMaySpawn: maySpawn}),
    isSafeCommandName: () => true, ptyManager: {isCommandAvailable: () => true}, getBranch: async () => ({current: 'main'}),
    hive, liveWorkers, spawnedCard: load('src/shared/spawnedCard.ts').spawnedCard,
    spawnAgentCore: async opts => { await hive.ensureAgent(opts.hive); return {ok: true}; },
    liveWebContents: () => ({send: (_event, card) => cards.push(card)}),
    informTempAsker() {}, sendInboundFallback: () => false, hasInboundFallback: () => false, onTempFinished() {},
    archiveRequest: (_file, result) => archived.push(result), inboundTemps: new Set(), modelFromArgs: () => undefined, effortFromArgs: () => undefined,
    writeMemoryIndex: () => '', memoryContextBlock: () => '', knowledge: {active: () => false},
    memory: {active: () => false}
  });
  hive.send = message => messages.push(message);
  async function request(from, extra = {}) {
    const dir = from === 'god' ? path.join(hive.root(), 'spawn-requests') : path.join(hive.root(), 'agents', from, 'spawn-requests');
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'build.json');
    fs.writeFileSync(file, JSON.stringify({name: 'Build', objective: 'Handle builds', provider: 'codex', cwd: home, standing: true, ...extra}));
    await dispatch(file, from);
  }
  return {hive, cards, messages, archived, liveWorkers, request};
}

test('a standing Codex request creates a lasting identity, floor card and ordinary assignment', async t => {
  const f = await floor(t);
  await f.request('god');
  const [card] = f.cards;
  const identity = fs.readFileSync(path.join(f.hive.root(), 'agents', card.id, 'identity.md'), 'utf8');
  assert.match(identity, /Role: lasting agent/);
  assert.equal(card.provider, 'codex');
  assert.equal(f.hive.registry().agents[card.id].role, 'lasting agent');
  assert.equal(f.liveWorkers.size, 0);
  assert.doesNotMatch(card.id, /^worker-/);
  assert.equal(f.messages[0].body, 'Handle builds');
  assert.deepEqual(f.archived, ['.done']);
  await f.request('god');
  assert.equal(f.cards.length, 1);
  assert.equal(f.archived.at(-1), '.failed');
});

test('an agent queue or an inbound request cannot create a standing seat', async t => {
  const f = await floor(t);
  await f.request('other');
  await f.request('god', {origin: 'inbound'});
  assert.equal(f.cards.length, 0);
  assert.deepEqual(f.archived, ['.failed', '.failed']);
});

test('the spawn switch defers an orchestrator standing request', async t => {
  const f = await floor(t, false);
  await f.request('god');
  assert.equal(f.cards.length, 0);
  assert.deepEqual(f.archived, []);
});

test('a standing request archive cannot rehydrate a temp of the same name', t => {
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'standing-archive-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'build.json'), JSON.stringify({standing: true}));
  const {findWorkerHiring} = load('src/main/workerRehydrate.ts');
  assert.equal(findWorkerHiring(dir, 'worker-build'), null);
});
