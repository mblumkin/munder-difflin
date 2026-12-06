'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { transformSync, buildSync } = require('esbuild');
const ts = require('typescript');
const load = require('./load-ts.cjs');
const root = path.join(__dirname, '..');
const component = name => path.join(root, 'src/renderer/src/components', name + '.tsx');

// Run the shipped component with the inbox's post-load state or a recording canvas.
// Only view dependencies and the host lifecycle are supplied here.
function view(name, dependencies, exported = name) {
  const { code } = transformSync(fs.readFileSync(component(name), 'utf8'),
    { loader: 'tsx', jsx: 'automatic', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => dependencies[id] ?? require(id));
  return mod.exports[exported];
}

function threadMarkup() {
  const question = { id: 'q', from: 'god', to: 'pam', conversation: 'thread', act: 'request',
    subject: 'Review', body: 'Which frame?', created_at: '2026-12-01T10:00:00Z' };
  const answer = { ...question, id: 'a', from: 'pam', to: 'god', act: 'inform', in_reply_to: 'q',
    body: 'Frame three. ./diagram.png ./clip.mp4', created_at: '2026-12-01T11:00:00Z' };
  const Panel = view('ThreadsPanel', {
    react: { ...React, useState: initial => [Array.isArray(initial) ? [question, answer] : initial, () => {}] },
    'react-i18next': { useTranslation: () => ({ t: key => key }) },
    './PixelPanel': { PixelPanel: ({ children }) => children },
    './PixelButton': { PixelButton: ({ children }) => React.createElement('button', {}, children) },
    '@/i18n/useDirection': { useRtl: () => false },
    '@/store/store': { useStore: pick => pick({ agents: [{ id: 'pam', cwd: '/repo' }, { id: 'god', cwd: '/repo' }] }) },
    '@/hooks/useWorkspaceImage': { useWorkspaceImage: () => ({ status: 'loading' }) }
  });
  return renderToStaticMarkup(React.createElement(Panel, { agentId: 'pam' }));
}

test('an expanded office thread shows the answer once and quotes the original question', () => {
  const html = threadMarkup();
  assert.equal(html.split('Frame three.').length - 1, 1, 'one copy of the reply');
  assert.equal(html.split('Which frame?').length - 1, 2, 'original question and its quotation');
});

// One media control from the shipped panel. `open` is the state after a click; `read` is what useWorkspaceImage
// returns. Records every file the control asked readBinary's hook for, and what its button's click does.
function mediaControl(asset, { open, read = { status: 'ready', url: 'blob:fixture', mime: '', size: 1 } }) {
  const reads = [];
  let flip;
  const MediaLink = view('ThreadsPanel', {
    react: { ...React, useState: initial => [initial === false ? open : initial, fn => { flip = fn; }] },
    'react-i18next': { useTranslation: () => ({ t: (key, o) => key + ' ' + JSON.stringify(o ?? {}) }) },
    './PixelPanel': { PixelPanel: ({ children }) => children },
    './PixelButton': { PixelButton: ({ children }) => children },
    '@/i18n/useDirection': { useRtl: () => false },
    '@/store/store': { useStore: pick => pick({ agents: [{ id: 'pam', cwd: '/repo', worktreePath: '/wt/pam' }] }) },
    '@/hooks/useWorkspaceImage': { useWorkspaceImage: (root, rel) => { reads.push(root + '|' + rel); return read; } }
  }, 'MediaLink');
  const props = { path: './shots/' + asset, from: 'pam' };
  const html = renderToStaticMarkup(React.createElement(MediaLink, props));
  // Every hook here is a stub, so the component runs as a plain call and its button can be pressed.
  MediaLink(props).props.children[0].props.onClick();
  return { html, reads, clickOpens: flip(open) };
}

for (const [asset, tag] of [['diagram.png', 'img'], ['clip.mp4', 'video']]) {
  test('thread previews ' + asset + ' from the sender worktree when activated', () => {
    assert.ok(threadMarkup().includes('>' + asset + '</button>'), asset + ' has a control in the thread');
    const closed = mediaControl(asset, { open: false });
    assert.deepEqual(closed.reads, [], 'nothing is read before activation');
    assert.equal(closed.clickOpens, true, 'a click opens the preview');
    const opened = mediaControl(asset, { open: true });
    assert.deepEqual(opened.reads, ['/wt/pam/shots|' + asset], 'read from the sender worktree, not its agent folder');
    assert.match(opened.html, new RegExp('<' + tag + ' src="blob:fixture"'), asset + ' is shown as ' + tag);
    const failed = mediaControl(asset, { open: true, read: { status: 'error', error: 'not found' } });
    assert.match(failed.html, /role="alert"[^>]*>threads\.mediaError [^<]*not found/, 'a failed read is shown');
  });
}

test('editing one queued message preserves its place and the next message', () => {
  const bundle = buildSync({ entryPoints: [path.join(root, 'src/renderer/src/store/store.ts')], write: false,
    bundle: true, platform: 'node', format: 'cjs', packages: 'external',
    alias: { '@': path.join(root, 'src/renderer/src'), '@shared': path.join(root, 'src/shared') } });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const { useStore } = mod.exports;
  const store = () => useStore.getState();
  store().enqueueMessage('pam', 'first');
  store().enqueueMessage('pam', 'second');
  const [first, second] = store().messageQueues.pam;
  store().updateQueuedMessage('pam', first.id, 'corrected');
  assert.deepEqual(store().messageQueues.pam.map(m => [m.id, m.text]), [[first.id, 'corrected'], [second.id, 'second']]);
});

test('choosing a portrait preserves the name typed in Add Agent', () => {
  const file = ts.createSourceFile('AddAgentModal.tsx', fs.readFileSync(component('AddAgentModal'), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let picker;
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === 'CharacterPicker') picker = node;
    ts.forEachChild(node, visit);
  }
  visit(file);
  const handler = picker.attributes.properties.find(p => p.name?.text === 'onPick').initializer.expression.getText(file);
  let current = 'Ada';
  const helper = path.join(root, 'src/shared/pickName.ts');
  const onPick = new Function('setCharacter', 'setName', 'nameAfterPick', 'nameChosen', 'return (' + handler + ')')(
    () => {}, val => { current = typeof val === 'function' ? val(current) : val; },
    fs.existsSync(helper) ? load('src/shared/pickName.ts').nameAfterPick : undefined, true);
  onPick('pam', 'Pam');
  assert.equal(current, 'Ada');
});

test('the current portrait stays visible while the painter loads', () => {
  let clears = 0;
  const context = { clearRect() { clears++; } };
  const effects = [];
  const Portrait = view('SpritePortrait', {
    react: { ...React, useRef: () => ({ current: { width: 32, height: 64, getContext: () => context } }),
      useSyncExternalStore: () => 1, useEffect: fn => effects.push(fn) },
    '@/scene/office/castRoster': { PORTRAIT_W: 16, PORTRAIT_H: 32 },
    '@/design/season': { useSeason: () => 'default' },
    '@/scene/office/avatarRegistry': { subscribeAvatars() {}, avatarsVersion: () => 1 }
  });
  renderToStaticMarkup(React.createElement(Portrait, { character: 'pam' }));
  const cleanups = effects.map(fn => fn());
  try { assert.equal(clears, 0, 'canvas cleared before the asynchronous painter was ready'); }
  finally { for (const cleanup of cleanups) cleanup?.(); }
});

test('an echoed send appears once while a later deliberate repeat remains visible', () => {
  const { mergeSent } = load('src/shared/inboxThread.ts');
  const sent = { id: 'one', text: 'Review this', ts: 1000, status: 'sent' };
  const cards = mergeSent([sent], [{ text: sent.text, ts: 1001 }, { text: sent.text, ts: 60000 }]);
  assert.deepEqual(cards.map(c => c.ts), [1000, 60000]);
});
