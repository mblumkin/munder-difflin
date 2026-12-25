'use strict';
// AEON-4893: GET /host/ps lists only the office's processes, read only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTempDir = require('./temp-dir.cjs');
const { spawn, spawnSync } = require('node:child_process');
const hp = require('./load-ts.cjs')('src/main/hostPs.ts');
const { IntegrationBroker } = require('./load-ts.cjs')('src/main/integrationBroker.ts');

const NOW = Date.parse('2026-12-23T04:00:00Z');
const row = (pid, ppid, command, extra = {}) => ({
  pid, ppid, pgid: extra.pgid ?? pid, uid: extra.uid ?? 501, state: 'S', started: '2026-12-23T03:00:00Z',
  elapsedS: 3600, tty: '??', command
});

test('etime and ps lines parse, and a changed ps shape is unreadable', () => {
  assert.equal(hp.parseEtime('05'), null);
  assert.equal(hp.parseEtime('01:02'), 62);
  assert.equal(hp.parseEtime('03:01:02'), 3 * 3600 + 62);
  assert.equal(hp.parseEtime('2-03:01:02'), 2 * 86400 + 3 * 3600 + 62);
  const rows = hp.parseHostPs('  412     1   412   501 Ss   01:00:05 ttys001 /bin/zsh -l\n 7001   412  7001   501 S+      00:30 ??       node a b  c\n', NOW);
  assert.deepEqual(rows.map(r => [r.pid, r.ppid, r.pgid, r.uid, r.state, r.elapsedS, r.tty, r.command]), [
    [412, 1, 412, 501, 'Ss', 3605, 'ttys001', '/bin/zsh -l'],
    [7001, 412, 7001, 501, 'S+', 30, '??', 'node a b  c']
  ]);
  assert.equal(rows[0].started, '2026-12-23T02:59:55Z');
  assert.equal(hp.parseHostPs('412 1 412 501 Ss\n', NOW), null);
  assert.equal(hp.parseHostPs('  577     1   577    -2 S    03-04:13:15 ??       /usr/sbin/distnoted agent\n', NOW)[0].uid, -2);
});

test('token-looking values are blanked and the command is cut to 512 characters', () => {
  const cases = [
    ['md --token abc123 run', 'md --token [redacted] run'],
    ['md --token=abc123', 'md --token=[redacted]'],
    ['curl -H "Authorization: Bearer abc.def" http://127.0.0.1', 'curl -H "Authorization: Bearer [redacted] http://127.0.0.1'],
    ['x MD_BROKER_TOKEN=abc api_key=k1 secret=s password=p key=v', 'x MD_BROKER_TOKEN=[redacted] api_key=[redacted] secret=[redacted] password=[redacted] key=[redacted]'],
    ['open https://h/p?token=abc&page=2', 'open https://h/p?token=[redacted]&page=2'],
    ['tool --api-key sk-1 --verbose', 'tool --api-key [redacted] --verbose']
  ];
  for (const [input, want] of cases) assert.equal(hp.redactCommand(input), want, input);
  for (const [input] of cases) assert.ok(!/abc|sk-1|k1\b/.test(hp.redactCommand(input)), input);
  assert.equal(hp.redactCommand('a'.repeat(600)).length, 512);
});

test('the office folders never include home, the root or an ancestor of home', () => {
  const roots = hp.hostPsRoots('/Users/p/HarnessAgents', ['/Users/p/git/reactor', '/Users/p', '/', '/Users', 'relative', undefined, '/Users/p/git/reactor/'], 501, '/Users/p');
  assert.deepEqual(roots, ['/Users/p/HarnessAgents', '/Users/p/git/reactor', '/private/tmp/claude-501', '/tmp/claude-501']);
  assert.deepEqual(hp.hostPsRoots('/Users/p', [], 7, '/Users/p'), ['/private/tmp/claude-7', '/tmp/claude-7']);
});

