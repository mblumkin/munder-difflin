'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const os = require('node:os');
const makeTempDir = require('./temp-dir.cjs');

// Run the panel's handlers with an in-memory buffer and deferred file IPC.
// Monaco and Electron are unnecessary for these editor actions.
const filename = 'src/renderer/src/ide/IdePanel.tsx';
const source = ts.createSourceFile(filename, fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), ts.ScriptTarget.Latest, true);
const panel = source.statements.find(node => node.name?.text === 'IdePanel');
function handlers(context, names) {
  const declarations = panel.body.statements.filter(s =>
    ts.isVariableStatement(s) && names.includes(s.declarationList.declarations[0].name.text));
  const input = declarations.map(d => d.getText(source)).join('\n');
  const js = ts.transpile(input, { target: ts.ScriptTarget.ES2022 });
  return Function(...Object.keys(context), js + '\nreturn { ' + names.join(',') + ' };')(...Object.values(context));
}

function editor(writeFile) {
  const rel = 'notes';
  const buffers = { current: { notes: { content: 'one', original: '', status: 'ready', saveState: 'idle' } } };
  const actions = handlers({
    editBuffersRef: buffers, setEditBuffers: fn => { buffers.current = fn(buffers.current); },
    useCallback: fn => fn, root: '/project', rootRef: { current: '/project' },
    window: { cth: { writeFile } }, refreshStatus() {}, setTimeout() {},
    pendingWrites: { current: new Map() }
  }, ['onEditChange', 'save']);
  return { save: () => actions.save(rel), edit: text => actions.onEditChange(rel, text), buffers };
}

test('successive saves serialize writes, including an edit back to the original', async (t) => {
  const dir = makeTempDir(path.join(os.tmpdir(), 'ide-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes');
  for (const latest of ['two', '']) {
    fs.writeFileSync(file, '');
    const writes = [];
    const ui = editor((_root, _rel, value) => new Promise(resolve => {
      writes.push(() => { fs.writeFileSync(file, value); resolve({ ok: true }); });
    }));
    const first = ui.save();
    ui.edit(latest);
    const second = ui.save();
    await new Promise(setImmediate);
    assert.equal(writes.length, 1);
    writes[0]();
    await first;
    await new Promise(setImmediate);
    assert.equal(writes.length, 2);
    writes[1]();
    assert.equal(await second, true);
    assert.equal(fs.readFileSync(file, 'utf8'), latest);
    assert.equal(ui.buffers.current.notes.original, latest);
  }
});

test('rejected IPC leaves Save available for retry', async () => {
  let attempts = 0;
  const ui = editor(async () => {
    if (++attempts === 1) throw new Error('disk unavailable');
    return { ok: true };
  });
  assert.equal(await ui.save(), false);
  assert.equal(ui.buffers.current.notes.saveState, 'error');
  assert.equal(await ui.save(), true);
  assert.equal(attempts, 2);
});

test('duplicate after closing an earlier copy opens another independent tab', () => {
  const original = { key: 'edit::notes', mode: 'edit', rel: 'notes' };
  const tabsRef = { current: [original] };
  const { duplicateTab } = handlers({
    useCallback: fn => fn, tabsRef, duplicateSerial: { current: 0 }, openHome() {},
    openTab(_mode, _rel, tab) {
      if (!tabsRef.current.some(t => t.key === tab.key)) tabsRef.current.push(tab);
    }
  }, ['duplicateTab']);
  duplicateTab(original.key);
  duplicateTab(original.key);
  tabsRef.current.splice(1, 1);
  duplicateTab(original.key);
  assert.equal(new Set(tabsRef.current.map(t => t.key)).size, 3);
});
