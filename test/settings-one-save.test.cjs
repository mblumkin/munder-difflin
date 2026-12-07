'use strict';

// A1: one Save button. Settings used to persist three different ways — toggles
// wrote on click, some sections had their own Save, a couple of fields saved on
// blur — and nothing told the user which kind they were looking at.
//
// SettingsModal is a 2000-line TSX with a wide import graph, so these read the
// source rather than mounting it. That is the existing house pattern for this
// file, and it holds the RULE, which is what actually regressed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const MODAL = read('src/renderer/src/components/SettingsModal.tsx');

test('there is exactly one writer of config in the whole modal', () => {
  const calls = MODAL.match(/window\.cth\.updateConfig\(/g) ?? [];
  assert.equal(calls.length, 1,
    `${calls.length} updateConfig calls — every setting must go through saveAll`);
});

test('the one writer is saveAll, and it sends a single merged patch', () => {
  const i = MODAL.indexOf('const saveAll');
  assert.ok(i > 0, 'saveAll is gone');
  const body = MODAL.slice(i, MODAL.indexOf('\n  };', i));
  assert.match(body, /window\.cth\.updateConfig\(patch\)/,
    'saveAll must write one patch, not several calls');
  for (const part of ['maxTurnsPatch()', 'budgetPatch()', 'draft.commit(base,']) {
    assert.ok(body.includes(part), `saveAll does not include ${part}`);
  }
});

test('toggles stage their change instead of writing it', () => {
  // The specific toggles that used to persist the instant you clicked them.
  for (const key of ['strongKeepalive', 'autoMode', 'orchestratorMaySpawn',
                     'semanticMemory', 'autoUpdate', 'telemetryEnabled']) {
    const re = new RegExp(`stage\\(\\{ ${key}:`);
    assert.match(MODAL, re, `${key} is not staged`);
  }
});

test('closing with staged changes asks first, instead of dropping them', () => {
  assert.match(MODAL, /const requestClose/, 'no close guard');
  const i = MODAL.indexOf('const requestClose');
  const body = MODAL.slice(i, i + 300);
  assert.match(body, /dirty/, 'the guard does not check for staged changes');
  assert.match(body, /window\.confirm/, 'the guard does not actually ask');
  // And the footer button must use it, not raw onClose.
  assert.match(MODAL, /onClick=\{requestClose\}/, 'the footer Close bypasses the guard');
});

test('the footer offers Save, and it is the only Save left in the modal', () => {
  assert.match(MODAL, /onClick=\{\(\) => void saveAll\(\)\}/, 'no footer Save');
  // The per-section Save buttons this replaced are gone.
  assert.doesNotMatch(MODAL, /onClick=\{saveBudget\}/, 'the budget Save button is back');
  assert.doesNotMatch(MODAL, /onBlur=\{\(\) => void saveMaxTurns\(\)\}/, 'maxTurns saves on blur again');
});

// --- the two deliberate exceptions ------------------------------------------

test('API keys save through the page draft in Keys & Secrets', () => {
  // Upstream 0.6.0 moved keys out of AiEnginesSettings: an edit is a draft task
  // that the footer Save runs (settings/KeysSecretsSection.tsx).
  const keys = read('src/renderer/src/components/settings/KeysSecretsSection.tsx');
  assert.match(keys, /draft\?\.setTask\(keyTaskId\(/, 'the key save left the page draft');
  assert.match(MODAL, /draft\.setTask\(keyTaskId\('openai'\)/, 'the voice key left the page draft');
});

test('Free Flow still saves immediately: it arms a global hotkey', () => {
  // Staging it would leave main's hotkey and the checkbox disagreeing until
  // someone pressed Save.
  assert.match(MODAL, /window\.cth\.freeflowSetConfig\(/, 'freeflow no longer persists on its own');
});

// --- A2: Connections tidying -------------------------------------------------

test('the section heading is defined once, not written out seventeen times', () => {
  // Upstream 0.6.0: the styles live once in the Settings kit (settings/classicChrome.ts).
  assert.match(read('src/renderer/src/components/settings/classicChrome.ts'), /^\s+sectionHead: CLASSIC_HEAD,/m);
  assert.match(MODAL, /settingsKit/);
  const inline = MODAL.match(/fontFamily: 'var\(--cth-font-display\)', fontSize: 8, lineHeight: '12px',/g) ?? [];
  assert.equal(inline.length, 0, `${inline.length} inline copies remain — only the kit should define it`);
});

test('the divider between Connections sections is defined once too', () => {
  assert.match(MODAL, /rule: sectionRule/);
  const inline = MODAL.match(/\{\{ height: 2, background: 'var\(--cth-ink-300\)' \}\}/g) ?? [];
  assert.equal(inline.length, 0, 'an inline divider survived the extraction');
});

test('no integration was removed from Connections', () => {
  // The founder was explicit: nothing is deleted from this tab.
  // Upstream 0.6.0 moved the tab into settings/ConnectionsSection.tsx.
  const conn = read('src/renderer/src/components/settings/ConnectionsSection.tsx');
  for (const re of [/t\('settings\.conn\.slack\./, /webhook/i]) {
    assert.match(conn, re, `${re} vanished from the Connections tab`);
  }
  assert.match(conn, /slackStart|slackStop/, 'the Slack lifecycle controls are gone');
});

const ts = require('typescript');
const loadTs = require('./load-ts.cjs');
const { createSettingsDraft } = loadTs('src/renderer/src/components/settings/draftStore.ts');

test('Auto mode changed during Save stays staged for the next config write', async () => {
  // Exercise the modal's stage and save handlers with a held updateConfig.
  const source = ts.createSourceFile('SettingsModal.tsx', MODAL, ts.ScriptTarget.Latest, true);
  const modal = source.statements.find(s => s.name?.text === 'SettingsModal');
  const declarations = modal.body.statements.filter(s => ts.isVariableStatement(s) &&
    ['stage', 'saveAll'].includes(s.declarationList.declarations[0].name.text));
  const js = ts.transpile(declarations.map(d => d.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
  const draft = createSettingsDraft();
  let pending = {};
  let stored = {};
  let release;
  const window = { cth: { updateConfig: patch => new Promise(resolve => {
    release = () => { stored = { ...stored, ...patch }; resolve(); };
  }) } };
  const noop = () => {};
  function render() {
    const ctx = {
      pending, draft, window, autoCompactPending: null, formPatchKey: '', formBase: {},
      setPending: change => { pending = typeof change === 'function' ? change(pending) : change; },
      maxTurnsPatch: () => ({}), budgetPatch: () => ({}), setSaveBad: noop,
      setSaveBusy: noop, setSaveNote: noop, setAutoCompactPending: noop, setTimeout: noop, t: noop
    };
    return Function(...Object.keys(ctx), js + '\nreturn { stage, saveAll };')(...Object.values(ctx));
  }
  render().stage({ autoMode: true });
  const first = render().saveAll();
  render().stage({ autoMode: false });
  release();
  await first;
  assert.equal(stored.autoMode, true);
  assert.equal(Object.keys(pending).length > 0 || draft.dirty(), true);
  const second = render().saveAll();
  release();
  await second;
  assert.equal(stored.autoMode, false);
  assert.equal(Object.keys(pending).length > 0 || draft.dirty(), false);
});

test('a connection replacement and addition during a config write wait for the next Save', async () => {
  const draft = createSettingsDraft();
  const ran = [];
  draft.setTask('connection', async () => { ran.push('original'); });
  let release;
  const first = draft.commit({}, () => new Promise(resolve => { release = resolve; }));
  draft.setTask('connection', async () => { ran.push('replacement'); });
  draft.setTask('key', async () => { ran.push('new key'); });
  release();
  assert.equal((await first).ok, true);
  assert.deepEqual(ran, ['original']);
  assert.deepEqual(draft.taskIds(), ['connection', 'key']);
  assert.equal((await draft.commit({}, async () => {})).ok, true);
  assert.deepEqual(ran, ['original', 'replacement', 'new key']);
  assert.equal(draft.dirty(), false);
});

function settingsHandler(source, component, name, ctx) {
  const tree = ts.createSourceFile('settings.tsx', source, ts.ScriptTarget.Latest, true);
  const fn = tree.statements.find(s => s.name?.text === component);
  const decl = fn.body.statements.find(s => ts.isVariableStatement(s) &&
    s.declarationList.declarations[0].name.text === name);
  const js = ts.transpile(decl.getText(tree), { target: ts.ScriptTarget.ES2022 });
  return Function(...Object.keys(ctx), js + '\nreturn ' + name)(...Object.values(ctx));
}

for (const [key, handler, value, saved] of [
  ['notifications', 'toggleNotifications', 'notifications', 'notificationsSaved'],
  ['openLastHiveOnLaunch', 'toggleOpenLastHive', 'openLastHive', 'openLastHiveSaved']
]) test(key + ' toggled back during a save persists on the following save', async () => {
  const draft = createSettingsDraft();
  let stored = false;
  function toggle(saveBusy) {
    settingsHandler(MODAL, 'SettingsModal', handler, {
      draft, saveBusy, [saved]: stored, [value]: draft.value(key, stored)
    })();
  }
  toggle(false);
  let release;
  const first = draft.commit({}, patch => new Promise(resolve => {
    release = () => { stored = patch[key]; resolve(); };
  }));
  toggle(true);
  release();
  await first;
  assert.equal(stored, true);
  assert.equal(draft.value(key, stored), false);
  assert.equal(draft.dirty(), true);
  await draft.commit({}, async patch => { stored = patch[key]; });
  assert.equal(stored, false);
  assert.equal(draft.dirty(), false);
});

test('an earlier secret write keeps the newer secret visible and staged', async () => {
  const source = read('src/renderer/src/components/settings/ServiceConnections.tsx');
  const draft = createSettingsDraft();
  let editor = { secret: 'first', isNew: false, hasSecret: false };
  const writes = [];
  let release;
  const saveTask = settingsHandler(source, 'useConnectionDraft', 'saveTask', {
    validate: () => null, idOf: () => 'test', recordOf: () => ({}),
    integrationsClient: { save: (_record, secret) => new Promise(resolve => {
      writes.push(secret); release = () => resolve({ ok: true });
    }) },
    recordConnTest() {}, onSaved() {}, setDraft: update => { editor = update(editor); }
  });
  draft.setTask('conn:test', saveTask(editor));
  const first = draft.commit({}, async () => {});
  await new Promise(setImmediate);
  editor = { ...editor, secret: 'second' };
  draft.setTask('conn:test', saveTask(editor));
  release();
  await first;
  assert.equal(editor.secret, 'second');
  assert.equal(draft.dirty(), true);
  const second = draft.commit({}, async () => {});
  await new Promise(setImmediate);
  release();
  await second;
  assert.deepEqual(writes, ['first', 'second']);
  assert.equal(editor.secret, '');
  assert.equal(draft.dirty(), false);
});