const scope = {
  appPid: 100, uid: 501, floorPids: new Set([900]),
  roots: ['/Users/p/HarnessAgents', '/Users/p/git/reactor', '/private/tmp/claude-501']
};
const table = [
  row(100, 1, '/Applications/Munder Difflin.app/Contents/MacOS/Munder Difflin'),
  row(200, 100, '/bin/zsh -l'),
  row(201, 200, 'claude --model x'),
  row(202, 201, 'node something'),
  row(900, 1, 'node waiter.mjs'),
  row(910, 1, 'bash /Users/p/HarnessAgents/hive/bin/browser-run.sh --worktree=/Users/p/HarnessAgents/worktrees/a -- node t.mjs'),
  row(911, 1, 'node tests/x.mjs --root=/Users/p/git/reactor'),
  row(912, 1, 'python3 /private/tmp/claude-501/s/run.py'),
  row(950, 1, '/Applications/Mail.app/Contents/MacOS/Mail'),
  row(951, 1, 'chrome --user-data-dir=/Users/p/Library/Chrome https://bank.example/private?acct=1'),
  row(952, 1, 'vim /Users/p/HarnessAgentsX/notes.txt'),
  row(953, 1, 'vim /Users/p/git/reactor-old/x'),
  row(960, 1, 'bash /Users/p/HarnessAgents/hive/bin/x.sh', { uid: 0 })
];

test('only the app descendants, floor holders and commands naming an office path are listed', () => {
  assert.deepEqual(hp.hiveRelated(table, scope).map(r => r.pid), [200, 201, 202, 900, 910, 911, 912]);
});

test('self lists the calling seat terminal and what runs under it, inside the office only', async () => {
  assert.deepEqual(hp.hostPsAnswer(table, scope, { self: true }, 200).rows.map(r => r.pid), [200, 201, 202]);
  assert.deepEqual(hp.hostPsAnswer(table, scope, { self: true }, 201).rows.map(r => r.pid), [201, 202]);
  assert.deepEqual(hp.hostPsAnswer(table, scope, { self: true }, 950).rows, [], 'a terminal outside the office lists nothing');
  assert.deepEqual(hp.hostPsAnswer(table, scope, { self: true }).rows, []);
  const deps = { read: async () => table, scope: async () => scope, limiter: new hp.HostPsLimiter() };
  const none = await hp.hostPsRequest('pam', 'self=1', deps);
  assert.equal(none.status, 404);
  assert.equal(none.body.code, 'no_terminal');
  const mine = await hp.hostPsRequest('pam', 'self=1', deps, 201);
  assert.deepEqual(mine.body.rows.map(r => r.pid), [201, 202]);
});

test('a pid outside the office answers exactly as a pid that does not exist', () => {
  for (const pid of [950, 951, 960, 99999]) assert.deepEqual(hp.hostPsAnswer(table, scope, { pid }), { rows: [], truncated: false }, String(pid));
  assert.deepEqual(hp.hostPsAnswer(table, scope, { pid: 201 }).rows.map(r => r.pid), [201]);
  assert.deepEqual(hp.hostPsAnswer(table, { ...scope, floorPids: new Set() }, { pgid: 900 }).rows, []);
  const grouped = [row(300, 100, 'a', { pgid: 300 }), row(301, 300, 'b', { pgid: 300 }), row(302, 1, 'c', { pgid: 300 })];
  assert.deepEqual(hp.hostPsAnswer(grouped, scope, { pgid: 300 }).rows.map(r => r.pid), [300, 301]);
});

test('answers are redacted and cut to 256 KB', () => {
  const big = Array.from({ length: 2000 }, (_, i) => row(1000 + i, 100, `node x --token secret${i} ${'y'.repeat(400)}`));
  const answer = hp.hostPsAnswer(big, scope, {});
  assert.equal(answer.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= hp.MAX_ANSWER_BYTES);
  assert.ok(answer.rows.length > 100);
  assert.ok(answer.rows.every(r => r.command.includes('--token [redacted]') && !r.command.includes('secret') && r.command.length <= 512));
  assert.equal(hp.hostPsAnswer(table, scope, {}).truncated, false);
});

