'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PtySubmitter } = require('./load-ts.cjs')('src/main/ptySubmit.ts');

for (const event of ['replacement', 'withdrawal']) {
  for (const phase of ['typing', 'pressing Return']) {
    test(event + ' during the screen probe before ' + phase, async () => {
      let pid = 11;
      let now = 1000;
      const writes = [];
      let interrupted = false;
      const submitter = new PtySubmitter({
        info: () => ({ pid, startedAt: pid, hasOutput: true, cols: 80, rows: 24 }),
        write: (_id, bytes) => { writes.push([pid, bytes]); return { ok: true }; },
        now: () => now, sleep: async ms => { now += ms; }, log() {},
        proof: {
          compactRunningSince: () => false, askOpen: () => false, activitySeen: () => false, eventSeen: () => false,
          promptSeen: () => writes.some(([, bytes]) => bytes === '\r')
        },
        probe: async () => {
          if (!interrupted && writes.length === (phase === 'typing' ? 0 : 1)) {
            interrupted = true;
            if (event === 'replacement') pid++;
            else submitter.withdraw('row');
          }
          return undefined;
        }
      });
      const result = await submitter.submit({ ptyId: 'p', agentId: 'w', provider: 'gemini',
        text: 'meeting notes', ref: 'row', source: 'queue' });
      assert.deepEqual(writes, phase === 'typing' ? [] : [[11, 'meeting notes']]);
      assert.equal(result.outcome, event === 'replacement' ? 'gone' : 'held');
      if (event === 'withdrawal') assert.equal(result.reason, 'withdrawn');
    });
  }
}
