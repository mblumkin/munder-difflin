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

test('damaged cold data refuses the trim without replacing either file', t => {
  const { hot, cold, trim } = spillFixture(t);
  const original = fs.readFileSync(hot);
  for (const bytes of ['{', '{"tasks":{}}']) {
    fs.writeFileSync(cold, bytes);
    assert.ok(trim().refused);
    assert.deepEqual(fs.readFileSync(hot), original);
    assert.equal(fs.readFileSync(cold, 'utf8'), bytes);
  }
});

test('retention keeps the newest numbered cards from an ascending legacy archive', t => {
  const { hot, cold, read, write, trim } = spillFixture(t);
  const rows = [9, 10, 100].map(n => ({ id: 'AEON-' + n }));
  write(hot, rows);
  assert.equal(trim().removed, 2);
  assert.deepEqual(read(hot), [rows[2]]);
  assert.deepEqual(read(cold), [rows[1], rows[0]]);
});

test('archive timestamps order dated cards and resolve a re-archived cold copy', t => {
  const { hot, cold, read, write, trim } = spillFixture(t);
  const older = { id: 'AEON-19', archivedAt: '2026-10-01T00:00:00Z', title: 'original' };
  const newer = { ...older, archivedAt: '2026-11-01T00:00:00Z', title: 'updated' };
  const newest = { id: 'AEON-5', archivedAt: '2026-12-01T00:00:00Z' };
  for (const [hotCopy, coldCopy] of [[newer, older], [older, newer]]) {
    write(hot, [hotCopy, newest]);
    write(cold, [coldCopy]);
    assert.equal(trim().removed, 1);
    assert.deepEqual(read(hot), [newest]);
    assert.deepEqual(read(cold), [newer]);
  }
});

test('a legacy hot copy supersedes a stale undated cold copy', t => {
  const { cold, cards, write, read, trim } = spillFixture(t);
  write(cold, [{ ...cards[2], notes: ['original'] }]);
  assert.equal(trim().removed, 2);
  assert.deepEqual(read(cold), cards.slice(2));
});

test('a scheduled retention refusal reaches the floor log', async t => {
  const { startRetention, stopRetention } = load('src/main/retention.ts');
  const hive = floor(t);
  delete hive.appendLog; // Use the floor’s real log writer.
  const hiveRoot = hive.root();
  fs.writeFileSync(path.join(hiveRoot, 'tasks-archive.json'), '{');
  let received;
  const logged = new Promise(resolve => { received = resolve; });
  t.after(stopRetention);
  startRetention(() => ({ hiveRoot, harnessHome: path.dirname(hiveRoot) }), 60000, 0, event => {
    hive.appendLog(event);
    received();
  });
  const timeout = setTimeout(received, 1000);
  try { await logged; } finally { clearTimeout(timeout); }
  const entries = fs.readFileSync(path.join(hiveRoot, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(entries.some(e => e.kind === 'retention-refused' && e.store === 'tasksArchive' && /parsed/.test(e.reason)));
});

test('AEON-4892: a card keeps its verdicts through a partial write, the archive sweep and the cold archive', t => {
  const h = floor(t);
  const { applySweepPlan } = load('src/shared/taskHygiene.ts');
  const file = name => path.join(h.root(), name);
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8')).tasks;
  const verdicts = [{ kind: 'live', result: 'PASS', sha256: 'a'.repeat(64), base: 'b'.repeat(40),
    by: 'seat-1', at: '2026-01-01T00:00:00Z', evidence: 'agents/seat-1/wip/run.log' }];
  fs.writeFileSync(file('tasks.json'), JSON.stringify({ tasks: [{ id: 'AEON-9001', title: 'a card', status: 'doing', verdicts }] }));

  // The kanban writes only the fields it knows.
  h.writeTasks([{ id: 'AEON-9001', title: 'a card', status: 'done' }]);
  assert.equal(read('tasks.json')[0].status, 'done');
  assert.deepEqual(read('tasks.json')[0].verdicts, verdicts);

  const live = read('tasks.json');
  const plan = { archive: [{ id: 'AEON-9001', reason: 'done', note: 'done' }], stampDone: [] };
  assert.equal(h.applyTaskHygiene(live, archive => applySweepPlan(live, archive, plan, '2026-01-02T00:00:00Z')).archived, 1);
  assert.deepEqual(read('tasks.json'), []);
  assert.deepEqual(read('tasks-archive.json')[0].verdicts, verdicts);

  assert.ok(!capTasksArchive(h.root(), file('tasks-archive.json'), { max: 0 }).refused);
  assert.deepEqual(read('tasks-archive.json'), []);
  assert.deepEqual(read('tasks-archive-cold.json')[0].verdicts, verdicts);
});