test('an answer of exactly 256 KB is whole, and one byte more is cut to fit', () => {
  // Rows whose uncut answer serializes to exactly `total` bytes.
  const sized = (total) => {
    const rows = Array.from({ length: 480 }, (_, i) => row(5000 + i, 100, 'c'.repeat(400)));
    const size = () => Buffer.byteLength(JSON.stringify({ rows, truncated: false }));
    for (let i = rows.length - 1, need = total - size(); need > 0; i--) {
      const add = Math.min(need, hp.MAX_COMMAND_CHARS - rows[i].command.length);
      rows[i] = { ...rows[i], command: rows[i].command + 'c'.repeat(add) };
      need -= add;
    }
    assert.equal(size(), total);
    return rows;
  };
  for (const total of [hp.MAX_ANSWER_BYTES - 1, hp.MAX_ANSWER_BYTES]) {
    const answer = hp.hostPsAnswer(sized(total), scope, {});
    assert.equal(answer.truncated, false, String(total));
    assert.equal(answer.rows.length, 480);
    assert.equal(Buffer.byteLength(JSON.stringify(answer)), total);
  }
  for (const total of [hp.MAX_ANSWER_BYTES + 1, hp.MAX_ANSWER_BYTES + 2]) {
    const answer = hp.hostPsAnswer(sized(total), scope, {});
    assert.equal(answer.truncated, true, String(total));
    assert.equal(answer.rows.length, 479);
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= hp.MAX_ANSWER_BYTES, String(total));
  }
});

test('the query takes one of pid, pgid or self', () => {
  assert.deepEqual(hp.parseHostPsQuery(''), {});
  assert.deepEqual(hp.parseHostPsQuery('pid=42'), { pid: 42 });
  assert.deepEqual(hp.parseHostPsQuery('pgid=7'), { pgid: 7 });
  assert.deepEqual(hp.parseHostPsQuery('self=1'), { self: true });
  for (const bad of ['pid=0', 'pid=-1', 'pid=1e3', 'pid=12345678901', 'cmd=ls', 'pid=1&pid=2', 'pid=1&pgid=1', 'pid=', 'pid=%20', 'self=0', 'self=true', 'self=1&pid=3', 'self=1&self=1']) {
    assert.ok('error' in hp.parseHostPsQuery(bad), bad);
  }
});

test('one call at a time per seat, and 30 a minute', () => {
  const limiter = new hp.HostPsLimiter();
  assert.equal(limiter.take('a', 0), 'ok');
  assert.equal(limiter.take('a', 1), 'busy');
  assert.equal(limiter.take('b', 1), 'ok');
  limiter.done('a'); limiter.done('b');
  for (let i = 2; i < 31; i++) { assert.equal(limiter.take('a', i), 'ok'); limiter.done('a'); }
  assert.equal(limiter.take('a', 31), 'rate');
  assert.equal(limiter.take('a', 60_001), 'ok');
});

test('every call writes one audit line, refused or not', async () => {
  const events = [];
  let reads = 0;
  const deps = { read: async () => { reads++; return table; }, scope: async () => scope, limiter: new hp.HostPsLimiter(2), log: e => events.push(e), now: () => 5 };
  assert.equal((await hp.hostPsRequest('pam', 'pid=201', deps)).status, 200);
  assert.equal((await hp.hostPsRequest('pam', 'cmd=rm', deps)).status, 400);
  assert.equal((await hp.hostPsRequest('pam', '', deps)).status, 200);
  const limited = await hp.hostPsRequest('pam', '', deps);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'rate_limited');
  assert.equal(reads, 2, 'a refused call never reads the table');
  assert.deepEqual(events.map(e => [e.kind, e.agentId, e.status, e.rows, e.error ?? null]), [
    ['host-ps', 'pam', 200, 1, null], ['host-ps', 'pam', 400, 0, 'bad_request'],
    ['host-ps', 'pam', 200, 7, null], ['host-ps', 'pam', 429, 0, 'rate_limited']
  ]);
  const failed = await hp.hostPsRequest('jim', '', { ...deps, read: async () => null, limiter: new hp.HostPsLimiter() });
  assert.equal(failed.status, 503);
  const thrown = await hp.hostPsRequest('jim', '', { ...deps, read: async () => { throw new Error('x'); }, limiter: new hp.HostPsLimiter() });
  assert.equal(thrown.status, 500);
});

