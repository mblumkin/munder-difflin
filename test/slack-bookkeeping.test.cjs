const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const ts = require('typescript');
const load = require('./load-ts.cjs');
const scratch = () => require('./temp-dir.cjs')(path.join(os.tmpdir(), 'slack-books-'));

test('replay repairs a missing card without publishing a second spawn or forwarding to the worker', async () => {
  const { handleInboundSlack } = load('src/main/slackInbound.ts');
  const dir = scratch();
  const msg = {channel:'C', ts:'123.45',thread_ts:'123.45',text:'look into this'};
  let owner, busy = true, forwards = 0;
  const cards = [], notices = [];
  const deps = {spawnRequestsDir:()=>dir,tempCwd:()=>dir,liveThreadOwner:()=>owner,replyCommand:()=>'',
    hive:{tasks:()=>({tasks:cards}), addTask(card){if(busy) throw Error('ledger busy'); cards.push(card); return true;},send(){forwards++;}},
    informGod:(_,body)=>notices.push(body)};
  const first = await handleInboundSlack(msg,deps);
  assert.doesNotMatch(notices[0], /card .* tracks it/);
  const archived = path.join(dir,'.done',first.requestId+'.json');
  fs.mkdirSync(path.dirname(archived));
  fs.renameSync(path.join(dir,first.requestId+'.json'),archived);
  owner = first.workerId; busy = false;
  await handleInboundSlack(msg,deps);
  await handleInboundSlack(msg,deps);
  assert.equal(cards.length,1);
  assert.equal(cards[0].id,first.taskId);
  const filedCard = cards.pop();
  deps.hive.tasksArchive = () => ({tasks: [filedCard]});
  await handleInboundSlack(msg,deps);
  assert.equal(cards.length,0,'a replay leaves a filed card in the archive');
  assert.equal(forwards,0);
  assert.deepEqual(fs.readdirSync(dir),['.done']);
});

test('close and assignee changes survive a busy ledger until the next retry', () => {
  const { onTempFinished, patchTempCard, retryTempCards, slackWorkerId, slackRequestId } = load('src/main/slackInbound.ts');
  const patches = [];
  let busy = true;
  const hive = {patchTask(id,patch){if(busy) throw Error('busy'); patches.push([id,patch]); return true;}};
  onTempFinished(slackWorkerId(slackRequestId('1.2')), {ok:true,body:'finished'}, {hive});
  patchTempCard(hive,'webhook',{assignee:undefined});
  busy = false;
  retryTempCards(hive);
  retryTempCards(hive);
  assert.equal(patches.length,2);
  assert.equal(patches[0][1].result,'finished');
  assert.deepEqual(patches[1],['webhook',{assignee:undefined}]);
});

test('terminal summary failure survives restart and posts once after repair', async () => {
  const src = fs.readFileSync(path.join(__dirname,'../src/main/index.ts'),'utf8');
  const ast = ts.createSourceFile('index.ts',src,ts.ScriptTarget.Latest,true);
  const poll = ast.statements.find(n => n.name?.text === 'pollSlackDoneTasks').getText(ast);
  const dir = scratch();
  const ledger = path.join(dir,'failed.json');
  const { SlackSummaryFailures } = load('src/main/slackSummaryFailures.ts');
  let failures = new SlackSummaryFailures(ledger);
  const task = {id:'TASK-1',status:'doing',slack:{channel:'C',thread_ts:'1.0'},result:'complete'};
  let attempts = 0, credential = 'old';
  const ctx = { slackDonePolling:false,slackDoneBaseline:null,slackDoneNotified:new Set(),
    readConfig:()=>({slackBotToken:credential}),hive:{tasks:()=>({tasks:[task]})},
    slackFailures:()=>failures, directlyRepliedThreads:new Set(), slackDoneSummary:()=>task.result,
    TERMINAL_SLACK_ERRORS:new Set(['missing_scope']),persistSlackDoneNotified:()=>{},
    postSlackReply:async()=>{attempts++; return credential==='old'? {ok:false,error:'missing_scope'} : {ok:true}},
    console:{error(){}}, createHash:require('node:crypto').createHash };
  const run = vm.runInNewContext(ts.transpile(poll,{target:ts.ScriptTarget.ES2022})+'\npollSlackDoneTasks',ctx);
  await run();
  task.status='done'; await run(); await run();
  assert.equal(attempts,1);
  assert.equal(ctx.slackDoneNotified.size,0);
  failures = new SlackSummaryFailures(ledger); ctx.slackDoneBaseline=null;
  await run(); await run();
  assert.equal(attempts,1);
  credential='repaired'; await run(); await run();
  assert.equal(attempts,2);
  assert(ctx.slackDoneNotified.has(task.id));
});
