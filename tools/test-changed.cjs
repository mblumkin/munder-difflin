'use strict';
const fs = require('node:fs');
const path = require('node:path').posix;
const { execFileSync, spawnSync } = require('node:child_process');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const paths = (...args) => git(...args).split('\0').filter(Boolean);
const isTest = file => /^test\/[^/]+\.test\.cjs$/.test(file);

function select(changed, untracked, tests) {
  const sources = new Set(changed.filter(file => file.startsWith('src/')));
  const selected = new Set(changed.filter(isTest));
  const reasons = new Map([...selected].map(test => [test, new Set(['changed test'])]));
  function include(test, reason) {
    selected.add(test);
    if (!reasons.has(test)) reasons.set(test, new Set());
    reasons.get(test).add(reason);
  }
  const shared = changed.find(file => isTest(file) ? !tests.includes(file) : !sources.has(file) || !fs.existsSync(file));
  if (shared) return { tests, reason: 'shared or removed file ' + shared };
  if (!sources.size) return { tests: [...selected].sort(), reasons };

  const ts = require('typescript');
  const files = new Set([...paths('ls-files', '-z'), ...untracked].filter(file => fs.existsSync(file)));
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
    const direct = new Map();
    let opaque = false;
    if (/\.(?:[cm]?js|tsx?)$/.test(file)) {
      const source = fs.readFileSync(file, 'utf8');
      // load-ts walks the requires emitted by TypeScript. Type-only imports
      // disappear before that loader sees them.
      const runtime = /\.tsx?$/.test(file) && !file.endsWith('.d.ts')
        ? ts.transpileModule(source, { fileName: file, compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX
        } }).outputText : source;
      for (const { fileName } of ts.preProcessFile(runtime, true, true).importedFiles) {
        const child = resolve(file, fileName);
        if (child && child !== 'test/load-ts.cjs') deps.add(child);
      }
      if (file.startsWith('test/')) {
        const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
        const loaders = new Set();
        const knownPaths = new Map();
        const isLoader = node => ts.isCallExpression(node) && node.expression.text === 'require'
          && node.arguments[0]?.text?.endsWith('/load-ts.cjs');
        const filenameSuffixes = new Set();
        const stems = new Set();
        function visit(node) {
          if (ts.isTemplateExpression(node) && node.templateSpans.length === 1 &&
              node.head.text === '') filenameSuffixes.add(node.templateSpans[0].literal.text);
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
            stems.add(node.text);
            for (const src of sources) {
              if (node.text === src || node.text === path.basename(src) ||
                  (node.text.startsWith('.') && path.join(path.dirname(file), node.text) === src)) direct.set(src, node.text);
            }
          }
          ts.forEachChild(node, visit);
        }
        visit(tree);
        // Some tests build filenames from a list of module names and a suffix.
        for (const src of sources) {
          const { name, ext } = path.parse(src);
          if (filenameSuffixes.has(ext) && stems.has(name) && !direct.has(src)) direct.set(src, name + ext);
        }
      }
    }
    const info = { deps, direct, opaque };
    edges.set(file, info);
    return info;
  }

  for (const test of tests) {
    const seen = new Set();
    function walk(file, parent) {
      if (seen.has(file) || !files.has(file)) return;
      seen.add(file);
      if (sources.has(file)) { matched.add(file); include(test, parent + ' loads ' + file); }
      const { deps, direct, opaque } = dependencies(file);
      if (opaque) include(test, 'dynamic load in ' + file);
      for (const [src, literal] of direct) {
        matched.add(src);
        include(test, file + ' references ' + JSON.stringify(literal) + ' for ' + src);
      }
      for (const dep of deps) walk(dep, file);
    }
    walk(test);
  }
  const unmapped = [...sources].find(src => !matched.has(src));
  return unmapped ? { tests, reason: 'no mapped test for ' + unmapped } : { tests: [...selected].sort(), reasons };
}

function main(args) {
  const list = args.includes('--list');
  const why = args.includes('--why');
  const refs = args.filter(arg => arg !== '--list' && arg !== '--why');
  if (refs.length > 1) throw new Error('usage: test:changed [--list] [--why] [base]');
  const base = refs.length ? git('rev-parse', '--verify', '--end-of-options', refs[0] + '^{tree}').trim()
    : git('merge-base', 'HEAD', 'fork/main').trim();
  const untracked = paths('ls-files', '--others', '--exclude-standard', '-z');
  const changed = [...new Set([...paths('diff', '--no-renames', '--name-only', '-z', base, '--'), ...untracked])];
  const testGlob = ':(top,glob)test/*.test.cjs';
  const deleted = new Set(paths('ls-files', '--deleted', '-z', '--', testGlob));
  const trackedTests = paths('ls-files', '-z', '--', testGlob).filter(file => !deleted.has(file));
  const all = [...new Set([...trackedTests, ...untracked.filter(isTest)])].sort();
  const result = select(changed, untracked, all);
  if (result.reason) console.log('Running full suite because of ' + result.reason);
  console.log('Selected ' + result.tests.length + ' of ' + all.length + ' test files');
  for (const file of result.tests) {
    console.log(file);
    if (why) for (const reason of result.reason ? [result.reason] : result.reasons.get(file)) console.log('  ' + reason);
  }
  if (list || !result.tests.length) return 0;
  const child = spawnSync(process.execPath, ['--test', ...result.tests], { stdio: 'inherit' });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

process.exitCode = main(process.argv.slice(2));
