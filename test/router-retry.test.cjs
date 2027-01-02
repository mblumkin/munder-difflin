const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const load = require('./load-ts.cjs');
const { HiveManager } = load('src/main/hive.ts');
const { workerMailSummary } = load('src/main/workerMailSummary.ts');
const { withTaskLock } = load('src/main/taskLock.ts');
function fixture(t) {
  const home = require('./temp-dir.cjs')(join(require('node:os').tmpdir(), 'router-retry-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const hive = new HiveManager(() => home);
  hive.commit = hive.keyAgentTasks = () => {};
  const root = hive.root();
  const out = join(root,'agents','a','outbox');
  const file = join(out,'draft.json');
  const sent = join(out,'.sent');
  const inbox = id => join(root,'agents',id,'inbox');
  const agents = {};
  for (const id of ['god','a','b']) {
    agents[id] = {id,provider:'claude'};
    fs.mkdirSync(join(inbox(id),'.done'),{recursive:true});
  }
  hive.registry = () => ({agents,godId:'god'});
  fs.mkdirSync(out);
  fs.writeFileSync(file,JSON.stringify({act:'done',to:'god',body:'hello'}));
  return {root,hive,out,file,sent,inbox};
}
test('missing archive is created before delivery, with one receipt',t=>{
  const {hive,file,sent}=fixture(t);
  assert.equal(hive.routeOnce(),1); assert.equal(hive.routeOnce(),0);
  assert.equal(hive.inbox('god').length,1); assert(!fs.existsSync(file));
  assert.equal(workerMailSummary(sent).done.body,'hello');
});
for (const code of ['ENOSPC','EMFILE','EBUSY','EIO']) test(code+' leaves draft retryable across ticks',t=>{
  const {hive,file,sent}=fixture(t);
  fs.mkdirSync(sent);
  const write=hive.atomicWriteJson.bind(hive);
  hive.atomicWriteJson=(p,m)=>{if(p.includes('/inbox/'))throw Object.assign(Error(code),{code});write(p,m)};
  assert.equal(hive.routeOnce(),0);assert(fs.existsSync(file));assert.equal(workerMailSummary(sent).done,null);
  hive.atomicWriteJson=write;
  assert.equal(hive.routeOnce(),1);assert.equal(hive.inbox('god').length,1);
});
test('fresh half-written JSON gets another turn, old poison tells owner',t=>{
  const {hive,file,sent}=fixture(t);fs.mkdirSync(sent);
  fs.writeFileSync(file,'{"act":');hive.routeOnce();assert(fs.existsSync(file));
  fs.writeFileSync(file,'{"act":"inform"}');assert.equal(hive.routeOnce(),1);
  fs.writeFileSync(file,'{');fs.utimesSync(file,1,1);hive.routeOnce();
  assert(!fs.existsSync(file));assert.match(hive.inbox('a')[0].body,/draft.json/);
});
test('a quarantined done never releases a worker',t=>{
  const {file,sent}=fixture(t);fs.mkdirSync(sent);
  fs.renameSync(file,join(sent,'bad-draft.json'));assert.equal(workerMailSummary(sent).done,null);
});
test('a failed second recipient does not repeat a filed first delivery',t=>{
  const {hive,file,inbox,sent}=fixture(t);fs.mkdirSync(sent);
  fs.writeFileSync(file,'{"to":"broadcast"}');
  const deliver=hive.deliver.bind(hive);let first;
  hive.deliver=(msg,id)=>{if(first)throw Object.assign(Error('disk'),{code:'EIO'});first=id;return deliver(msg,id)};
  hive.routeOnce();assert(first);
  const name=fs.readdirSync(inbox(first)).find(f=>f.endsWith('.json'));
  fs.renameSync(join(inbox(first),name),join(inbox(first),'.done',name));
  hive.deliver=deliver;assert.equal(hive.routeOnce(),1);
  assert.equal(hive.inbox(first).length,0);assert.equal(hive.inbox(first==='god'?'b':'god').length,1);
});
test('recovery mark blocks fresh and dead-owner acquisition',t=>{
  const {root}=fixture(t);fs.writeFileSync(join(root,'tasks.json.recovery'),'pending');
  const lock=join(root,'tasks.json.lock');
  assert.throws(()=>withTaskLock(root,()=>{}),/busy/);
  fs.mkdirSync(lock);fs.writeFileSync(join(lock,'holder'),'owner=2147483647');
  assert.throws(()=>withTaskLock(root,()=>{}),/busy/);assert(fs.existsSync(lock));
});
test('a claim stranded during rollback is recovered on restart',t=>{
  const {hive,out,file,sent}=fixture(t);
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(String(from).includes('/.routing/')) throw Object.assign(Error('busy'),{code:'EBUSY'});
    return rename(from,to);
  });
  assert.equal(hive.routeOnce(),0);
  assert.equal(hive.inbox('god').length,1);
  assert.equal(workerMailSummary(sent).done,null);
  t.mock.restoreAll();
  const next=new HiveManager(()=>join(out,'../../../..'));
  next.commit=next.keyAgentTasks=()=>{};next.registry=hive.registry;
  assert.equal(next.routeOnce(),1);
  assert.equal(next.inbox('god').length,1);assert.equal(workerMailSummary(sent).done.body,'hello');
});
test('persistent refusal logs once per error and tells the sender once after five minutes',t=>{
  const {hive,file}=fixture(t);
  let now=Date.now(), failure='EACCES';
  t.mock.method(Date,'now',()=>now);
  const events=[];
  hive.appendLog=e=>events.push(e);
  const write=hive.atomicWriteJson.bind(hive);
  hive.atomicWriteJson=(p,m)=>{
    if(failure && p.includes('/god/inbox/')) throw Object.assign(Error(failure),{code:failure});
    write(p,m);
  };
  for(let i=0;i<40;i++) hive.routeOnce();
  const retries=()=>events.filter(e=>e.kind==='outbox-retry').map(e=>e.code);
  assert.deepEqual(retries(),['EACCES']);
  now+=299999;hive.routeOnce();assert.equal(hive.inbox('a').length,0);
  now++;hive.routeOnce();hive.routeOnce();
  failure='EIO';hive.routeOnce();failure='EACCES';hive.routeOnce();
  assert.deepEqual(retries(),['EACCES','EIO']);
  assert.equal(hive.inbox('a').length,1);
  assert.match(hive.inbox('a')[0].body,/draft.json/);
  assert(fs.existsSync(file));
  failure=null;assert.equal(hive.routeOnce(),1);assert.equal(hive.inbox('god').length,1);
});
test('failed inbox lookup must not release author', t=>{
 const {hive,file,sent,inbox}=fixture(t);
 fs.renameSync(inbox('god'),inbox('god')+'.offline');
 const count=hive.routeOnce();
 assert.equal(count,0);assert.ok(fs.existsSync(file));assert.ok(!workerMailSummary(sent).done);
 fs.renameSync(inbox('god')+'.offline',inbox('god'));
 hive.routeOnce();assert.equal(hive.inbox('god').length,1);
});
test('failed sender notice must not silently quarantine', t=>{
 const {hive,file,sent,inbox}=fixture(t);
 fs.writeFileSync(file,'{');fs.utimesSync(file,1,1);
 fs.renameSync(inbox('a'),inbox('a')+'.offline');
 hive.routeOnce();fs.renameSync(inbox('a')+'.offline',inbox('a'));hive.routeOnce();
 assert.ok(fs.existsSync(join(sent,'bad-draft.json')));
 assert.equal(hive.inbox('a').length,1);
});
test('an unknown destination still bounces once', t=>{
  const {hive,file}=fixture(t);
  fs.writeFileSync(file,JSON.stringify({act:'inform',to:'unknown',body:'test'}));
  assert.equal(hive.routeOnce(),1);
  assert.equal(hive.routeOnce(),0);
  assert.equal(hive.inbox('god').length,1);
});
