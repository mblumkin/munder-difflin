'use strict';
const fs = require('node:fs');
const path = require('node:path').posix;
const { execFileSync, spawnSync } = require('node:child_process');
const ts = require('typescript');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const paths = (...args) => git(...args).split('\0').filter(Boolean);
const isTest = file => /^test\/[^/]+\.test\.cjs$/.test(file);

function select(changed, files, tests) {
  const sources = new Set(changed.filter(file => file.startsWith('src/')));
  const selected = new Set(changed.filter(isTest));
  const shared = changed.find(file => !files.has(file) || (!sources.has(file) && !isTest(file)));
  if (shared) return { tests, reason: 'shared or removed file ' + shared };
  if (!sources.size) return { tests: [...selected].sort() };

  const matched = new Set();
  const edges = new Map();
  function resolve(from, spec) {
    let base;
    if (spec.startsWith('.')) base = path.join(path.dirname(from), spec);
    else if (spec.startsWith('@shared/')) base = 'src/shared/' + spec.slice(8);
    else if (spec.startsWith('@/')) base = 'src/renderer/src/' + spec.slice(2);
    else return;
    for (const ext of ['', '.ts', '/index.ts', '.tsx', '.js', '.cjs', '.json', '/index.tsx', '/index.js']) {
      if (files.has(base + ext)) return base + ext;
    }
  }

  function dependencies(file) {
    if (edges.has(file)) return edges.get(file);
    const deps = new Set();
    const direct = new Set();
    let opaque = false;
    if (/\.(?:[cm]?js|tsx?)$/.test(file)) {
      const source = fs.readFileSync(file, 'utf8');
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        const child = resolve(file, fileName);
        if (child && child !== 'test/load-ts.cjs') deps.add(child);
      }
      if (file.startsWith('test/')) {
        const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
        const loaders = new Set();
        const knownPaths = new Map();
        const isLoader = node => ts.isCallExpression(node) && node.expression.text === 'require'
          && node.arguments[0]?.text?.endsWith('/load-ts.cjs');
        function visit(node) {
          if (ts.isVariableDeclaration(node) && node.initializer && isLoader(node.initializer)) loaders.add(node.name.text);
          if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
            const call = node.initializer;
            const [dir, ...parts] = call.arguments;
            if (['path.join', 'path.resolve'].includes(call.expression.getText(tree)) &&
                dir?.text === '__dirname' && parts.every(ts.isStringLiteralLike)) {
              knownPaths.set(node.name.text, path.join(path.dirname(file), ...parts.map(part => part.text)));
            }
          }
          if (ts.isCallExpression(node) && (loaders.has(node.expression.text) || isLoader(node.expression))) {
            const arg = node.arguments[0];
            if (arg && ts.isStringLiteralLike(arg)) deps.add(arg.text);
            else if (arg && knownPaths.has(arg.text)) deps.add(knownPaths.get(arg.text));
            else opaque = true;
          }
          // Some tests read the source text directly or transpile named files themselves.
          if (ts.isStringLiteralLike(node)) {
            for (const src of sources) {
              if (node.text === src || node.text === path.basename(src) ||
                  node.text === path.parse(src).name) direct.add(src);
            }
          }
          ts.forEachChild(node, visit);
        }
        visit(tree);
      }
    }
    const info = { deps, direct, opaque };
    edges.set(file, info);
    return info;
  }

  for (const test of tests) {
    const seen = new Set();
    function walk(file) {
      if (seen.has(file) || !files.has(file)) return;
      seen.add(file);
      if (sources.has(file)) { matched.add(file); selected.add(test); }
      const { deps, direct, opaque } = dependencies(file);
      if (opaque) selected.add(test);
      for (const src of direct) { matched.add(src); selected.add(test); }
      for (const dep of deps) walk(dep);
    }
    walk(test);
  }
  const unmapped = [...sources].find(src => !matched.has(src));
  return unmapped ? { tests, reason: 'no mapped test for ' + unmapped } : { tests: [...selected].sort() };
}

function main(args) {
  const list = args.includes('--list');
  const refs = args.filter(arg => arg !== '--list');
  if (refs.length > 1) throw new Error('usage: test:changed [--list] [base]');
  const base = refs.length ? git('rev-parse', '--verify', '--end-of-options', refs[0] + '^{tree}').trim()
    : git('merge-base', 'HEAD', 'fork/main').trim();
  const untracked = paths('ls-files', '--others', '--exclude-standard', '-z');
  const changed = [...new Set([...paths('diff', '--no-renames', '--name-only', '-z', base, '--'), ...untracked])];
  const files = new Set([...paths('ls-files', '-z'), ...untracked].filter(file => fs.existsSync(file)));
  const all = [...files].filter(isTest).sort();
  const result = select(changed, files, all);
  if (result.reason) console.log('Running full suite because of ' + result.reason);
  console.log('Selected ' + result.tests.length + ' of ' + all.length + ' test files');
  for (const file of result.tests) console.log(file);
  if (list || !result.tests.length) return 0;
  const child = spawnSync(process.execPath, ['--test', ...result.tests], { stdio: 'inherit' });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

process.exitCode = main(process.argv.slice(2));