test('floor holders are read from the ticket queue and the floor hold', async t => {
  const root = makeTempDir(path.join(os.tmpdir(), 'hostps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'locks', 'gate-queue'), { recursive: true });
  fs.writeFileSync(path.join(root, 'locks', 'gate-queue', '1-41.member'), 'pid=41\nagent=Jim\nwhat=node x pid=99\n');
  fs.writeFileSync(path.join(root, 'locks', 'gate-queue', '2-42.ticket'), 'pid=42\n');
  fs.mkdirSync(path.join(root, 'locks', 'gate-queue', 'sub'));
  fs.writeFileSync(path.join(root, 'locks', 'floor-hold'), 'holder=hive-bin-apply\nuntil=pid:43\nreason=x\n');
  assert.deepEqual([...await hp.floorPids(root)].sort(), [41, 42, 43]);
  assert.deepEqual([...await hp.floorPids(path.join(root, 'none'))], []);
  assert.deepEqual([...await hp.floorPids(null)], []);
});

test('the broker serves GET /host/ps to a valid token only', async t => {
  const calls = [];
  const broker = new IntegrationBroker({ getRecord: () => undefined, hostPs: async (worker, search) => { calls.push([worker, search]); return { status: 200, body: { rows: [], truncated: false } }; } });
  t.after(() => broker.stop());
  assert.equal((await broker.start()).ok, true);
  const token = broker.grant('pty-7', []);
  const get = (p, init = {}) => fetch(broker.url() + p, { ...init, headers: { 'x-md-broker-token': token, ...(init.headers ?? {}) } });
  assert.equal((await fetch(broker.url() + '/host/ps')).status, 401);
  assert.equal((await fetch(broker.url() + '/host/ps', { headers: { 'x-md-broker-token': 'nope' } })).status, 401);
  const ok = await get('/host/ps?pid=12');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), { rows: [], truncated: false });
  assert.equal((await get('/host/ps', { method: 'POST' })).status, 405);
  assert.equal((await get('/host/check/disk')).status, 404);
  assert.deepEqual(calls, [['pty-7', 'pid=12']]);
  const bare = new IntegrationBroker({ getRecord: () => undefined });
  t.after(() => bare.stop());
  await bare.start();
  assert.equal((await fetch(bare.url() + '/host/ps', { headers: { 'x-md-broker-token': bare.grant('w', []) } })).status, 404);
});

const psWorks = process.platform !== 'win32' && spawnSync('/bin/ps', ['-p', String(process.pid)]).status === 0;

test('on the real process table a child of the app is listed and other processes are not', { skip: !psWorks && '/bin/ps is denied here (sandboxed shell)' }, async t => {
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const rows = await hp.readHostPs();
  assert.ok(rows && rows.length > 1, 'the table was read');
  const live = { appPid: process.pid, uid: process.getuid(), roots: [], floorPids: new Set() };
  const listed = hp.hostPsAnswer(rows, live, {}).rows;
  assert.ok(listed.some(r => r.pid === child.pid && r.command === '/bin/sleep 30'), 'the app child is listed');
  assert.ok(!listed.some(r => r.pid === 1), 'launchd is not');
  assert.ok(listed.every(r => r.uid === process.getuid()));
  const shown = new Set(listed.map(r => r.pid));
  assert.ok(rows.some(r => r.uid === process.getuid() && !shown.has(r.pid)), 'some of this user\'s processes are left out');
});
