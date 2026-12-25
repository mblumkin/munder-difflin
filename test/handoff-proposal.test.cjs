const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = require('./load-ts.cjs');
const { trimHandoff } = load('src/main/handoffJob.ts');

test('handoff publication preserves a concurrent append and the owner can apply a fresh proposal', t => {
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'handoff-proposal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'handoff.md');
  const proposal = path.join(dir, 'handoff.reflect.json');
  const text = Array.from({ length: 13 }, (_, i) => '## work-' + i + ' | task\nState: open\n').join('\n');
  fs.writeFileSync(source, text);
  const rename = fs.renameSync;
  const race = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === source || to === proposal) fs.appendFileSync(source, 'concurrent note\n');
    return rename(from, to);
  });
  const run = () => trimHandoff(dir, '2026-12-08T00:00:00Z');
  run();
  race.mock.restore();
  assert.equal(fs.readFileSync(source, 'utf8'), text + 'concurrent note\n');
  assert.doesNotMatch(JSON.parse(fs.readFileSync(proposal)).text, /## work-0 \|/);
  const cli = path.join(dir, 'apply-reflection.cjs');
  fs.writeFileSync(cli, load('src/main/applyReflection.ts').APPLY_REFLECTION);
  const apply = () => require('node:child_process').spawnSync(process.execPath, [cli, dir, 'handoff'], { encoding: 'utf8' });
  assert.match(apply().stderr, /source changed/);
  run();
  assert.equal(apply().status, 0);
  const kept = fs.readFileSync(source, 'utf8');
  assert.match(kept, /concurrent note/);
  assert.doesNotMatch(kept, /## work-0 \|/);
});

test('the wake offers only current handoff and memory proposals', async t => {
  const { HiveManager } = load('src/main/hive.ts');
  const home = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'wake-proposal-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  const meta = { id: 'worker-1', name: 'Reader', provider: 'claude', cwd: home };
  const wake = async () => (await hive.ensureAgent(meta, {})).args.join('\n');
  await wake();
  const dir = path.join(home, 'hive', 'agents', meta.id);
  for (const name of ['handoff', 'memory']) {
    const source = name + '.md';
    const bytes = fs.readFileSync(path.join(dir, source));
    const sourceSha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dir, name + '.reflect.json'), JSON.stringify({ source, sourceSha256, text: 'proposal' }));
  }
  const fresh = await wake();
  assert.match(fresh, /Review handoff\.reflect\.json/);
  assert.match(fresh, /Review memory\.reflect\.json/);
  for (const name of ['handoff', 'memory']) fs.appendFileSync(path.join(dir, name + '.md'), 'new work\n');
  const stale = await wake();
  assert.doesNotMatch(stale, /Review (handoff|memory)\.reflect\.json/);
  for (const name of ['handoff', 'memory']) assert.ok(fs.existsSync(path.join(dir, name + '.reflect.json.stale')));
});
