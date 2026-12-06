const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { transformSync } = require('esbuild');
const i18next = require('i18next');
const { I18nextProvider } = require('react-i18next');

const root = path.resolve(__dirname, '..');
const components = 'src/renderer/src/components/';
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('both setup flows include the bundled help', () => {
  for (const name of ['AddAgentModal', 'AiEnginesSettings']) {
    const source = read(components + name + '.tsx');
    assert.ok(/<LocalModelHelp\s*\/>/.test(source), name + ' must show offline help');
    assert.doesNotMatch(source, /OSS_BLOG_LINKS/);
  }
});

test('bundled guides render offline for every supported locale', async () => {
  const filename = components + 'LocalModelHelp.tsx';
  const { code } = transformSync(read(filename), { loader: 'tsx', jsx: 'automatic', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, createRequire(path.join(root, filename)));
  const locales = 'src/renderer/src/i18n/locales/';
  for (const file of fs.readdirSync(path.join(root, locales)).filter(f => f.endsWith('.json'))) {
    const lang = file.slice(0, -5);
    const strings = JSON.parse(read(locales + file));
    const i18n = i18next.createInstance();
    await i18n.init({ lng: lang, resources: { [lang]: { translation: strings } } });
    const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n },
      React.createElement(mod.exports.LocalModelHelp)));
    assert.equal((html.match(/<details>/g) || []).length, 2, lang);
    assert.match(html, /ollama pull/);
    assert.match(html, /localhost:11434\/v1/);
    assert.ok(strings.aiEngines.localSetup && strings.aiEngines.macSetup, lang);
    assert.doesNotMatch(html, /<a\b|href=|aiEngines\./);
  }
});

test('desktop cannot request or read a cached sponsored hero', () => {
  for (const file of ['src/main/index.ts', 'src/preload/index.ts']) {
    assert.ok(!/hero:payload|heroPayload|loadHero|hero\.json/.test(read(file)), file + ' still exposes the hero');
  }
});

test('distribution metadata omits the commercial homepage and retains art credit', () => {
  assert.doesNotMatch(JSON.parse(read('package.json')).homepage || '', /munderdiffl\.in|harnessmd\.com/);
  assert.doesNotMatch(read('README.md'), /^## Munder Difflin Pro$/m);
  assert.match(read('README.md'), /LimeZu/);
});
