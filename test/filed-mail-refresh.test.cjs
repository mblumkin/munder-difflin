'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = require('./temp-dir.cjs');
const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');

test('a repeat voice refresh avoids filed history and sees additions, removals and live edits', t => {
  const home = tmp(path.join(os.tmpdir(),'filed-mail-'));
  const inbox = path.join(home,'hive','agents','seat','inbox');
  const archive = path.join(inbox,'.done');
  fs.mkdirSync(archive,{recursive:true});
  const write = (dir,id,subject) => fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({
    id, subject, body:'', from:'god', to:'seat', created_at:'2026-01-01T00:00:00Z'
  }));
  for(let i=0;i<500;i++) write(archive,'a'+i,'filed');
  write(inbox,'live','original');
  const hive = new HiveManager(()=>home);
  const opts={agentId:'seat',id:'live'};
  assert.equal(hive.voiceMessages(opts)[0].subject,'original');
  const stat=fs.statSync;
  let fileStats=0;
  t.mock.method(fs,'statSync',(p,...args)=>{
    if(String(p).startsWith(archive+path.sep)) fileStats++;
    return stat(p,...args);
  });
  hive.voiceMessages(opts);
  assert.ok(fileStats<4,'filed message stats on warm refresh: '+fileStats);
  write(inbox,'live','edited in place');
  assert.equal(hive.voiceMessages(opts)[0].subject,'edited in place');
  const added={agentId:'seat',id:'later'};
  assert.deepEqual(hive.voiceMessages(added),[]);
  write(archive,'later','filed later');
  assert.equal(hive.voiceMessages(added)[0].subject,'filed later');
  fs.unlinkSync(path.join(archive,'later.json'));
  assert.deepEqual(hive.voiceMessages(added),[]);
});

test('worker handoff refresh reads filed mail once, then sees archive removal', t => {
  const { sentHandoffInform } = require('./load-ts.cjs')('src/main/workerWrap.ts');
  const root = tmp(path.join(os.tmpdir(), 'filed-worker-'));
  const sent = path.join(root, 'agents', 'worker-a', 'outbox', '.sent');
  fs.mkdirSync(sent, { recursive: true });
  for (let i = 0; i < 100; i++) {
    fs.writeFileSync(path.join(sent, i + '.json'), JSON.stringify({ act: 'inform', subject: 'progress' }));
  }
  const query = () => sentHandoffInform(root, 'worker-a', 1000);
  assert.equal(query(), false);
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).startsWith(sent + path.sep)) reads++;
    return read(file, ...args);
  });
  assert.equal(query(), false);
  assert.equal(reads, 0);
  const handoff = path.join(sent, 'final.json');
  fs.writeFileSync(handoff, JSON.stringify({ act: 'inform', subject: 'HANDOFF.md' }));
  assert.equal(query(), true);
  fs.unlinkSync(handoff);
  assert.equal(query(), false);
});
