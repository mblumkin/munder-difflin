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

function spillFixture(t) {
  const root = floor(t).root();
  const hot = path.join(root, 'tasks-archive.json');
  const cold = path.join(root, 'tasks-archive-cold.json');
  const cards = ['A', 'B', 'C', 'D'].map(id => ({ id, notes: [id] }));
  const write = (file, tasks) => fs.writeFileSync(file, JSON.stringify({ tasks }));
  const read = file => JSON.parse(fs.readFileSync(file)).tasks;
  write(hot, cards.slice(1));
  return { hot, cold, cards, read, write, trim: () => capTasksArchive(root, hot, { max: 1 }) };
}

test('archive cap moves only the cut cards, extending cold storage newest first', t => {
  const { hot, cold, cards, read, write, trim } = spillFixture(t);
  assert.equal(trim().removed, 2);
  assert.deepEqual(read(hot), [cards[1]]);
  assert.deepEqual(read(cold), cards.slice(2));
  write(hot, cards.slice(0, 2));
  assert.equal(trim().removed, 1);
  assert.deepEqual(read(hot), [cards[0]]);
  assert.deepEqual(read(cold), cards.slice(1));
});

test('a failed cold rename leaves both archives byte-for-byte intact', t => {
  const { hot, cold, cards, write, trim } = spillFixture(t);
  write(cold, [cards[0]]);
  const before = [hot, cold].map(file => fs.readFileSync(file));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === cold) throw new Error('cold rename failed');
    return rename(from, to);
  });
  assert.match(trim().refused || '', /cold rename failed/);
  assert.deepEqual([hot, cold].map(file => fs.readFileSync(file)), before);
});

test('retry after a failed hot rename preserves each cold card exactly once', t => {
  const { hot, cold, cards, read, trim } = spillFixture(t);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === hot) throw new Error('hot rename failed');
    return rename(from, to);
  });
  assert.match(trim().refused || '', /hot rename failed/);
  assert.deepEqual(read(hot), cards.slice(1));
  assert.deepEqual(read(cold), cards.slice(2));
  mock.mock.restore();
  assert.equal(trim().removed, 2);
  assert.deepEqual(read(hot), [cards[1]]);
  assert.deepEqual(read(cold), cards.slice(2));
});

test('damaged cold data or conflicting copies refuse the trim without replacing either file', t => {
  const { hot, cold, cards, trim } = spillFixture(t);
  const original = fs.readFileSync(hot);
  for (const bytes of ['{', '{"tasks":{}}', JSON.stringify({ tasks: [{ ...cards[2], notes: ['different'] }] })]) {
    fs.writeFileSync(cold, bytes);
    assert.ok(trim().refused);
    assert.deepEqual(fs.readFileSync(hot), original);
    assert.equal(fs.readFileSync(cold, 'utf8'), bytes);
  }
});
