'use strict';
const makeTempDir = require('./temp-dir.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { CostLedgerTotals } = loadTs('src/main/costLifetime.ts');

/** One ledger row in the exact shape appendCostLedger writes. */
function row(agent, session, usd) {
  return JSON.stringify({
    agent_id: agent, session_id: session, ts: 0,
    input: 0, output: 0, cache_read: 0, cache_creation: 0, model: '', usd
  });
}

function ledgerWith(lines) {
  const dir = makeTempDir(path.join(os.tmpdir(), 'md-cost-'));
  const p = path.join(dir, 'cost-ledger.jsonl');
  fs.writeFileSync(p, lines.length ? `${lines.join('\n')}\n` : '');
  return p;
}

async function totalsFor(lines) {
  const t = new CostLedgerTotals();
  await t.refreshFully(ledgerWith(lines));
  return t;
}

test('no reset: lifetime is simply the last cumulative value', async () => {
  const t = await totalsFor([row('a', 's1', 1), row('a', 's1', 5), row('a', 's1', 9.25)]);
  assert.equal(t.usdFor('a'), 9.25);
});

test('one reset: the pre-reset peak is added to the open segment', async () => {
  // climbs to 20, restarts at 0, climbs to 3  ->  23, not 3
  const t = await totalsFor([
    row('a', 's1', 8), row('a', 's1', 20),
    row('a', 's1', 0), row('a', 's1', 3)
  ]);
  assert.equal(t.usdFor('a'), 23);
});

test('several resets in one session all accumulate', async () => {
  const t = await totalsFor([
    row('a', 's1', 10), row('a', 's1', 0),
    row('a', 's1', 7), row('a', 's1', 0),
    row('a', 's1', 2)
  ]);
  assert.equal(t.usdFor('a'), 19);
});

test('a sub-dollar reset still counts (a $1 threshold would miss this)', async () => {
  // Both of these occur in the live ledger: 0.92 -> 0.00 and 0.73 -> 0.00.
  const t = await totalsFor([
    row('a', 's1', 0.92), row('a', 's1', 0), row('a', 's1', 0.4)
  ]);
  assert.equal(Number(t.usdFor('a').toFixed(4)), 1.32);
});

test('the reset keeps the SAME session_id, which is the whole bug', async () => {
  const t = await totalsFor([row('a', 'same', 30), row('a', 'same', 0), row('a', 'same', 1)]);
  assert.equal(t.usdFor('a'), 31);
});

test('separate sessions for one agent sum together', async () => {
  const t = await totalsFor([row('a', 's1', 4), row('a', 's2', 6)]);
  assert.equal(t.usdFor('a'), 10);
});

test('agents are kept apart, and floorTotal sums the floor', async () => {
  const t = await totalsFor([
    row('a', 's1', 10), row('a', 's1', 0), row('a', 's1', 1),
    row('b', 's2', 5)
  ]);
  assert.equal(t.usdFor('a'), 11);
  assert.equal(t.usdFor('b'), 5);
  assert.equal(t.floorTotal(), 16);
});

test('an unknown agent is 0 once warm, and null before any fold', async () => {
  const cold = new CostLedgerTotals();
  assert.equal(cold.usdFor('nobody'), null, 'cold must not claim $0 as fact');
  assert.equal(cold.ready, false);
  const t = await totalsFor([row('a', 's1', 1)]);
  assert.equal(t.ready, true);
  assert.equal(t.usdFor('nobody'), 0);
});

test('INCREMENTAL: folding in two passes equals folding in one', async () => {
  const first = [row('a', 's1', 8), row('a', 's1', 20)];
  const rest = [row('a', 's1', 0), row('a', 's1', 3)];

  const p = ledgerWith(first);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 20);

  fs.appendFileSync(p, `${rest.join('\n')}\n`);
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 23, 'appended lines must fold onto existing state');

  const oneShot = await totalsFor([...first, ...rest]);
  assert.equal(t.usdFor('a'), oneShot.usdFor('a'));
});

test('INCREMENTAL: a half-written trailing line is not lost or double counted', async () => {
  const p = ledgerWith([row('a', 's1', 5)]);
  const partial = row('a', 's1', 11);
  fs.appendFileSync(p, partial.slice(0, 20)); // torn mid-write, no newline

  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 5, 'the torn line must not be parsed');

  fs.appendFileSync(p, `${partial.slice(20)}\n`); // writer finishes the line
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 11, 'the completed line must be folded exactly once');
});

test('re-reading an unchanged ledger does not double count', async () => {
  const p = ledgerWith([row('a', 's1', 10), row('a', 's1', 0), row('a', 's1', 4)]);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  await t.refreshFully(p);
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 14);
});

test('truncation rebuilds from scratch instead of going negative', async () => {
  const p = ledgerWith([row('a', 's1', 10), row('a', 's1', 25)]);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 25);

  fs.writeFileSync(p, `${row('a', 's1', 2)}\n`); // truncated: smaller than the offset
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 2, 'stale offset must not survive a truncation');
});

