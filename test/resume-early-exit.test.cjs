const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const retry = require('./load-ts.cjs')('src/shared/resumeRetry.ts');

// Run the actual exit decision and its persistence/spawn branch without Electron.
const src = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
const decision = src.slice(src.indexOf('  const resumeFailed = !!run'), src.indexOf('  if (freshResume) signInOffer'));
const fallback = src.slice(src.indexOf('  if (freshResume && run)'), src.indexOf('  if (signInOffer && run)'));
const execute = new Function('ctx', 'with (ctx) {\n' + decision + fallback + '\n}');

for (const [tail, drop] of [
  ['Error: Invalid session ID: unknown error', true],
  ['No conversation found with session ID: prior', true],
  ['No conversation found with session ID: other\nError: disk full', false],
  ['Error: disk full\nNo conversation found with session ID: other', false],
  ['No conversation found with session ID: prior\nHooks need review', true],
  ['Hooks need review\nNo conversation found with session ID: prior', true],
  ['Error resuming session: Invalid session identifier "prior".', true],
  ['Error resuming session: Invalid session identifier "other".', false],
  ['Session not found: prior-other', false],
  ['disk full', false], ['network unavailable', false], ['session already in use', false],
  ['Error resuming session: network unavailable', false], ['Hooks need review', false]
]) {
  test('early resume exit: ' + tail, () => {
    const refused = [], launched = [];
    execute({
      ...retry, id: 'pty', run: { resumed: true, resumedSession: 'prior', startedAt: Date.now(),
        opts: { hive: { id: 'seat' }, args: ['--resume', 'prior'] } },
      exitCode: 1, info: { tail }, signInOffer: null, ptyToAgent: new Set(['pty']), liveWorkers: new Set(),
      hive: { refuseSession: (...args) => refused.push(args) }, liveWebContents: () => null,
      providerPreset: () => ({ resumeFlag: '--resume' }), console: { warn() {} },
      spawnAgentCore: async opts => { launched.push(opts); }
    });
    assert.equal(launched.length, 1);
    assert.equal(launched[0].resume, false);
    assert.deepEqual(launched[0].args, []);
    assert.deepEqual(refused, drop ? [['seat', 'prior']] : []);
  });
}
