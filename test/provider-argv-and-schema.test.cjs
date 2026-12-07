const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const { argsWithAutoModeFlag, commandForExplicitProvider, inferAgentProvider } = load('src/shared/agentProvider.ts');
const { validateAgainstSchema } = load('src/shared/triggers.ts');

test('quoted launch paths keep the configured command and profile', () => {
  for (const command of ['"/opt/My Tools/codex" --profile team', String.raw`"C:\My Tools\Codex.exe" --profile team`]) {
    assert.equal(inferAgentProvider(command), 'codex');
    assert.equal(commandForExplicitProvider('codex', command), command);
  }
});

test('composed options precede the terminator and positional values retain their order', () => {
  const prefix = ['--model', 'example'];
  const rest = ['--', 'positional', '--literal'];
  const composed = argsWithAutoModeFlag([...prefix, ...rest], true, 'gemini');
  assert.deepEqual(composed, [...argsWithAutoModeFlag(prefix, true, 'gemini'), ...rest]);
  assert.deepEqual(argsWithAutoModeFlag(composed, true, 'gemini'), composed);
  assert.deepEqual(argsWithAutoModeFlag([...prefix, ...rest], false, 'gemini'), [...prefix, ...rest]);
});

test('JSON enum compares nested objects by members and arrays by position', () => {
  const allowed = { a: 1, b: [{ c: 2 }, 3] };
  const schema = { enum: [allowed] };
  assert.deepEqual(validateAgainstSchema({ b: [{ c: 2 }, 3], a: 1 }, schema), { ok: true });
  const mismatch = validateAgainstSchema({ a: 1, b: [3, { c: 2 }] }, schema);
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes(JSON.stringify(allowed)));
  assert.equal(validateAgainstSchema({ a: 1 }, schema).ok, false);
});
