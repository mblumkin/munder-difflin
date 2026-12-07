'use strict';
const makeTempDir = require('./temp-dir.cjs');
/**
 * AEON-1596: the opencode and pi bridges posted PostToolUse with a tool name and NO tool_input,
 * so the breaker hashed every call to the same key and read varied sessions as "Nx identical".
 * Runs the REAL bridge text (extracted from src/main/hive.ts) against a live unix socket, drives
 * the plugin's hooks with distinct commands, and asserts each PostToolUse carries its own input.
 */
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'hive.ts'), 'utf8');
let hiveExports;
const grab = (name) => {
  // The real exported string when hive.ts exports it: 0.6.0's PI_EXTENSION has template text a raw regex mangles.
  hiveExports ??= require('./load-ts.cjs')('src/main/hive.ts');
  if (typeof hiveExports[name] === 'string') return hiveExports[name];
  const m = src.match(new RegExp('const ' + name + " = `([\\s\\S]*?)`;\\n"));
  assert.ok(m, name + ' not found in hive.ts');
  return m[1].replace(/\\\\/g, '\\');
};

const dir = makeTempDir(path.join(os.tmpdir(), 'bridge-'));
const sock = path.join(dir, 's.sock');
const got = [];
const deliveries = new EventEmitter();
const server = net.createServer((c) => {
  let buf = '';
  c.on('data', (d) => { buf += d; });
  c.on('end', () => {
    for (const line of buf.split('\n')) if (line.trim()) got.push(JSON.parse(line));
    deliveries.emit('received');
  });
});

function waitForPosts(agent, count) {
  return new Promise((resolve, reject) => {
    const posts = () => got.filter(g => g.agent_id === agent && g.hook_event_name === 'PostToolUse');
    function received() {
      const found = posts();
      if (found.length < count) return;
      clearTimeout(timer);
      deliveries.off('received', received);
      resolve(found);
    }
    const timer = setTimeout(() => {
      deliveries.off('received', received);
      reject(new Error(`${agent} received ${posts().length} of ${count} expected PostToolUse events`));
    }, 10_000);
    deliveries.on('received', received);
    received();
  });
}
let failures = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
};

// A sandboxed seat refuses listen() on a Unix socket: name it, do not go red.
const socketSkip = require('./seat-env.cjs').unixSocket();
if (socketSkip) { console.log(`  SKIP  bridge plugin round-trips: ${socketSkip}`); process.exit(0); }
server.listen(sock, async () => {
  process.env.HIVE_SOCK = sock;
  process.env.AGENT_ID = 'opencode-probe';

  await test('opencode plugin: each PostToolUse carries its own args (distinct calls stay distinct)', async () => {
    const file = path.join(dir, 'oc.mjs');
    fs.writeFileSync(file, grab('OPENCODE_PLUGIN'));
    const mod = await import('file://' + file);
    const hooks = await mod.HiveBridge();
    for (const [id, cmd] of [['c1', 'ls'], ['c2', 'cat x'], ['c3', 'ls']]) {
      await hooks['tool.execute.before']({ tool: 'bash', callID: id }, { args: { command: cmd } });
      await hooks['tool.execute.after']({ tool: 'bash', callID: id }, { output: 'ok' });
    }
    const post = await waitForPosts('opencode-probe', 3);
    assert.equal(post.length, 3);
    assert.deepEqual(post.map((p) => p.tool_input && p.tool_input.command).sort(), ['cat x', 'ls', 'ls']);
  });

  await test('pi extension: PostToolUse carries the args seen on tool_call', async () => {
    process.env.AGENT_ID = 'pi-probe';
    const file = path.join(dir, 'pi.cjs');
    fs.writeFileSync(file, grab('PI_EXTENSION'));
    const handlers = {};
    require(file)({ on: (n, f) => { handlers[n] = f; } });
    handlers.tool_call({ id: 'a', name: 'bash', args: { command: 'one' } });
    handlers.tool_result({ id: 'a', name: 'bash' });
    handlers.tool_call({ id: 'b', name: 'bash', args: { command: 'two' } });
    handlers.tool_result({ id: 'b', name: 'bash' });
    const post = await waitForPosts('pi-probe', 2);
    assert.deepEqual(post.map((p) => p.tool_input && p.tool_input.command), ['one', 'two']);
  });

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
});
