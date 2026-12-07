'use strict';
const makeTempDir = require('./temp-dir.cjs');

const test = require('node:test');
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
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  hive.doCommit = async message => {
    calls.push(message);
    assert.ok(durations.length, 'unexpected commit');
    now += durations.shift();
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
