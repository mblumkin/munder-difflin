'use strict';
const makeTempDir = require('./temp-dir.cjs');

/**
 * AEON-1523 re-verification: found live, not theorized, while stress-testing
 * the AEON-1510 async conversion against the real 0.5.3 base — a real `git
 * commit -q` can report "nothing added to commit but untracked files
 * present" (distinct from "nothing to commit") when a file written between
 * `git add -A` and `git commit` running wasn't staged. `doCommit`'s retry
 * loop used to only treat that as "gave up" (a spurious warning, since there
 * genuinely IS something to commit, unlike the true "nothing to commit"
 * case) rather than retrying — and this exact gap pre-dates AEON-1510: it's
 * present in the synchronous 0.5.3 `commit()` too, just apparently never hit
 * during that code's own verification.
 *
 * Deterministic via `gitBin` override (same pattern as hive-git-timeout.test
 * .cjs): a fake git script that answers "nothing added to commit..." to the
 * FIRST `commit-tree` invocation only, then behaves like a normal (real) git
 * commit from the second attempt on — proving the retry loop recovers
 * without ever printing "[hive] commit gave up".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

/** Wraps the real `git` binary but makes the FIRST `commit-tree` invocation
 *  report the "nothing added..." race instead of actually committing —
 *  every other invocation (including later `commit` calls, and every `add`/
 *  `init`/etc.) passes straight through to the real git. */
function writeFlakyGit(dir) {
  const marker = path.join(dir, 'commit-attempts.txt');
  fs.writeFileSync(marker, '0', 'utf8');
  const script = path.join(dir, 'flaky-git.js');
  fs.writeFileSync(script, `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
const marker = ${JSON.stringify(marker)};
const args = process.argv.slice(2);
if (args.includes('commit-tree')) {
  const n = Number(fs.readFileSync(marker, 'utf8'));
  fs.writeFileSync(marker, String(n + 1));
  if (n === 0) {
    process.stdout.write(
      'On branch main\\nUntracked files:\\n  (use "git add <file>..." to include in what will be committed)\\n\\tsome-file\\n\\nnothing added to commit but untracked files present (use "git add" to track)\\n'
    );
    process.exit(1);
  }
}
const r = spawnSync('git', args, { cwd: process.cwd(), stdio: 'inherit' });
process.exit(r.status ?? 1);
`, 'utf8');
  fs.chmodSync(script, 0o755);
  return { script, marker };
}

test('doCommit retries (not "gave up") on a real "nothing added to commit" race, and eventually lands', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-commit-retry-'));
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });

  const hive = new HiveManager(() => home);
  const { script, marker } = writeFlakyGit(home);
  hive.gitBin = script;

  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    hive.ensureHive(); // queues the init commit, which hits the flaky first-attempt path
    await hive.flushGit();
  } finally {
    console.warn = realWarn;
  }

  const root = path.join(home, 'hive');
  const log = spawnSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' });
  assert.equal(log.stdout.trim(), 'hive: init', 'the commit must have actually landed after retrying');
  assert.ok(Number(fs.readFileSync(marker, 'utf8')) >= 2, 'the flaky script must have been hit at least twice (fail then succeed)');
  assert.ok(
    !warnings.some((w) => w.includes('commit gave up')),
    `must retry through the race silently, not warn: ${JSON.stringify(warnings)}`
  );
});

test('AEON-5036: one commit refused by a pre-commit hook is tried once and reaches the log and the orchestrator', async (t) => {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-hive-commit-refused-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushGit(); fs.rmSync(home, { recursive: true, force: true }); });
  await hive.ensureAgent({ id: 'chief', name: 'Chief', provider: 'claude', cwd: home, isGod: true });
  await hive.flushGit();
  const root = path.join(home, 'hive');
  const board = path.join(root, 'board.md');
  const tries = path.join(home, 'tries');
  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  // The message names a lock on purpose: a hook's words must not read as Git's own lock error.
  fs.writeFileSync(hook, `#!/bin/sh
echo x >> "${tries}"
echo 'REFUSED: gitlink staged token=fixture_private_value (not an index.lock problem)' >&2
exit 1
`, { mode: 0o755 });
  const realWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = realWarn; });
  const edit = async () => {
    fs.appendFileSync(board, 'edit\n');
    hive.commit('board changed', [board]);
    await hive.flushGit();
  };
  const seen = () => {
    const inbox = path.join(root, 'agents', 'chief', 'inbox');
    return {
      events: fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
        .filter((e) => e.kind === 'hive-commit-refused'),
      mail: fs.readdirSync(inbox).filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')))
        .filter((m) => m.subject === 'A hive Git commit was refused')
    };
  };

  await edit();
  assert.equal(fs.readFileSync(tries, 'utf8'), 'x\n', 'a refusal that cannot change is not retried');
  let { events, mail } = seen();
  assert.equal(events.length, 1);
  assert.equal(mail.length, 1);
  for (const text of [events[0].reason, mail[0].body]) {
    assert.match(text, /REFUSED: gitlink staged/);
    assert.doesNotMatch(text, /fixture_private_value/);
  }
  assert.ok(events[0].paths.includes('board.md'));
  assert.match(mail[0].body, /board\.md/);

  // The next refusal in the hour is logged and sends no second message.
  await edit();
  ({ events, mail } = seen());
  assert.equal(events.length, 2);
  assert.equal(mail.length, 1);

  // An hour on, the notice counts the one that was only logged.
  hive.lastRefusalNoticeAt -= 3_600_000;
  await edit();
  ({ events, mail } = seen());
  assert.equal(events.length, 3);
  assert.equal(mail.length, 2);
  assert.ok(mail.some((m) => /only logged: 1\./.test(m.body)));

  // Control: a guard that answers "nothing to commit" is a no-op, as before.
  fs.writeFileSync(hook, "#!/bin/sh\necho 'nothing to commit' >&2\nexit 1\n", { mode: 0o755 });
  await edit();
  ({ events, mail } = seen());
  assert.equal(events.length, 3);
  assert.equal(mail.length, 2);

  // A guard that prints a routine line and then outlives the limit is a timeout, not a refusal.
  const { gitTimeoutMs, gitKillGraceMs } = hive;
  hive.gitTimeoutMs = 2000;
  hive.gitKillGraceMs = 200;
  fs.writeFileSync(hook, "#!/bin/sh\necho 'guard: unstaged registry.json' >&2\nexec sleep 10\n", { mode: 0o755 });
  await edit();
  Object.assign(hive, { gitTimeoutMs, gitKillGraceMs });
  assert.match(fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8'), /"git-timeout".*hook run --ignore-missing pre-commit/);
  ({ events, mail } = seen());
  assert.equal(events.length, 3);
  assert.equal(mail.length, 2);

  // Control: with the hook gone the same edit commits and nothing new is reported.
  fs.rmSync(hook);
  await edit();
  ({ events, mail } = seen());
  assert.equal(events.length, 3);
  assert.equal(mail.length, 2);
  assert.equal(spawnSync('git', ['log', '-1', '--format=%s'], { cwd: root, encoding: 'utf8' }).stdout.trim(), 'board changed');
});
