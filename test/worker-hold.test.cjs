const makeTempDir = require('./temp-dir.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { shouldReapIdleWorker } = loadTs('src/main/workerHold.ts');
const now = Date.parse('2026-10-13T12:00:00Z');
const spawnedAt = now - 26 * 60_000;
const workerId = 'worker-w2105b';
const idleMs = 25 * 60_000;
const timeoutMs = 20 * 60_000;
function fixture(record) {
  const root = makeTempDir(path.join(os.tmpdir(), 'aeon2184-'));
  const dir = path.join(root, 'agents', workerId);
  fs.mkdirSync(dir, { recursive: true });
  if (record !== null) fs.writeFileSync(path.join(dir, 'parked.json'), JSON.stringify(record));
  return root;
}
function hold(overrides = {}) {
  return {
    holder: workerId, kind: 'park', reason: 'waiting for floor gate verdict',
    since: new Date(spawnedAt + 1000).toISOString(),
    expected_by: new Date(now + 10 * 60_000).toISOString(),
    ...overrides
  };
}
function withFixture(record, run) {
  const root = fixture(record);
  try { run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('a worker silent for 25 minutes survives a current, bounded floor hold', () => {
  withFixture(hold(), root => assert.equal(
    shouldReapIdleWorker(root, workerId, spawnedAt, idleMs, timeoutMs, now), false));
});

test('the same silent worker without a hold is reaped', () => {
  withFixture(null, root => assert.equal(
    shouldReapIdleWorker(root, workerId, spawnedAt, idleMs, timeoutMs, now), true));
});

test('expired and previous-incarnation holds do not protect a dead worker', () => {
  withFixture(hold({ expected_by: new Date(now - 5 * 60_000).toISOString() }), root => assert.equal(
    shouldReapIdleWorker(root, workerId, spawnedAt, idleMs, timeoutMs, now), true));
  withFixture(hold({ since: new Date(spawnedAt - 60_000).toISOString() }), root => assert.equal(
    shouldReapIdleWorker(root, workerId, spawnedAt, idleMs, timeoutMs, now), true));
});

test('malformed marker does not suppress reaping', () => {
  withFixture({ holder: workerId, reason: 'hold', since: 'bad', expected_by: 'bad' }, root => assert.equal(
    shouldReapIdleWorker(root, workerId, spawnedAt, idleMs, timeoutMs, now), true));
});

function floor(root, name, text, mtime = now) {
  const file = path.join(root, 'locks', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}
const DEAD_PID = 99999999;
const reap = (root, id, at = now, idle = idleMs, spawned = spawnedAt, name = id) =>
  shouldReapIdleWorker(root, id, spawned, idle, timeoutMs, at, false, name);

test('a silent worker survives a live floor hold, then gets a full idle window once it lifts', () => {
  withFixture(null, root => {
    const id = 'worker-floor-hold';
    const file = floor(root, 'floor-hold', `reason=an apply chain is running\nuntil=pid:${process.pid}\nholder=x\n`);
    assert.equal(reap(root, id), false);
    assert.equal(reap(root, id, now + 3_600_000, idleMs + 3_600_000), false, 'an hour into the hold');
    fs.unlinkSync(file);
    const lifted = now + 3_600_000;
    assert.equal(reap(root, id, lifted + 1500, idleMs + 3_601_500), false, 'the next tick after the lift');
    assert.equal(reap(root, id, lifted + timeoutMs + 1500, idleMs + 3_600_000 + timeoutMs), true, 'still silent a full window later');
  });
});

test('a floor hold that is over does not protect a silent worker', () => {
  const over = {
    'dead holder': [`reason=r\nuntil=pid:${DEAD_PID}\n`],
    'past epoch': [`reason=r\nuntil=epoch:${now / 1000 - 1}\n`],
    'older than eight hours': ['reason=r\nuntil=tag:refs/tags/v1\n', now - 9 * 3_600_000],
    'ledger older than eight hours': ['reason=r\nuntil=ledger:/gate-runs/1.json\n', now - 9 * 3_600_000],
    'no until': ['reason=r\n']
  };
  for (const [name, [text, mtime]] of Object.entries(over)) withFixture(null, root => {
    floor(root, 'floor-hold', text, mtime);
    assert.equal(reap(root, `worker-${name.replaceAll(' ', '-')}`), true, name);
  });
});

test('a worker with its own live run in the floor queue survives; another seat\'s run, a dead one or an old one does not count', () => {
  const ticket = (agent, pid, at) => `pid=${pid}\nagent=${agent}\nat=${new Date(at).toISOString()}\nwhy=floor hold\n`;
  const cases = [
    ['worker-q-own', 'worker-q-own', process.pid, now, false],
    ['worker-q-other', 'worker-q-own', process.pid, now, true],
    ['worker-q-dead', 'worker-q-dead', DEAD_PID, now, true],
    ['worker-q-old', 'worker-q-old', process.pid, spawnedAt - 60_000, true]
  ];
  for (const [id, agent, pid, at, expected] of cases) withFixture(null, root => {
    floor(root, 'gate-queue/1-1.member', ticket(agent, pid, at));
    assert.equal(reap(root, id), expected, id);
  });
});

// AEON-5049 audit B02: the hive ends only tag and ledger holds after eight hours (bin/floor-hold.mjs); a pid or epoch
// hold lasts until its own condition, and a pid hold written before the last boot no longer counts.
test('a long pid or epoch hold still protects a silent worker; a pid hold from before the last boot does not', () => {
  const hour = 3_600_000;
  const pidHold = `reason=r\nuntil=pid:${process.pid}\n`;
  // [name, hold, written ms ago, host uptime in hours, reaped]: the uptime is pinned, so a fresh CI host agrees.
  const cases = [
    ['live pid, nine hours old, up twelve hours', pidHold, 9 * hour, 12, false],
    ['epoch an hour ahead, nine hours old, up one hour', `reason=r\nuntil=epoch:${Math.floor(now / 1000) + 3600}\n`, 9 * hour, 1, false],
    ['live pid, nine hours old, up one hour', pidHold, 9 * hour, 1, true],
    ['live pid, fifteen minutes old, up one hour', pidHold, 15 * 60_000, 1, false]
  ];
  const realUptime = os.uptime;
  try {
    for (const [name, text, age, up, expected] of cases) withFixture(null, root => {
      os.uptime = () => up * 3600;
      floor(root, 'floor-hold', text, now - age);
      assert.equal(reap(root, `worker-${name.replace(/[^a-z0-9]+/g, '-')}`), expected, name);
    });
  } finally { os.uptime = realUptime; }
});

// AEON-5049 audit B02: only a member ticket carries seat=; every ticket carries agent=, the display name.
test('a silent worker whose queue ticket names its display name survives; another name does not count', () => {
  const ticket = (agent) => `pid=${process.pid}\nagent=${agent}\nat=${new Date(now).toISOString()}\nwhy=waiting\n`;
  for (const [agent, expected] of [['Fixture', false], ['Other', true]]) withFixture(null, root => {
    floor(root, 'gate-queue/1-2.short', ticket(agent));
    // A fresh id per case: a seen wait restarts that worker's idle clock for the next call.
    assert.equal(reap(root, `worker-named-${agent}`, now, idleMs, spawnedAt, 'Fixture'), expected, `agent=${agent}`);
  });
});
