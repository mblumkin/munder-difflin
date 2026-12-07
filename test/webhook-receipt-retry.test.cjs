'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { WebhookServer } = require('./load-ts.cjs')('src/main/webhook.ts');

for (const pending of [false, true]) {
  test('authenticated retry recovers the original ' + (pending ? 'pending' : 'accepted') + ' receipt', () => {
    const endpoint = { id: 'example', name: 'Example', secret: 'fixture' };
    let deliveries = 0;
    const server = new WebhookServer({ endpoints: [endpoint], replayWindowMs: 60000, onMessage: () => {
      deliveries++;
      return { pending, taskId: 'task-' + deliveries, token: 'receipt-' + deliveries };
    } });
    const send = (message, secret = endpoint.secret) => {
      const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/example',
        headers: { 'x-md-webhook-secret': secret, 'x-md-delivery': 'delivery-one' } });
      const res = Object.assign(new EventEmitter(), { writeHead(code) { this.status = code; }, end(body) { this.body = JSON.parse(body); } });
      server.handleRequest(req, res);
      req.emit('data', Buffer.from(JSON.stringify({ message }))); req.emit('end');
      return { status: res.status, body: res.body };
    };
    const receipt = send('one');
    assert.equal(receipt.status, pending ? 202 : 200);
    assert.equal(send('one', 'incorrect').status, 401);
    const conflict = send('two');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.token, undefined);
    assert.deepEqual(send('one'), receipt);
    assert.equal(deliveries, 1);
    server.setEndpoints([{ ...endpoint, secret: 'rotated' }]);
    assert.equal(send('one').status, 401);
    assert.equal(send('one', 'rotated').body.token, 'receipt-2');
    assert.equal(deliveries, 2);
  });
}
