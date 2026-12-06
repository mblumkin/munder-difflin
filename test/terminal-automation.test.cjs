'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const {
  canAutomateTerminal,
  appendUnsubmittedTerminalText,
  opensInteractiveTerminalUi,
  shouldFollowTerminalOutput,
  terminalAutomationBlock,
  terminalAutomationBlockedUntil,
  isStaleTerminalPicker,
  STALE_PICKER_MS
} = loadTs('src/renderer/src/components/terminalAutomation.ts');

test('interactive provider commands pause queue automation', () => {
  assert.equal(opensInteractiveTerminalUi('/model'), true);
  assert.equal(opensInteractiveTerminalUi(' /provider '), true);
  assert.equal(opensInteractiveTerminalUi('/compact'), false);
  assert.equal(opensInteractiveTerminalUi('implement this'), false);
});

test('a command with an argument opens no picker to wait for', () => {
  // Only the BARE command opens a picker. `/model sonnet` applies the argument
  // and returns to the prompt, leaving no UI to close — but the picker latch is
  // cleared only by an Enter/Escape/Ctrl-C in that terminal, so latching here
  // wedged the agent's message queue permanently. Matching on the first token
  // alone is what caused it.
  assert.equal(opensInteractiveTerminalUi('/model sonnet'), false);
  assert.equal(opensInteractiveTerminalUi('/permissions allow'), false);
  assert.equal(opensInteractiveTerminalUi(' /provider anthropic '), false);
});

test('terminal automation waits for user drafts and interactive states', () => {
  const ready = { exited: false, pickerOpen: false, inputDirty: false, settleUntil: 0 };
  assert.equal(canAutomateTerminal(ready, 100), true);
  assert.equal(canAutomateTerminal({ ...ready, inputDirty: true }, 100), false);
  assert.equal(canAutomateTerminal({ ...ready, pickerOpen: true }, 100), false);
  assert.equal(canAutomateTerminal({ ...ready, exited: true }, 100), false);
  assert.equal(canAutomateTerminal({ ...ready, settleUntil: 101 }, 100), false);
});

test('main watchdog receives the same draft and picker block deadlines', () => {
  const at = 1_000_000;
  const ready = { exited: false, pickerOpen: false, inputDirty: false, settleUntil: 0 };
  assert.equal(terminalAutomationBlockedUntil(ready, at), 0);
  assert.equal(terminalAutomationBlockedUntil({ ...ready, inputDirty: true, inputDirtyAt: at }, at + 1), Number.MAX_SAFE_INTEGER);
  assert.equal(terminalAutomationBlockedUntil({ ...ready, pickerOpen: true, pickerOpenedAt: at }, at + 1), at + STALE_PICKER_MS);
  assert.equal(terminalAutomationBlockedUntil({ ...ready, pickerOpen: true, pickerOpenedAt: at,
    inputDirty: true, inputDirtyAt: at + 100 }, at + 101), Number.MAX_SAFE_INTEGER);
  assert.equal(terminalAutomationBlockedUntil({ ...ready, settleUntil: at + 300 }, at + 1), at + 300);
  // A draft holds at any age since upstream 0.6.0 (it used to expire after half an hour).
  assert.equal(terminalAutomationBlockedUntil({ ...ready, inputDirty: true, inputDirtyAt: at }, at + 1e9), Number.MAX_SAFE_INTEGER);
});

test('a dropped path joins the unsent prompt and blocks main wake even without a keyboard event', () => {
  const at = 1_000_000;
  const draft = { lineBuf: 'please inspect ', inputDirty: true, inputDirtyAt: at - 100 };
  appendUnsubmittedTerminalText(draft, '/tmp/a\\ b.png ', at);
  assert.equal(draft.lineBuf, 'please inspect /tmp/a\\ b.png ');
  assert.equal(draft.inputDirty, true);
  assert.equal(draft.inputDirtyAt, at);
  const block = terminalAutomationBlockedUntil({ exited: false, pickerOpen: false,
    inputDirty: draft.inputDirty, inputDirtyAt: draft.inputDirtyAt, settleUntil: 0 }, at);
  assert.equal(block, Number.MAX_SAFE_INTEGER);
});

