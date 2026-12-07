'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-1510 round 2 (Pam's CHANGES-REQUIRED, 2026-09-14): `git()`'s 8s timeout
 * used to settle its promise the instant SIGTERM was SENT, not once the
 * process actually closed. Since `enqueueGit()` chains the next queued git
 * operation onto that same promise, a process that delays or ignores SIGTERM
 * (or its own inline `gc.autoDetach=false` child) could still be touching
 * `.git/objects` while the NEXT queued operation's git process started —
 * breaking the single-writer guarantee at exactly the failure boundary the
 * whole queue exists to protect.
 *
 * Fixed: the timeout only requests termination and arms a bounded escalation
 * (SIGKILL the whole process tree via `hardKillTree`, unignorable, so `close`
 * is guaranteed within the grace window); the promise itself only settles on
 * the real `close` event.
 *
 * Per Pam's note, mock timers alone cannot prove this — the property is
 * PROCESS QUIESCENCE, not merely a timer firing. Naively comparing "when did
 * invocation 1's promise resolve" against "when did invocation 2 start" is
 * VACUOUS: the queue chain guarantees that ordering by construction whether
 * or not the underlying fix is correct (invocation 2 can only start after
 * invocation 1's promise resolves, full stop — that was never in question).
 *
 * Observe the real child's close event and the next spawn at the subprocess boundary.
 * Advancing the timeout only after the child registers its SIGTERM handler keeps
 * the test independent of Node startup speed.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const childProcess = require('node:child_process');
const { setTimeout: realDelay } = require('node:timers/promises');

function fixture(t) {
  const dir = makeTempDir(path.join(os.tmpdir(), 'md-git-timeout-'));
  const ready = path.join(dir, 'ready');
  const script = path.join(dir, 'git.cjs');
  fs.writeFileSync(script, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('slow')) {
  process.on('SIGTERM', () => {});
  fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
  setTimeout(() => { fs.writeFileSync(${JSON.stringify(path.join(dir, 'natural-exit'))}, 'expired'); process.exit(1); }, 30000);
}
`, { mode: 0o755 });
  const hive = new HiveManager(() => dir);
  hive.gitBin = script;
  const events = [];
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const child = spawn(file, args, options);
    if (file === script) {
      const phase = args.at(-1);
      events.push('start ' + phase);
      child.once('close', () => events.push('close ' + phase));
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    }
    return child;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function expire() {
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(ready)) {
      assert.ok(Date.now() < deadline, 'slow git never installed its SIGTERM handler');
      await realDelay(10);
    }
    t.mock.timers.tick(hive.gitTimeoutMs);
    // Let a prematurely resolved queue link start its successor before escalation.
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hive.gitKillGraceMs);
  }
  return { hive, dir, events, expire };
}

test('a queued git op that ignores SIGTERM closes before the next git process starts', async (t) => {
  const { hive, dir, events, expire } = fixture(t);
  hive.enqueueGit(() => hive.git(['slow'], dir));
  hive.enqueueGit(() => hive.git(['fast'], dir));
  await expire();
  await hive.flushGit();
  assert.deepEqual(events, ['start slow', 'close slow', 'start fast', 'close fast']);
});

test('git() reports a timeout error after escalation', async (t) => {
  const { hive, dir, expire } = fixture(t);
  const pending = hive.git(['slow'], dir);
  await expire();
  const result = await pending;
  assert.equal(fs.existsSync(path.join(dir, 'natural-exit')), false, 'the child must be terminated by escalation');
  assert.equal(result.ok, false);
  assert.match(result.err, /timed out/i);
});
