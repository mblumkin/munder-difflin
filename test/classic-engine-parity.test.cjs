'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const vm = require('node:vm');
const load = require('./load-ts.cjs');

/** Run the emitted Qwen bridge on memory streams for one request (its body given as chunks); the frames useHive receives. */
async function runQwenBridge(chunks) {
  const { PROXY_BRIDGE_SHIM } = load('src/main/hive.ts');
  const frames = [];
  let handle, settle;
  const complete = new Promise(resolve => { settle = resolve; });
  const http = {
    createServer(callback) { handle = callback; return { on() {}, listen() {} }; },
    request(_opts, respond) {
      return new Writable({ write(_chunk, _encoding, done) { done(); }, final(done) {
        const response = Readable.from([Buffer.from(JSON.stringify({ model: 'qwen',
          choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], usage: { completion_tokens: 4 } }))]);
        response.headers = { 'content-type': 'application/json' };
        response.statusCode = 200;
        respond(response);
        done();
      } });
    }
  };
  const net = { createConnection(_sock, connected) {
    queueMicrotask(connected);
    return { on() {}, end(text) { frames.push(JSON.parse(text)); } };
  } };
  // The fixture does not supply a submission receipt: only the bridge can.
  vm.runInNewContext(PROXY_BRIDGE_SHIM, {
    require: id => ({ http, https: http, net })[id] ?? require(id),
    process: { env: { HIVE_SOCK: 'fixture', AGENT_ID: 'qwen-agent', UPSTREAM_BASE_URL: 'http://fixture' } },
    Buffer, setTimeout, clearTimeout, console
  });
  const request = Readable.from(chunks);
  Object.assign(request, { url: '/v1/chat/completions', method: 'POST', headers: {} });
  handle(request, { writeHead() {}, write() {}, end: settle });
  await complete;
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.ok(frames.some(f => f.hook_event_name === 'Stop'), 'control: completed turn reached the bridge');
  return frames;
}

function releasedBy(frames, tail) {
  const { stuckHeadsReleasedBy } = load('src/renderer/src/hooks/queueDelivery.ts');
  const queue = { 'qwen-agent': [{ id: 'one', stuck: { agentId: 'qwen-agent', typedAt: 1, tail } }, { id: 'two' }] };
  return frames.filter(f => f.hook_event_name === 'UserPromptSubmit').flatMap(f =>
    stuckHeadsReleasedBy(queue, f.agent_id, f.prompt, 10, (x, y) => x === y));
}

const chunked = (text, size) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => Buffer.from(text.slice(i * size, (i + 1) * size)));

test('Qwen accepting an earlier user message releases its stuck head when another message is waiting', async () => {
  const first = 'Summarize Monday';
  const frames = await runQwenBridge([Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: first }] }))]);
  assert.deepEqual(releasedBy(frames, first), [{ queueId: 'qwen-agent', messageId: 'one' }]);
});

test('Qwen: a streamed conversation over 4 MiB still releases the head its last user line belongs to', async () => {
  const line = 'Summarize Tuesday';
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) },
    { role: 'assistant', content: 'done' }, { role: 'user', content: line }] });
  const chunks = chunked(body, 64 * 1024);
  assert.ok(chunks.length > 64 && body.length > 4 * 1024 * 1024, 'control: many chunks, past the old 4 MiB cap');
  const frames = await runQwenBridge(chunks);
  assert.deepEqual(releasedBy(frames, line), [{ queueId: 'qwen-agent', messageId: 'one' }]);
  assert.ok(!frames.some(f => f.hook_event_name === 'ProxyRequestUnparsed'), 'a valid body parses');
});

test('Qwen: a request body that does not parse is reported and releases nothing', async () => {
  const line = 'Summarize Wednesday';
  const frames = await runQwenBridge([Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: line }] }) + '}garbage')]);
  assert.ok(frames.some(f => f.hook_event_name === 'ProxyRequestUnparsed' && f.agent_id === 'qwen-agent' && f.message),
    'the parse failure reaches the app instead of being swallowed');
  assert.deepEqual(releasedBy(frames, line), [], 'no parsed final user message, no release');
});

test('Qwen: a final assistant message whose text matches an earlier user line releases nothing', async () => {
  const line = 'Summarize Thursday';
  const frames = await runQwenBridge([Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: line },
    { role: 'assistant', content: line }] }))]);
  assert.deepEqual(releasedBy(frames, line), [], 'an old identical line is not this submission');
});

test('Qwen: a body past the capture bound is reported, not kept, and releases nothing', async () => {
  const line = 'Summarize Friday';
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'y'.repeat(33 * 1024 * 1024) }, { role: 'user', content: line }] });
  const frames = await runQwenBridge(chunked(body, 1024 * 1024));
  assert.ok(frames.some(f => f.hook_event_name === 'ProxyRequestUnparsed' && /over \d+ bytes/.test(f.message)), 'the skip is reported');
  assert.deepEqual(releasedBy(frames, line), []);
});

// The installed 2.2.0 CLI's top-level --help lists these options. A private server
// uses --standalone, or an explicit --server URL wired by the launch path.
test('a model-selected OpenCode worker generates only options supported by the 2.2.0 top-level CLI', () => {
  const { buildWorkerLaunch } = load('src/main/workerLaunch.ts');
  const launch = buildWorkerLaunch({ requestProvider: 'opencode', requestModel: 'local/test', autoMode: true });
  const options = new Set(['--standalone', '--server', '--auto', '--continue', '-c', '--session', '-s', '--prompt',
    '--help', '-h', '--version', '-v', '--wizard', '--completions', '--log-level', '--print-logs']);
  assert.equal(launch.bin, 'opencode');
  assert.deepEqual(launch.args.filter(arg => arg.startsWith('-') && !options.has(arg)), []);
});

test('a supplied release pty.node supports the Ubuntu 24.04 glibc floor', {
  skip: !process.env.MD_PARITY_LINUX_PTY && 'requires the Linux x64 release pty.node'
}, () => {
  const { execFileSync } = require('node:child_process');
  const file = process.env.MD_PARITY_LINUX_PTY;
  const header = execFileSync('readelf', ['-h', file], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  assert.match(header, /Machine:\s+.*X86-64/i);
  const info = execFileSync('readelf', ['--version-info', file], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  const versions = [...info.matchAll(/Name: GLIBC_(\d+)\.(\d+)/g)].map(m => [Number(m[1]), Number(m[2])]);
  assert.ok(versions.length, 'readelf returned no glibc requirements');
  assert.deepEqual(versions.filter(([major, minor]) => major > 2 || (major === 2 && minor > 39)), []);
});
