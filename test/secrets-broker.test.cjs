'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { IntegrationBroker } = require('./load-ts.cjs')('src/main/integrationBroker.ts');

async function start(t, secrets) {
  const broker = new IntegrationBroker({ secrets });
  t.after(() => broker.stop());
  const started = await broker.start();
  assert.equal(started.ok, true, started.error);
  const token = broker.grant('test-worker', []);
  return (path, method, body) => fetch(broker.url() + path, {
    method, body, headers: { 'x-md-broker-token': token, 'content-type': 'application/json' }
  });
}

test('list and read dispatch using the worker bound to the token', async t => {
  const request = await start(t, (worker, route, body) => ({ status: 200, body: { worker, route, body } }));
  for (const [path, method, route, body] of [
    ['/secrets', 'GET', 'list', undefined],
    ['/secrets', 'POST', 'list', { workerId: 'other' }],
    ['/secrets/read', 'POST', 'read', { workerId: 'other', name: 'fixture' }]
  ]) {
    const response = await request(path, method, JSON.stringify(body));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { worker: 'test-worker', route, body: body ?? {} });
  }
});

test('method and JSON errors refuse before calling the handler', async t => {
  let calls = 0;
  const request = await start(t, () => { calls++; return { status: 200, body: {} }; });
  for (const [path, method, body, status, code] of [
    ['/secrets/read', 'GET', undefined, 405, 'method_not_allowed'],
    ['/secrets', 'DELETE', undefined, 405, 'method_not_allowed'],
    ['/secrets/read', 'POST', '{', 400, 'bad_request']
  ]) {
    const response = await request(path, method, body);
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  assert.equal(calls, 0);
});

test('the broker accepts 4096 bytes and refuses 4097 before dispatch', async t => {
  let calls = 0;
  const request = await start(t, () => { calls++; return { status: 200, body: {} }; });
  const send = size => request('/secrets/read', 'POST', JSON.stringify('x'.repeat(size - 2)));
  const accepted = await send(4096);
  assert.equal(accepted.status, 200);
  await accepted.text();
  try {
    const refused = await send(4097);
    assert.equal(refused.status, 413);
    assert.equal((await refused.json()).code, 'payload_too_large');
  } catch (error) {
    // readBodyCapped may destroy the socket before the broker can send its 413.
    assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code), String(error));
    t.diagnostic("Oversize request closed the connection: " + error.cause.code);
  }
  assert.equal(calls, 1);
});

test('handler failure returns a generic error without its sensitive value', async t => {
  const marker = 'synthetic-handler-error-value';
  const request = await start(t, async () => { throw new Error(marker); });
  const response = await request('/secrets/read', 'POST', '{"name":"fixture"}');
  assert.equal(response.status, 500);
  const raw = await response.text();
  assert.equal(raw.includes(marker), false);
  assert.equal(JSON.parse(raw).code, 'secrets_failed');
});

test('missing secrets dependency returns 404 on both routes', async t => {
  const request = await start(t);
  for (const path of ['/secrets', '/secrets/read']) {
    const response = await request(path, 'POST', '{}');
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 'not_found');
  }
});
