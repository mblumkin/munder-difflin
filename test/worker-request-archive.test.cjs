const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const load = require('./load-ts.cjs');

test('archive retries retain the request and do not execute it again after restart', async t => {
  const { RequestArchive } = load('src/main/requestArchive.ts');
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'archive-retry-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'ticket.json');
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(path.join(dir,'.done'), 'obstruction');
  let executions = 0, now = 0;
  const log = [];
  const instance = () => new RequestArchive(() => now, message => log.push(message));
  let queue = instance();
  const dispatch = () => queue.run(file, async () => {
    executions++;
    queue.finish(file, '.done', 'id.json');
  });
  await dispatch();
  assert(fs.existsSync(file));
  await dispatch();
  assert.equal(log.length, 1);
  queue = instance();
  await dispatch();
  fs.unlinkSync(path.join(dir,'.done'));
  now += 65000;
  await dispatch();
  assert.equal(executions, 1);
  assert(!fs.existsSync(file));
  assert.equal(fs.readFileSync(path.join(dir,'.done','id.json'),'utf8'), '{}');
});

test('an interrupted dispatch sends one actionable notice to god across retry beats', async t => {
  const { RequestArchive } = load('src/main/requestArchive.ts');
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'held-request-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'pending.json');
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(file + '.receipt', JSON.stringify({ino: fs.statSync(file).ino}));
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const ts = require('typescript');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.flatMap(s => Array.from(s.declarationList?.declarations ?? []))
    .find(d => d.name.getText(ast) === 'requestArchive');
  const notices = [];
  let now = 0;
  const queue = require('node:vm').runInNewContext(declaration.initializer.getText(ast), {
    RequestArchive, Date: {now: () => now}, informGod: (...args) => notices.push(args)
  });
  let executions = 0;
  for (let i = 0; i < 3; i++, now += 61000) await queue.run(file, () => { executions++; });
  assert.equal(executions, 0);
  assert.equal(notices.length, 1);
  assert.ok(notices[0][1].includes(file + '.receipt'));
  assert.match(notices[0][1], /\.done/);
});

test('a dispatch exception immediately reports how to release its claim', async t => {
  const { RequestArchive } = load('src/main/requestArchive.ts');
  const dir = require('./temp-dir.cjs')(path.join(os.tmpdir(), 'dispatch-error-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'pending.json');
  fs.writeFileSync(file, '{}');
  const notices = [];
  const queue = new RequestArchive(() => 0, message => notices.push(message));
  await queue.run(file, () => { throw Error('launch failed'); });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /launch failed/);
  assert.ok(notices[0].includes('delete ' + file + '.receipt'));
  assert.ok(notices[0].includes('move ' + file + ' to .done'));
  assert.ok(fs.existsSync(file + '.receipt'));
});
