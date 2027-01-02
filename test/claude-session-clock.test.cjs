const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const api = require('./load-ts.cjs')('src/main/claudeSessionRelease.ts');
const utc = 'Mon Dec 28 01:15:00 2026';

for (const [name, owner, active, reused, expected] of [
  ['recorded orphan in non-UTC zone', 'seat', false, false, [[41, 'SIGTERM']]],
  ['another seat live', 'other', true, false, []],
  ['another seat orphan', 'other', false, false, []],
  ['older install without a record', null, false, false, []],
  ['reused pid, Claude knows the new start', 'seat', false, true, []],
  ['current terminal', 'seat', true, false, []],
  ['other session', 'seat', false, false, []],
  ['background job without a process record', null, false, false, []]
]) test(name, async t => {
  const dir = require('./temp-dir.cjs')(path.join(require('node:os').tmpdir(), 'session-clock-'));
  const old = process.env.TZ;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  });
  process.env.TZ = 'America/New_York';
  const signals = [];
  let start = utc;
  t.mock.method(process, 'kill', (pid, sig) => {
    if (signals.some(([p]) => p === pid)) throw new Error('gone');
    if (sig) signals.push([pid, sig]);
    return true;
  });
  t.mock.method(require('node:child_process'), 'execFile', (file, args, opts, cb) => {
    if (file !== 'ps') { signals.push([file, args]); cb(null, ''); return; }
    const match = opts.env?.TZ === 'UTC' && opts.env?.LC_ALL === 'C';
    cb(null, match ? start : 'Sun Dec 27 20:15:00 2026');
  });
  const record = seat => ({ dir: path.join(dir, 'state'), hive: '/hive', seat });
  if (owner && api.rememberClaudeProcess) await api.rememberClaudeProcess(record(owner), 41, () => true);
  if (reused) start = 'Mon Dec 28 01:15:01 2026';
  fs.mkdirSync(path.join(dir, 'sessions'));
  if (name.startsWith('background')) {
    fs.mkdirSync(path.join(dir, 'jobs/job'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jobs/job/state.json'), JSON.stringify({ sessionId: 's' }));
  } else {
    for (const pid of [41, 42]) fs.writeFileSync(path.join(dir, 'sessions', pid + '.json'),
      JSON.stringify({ pid, sessionId: name === 'other session' ? 'other' : 's', procStart: start }));
  }
  await api.releaseClaudeSession('s', dir, record('seat'), () => active, 0);
  assert.deepEqual(signals, expected);
  assert.equal(process.env.TZ, 'America/New_York');
});
