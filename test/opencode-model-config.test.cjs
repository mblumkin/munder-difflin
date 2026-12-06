'use strict';
/**
 * AEON-3936: OpenCode 2.2's top-level CLI has no --model, so the model leaves argv and rides in
 * OPENCODE_CONFIG_CONTENT. classic-engine-parity covers a request's separate model field; this covers
 * the split itself, a model written on the command line, and the two places that carry it to the config.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const load = require('./load-ts.cjs');

test('takeModelArg splits --model X and --model=X out of argv, last one wins', () => {
  const { takeModelArg } = load('src/shared/liveModel.ts');
  assert.deepEqual(takeModelArg(['--auto', '--model', 'a/b', '--prompt', 'hi']), { args: ['--auto', '--prompt', 'hi'], model: 'a/b' });
  assert.deepEqual(takeModelArg(['--model=x/y', '--model', 'z/w']), { args: [], model: 'z/w' });
  assert.deepEqual(takeModelArg(['--auto']), { args: ['--auto'] });
});

test('an OpenCode command line that names a model launches without --model and hands the model on', () => {
  const { buildWorkerLaunch } = load('src/main/workerLaunch.ts');
  const launch = buildWorkerLaunch({ requestCommand: 'opencode --model local/llama3', requestModel: 'other/m', autoMode: false });
  assert.equal(launch.bin, 'opencode');
  assert.ok(!launch.args.some((a) => a.startsWith('--model')), launch.args.join(' '));
  assert.equal(launch.model, 'local/llama3', 'the model on the line wins over the separate field');
  // control: a Claude worker still gets its --model on argv
  const claude = buildWorkerLaunch({ requestProvider: 'claude', requestModel: 'opus', autoMode: false });
  assert.deepEqual(claude.args.slice(-2), ['--model', 'opus']);
  assert.equal(claude.model, undefined);
});

test('the worker spawn passes launch.model on, and the spawn core writes it into the OpenCode config', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(read('src/main/index.ts'), /\.\.\.\(launch\.model \? \{ model: launch\.model \} : \{\}\)/);
  const core = read('src/core/spawnAgent.ts');
  assert.match(core, /const taken = takeModelArg\(opts\.args \?\? \[\]\);\s+opts\.args = taken\.args;/);
  assert.match(core, /autoupdate: false, \.\.\.\(configModel \? \{ model: configModel \} : \{\}\)/);
});
