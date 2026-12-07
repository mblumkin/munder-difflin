'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { IntegrationBroker } = require('./load-ts.cjs')('src/main/integrationBroker.ts');

test('an upstream disconnect after a delivered prefix aborts the downstream body', { timeout: 10000 }, async t => {
  let pending;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('prefix');
    if (req.url === '/complete') res.end('-suffix');
    else pending = res;
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const record = { enabled: true, authType: 'none', baseUrl: 'http://127.0.0.1:' + upstream.address().port };
  const broker = new IntegrationBroker({ getRecord: () => record });
  t.after(() => broker.stop());
  const started = await broker.start();
  assert.equal(started.ok, true, started.error);
  const token = broker.grant('worker', ['fixture']);
  const get = path => fetch(broker.url() + '/i/fixture/' + path, { headers: { 'x-md-broker-token': token } });

  assert.equal(await (await get('complete')).text(), 'prefix-suffix');
  const response = await get('partial');
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), 'prefix');
  pending.destroy();
  await assert.rejects(reader.read(), 'the client must see a body read error after the prefix');
});
