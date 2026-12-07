'use strict';
const makeTempDir = require('./temp-dir.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const selector = path.resolve(__dirname, '../tools/test-changed.cjs');

test('changed tests follow nested and aliased imports, handle shared files and propagate failures', t => {
  const cwd = makeTempDir(path.join(os.tmpdir(), 'changed-tests-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), data);
  };
  const git = (...args) => execFileSync('git', args, { cwd });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // This fixture launches an independent Node test runner.
  const run = (...args) => spawnSync(process.execPath, [selector, ...args], { cwd, env, encoding: 'utf8' });
  git('init', '-q');
  write('src/main/entry.ts', "export * from '@shared/folder';");
  write('src/shared/folder/index.ts', "export * from '../leaf';");
  write('src/shared/leaf.ts', 'initial');
  write('test/related.test.cjs', "const load = require('./load-ts.cjs'); load('src/main/entry.ts');");
  write('test/load-ts.cjs', "module.exports = () => require('node:assert/strict').equal(require('node:fs').readFileSync('src/shared/leaf.ts','utf8'), 'initial');");
  write('test/unrelated.test.cjs', "const label = 'leaf';");
  write('test/named-reader.test.cjs', "for (const name of ['leaf']) require('node:fs').readFileSync(require('node:path').join('src/shared', `${name}.ts`));");
  write('test/reader.test.cjs', "require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/shared/leaf.ts'));");
  write('src/main/typeUser.ts', "import type { Leaf } from '../shared/leaf'; export type User = Leaf;");
  write('test/type-user.test.cjs', "require('./load-ts.cjs')('src/main/typeUser.ts');");
  write('package.json', '{}');
  write('tsconfig.json', '{}');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/fork/main', 'HEAD');
  write('src/shared/leaf.ts', 'planted break');
  const broken = run();
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stdout, /related\.test\.cjs/);
  assert.match(broken.stdout, /planted break/);
  const reasons = run('--list', '--why');
  assert.equal(reasons.status, 0, reasons.stderr);
  assert.match(reasons.stdout, /test\/reader\.test\.cjs\n  .*references.*leaf\.ts/);
  assert.match(reasons.stdout, /test\/named-reader\.test\.cjs/);
  assert.doesNotMatch(reasons.stdout, /type-user\.test\.cjs/);
  assert.doesNotMatch(broken.stdout, /unrelated\.test\.cjs/);
  write('test/new.test.cjs', '');
  const listed = run('--list', 'HEAD');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Selected 4 of 6/);
  assert.match(listed.stdout, /test\/new.test.cjs/);
  for (const shared of ['package.json', 'tsconfig.json', 'test/load-ts.cjs']) {
    fs.appendFileSync(path.join(cwd, shared), '\n');
    const fallback = run('--list');
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.ok(fallback.stdout.includes('full suite because of shared or removed file ' + shared));
    assert.match(fallback.stdout, /Selected 6 of 6/);
    git('restore', shared);
  }
  write('src/new.ts', 'export default 1;');
  const unmapped = run('--list');
  assert.equal(unmapped.status, 0, unmapped.stderr);
  assert.match(unmapped.stdout, /full suite because of no mapped test for src\/new.ts/);
  assert.match(unmapped.stdout, /Selected 6 of 6/);
});

test('clean and test-only diffs avoid probing tracked source paths', t => {
  const dir = makeTempDir(path.join(os.tmpdir(), 'changed-fast-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(path.join(cwd, 'test'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src/sentinel.ts'), '');
  fs.writeFileSync(path.join(cwd, 'test/a.test.cjs'), '');
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `
    const fs = require('node:fs');
    const exists = fs.existsSync;
    fs.existsSync = file => {
      if (require('node:path').basename(file) === 'sentinel.ts') throw Error('walked unchanged source');
      return exists(file);
    };
  `);
  const preview = () => execFileSync(process.execPath, ['--require', probe, selector, '--list', '--why', 'HEAD'], { cwd, encoding: 'utf8' });
  assert.match(preview(), /Selected 0 of 1/);
  fs.writeFileSync(path.join(cwd, 'test/b.test.cjs'), '');
  assert.match(preview(), /Selected 1 of 2 test files\ntest\/b.test.cjs\n  changed test/);
  fs.unlinkSync(path.join(cwd, 'test/a.test.cjs'));
  assert.match(preview(), /shared or removed file test\/a.test.cjs\nSelected 1 of 1/);
});
