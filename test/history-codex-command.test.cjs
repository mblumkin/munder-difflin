const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const { normalizeCodex } = load('src/main/historyNormalize.ts');
const { HISTORY_TOOL_MAX } = load('src/shared/history.ts');

function command(argv, parsed_cmd) {
  const item = { type: 'CommandExecution', command: argv, parsed_cmd };
  return normalizeCodex({ type: 'event_msg', payload: { type: 'item_completed', item } }, 0)[0];
}

test('direct command history includes the executable and preserves argument boundaries', () => {
  assert.equal(command(['git', 'status', '--short']).text, 'shell: git status --short');
  assert.equal(command(['git', 'add', 'a b', '']).text, 'shell: git add "a b" ""');
});

test('command history preserves parsed commands, compact shell scripts, and its length cap', () => {
  assert.equal(command(['git', 'status'], [{ cmd: 'parsed' }]).text, 'shell: parsed');
  assert.equal(command(['/bin/zsh', '-lc', 'git status']).text, 'shell: git status');
  assert.equal(command(['pwsh.exe', '-NoProfile', '-Command', 'Get-Item x']).text, 'shell: Get-Item x');
  const long = command(['git', 'x'.repeat(400)]);
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, HISTORY_TOOL_MAX);
});