test('monthly archives fold before the active ledger without losing a reset across the boundary', async () => {
  const dir = makeTempDir(path.join(os.tmpdir(), 'md-cost-archives-'));
  const active = path.join(dir, 'cost-ledger.jsonl');
  fs.writeFileSync(path.join(dir, 'cost-ledger.2026-10-31.jsonl'), `${row('a', 's1', 8)}\n${row('a', 's1', 20)}\n`);
  fs.writeFileSync(active, `${row('a', 's1', 0)}\n${row('a', 's1', 3)}\n`);

  const t = new CostLedgerTotals();
  await t.refreshFully(active);
  const unsplit = await totalsFor([row('a', 's1', 8), row('a', 's1', 20), row('a', 's1', 0), row('a', 's1', 3)]);
  assert.equal(t.usdFor('a'), unsplit.usdFor('a'));
  assert.equal(t.usdFor('a'), 23);
});

test('an already-folded active ledger is not double counted when it becomes an archive', async () => {
  const dir = makeTempDir(path.join(os.tmpdir(), 'md-cost-rotate-read-'));
  const active = path.join(dir, 'cost-ledger.jsonl');
  fs.writeFileSync(active, `${row('a', 's1', 8)}\n${row('a', 's1', 20)}\n`);
  const t = new CostLedgerTotals();
  await t.refreshFully(active);
  fs.renameSync(active, path.join(dir, 'cost-ledger.2026-11-10.jsonl'));
  fs.writeFileSync(active, `${row('a', 's1', 0)}\n${row('a', 's1', 3)}\n`);
  await t.refreshFully(active);
  assert.equal(t.usdFor('a'), 23);
});

test('a large archive is folded over multiple capped passes before the active tail', async () => {
  const dir = makeTempDir(path.join(os.tmpdir(), 'md-cost-large-archive-'));
  const active = path.join(dir, 'cost-ledger.jsonl');
  const archive = path.join(dir, 'cost-ledger.2026-11-09.jsonl');
  const line = row('a', 's1', 7);
  const count = Math.ceil((8 * 1024 * 1024 + 1) / (line.length + 1));
  fs.writeFileSync(archive, `${Array(count).fill(line).join('\n')}\n`);
  fs.writeFileSync(active, `${row('a', 's1', 0)}\n${row('a', 's1', 0.3)}\n`);

  const t = new CostLedgerTotals();
  await t.refreshFully(active);
  assert.equal(t.usdFor('a'), 7.3);
});

test('malformed and empty lines are skipped, not fatal', async () => {
  const p = ledgerWith([row('a', 's1', 3)]);
  fs.appendFileSync(p, '\nnot json at all\n{"agent_id":null}\n');
  fs.appendFileSync(p, `${row('a', 's1', 7)}\n`);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 7);
});

test('a missing ledger leaves the last good totals in place', async () => {
  const p = ledgerWith([row('a', 's1', 9)]);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  await t.refresh(path.join(path.dirname(p), 'does-not-exist.jsonl'));
  assert.equal(t.usdFor('a'), 9);
});

test('a non-numeric usd is treated as 0 rather than NaN-poisoning the total', async () => {
  const p = ledgerWith([row('a', 's1', 5)]);
  fs.appendFileSync(p, `${JSON.stringify({ agent_id: 'a', session_id: 's1', usd: 'lots' })}\n`);
  const t = new CostLedgerTotals();
  await t.refreshFully(p);
  assert.equal(Number.isFinite(t.usdFor('a')), true);
  assert.equal(t.usdFor('a'), 5);
});

test('a live reader stays exact after retention rewrites closed sessions into carry rows', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  const p = ledgerWith([row('a', 'closed', 5), ...Array(40).fill(row('a', 'current', 2))]);
  const live = new CostLedgerTotals();
  await live.refreshFully(p);
  assert.equal(live.usdFor('a'), 7);
  const trim = await trimLedger(path.dirname(p), p, { kind: 'bytes', max: 1024 }, { carry: true });
  assert.ok(trim.freedBytes > 0);
  const fresh = new CostLedgerTotals();
  await fresh.refreshFully(p);
  await live.refreshFully(p);
  assert.equal(fresh.usdFor('a'), 7);
  assert.equal(live.usdFor('a'), fresh.usdFor('a'));
});

test('totals hold steady while a trimmed ledger and its archives are read again', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  const p = ledgerWith([row('a', 'now', 1), ...Array(40).fill(row('a', 'now', 2))]);
  // Over one 8 MB pass, so the reread needs several.
  const filler = `${row('b', 'old', 1)}\n`;
  fs.writeFileSync(path.join(path.dirname(p), 'cost-ledger.2026-12-07.jsonl'),
    `${row('a', 'old', 500)}\n${filler.repeat(Math.ceil(17 * 1024 * 1024 / filler.length))}`);
  const t = new CostLedgerTotals();
  await t.refresh(p);
  assert.equal(t.usdFor('a'), null, 'a cold reader still says it has not finished');
  await t.refreshFully(p);
  assert.equal(t.usdFor('a'), 502);
  assert.ok((await trimLedger(path.dirname(p), p, { kind: 'bytes', max: 1024 }, { carry: true })).freedBytes > 0);
  const seen = [];
  for (let i = 0; i < 4; i++) { await t.refresh(p); seen.push(t.usdFor('a')); }
  assert.deepEqual(seen, [502, 502, 502, 502]);
});

