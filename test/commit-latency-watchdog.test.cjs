'use strict';
const makeTempDir = require('./temp-dir.cjs');

const test = require('node:test');
const realDelay = require('node:timers/promises').setTimeout;
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

// The real queue and watchdog run on a clock controlled by the test. Git and the
// host profiler are outside the clock boundary, so machine load cannot change the outcome.
function fixture(t, durations) {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-commit-latency-'));
  const hive = new HiveManager(() => home);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  hive.doCommit = async message => {
    calls.push(message);
    assert.ok(durations.length, 'unexpected commit');
    const duration = durations.shift();
    now += duration;
    t.mock.timers.tick(duration);
  };
  const warnings = t.mock.method(console, 'warn', () => {});
  const sample = t.mock.method(require('node:child_process'), 'execFile', command => {
    assert.equal(command, 'sample');
  });
  return { hive, calls, sample, warnings: () => warnings.mock.calls
    .map(call => call.arguments.join(' ')).filter(line => line.includes('AEON-1487')) };
}

test('a fast commit does not warn or sample', async t => {
  const { hive, calls, warnings, sample } = fixture(t, [999]);
  hive.commit('fast');
  await hive.flushGit();
  assert.deepEqual(calls, ['fast']);
  assert.deepEqual(warnings(), []);
  assert.equal(sample.mock.callCount(), 0);
});

test('the threshold warns and requests a sample', async t => {
  const { hive, warnings, sample } = fixture(t, [1000]);
  hive.commit('threshold');
  await hive.flushGit();
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0], /commit queue latency 1000ms exceeds 1000ms/);
  assert.equal(sample.mock.callCount(), 1);
});

test('two breaches in the cooldown warn twice and sample once', async t => {
  const { hive, warnings, sample } = fixture(t, [1050, 1050]);
  hive.commit('slow 1');
  await hive.flushGit();
  hive.commit('slow 2');
  await hive.flushGit();
  assert.equal(warnings().length, 2);
  assert.equal(sample.mock.callCount(), 1);
});

test('a fast commit queued behind a slow one warns for time spent waiting', async t => {
  const { hive, calls, warnings } = fixture(t, [1200, 1]);
  hive.commit('slow first');
  hive.commit('fast second');
  await hive.flushGit();
  assert.deepEqual(calls, ['slow first', 'fast second']);
  assert.equal(warnings().length, 2);
  assert.match(warnings()[0], /commit queue latency 1200ms/);
  assert.match(warnings()[1], /commit queue latency 1201ms/);
});

test('AEON-4997: samples are at most hourly and only the newest 50 are kept', async t => {
  const fs = require('node:fs');
  const { hive, sample } = fixture(t, [1000, 1000 + 59 * 60_000, 1000 + 60_000]);
  const dir = path.join(hive.root(), 'diagnostics');
  fs.mkdirSync(dir, { recursive: true });
  const name = i => `commit-latency-2026-01-01T00-00-00-${String(i).padStart(3, '0')}Z.sample.txt`;
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, name(i)), 'old');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'someone else\'s file');
  const samples = () => fs.readdirSync(dir).filter(f => f.startsWith('commit-latency-')).sort();
  let finish;
  sample.mock.mockImplementation((command, args, done) => {
    // Named after the seeded files whatever the mocked clock says.
    fs.writeFileSync(path.join(dir, name(100)), args[0]);
    finish = done;
  });
  hive.commit('slow 1');
  await hive.flushGit();
  assert.equal(sample.mock.callCount(), 1);
  finish(null);
  for (let i = 0; i < 200 && samples().length > 50; i++) await realDelay(10);
  assert.equal(samples().length, 50);
  assert.equal(samples()[0], name(11), 'the oldest go first');
  assert.equal(samples().at(-1), name(100), 'the new sample stays');
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')), 'only the app\'s own samples are removed');

  hive.commit('slow 2, 59 minutes and a second later');
  await hive.flushGit();
  assert.equal(sample.mock.callCount(), 1, 'inside the hour');
  hive.commit('slow 3');
  await hive.flushGit();
  assert.equal(sample.mock.callCount(), 2, 'past the hour');
});

test('AEON-4997: the slow commit count is logged and sent to the orchestrator once a day', async t => {
  const day = 24 * 3_600_000;
  const { hive } = fixture(t, [10, 1500, 4200, day, 10, day, day]);
  const events = [], mail = [];
  hive.appendLog = e => { if (e.kind !== 'hive-commit-timing') events.push(e); };
  hive.routeMessage = m => mail.push(m);
  hive.commitDay.since = Date.now();
  for (let i = 0; i < 3; i++) { hive.commit('x'); await hive.flushGit(); }
  assert.deepEqual([events, mail], [[], []], 'nothing before the day is over');
  hive.commit('x');
  await hive.flushGit();
  assert.deepEqual(events, [{ kind: 'hive-commit-slow', commits: 4, slow: 3, slowestMs: day, hours: 24 }]);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].to, 'god');
  assert.match(mail[0].subject, /3 of 4 in 24 h/);
  hive.commit('x');
  await hive.flushGit();
  assert.equal(mail.length, 1, 'once a day');
  // Control: a day whose only commit was fast sends nothing.
  hive.commitDay = { since: Date.now() - day, commits: 0, slow: 0, slowestMs: 0 };
  hive.doCommit = async () => {};
  hive.commit('x');
  await hive.flushGit();
  assert.equal(mail.length, 1);
});
