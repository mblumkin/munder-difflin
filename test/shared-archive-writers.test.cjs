const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const load = require('./load-ts.cjs');
const { trimLedger, trimBoardArchive, capTasksArchive } = load('src/main/retention.ts');
const { HiveManager } = load('src/main/hive.ts');
function floor(t) {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'shared-archive-'));
  t.after(() => fs.rmSync(home, { recursive:true, force:true }));
  const hive = new HiveManager(() => home);
  hive.ensureHive = hive.commit = hive.appendLog = () => {};
  fs.mkdirSync(hive.root());
  return hive;
}
for (const [name,trim,line] of [['log.jsonl',trimLedger,'{"n":1}\n'],['board-archive.md',trimBoardArchive,'## Archived day\nhello\n']]) {
  test(name + ' preserves every line on either side of rotation', async t => {
    const root = floor(t).root();
    const p = path.join(root,name);
    const text = line.repeat(200);
    fs.writeFileSync(p,text);
    const rename = fs.renameSync;
    t.mock.method(fs,'renameSync',(a,b) => {
      fs.appendFileSync(p,'late\n');
      return rename(a,b);
    });
    const result = await trim(root,p,{max:250});
    assert.ok(!result.refused);
    fs.appendFileSync(p,'next\n');
    const parts = fs.readdirSync(root).filter(n => n !== name);
    assert.equal(parts.length,1);
    assert.equal(fs.readFileSync(path.join(root,parts[0]),'utf8') + fs.readFileSync(p,'utf8'),text + 'late\nnext\n');
  });
}
test('archive capping honors the task lock', t => {
  const root = floor(t).root(), p = path.join(root,'tasks-archive.json');
  fs.writeFileSync(p,'{"tasks":[1,2,3]}');
  fs.mkdirSync(path.join(root,'tasks.json.lock'));
  assert.match(capTasksArchive(root,p,{max:1}).refused || '', /busy/);
  assert.deepEqual(JSON.parse(fs.readFileSync(p)).tasks,[1,2,3]);
});
test('hygiene rejects a superseded plan and an unreadable or wrong-shaped archive', t => {
  const h = floor(t);
  const p = path.join(h.root(),'tasks.json'), a = path.join(h.root(),'tasks-archive.json');
  const live = [{id:'A'}];
  const apply = () => ({live:[], archive:live, stamped:0, archived:1});
  fs.writeFileSync(p,JSON.stringify({tasks:[...live,{id:'B'}]}));
  assert.deepEqual(h.applyTaskHygiene(live,apply),{archived:0,stamped:0});
  assert.ok(!fs.existsSync(a));
  fs.writeFileSync(p,JSON.stringify({tasks:live}));
  for (const broken of ['{', '{"tasks":"bad"}']) {
    fs.writeFileSync(a,broken);
    assert.throws(() => h.applyTaskHygiene(live,apply));
    assert.equal(fs.readFileSync(a,'utf8'),broken);
    assert.deepEqual(JSON.parse(fs.readFileSync(p)).tasks,live);
  }
});
