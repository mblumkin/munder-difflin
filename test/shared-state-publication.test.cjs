const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = require('./load-ts.cjs');
const { HiveManager } = load('src/main/hive.ts');
const { MemoryReflector, planSummaryMove } = load('src/main/reflect.ts');
function floor(t) {
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(),'md-publication-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const h = new HiveManager(() => home);
  fs.mkdirSync(h.root());
  return {h,home};
}
test('a registry edit during staging survives a concurrent sleep update', t => {
  const {h} = floor(t), p = path.join(h.root(),'registry.json');
  const write = fs.writeFileSync;
  write(p,JSON.stringify({agents:{a:{sleeping:false}}}));
  let changed = false;
  t.mock.method(fs,'writeFileSync',(file,...args) => {
    if (!changed && file.startsWith(p+'.tmp')) {
      changed = true;
      write(p,JSON.stringify({agents:{a:{sleeping:false, name:'new name'},b:{}}}));
    }
    return write(file,...args);
  });
  h.setSleeping('a',true);
  assert.equal(changed,true);
  const {agents} = JSON.parse(fs.readFileSync(p));
  assert.equal(agents.a.sleeping,true);
  assert.equal(agents.a.name,'new name');
  assert.ok(agents.b);
});
test('fleet keeps its last complete snapshot and reports a repeated failure once', t => {
  const {h} = floor(t), p = path.join(h.root(),'fleet.json');
  fs.writeFileSync(p,'{"last":true}');
  const write = fs.writeFileSync;
  t.mock.method(fs,'writeFileSync',(file) => {
    write(file,'{');
    throw Object.assign(new Error('disk full'),{code:'ENOSPC'});
  });
  const warn = t.mock.method(console,'warn',() => {});
  h.writeFleetSnapshot({next:true});
  h.writeFleetSnapshot({next:true});
  assert.equal(fs.readFileSync(p,'utf8'),'{"last":true}');
  assert.equal(warn.mock.callCount(),1);
});
test('reflection leaves the source and racing note intact and publishes a proposal', t => {
  const {h,home} = floor(t);
  const dir = path.join(h.root(),'agents','a'), mem = path.join(dir,'memory.md');
  fs.mkdirSync(dir,{recursive:true});
  const source = '# Memory\n## 🗜 Condensed history\nold note\n## Recent\ncurrent note\n';
  fs.writeFileSync(mem,source);
  const rename = fs.renameSync;
  const proposal = path.join(dir,'memory.reflect.json');
  t.mock.method(fs,'renameSync',(a,b) => {
    if (b === mem || b === proposal) fs.appendFileSync(mem,'late note\n');
    return rename(a,b);
  });
  const r = new MemoryReflector(() => home,() => ({}),() => {});
  const plan = planSummaryMove(source);
  const result = r.applyMove(home,'a',mem,source,plan,'summaries');
  assert.equal(fs.readFileSync(mem,'utf8'),source+'late note\n');
  assert.equal(result.reason,'proposal-ready');
  const artifact = JSON.parse(fs.readFileSync(proposal));
  assert.equal(artifact.text,plan.after);
  assert.equal(artifact.sourceBytes,Buffer.byteLength(source));
});

test('a pending proposal waits for its owner across ticks and source edits', async t => {
  const { h, home } = floor(t);
  const dir = path.join(h.root(), 'agents', 'a');
  fs.mkdirSync(dir, { recursive: true });
  const mem = path.join(dir, 'memory.md');
  fs.writeFileSync(mem, '# Memory\n## 🗜 Condensed history\nold\n## Recent\nnew\n');
  const r = new MemoryReflector(() => home, () => ({}), () => {});
  await r.reflectNow();
  const proposal = path.join(dir, 'memory.reflect.json');
  const first = fs.readFileSync(proposal, 'utf8');
  fs.appendFileSync(mem, 'later\n');
  assert.deepEqual(await r.reflectNow(), []);
  assert.equal(fs.readFileSync(proposal, 'utf8'), first);
});

test('owner command refuses changed memory and applies a matching proposal', async t => {
  const { h } = floor(t);
  h.ensureHive();
  assert.ok(await h.flushCommits());
  const dir = path.join(h.root(), 'agents', 'a');
  fs.mkdirSync(dir, { recursive: true });
  const proposal = path.join(dir, 'memory.reflect.json');
  const mem = path.join(dir, 'memory.md');
  const hash = require('crypto').createHash('sha256').update('old').digest('hex');
  const cli = path.join(h.root(), 'bin', 'apply-reflection.cjs');
  function run() {
    return require('child_process').spawnSync(process.execPath, [cli], { cwd: dir, encoding: 'utf8' });
  }
  function propose() {
    fs.writeFileSync(proposal, JSON.stringify({ source: 'memory.md', sourceSha256: hash, text: 'kept' }));
  }
  propose();
  fs.writeFileSync(mem, 'edited');
  assert.match(run().stderr, /source changed/);
  assert.equal(fs.readFileSync(mem, 'utf8'), 'edited');
  assert.equal(fs.existsSync(proposal), false);
  propose();
  fs.writeFileSync(mem, 'old');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(mem, 'utf8'), 'kept');
  assert.equal(fs.existsSync(proposal), false);
});

test('both reflection jobs retain malformed proposals and replan once', async t => {
  const { h, home } = floor(t);
  const dir = path.join(h.root(), 'agents', 'a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'memory.md'), '# Memory\n## 🗜 Condensed history\nold\n## Recent\nnew\n');
  fs.writeFileSync(path.join(dir, 'memory-archive.md'), 'legacy summary\n');
  fs.writeFileSync(path.join(dir, 'handoff.md'), Array.from({length: 13}, (_, i) => '## work-' + i + ' | task\nState: open\n').join('\n'));
  const events = [];
  const record = event => events.push(event);
  const memory = new MemoryReflector(() => home, () => ({}), record);
  const { HandoffJob } = load('src/main/handoffJob.ts');
  const handoff = new HandoffJob(() => home, record);
  for (const [kind, run] of [['memory', () => memory.reflectNow()], ['handoff', () => handoff.runNow()]]) {
    const proposal = path.join(dir, kind + '.reflect.json');
    fs.writeFileSync(proposal, 'broken');
    await run();
    assert.equal(fs.readFileSync(proposal + '.stale', 'utf8'), 'broken');
    assert.equal(JSON.parse(fs.readFileSync(proposal)).source, kind + '.md');
    await run();
    assert.equal(events.filter(e => e.kind === 'reflection-proposal-stale' && e.proposal === proposal).length, 1);
  }
  const raw = fs.readFileSync(path.join(dir, 'memory-archive-raw.md'), 'utf8');
  assert.match(raw, /^<!-- proposed for removal from handoff\.md \d{4}-/m);
  assert.match(raw, /^<!-- proposed for removal from memory\.md \(its condensed history,/m);
  assert.match(raw, /^<!-- proposed for removal from memory-archive\.md \(/m);
  assert.doesNotMatch(raw, /<!-- moved from/);
});