test('a session running across an archive keeps its total through repeated trims', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  // The archive ends mid climb at 37; the active file climbs on to 60 and then resets.
  const p = ledgerWith([row('a', 's', 38), row('a', 's', 60), row('a', 's', 11), ...Array(40).fill(row('a', 's', 12))]);
  fs.writeFileSync(path.join(path.dirname(p), 'cost-ledger.2026-12-07.jsonl'), `${row('a', 's', 37)}\n`);
  const total = async () => { const t = new CostLedgerTotals(); await t.refreshFully(p); return t.usdFor('a'); };
  const trim = async () => assert.ok((await trimLedger(path.dirname(p), p, { kind: 'bytes', max: 1024 }, { carry: true })).freedBytes > 0);
  assert.equal(await total(), 72);
  await trim();
  assert.equal(await total(), 72, 'first trim');
  fs.appendFileSync(p, `${[row('a', 's', 20), row('a', 's', 3), ...Array(40).fill(row('a', 's', 90))].join('\n')}\n`);
  assert.equal(await total(), 170);
  await trim();
  assert.equal(await total(), 170, 'second trim');
});

// AEON-5048 audit B04: a session with no row after the cut leaves no line, so the trim itself must know the archive.
test('a session running on from an archive and ending before the cut is counted once, through repeated trims', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  // [the archive's last value, the session's value in the active file, the lifetime]: it runs on, or it restarted.
  for (const [archived, active, expected] of [[37, 60, 60 + 12], [70, 60, 70 + 60 + 12]]) {
    const p = ledgerWith([row('a', 's', active), ...Array(40).fill(row('a', 'next', 12))]);
    fs.writeFileSync(path.join(path.dirname(p), 'cost-ledger.2026-12-07.jsonl'), `${row('a', 's', archived)}\n`);
    const total = async () => { const t = new CostLedgerTotals(); await t.refreshFully(p); return t.usdFor('a'); };
    const trim = async () => assert.ok((await trimLedger(path.dirname(p), p, { kind: 'bytes', max: 1024 }, { carry: true })).freedBytes > 0);
    assert.equal(await total(), expected, `before the trim, archive ${archived}`);
    await trim();
    assert.equal(await total(), expected, `first trim, archive ${archived}`);
    fs.appendFileSync(p, `${Array(40).fill(row('a', 'next', 12)).join('\n')}\n`);
    await trim();
    assert.equal(await total(), expected, `second trim, archive ${archived}`);
  }
});

// AEON-5048 audit B04 review: the trim reads an archive as the reader does, and does not guess when it cannot.
test('an archive\'s last line without a newline is not counted by the trim either', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  const p = ledgerWith([row('a', 's', 60), ...Array(40).fill(row('a', 'next', 12))]);
  fs.writeFileSync(path.join(path.dirname(p), 'cost-ledger.2026-12-07.jsonl'), row('a', 's', 37));
  const total = async () => { const t = new CostLedgerTotals(); await t.refreshFully(p); return t.usdFor('a'); };
  assert.equal(await total(), 72, 'the reader waits for the rest of that line');
  assert.ok((await trimLedger(path.dirname(p), p, { kind: 'bytes', max: 1024 }, { carry: true })).freedBytes > 0);
  assert.equal(await total(), 72);
});

test('the trim leaves the ledger as it was when an archive cannot be listed or read', async () => {
  const { trimLedger } = loadTs('src/main/retention.ts');
  for (const fault of ['listing', 'dangling archive']) {
    const p = ledgerWith([row('a', 's', 60), ...Array(40).fill(row('a', 'next', 12))]);
    const dir = path.dirname(p);
    fs.writeFileSync(path.join(dir, 'cost-ledger.2026-12-07.jsonl'), `${row('a', 's', 37)}\n`);
    if (fault === 'dangling archive') fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'cost-ledger.2026-12-08.jsonl'));
    const before = fs.readFileSync(p);
    const realReaddir = fs.readdirSync;
    if (fault === 'listing') fs.readdirSync = (d, ...rest) => {
      if (path.resolve(String(d)) === dir) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return realReaddir(d, ...rest);
    };
    let trim;
    try { trim = await trimLedger(dir, p, { kind: 'bytes', max: 1024 }, { carry: true }); }
    finally { fs.readdirSync = realReaddir; }
    assert.match(String(trim.refused), /archives could not be read/, fault);
    assert.deepEqual(fs.readFileSync(p), before, fault);
  }
});

test('the carry of each ledger file adds up, whichever is larger', async () => {
  for (const [archived, active] of [[900, 500], [500, 900]]) {
    const p = ledgerWith([row('a', 'retention_carry', active)]);
    fs.writeFileSync(path.join(path.dirname(p), 'cost-ledger.2026-12-07.jsonl'), `${row('a', 'retention_carry', archived)}\n`);
    const t = new CostLedgerTotals();
    await t.refreshFully(p);
    assert.equal(t.usdFor('a'), 1400);
  }
});
