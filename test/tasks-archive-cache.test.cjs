'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tempDir = require('./temp-dir.cjs');
const load = require('./load-ts.cjs');
const { capTasksArchive } = load('src/main/retention.ts');
const { HiveManager } = load('src/main/hive.ts');

test('retention and hive share unchanged archive bytes; replacement is read once', t => {
  const home = tempDir(path.join(os.tmpdir(),'archive-cache-'));
  const root = path.join(home,'hive');
  fs.mkdirSync(root);
  const p = path.join(root,'tasks-archive.json');
  const write = id => fs.writeFileSync(p,JSON.stringify({tasks:[{id}]}));
  write('A');
  const manager = new HiveManager(() => home);
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs,'readFileSync',(f,...args) => {
    if (f === p) reads++;
    return read(f,...args);
  });
  const check = () => capTasksArchive(root,p,{max:10}).removed;
  assert.equal(check(),0);
  assert.equal(check(),0);
  const view = manager.tasksArchive();
  assert.equal(view.tasks[0].id,'A');
  view.tasks[0].id = 'edited';
  assert.equal(manager.tasksArchive().tasks[0].id,'A');
  assert.equal(reads,1);
  write('replacement');
  assert.equal(manager.tasksArchive().tasks[0].id,'replacement');
  assert.equal(check(),0);
  assert.equal(reads,2);
});
