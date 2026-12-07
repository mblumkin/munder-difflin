'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { HIVE_COMPACT_SCRIPT } = require('./load-ts.cjs')('src/shared/hiveCompact.ts');

// Run the generated CLI with a deterministic git and in-memory filesystem.
function run({ failure, shared = false, empty = false, malformed = false, directory = '/private' } = {}) {
  const calls = [], output = [];
  let rewrite;
  const id = '1'.repeat(40);
  const add = (file) => ':000000 100644 ' + '0'.repeat(40) + ' ' + id + ' A\0' + file + '\0';
  const stop = {};
  const context = {
    ROOT: '/fixture', GO: true, path: require('node:path'),
    fs: { existsSync: () => true, writeFileSync() {}, unlinkSync() {}, rmSync() {} },
    appearsRunning: () => false, privateRoot: () => directory,
    console: { log: s => output.push(s), error: s => output.push(s) },
    process: { exit: () => { throw stop; } },
    git(args, options) {
      if (args[0] === 'filter-branch') rewrite = { args, options };
      const cmd = args.includes('gc') ? 'gc' : args[0];
      calls.push(cmd);
      const last = cmd === 'count-objects' && calls.includes('gc');
      const out = {
        'count-objects': last && malformed ? 'size: 1' : 'size: 1\nsize-pack: 0\nsize-garbage: 0',
        'rev-list': id + ' retired\n', 'log': add('retired') + (shared ? add('live') : ''),
        'cat-file': args.some(a => a.includes('%(rest)')) ? 'blob 12 retired\n' : 'blob 12\n',
        'ls-files': empty ? '' : 'live\0'
      }[cmd] || '';
      return { ok: failure !== (last ? 'final count' : cmd), out, err: 'fixture error' };
    }
  };
  const start = HIVE_COMPACT_SCRIPT.indexOf('function die(');
  const end = HIVE_COMPACT_SCRIPT.indexOf('/* The app holds', start);
  try {
    vm.runInNewContext(HIVE_COMPACT_SCRIPT.slice(start, end) + HIVE_COMPACT_SCRIPT.slice(HIVE_COMPACT_SCRIPT.indexOf('const before =')), context);
  } catch (e) { if (e !== stop) throw e; }
  return { calls, rewrite, output: output.join('\n') };
}
test('failed inventory refuses before planning, successful empty index permits removal', () => {
  const bad = run({ failure: 'ls-files' });
  assert.doesNotMatch(bad.output, /path\(s\) no longer tracked/);
  assert.match(bad.output, /ls-files.*fixture error/);
  assert.ok(!bad.calls.includes('filter-branch'));
  assert.ok(run({ empty: true }).calls.includes('filter-branch'));
});
test('a retired alias of a live blob alone cannot reclaim space', () => {
  const result = run({ shared: true });
  assert.match(result.output, /no uniquely reclaimable/i);
  assert.ok(!result.calls.includes('filter-branch'));
});
for (const failure of ['reflog', 'gc', 'final count', 'malformed count']) {
  test('after rewrite, report the unfinished step: ' + failure, () => {
    const result = run({ failure, malformed: failure === 'malformed count' });
    assert.ok(result.calls.includes('filter-branch'));
    assert.doesNotMatch(result.output, /reclaimed\)/);
    assert.match(result.output, /history was rewritten/i);
    assert.match(result.output, failure.includes('count') ? /count-objects/ : new RegExp(failure));
    if (failure === 'reflog') assert.ok(!result.calls.includes('gc'));
  });
}
test('the index filter receives the literal list filename separately from its command', () => {
  const directory = "/private/a folder ' with \" quotes $ and `";
  const { rewrite } = run({ directory });
  const filter = rewrite.args[rewrite.args.indexOf('--index-filter') + 1];
  assert.ok(!filter.includes(directory));
  assert.match(filter, /--pathspec-from-file="\$MD_COMPACT_PATHS"/);
  assert.equal(rewrite.options.listFile, require('node:path').join(directory, 'compact.paths'));
});
test('a failed rewrite explains how to inspect recovery refs before retrying', () => {
  const { calls, output } = run({ failure: 'filter-branch' });
  assert.match(output, /ref state is unknown/i);
  assert.match(output, /inspect.*refs\/original.*before retrying/i);
  assert.ok(!calls.includes('reflog'));
  assert.ok(!calls.includes('gc'));
});
