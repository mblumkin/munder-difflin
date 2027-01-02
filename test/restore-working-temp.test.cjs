const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const load = require('./load-ts.cjs');

test('automatic team restore respawns a working temp, leaves held temps alone and sleeps lasting seats', async () => {
  const spawned = [], added = [];
  const state = {
    restorableAgents: ['worker-live', 'worker-held', 'agent-worker-bee'].map(id =>
      ({ id, name: id, cwd: '/fixture', command: 'claude', sleeping: true })),
    addAgent: agent => added.push(agent)
  };
  const deps = {
    react: { useEffect: fn => fn(), useSyncExternalStore: (_, get) => get() },
    '@/store/store': { useStore: { getState: () => state, subscribe: () => () => {} } },
    '@/store/config': { inferAgentProvider: () => 'claude', tokenizeCommand: cmd => [cmd] },
    '@/hooks/restoreGate': {},
    '@shared/liveModel': { commandWithModel: cmd => cmd },
    '@shared/tempAgent': load('src/shared/tempAgent.ts'),
    './respawnAgent': { respawnAgent: async a => {
      spawned.push(a.id);
      return { outcome: 'respawned', ptyId: 'new-terminal' };
    } }
  };
  const file = path.join(__dirname, '../src/renderer/src/hooks/useRestoreTeam.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const hook = {};
  const cth = { hiveHeldAtBoot: () => [{ id: 'worker-held', why: 'guardrail' }] };
  new Function('exports', 'require', 'window', 'setTimeout', js)(hook, key => deps[key], { cth }, queueMicrotask);
  hook.useRestoreTeam({ onboardingComplete: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spawned, ['worker-live']);
  assert.deepEqual(added.map(a => a.id), ['worker-live', 'agent-worker-bee']);
  assert.equal(added[0].ptyId, 'new-terminal');
  assert.ok(!added[0].sleeping);
  assert.equal(added[1].sleeping, true);
});

test('two ticks supervise ordinary and standing owner hires and central hires', async t => {
 const src=fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8'), part=src.slice(src.indexOf('async function adoptRestoredWorkers()'),src.indexOf('async function ephemeralWorkerTick()'));
 const js=ts.transpileModule(part,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const root=require('./temp-dir.cjs')(path.join(require('node:os').tmpdir(),'restore-adopt-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const agents={owner:{}}, liveWorkers=new Map(),adoptChecked=new Set();
 const all=['worker-personal','worker-standing','worker-central'];
 const {findWorkerHiring}=load('src/main/workerRehydrate.ts');
 for(const id of all){
   const dir=path.join(root,id==='worker-central'?'':'agents/owner','spawn-requests/.done');
   fs.mkdirSync(dir,{recursive:true});
   agents[id]={role:'temp',standing:id==='worker-standing'};
   fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({id:id.slice(7),cwd:root,standing:agents[id].standing}));
   assert.ok(findWorkerHiring(dir,id));
 }
 const ctx={spawnRequestsDir:()=>path.join(root,'spawn-requests'),hive:{registry:()=>({agents}),root:()=>root},ptyManager:{list:()=>all.map(id=>({id}))},liveWorkers,adoptChecked,findWorkerHiring,join:path.join,getBranch:async()=>({current:'main'}),ORCHESTRATOR_ASKER:'god',console:{log(){}}};
 const adopt=new Function('ctx','with(ctx){'+js+';return adoptRestoredWorkers}') (ctx);
 await adopt();await adopt();
 assert.deepEqual([...liveWorkers].map(([id, r]) => [id, r.from]), [
   ['worker-personal', 'owner'], ['worker-standing', 'owner'], ['worker-central', 'god']
 ]);
 assert.equal(adoptChecked.size, 0);
});