test('a draft holds delivery at any age (upstream 0.6.0: an expired draft fused with the queued message)', () => {
  const typedAt = 1_000_000;
  const draft = {
    exited: false, pickerOpen: false, inputDirty: true,
    settleUntil: 0, inputDirtyAt: typedAt
  };
  // Fresh draft: the user is mid-sentence, automation must not type over it.
  assert.equal(canAutomateTerminal(draft, typedAt + 1), false);
  // Half an hour later it still holds: settleDraft, not a timer, clears a phantom draft.
  assert.equal(canAutomateTerminal(draft, typedAt + 1_800_000), false);
  // A draft with no timestamp keeps the old never-expires behavior.
  assert.equal(canAutomateTerminal({ ...draft, inputDirtyAt: undefined }, typedAt + 1e9), false);
});

test('an abandoned picker stops blocking delivery once it goes stale', () => {
  const openedAt = 1_000_000;
  const picker = {
    exited: false, pickerOpen: true, inputDirty: false,
    settleUntil: 0, pickerOpenedAt: openedAt
  };
  // While it is plausibly still open, automation must not type into the menu.
  assert.equal(canAutomateTerminal(picker, openedAt + 1), false);
  assert.equal(isStaleTerminalPicker(picker, openedAt + 1), false);
  // The latch is cleared only by Enter/Escape/Ctrl-C typed into that terminal.
  // A picker closed any other way left it set forever and the agent's queue
  // never drained again, so the block HAS to expire.
  assert.equal(isStaleTerminalPicker(picker, openedAt + STALE_PICKER_MS), true);
  assert.equal(canAutomateTerminal(picker, openedAt + STALE_PICKER_MS), true);
  assert.equal(terminalAutomationBlock(picker, openedAt + STALE_PICKER_MS), null);
  // No timestamp ⇒ the old never-expires behavior, so nothing silently changes
  // for a state recorded before this field existed.
  assert.equal(canAutomateTerminal({ ...picker, pickerOpenedAt: undefined }, openedAt + 1e9), false);
});

test('automation block reports why delivery is held', () => {
  const ready = { exited: false, pickerOpen: false, inputDirty: false, settleUntil: 0 };
  assert.equal(terminalAutomationBlock(ready, 100), null);
  assert.equal(terminalAutomationBlock({ ...ready, exited: true }, 100), 'exited');
  assert.equal(terminalAutomationBlock({ ...ready, pickerOpen: true }, 100), 'picker');
  assert.equal(terminalAutomationBlock({ ...ready, inputDirty: true }, 100), 'draft');
  assert.equal(terminalAutomationBlock({ ...ready, settleUntil: 101 }, 100), 'settling');
  // A picker outranks a draft: both are true while a slash menu is open.
  assert.equal(
    terminalAutomationBlock({ ...ready, pickerOpen: true, inputDirty: true }, 100),
    'picker'
  );
});

test('the user owns the prompt for a long time before automation takes it', () => {
  // Half an hour, both blocks. A 60s window fired while the user had merely
  // paused to think; treating a live draft as abandoned is the expensive
  // mistake, and parking a queued message a while longer is the cheap one.
  assert.equal(STALE_PICKER_MS, 1_800_000);

  const at = 1_000_000;
  const ready = { exited: false, pickerOpen: false, inputDirty: false, settleUntil: 0 };
  const draft = { ...ready, inputDirty: true, inputDirtyAt: at };
  const picker = { ...ready, pickerOpen: true, pickerOpenedAt: at };

  // Ten minutes in, both still belong to the user.
  assert.equal(canAutomateTerminal(draft, at + 600_000), false);
  assert.equal(canAutomateTerminal(picker, at + 600_000), false);

  // Past the window a picker gives way (automation never closes the user's menu).
  // A draft does not: since upstream 0.6.0 it holds until the line reads empty,
  // because typing after it fused the two into one prompt.
  assert.equal(canAutomateTerminal(draft, at + 1_800_000), false);
  assert.equal(canAutomateTerminal(picker, at + STALE_PICKER_MS), true);
});

test('terminal output follows only when already at the bottom', () => {
  assert.equal(shouldFollowTerminalOutput(100, 100), true);
  assert.equal(shouldFollowTerminalOutput(99, 100), true);
  assert.equal(shouldFollowTerminalOutput(80, 100), false);
});
