const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = require('./load-ts.cjs');
const tempDir = require('./temp-dir.cjs');
const { HiveManager } = load('src/main/hive.ts');
const { shouldReapIdleWorker, standingReleaseAllowsDone } = load('src/main/workerHold.ts');
const { archiveWorkerScratchIfSafe } = load('src/main/workerScratch.ts');

test('standing temp keeps its brief across restart and ordinary rehire restores the done instruction', async t => {
  const home = tempDir(path.join(os.tmpdir(), 'standing-brief-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  const meta = { id: 'worker-test', name: 'Test', role: 'temp', provider: 'claude', cwd: home };
  for (const [opts, standing] of [[{ standing: true }, true], [{}, true], [{ standing: false }, false]]) {
    const brief = (await hive.ensureAgent({ ...meta, ...opts }, {})).args.join('\n');
    if (standing) {
      assert.match(brief, /standing temp/i);
      assert.doesNotMatch(brief, /When finished send ONE outbox message with "act":"done"/);
    } else assert.match(brief, /When finished send ONE outbox message with "act":"done"/);
  }
});

test('standing temp ignores idle timeout and an early done, keeps scratch and accepts done after release', () => {
  const root = tempDir(path.join(os.tmpdir(), 'standing-life-'));
  const id = 'worker-test';
  const hired = Date.now() - 3600000;
  assert.equal(shouldReapIdleWorker(root, id, hired, 3600000, 1200000, Date.now(), true), false);
  assert.equal(shouldReapIdleWorker(root, id, hired, 3600000, 1200000), true);
  assert.equal(standingReleaseAllowsDone(root, id, hired, Date.now()), false);
  const dir = path.join(root, 'agents', 'god', 'releases');
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, id);
  fs.writeFileSync(marker, '');
  const at = fs.statSync(marker).mtimeMs;
  assert.equal(standingReleaseAllowsDone(root, id, hired, at - 1), false);
  assert.equal(standingReleaseAllowsDone(root, id, at + 1, at + 10), false);
  assert.equal(standingReleaseAllowsDone(root, id, hired, at + 1), true);
  const seat = path.join(root, 'agents', id);
  fs.mkdirSync(seat);
  assert.equal(archiveWorkerScratchIfSafe(root, id, Date.now(), true).result, 'standing');
  assert.ok(fs.existsSync(seat));
});
