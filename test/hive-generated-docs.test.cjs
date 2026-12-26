'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * Generated hive documents are refreshed during hive-service bootstrap, not as a
 * side effect of ordinary task or agent mutations. These regressions exercise the
 * public HiveManager paths and pin the main-process bootstrap wiring without
 * starting Electron, a PTY, or a CLI.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const GENERATED_NOTICE_PREFIX = '<!-- Generated and managed by Munder Difflin.';
const GENERATED_DOCS = [
  { filename: 'PROTOCOL.md', sentinel: 'PROTOCOL_SENTINEL\n', heading: '# Hive protocol' },
  { filename: 'COMMANDS.md', sentinel: 'COMMANDS_SENTINEL\n', heading: '# Claude Code commands' }
];

function floor(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-generated-docs-'));
  // The fork queues hive commits; drain them before deleting the hive under them.
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  return { hive, root: path.join(home, 'hive') };
}

function writeSentinels(root) {
  for (const { filename, sentinel } of GENERATED_DOCS) {
    fs.writeFileSync(path.join(root, filename), sentinel, 'utf8');
  }
}

function assertSentinels(root) {
  for (const { filename, sentinel } of GENERATED_DOCS) {
    assert.equal(fs.readFileSync(path.join(root, filename), 'utf8'), sentinel);
  }
}

function readGeneratedDoc(root, filename) {
  return fs.readFileSync(path.join(root, filename), 'utf8');
}

function assertGenerated(root, docs = GENERATED_DOCS) {
  for (const { filename, heading } of docs) {
    const contents = readGeneratedDoc(root, filename);
    assert.equal(contents.startsWith(GENERATED_NOTICE_PREFIX), true);
    assert.equal(contents.split('\n').includes(heading), true);
  }
}

function pinDocTimes(root) {
  return GENERATED_DOCS.map(({ filename }) => {
    const file = path.join(root, filename);
    fs.utimesSync(file, 1000000000, 1000000000);
    return fs.statSync(file).mtimeMs;
  });
}

function docTimes(root) {
  return GENERATED_DOCS.map(({ filename }) => fs.statSync(path.join(root, filename)).mtimeMs);
}

test('a real task edit leaves both generated document timestamps untouched', (t) => {
  const { hive, root } = floor(t);
  const before = pinDocTimes(root);
  hive.writeTasks([{ id: 'sample', title: 'Write the board', status: 'todo' }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')).tasks[0].title, 'Write the board');
  assert.deepEqual(docTimes(root), before);
});

test('startup preserves both current documents and refreshes only changed content', (t) => {
  const { hive, root } = floor(t);
  const before = pinDocTimes(root);
  hive.refreshGeneratedDocs();
  assert.deepEqual(docTimes(root), before);
  for (const { filename } of GENERATED_DOCS) {
    const file = path.join(root, filename);
    const original = fs.readFileSync(file);
    const stale = Buffer.from(original);
    stale[0] ^= 1;
    fs.writeFileSync(file, stale);
    const pinned = pinDocTimes(root);
    hive.refreshGeneratedDocs();
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(docTimes(root).map((time, i) => time !== pinned[i]),
      GENERATED_DOCS.map(doc => doc.filename === filename));
  }
});

test('writeTasks preserves existing generated hive docs', (t) => {
  const { hive, root } = floor(t);
  writeSentinels(root);

  hive.writeTasks([]);

  assertSentinels(root);
});

test('ensureAgent preserves existing generated hive docs', async (t) => {
  const { hive, root } = floor(t);
  writeSentinels(root);

  await hive.ensureAgent({ id: 'agent-1', name: 'Agent', provider: 'claude', cwd: root });

  assertSentinels(root);
});

test('refreshGeneratedDocs replaces stale generated hive docs', (t) => {
  const { hive, root } = floor(t);
  writeSentinels(root);

  hive.refreshGeneratedDocs();

  for (const { filename, sentinel } of GENERATED_DOCS) {
    assert.equal(readGeneratedDoc(root, filename).includes(sentinel), false);
  }
  assertGenerated(root);
});

test('hive-service bootstrap refreshes generated hive docs', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const bootstrapBody = source.match(/function bootstrapHiveServices\(\): void \{([\s\S]*?)^\}/m)?.[1];

  assert.ok(bootstrapBody, 'bootstrapHiveServices() is missing');
  assert.match(
    bootstrapBody,
    /hive\.ensureHive\(\);\s*(?:\/\/.*\n\s*)*hive\.refreshGeneratedDocs\(\);/,   // comment lines may sit between
    'bootstrapHiveServices() must refresh generated docs after ensuring the hive'
  );
  assert.equal(
    source.match(/hive\.refreshGeneratedDocs\(\);/g)?.length,
    1,
    'refreshGeneratedDocs() must have one production caller'
  );
});

test('ensureHive restores missing generated hive docs', (t) => {
  const { hive, root } = floor(t);
  for (const { filename } of GENERATED_DOCS) fs.rmSync(path.join(root, filename));

  hive.ensureHive();

  assertGenerated(root);
});

test('ensureHive restores only the missing generated hive doc', (t) => {
  const { hive, root } = floor(t);
  const [missing, preserved] = GENERATED_DOCS;
  fs.rmSync(path.join(root, missing.filename));
  fs.writeFileSync(path.join(root, preserved.filename), preserved.sentinel, 'utf8');

  hive.ensureHive();

  assertGenerated(root, [missing]);
  assert.equal(readGeneratedDoc(root, preserved.filename), preserved.sentinel);
});

test('generated protocol names backlog as a task status', (t) => {
  const { hive, root } = floor(t);
  hive.refreshGeneratedDocs();
  assert.match(readGeneratedDoc(root, 'PROTOCOL.md'), /kanban[^\n]*backlog/);
});

test('both documents say who can reach a busy agent mid-turn, and how', (t) => {
  const { root } = floor(t);
  for (const { filename } of GENERATED_DOCS) {
    const contents = readGeneratedDoc(root, filename);
    assert.match(contents, /from `god` or the human whose subject starts with the word `URGENT` is queued within about 15 s and shown to the agent after its next tool call/, filename);
    assert.match(contents, /Write it as `URGENT:`\. The check ignores case, leading spaces and one opening `\[`, so `\[urgent\]` counts and `URGENTLY` does not; a subject that does not start with the word waits for the agent's next wake\. Use it for a floor hold, a freeze and the lifting of either\./, filename);
    assert.match(contents, /From any other sender the word changes nothing\. A paused agent gets nothing, and one long tool call still has to end first\./, filename);
  }
});

// AEON audit B05: the guide's examples are the matcher's, not a reading of it.
test('the urgent-mail guide\'s examples are what the matcher does', () => {
  const { isUrgentMessage } = loadTs('src/main/workerWake.ts');
  const cases = { 'URGENT: hold the floor': true, '[urgent] hold': true, '  Urgent lift': true,
    'URGENTLY needed': false, 'Re: URGENT hold': false, 'hold the floor': false };
  for (const [subject, expected] of Object.entries(cases)) assert.equal(isUrgentMessage({ subject }), expected, subject);
});
