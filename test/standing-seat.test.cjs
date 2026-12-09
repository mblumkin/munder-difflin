'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
function submit(body, env) {
  const result = spawnSync(process.execPath, [require.resolve('../resources/md-hire-standing.cjs')], {
    input: JSON.stringify(body), encoding: 'utf8', env
  });
  if (result.status !== 0) throw new Error(result.stderr || 'Submission failed.');
}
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
  const {env: godEnv} = await hive.ensureAgent({id: 'chief', name: 'Chief', isGod: true, cwd: home});
  const {env: agentEnv} = await hive.ensureAgent({id: 'other', name: 'Other', cwd: home});
  const liveWorkers = new Map(), cards = [], messages = [], archived = [];
  const dispatch = vm.runInNewContext(code, {
    randomUUID, ...path, ...fs, ...load('src/main/workerLaunch.ts'), console, Date, ORCHESTRATOR_ASKER: 'god', TEMP_ID_PREFIX: 'worker-',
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
  async function request(from, extra = {}, signed = true, transform) {
    const dir = from === 'god' ? path.join(hive.root(), 'spawn-requests') : path.join(hive.root(), 'agents', from, 'spawn-requests');
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'build.json');
    const body = {id: 'build', name: 'Build', objective: 'Handle builds', provider: 'codex', cwd: home, standing: true, ...extra};
    if (signed) {
      submit(body, godEnv);
      const submitted = path.join(hive.root(), 'spawn-requests', 'build.json');
      if (file !== submitted) fs.renameSync(submitted, file);
    } else {
      fs.writeFileSync(file, JSON.stringify(body));
    }
    if (transform) fs.writeFileSync(file, JSON.stringify(transform(JSON.parse(fs.readFileSync(file)))));
    try { await dispatch(file, from); }
    finally { fs.rmSync(file, {force: true}); }
  }
  return {hive, cards, messages, archived, liveWorkers, request, agentEnv};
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

test('a writer to the shared root queue cannot hire by claiming god as origin', async t => {
  const f = await floor(t);
  await f.request('god', {origin: 'god'}, false);
  assert.equal(f.cards.length, 0);
  assert.equal(f.liveWorkers.size, 0);
});

test('ordinary launch credentials cannot sign a hire and changes invalidate a signed hire', async t => {
  const f = await floor(t);
  assert.throws(() => submit({id: 'build'}, f.agentEnv), /orchestrator/);
  await f.request('god', {}, true, raw => ({...raw, objective: 'A changed assignment'}));
  await f.request('god', {}, true, raw => ({...raw, id: 'different-seat'}));
  assert.deepEqual(f.archived, ['.failed', '.failed']);
  assert.equal(f.cards.length, 0);
});
