'use strict';
const makeTempDir = require('./temp-dir.cjs');
// AEON-3715: a HiveManager built on a temp home still resolves the user's Codex
// home through os.homedir(), so a test that creates a codex agent without also
// redirecting HOME writes into the real ~/.codex (exposeCodexDataDirs mkdirs
// sessions/ and archived_sessions/munder-difflin/<hash> there). Each such test
// file runs here under a planted HOME, which must come back with no .codex.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const codexAgentTests = fs.readdirSync(__dirname)
  .filter((f) => f.endsWith('.test.cjs') && f !== path.basename(__filename))
  .filter((f) => {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    return /new HiveManager\(/.test(src) && /provider: 'codex'/.test(src);
  });

test('the scan finds the codex-agent test files', () => {
  assert.ok(codexAgentTests.includes('auto-mode-sandbox.test.cjs'), codexAgentTests.join(', '));
});

function assertChildRan(f, r) {
  const output = (r.stdout || '') + (r.stderr || '');
  if (r.error || r.signal) {
    const reason = [r.error?.message, r.signal].filter(Boolean).join(', ');
    assert.fail(`${f} child interrupted (${reason}):\n${output}`);
  }
  const tests = /^# tests (\d+)$/m.exec(r.stdout);
  const passed = /^# pass (\d+)$/m.exec(r.stdout);
  if (!tests || !passed || !/(?:^|\n)# duration_ms [\d.]+\s*$/.test(r.stdout)) {
    assert.fail(`${f} returned incomplete TAP (exit ${r.status}):\n${output}`);
  }
  assert.ok(Number(tests[1]) > 0, `${f} ran no tests:\n${output}`);
  // Some scanned files have unrelated failures on sandboxed seats.
  assert.ok(Number(passed[1]) > 0, `${f} had no passing tests:\n${output}`);
}

test('a child that times out after passing a subtest reports its timeout and output', () => {
  const child = spawnSync(process.execPath, ['-e',
    "console.log('ok 1 - planted'); setInterval(() => {}, 1000)",
  ], { encoding: 'utf8', timeout: 3000 });
  assert.throws(() => assertChildRan('fixture', child), /fixture.*ETIMEDOUT[\s\S]*ok 1 - planted/);
});

test('partial TAP and a completed zero-test run have distinct diagnostics', () => {
  const check = stdout => assertChildRan('fixture', { stdout, stderr: '', status: 0 });
  assert.throws(() => check('ok 1 - planted\n'), /incomplete TAP/);
  assert.throws(() => check('1..0\n# tests 0\n# pass 0\n# duration_ms 1\n'), /ran no tests/);
});

for (const f of codexAgentTests) {
  test(`${f} leaves the caller's HOME/.codex untouched`, () => {
    const home = makeTempDir(path.join(os.tmpdir(), 'aeon3715-home-'));
    try {
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      delete env.NODE_TEST_CONTEXT; // inherited, it makes the child runner report upward and run nothing here
      const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(__dirname, f)], { env, encoding: 'utf8', timeout: 120_000 });
      assertChildRan(f, r);
      assert.deepEqual(fs.readdirSync(home), [], `${f} wrote into the caller's home`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}
