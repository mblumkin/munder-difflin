'use strict';
const makeTempDir = require('./temp-dir.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-ts.cjs');
const { saveSeatModel, cachedWakeRecipe } = load('src/main/seatModel.ts');
const model = 'gpt-new';
function fixture() {
  const card = { id: 'pam', cwd: '/project', provider: 'codex', model: 'old', command: 'codex --profile "office floor" -m old -- flag' };
  const snap = { agents: [card], archived: [], restorable: [card], version: 1 };
  const run = { provider: 'codex', opts: { id: 'pty-pam', cwd: '/worktree', command: 'codex', args: ['--profile','office floor','-m','old','--','flag'], provider: 'codex' } };
  const d = { godId: 'chief', caller: 'chief', seat: { provider: 'codex' }, models: ['gpt-new'], snapshot: snap,
    runs: [run], liveModel: 'old', write(next) { this.snapshot = next; return { ok: true }; } };
  return { d, run };
}
test('save changes only the model and cached wake recipe; repeats have the same result', () => {
  const { d, run } = fixture();
  for (let i = 0; i < 2; i++) {
    const reply = saveSeatModel(d, 'pam', model);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.liveModel, 'old');
    assert.match(reply.body.text, /takes effect at the next start/);
    for (const card of [d.snapshot.agents[0], d.snapshot.restorable[0]]) {
      assert.equal(card.command, 'codex --profile "office floor" --model gpt-new -- flag');
      assert.equal(card.cwd, '/project');
      assert.equal(card.provider, 'codex');
    }
    const wake = cachedWakeRecipe(run.opts);
    assert.deepEqual(wake.args, ['--profile','office floor','--model',model,'--','flag']);
    assert.equal(wake.cwd, '/worktree');
    assert.equal(wake.resume, true);
  }
});
test('authorization, self, unknown seat and model/provider mismatch refuse before saving', () => {
  for (const [change, id, requested] of [[{caller:'pam'},'pam',model], [{},'chief',model], [{seat:undefined},'missing',model], [{},'pam','claude-model']]) {
    const { d, run } = fixture();
    Object.assign(d,change);
    const before = JSON.stringify([d.snapshot,run]);
    assert.ok(saveSeatModel(d,id,requested).status >= 400);
    assert.equal(JSON.stringify([d.snapshot,run]), before);
  }
});

test('declined roster write leaves cached args intact; Claude saves through its own CLI', () => {
  const { d, run } = fixture();
  d.write = () => ({ ok: false, error: 'disk full' });
  const before = structuredClone(run.opts);
  assert.equal(saveSeatModel(d, 'pam', model).status, 500);
  assert.deepEqual(run.opts, before);
  const other = fixture().d;
  other.seat.provider = 'claude';
  other.runs = [];
  other.models = ['sonnet'];
  other.snapshot.agents[0].provider = 'claude';
  other.snapshot.agents[0].command = 'claude --permission-mode plan --model old';
  const answer = saveSeatModel(other, 'pam', 'sonnet');
  assert.equal(answer.status, 200);
  assert.equal(other.snapshot.agents[0].command, 'claude --permission-mode plan --model sonnet');
});

test('broker uses its bearer identity even when the body claims to be god', async () => {
  const { Readable } = require('node:stream');
  const { IntegrationBroker } = load('src/main/integrationBroker.ts');
  const { d } = fixture();
  const broker = new IntegrationBroker({ seatModel: async (pty, body) => {
    d.caller = { 'pty-chief': 'chief', 'pty-pam': 'pam' }[pty];
    return saveSeatModel(d, body.seat, body.model);
  } });
  for (const [pty, expected] of [['pty-pam', 403], ['pty-chief', 200]]) {
    const req = Readable.from([Buffer.from(JSON.stringify({ seat: 'pam', model, from: 'chief' }))]);
    Object.assign(req, { url: '/seat-model', method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-md-broker-token': broker.grant(pty, []) } });
    const out = await new Promise(resolve => {
      let status;
      broker.handle(req, { writeHead: n => { status = n; }, end: data => resolve({ status, body: JSON.parse(data) }) });
    });
    assert.equal(out.status, expected);
  }
});

test('generated md-seat-model POSTs to the real broker and saves a restorable roster', async t => {
  const { writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const { MD_SEAT_MODEL_SCRIPT } = load('src/shared/mdLimitsScript.ts');
  const { IntegrationBroker } = load('src/main/integrationBroker.ts');
  const { RosterStore } = load('src/main/roster.ts');
  const home = makeTempDir(join(tmpdir(), 'seat-model-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new RosterStore(() => home);
  const { d } = fixture();
  assert.equal(store.write(d.snapshot).ok, true);
  const bin = join(home, 'md-seat-model.cjs');
  writeFileSync(bin, MD_SEAT_MODEL_SCRIPT);
  const identities = new Map([['pty-1','chief'], ['pty-2','pam']]);
  const broker = new IntegrationBroker({ seatModel: async (pty, body) =>
    saveSeatModel({ ...d, snapshot: store.read(), caller: identities.get(pty), write: s => store.write(s) }, body.seat, body.model) });
  t.after(() => broker.stop());
  const started = await broker.start();
  if (!started.ok && /EPERM|EACCES/.test(started.error)) return t.skip('loopback bind unavailable: ' + started.error);
  assert.equal(started.ok, true, started.error);
  const invoke = pty => exec(process.execPath, [bin, 'pam', model], {
    env: { MD_BROKER_URL: broker.url(), MD_BROKER_TOKEN: broker.grant(pty, []) }
  });
  await assert.rejects(invoke('pty-2'), e => e.code === 1 && /Only the registered orchestrator/.test(e.stderr));
  const { stdout } = await invoke('pty-1');
  assert.match(stdout, /saved gpt-new.*current live model: old.*takes effect at the next start/);
  const restored = new RosterStore(() => home).read();
  assert.equal(restored.restorable[0].model, model);
  assert.deepEqual(cachedWakeRecipe(d.runs[0].opts).args, ['--profile','office floor','--model',model,'--','flag']);
});

test('legacy cards retain their configured-command fallback and repeated saves avoid a disk write', () => {
  const { d } = fixture();
  delete d.snapshot.agents[0].command;
  assert.equal(saveSeatModel(d, 'pam', model).status, 200);
  assert.equal(d.snapshot.agents[0].command, undefined);
  assert.equal(d.snapshot.agents[0].model, model);
  d.write = () => assert.fail('unchanged roster was written again');
  assert.equal(saveSeatModel(d, 'pam', model).status, 200);
});

test('a Claude seat can be set to every Claude model md-models lists, Opus 5.6 included', () => {
  const { modelsOf, catalogProvidersWith } = load('src/core/engineModels.ts');
  const models = modelsOf('claude', catalogProvidersWith(null), '').flatMap((m) => m.id ? [m.id] : []);
  for (const requested of new Set([...models, 'claude-opus-5-6', 'claude-opus-5-6[1m]'])) {
    const { d } = fixture();
    const card = { ...d.snapshot.agents[0], provider: 'claude', command: 'claude --model old' };
    Object.assign(d, { seat: { provider: 'claude' }, runs: [], models, snapshot: { agents: [card], archived: [], restorable: [], version: 1 } });
    assert.equal(saveSeatModel(d, 'pam', requested).status, 200, requested);
    assert.equal(d.snapshot.agents[0].model, requested);
  }
});
