const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const load = require('./load-ts.cjs');
const { TelemetryCollector } = load('src/main/telemetry.ts');
const { CircuitBreaker } = load('src/main/breaker.ts');
const { withWorkerHistoryEntry, parseWorkerHistory } = load('src/shared/workerHistory.ts');

test('malformed JSON, clean ingestion failure and partial ingestion have distinct responses', () => {
  const collector = new TelemetryCollector();
  function post(body) {
    const req = Object.assign(new EventEmitter(), {method:'POST',url:'/v1/metrics'});
    let result;
    collector.handleRequest(req,{writeHead(status){result=status},end(){}});
    req.emit('data',Buffer.from(body)); req.emit('end');
    return result;
  }
  assert.equal(post('{'),400);
  collector.ingestMetrics = () => { throw Error('unavailable') };
  assert.equal(post('{"resourceMetrics":[]}'),503);
  collector.ingestMetrics = (_, markApplied) => { markApplied(); throw Error('partial') };
  assert.equal(post('{"resourceMetrics":[]}'),500);
});

test('worker history round trips unavailable usage separately from zero', () => {
  const row = {workerId:'w',reqId:'r',name:'W',job:'job',baseBranch:'main',hasSlack:false,spawnedAt:0,result:'done'};
  for (const tokensUsed of [null,0,10]) {
    const {entry} = withWorkerHistoryEntry([], {...row,tokensUsed},'id',1);
    assert.equal(parseWorkerHistory(JSON.stringify(entry))[0].tokensUsed,tokensUsed);
  }
});

for (const [cap, label] of [
  ['costCapUsd', /USD subtotal: \$8.00 measured across 1 of 2 agents/],
  ['costCapTokens', /Token subtotal: 8 measured across 1 of 2 agents/]
]) {
  test(cap + ' steers when the measured subtotal already exceeds the cap', () => {
    const breaker = new CircuitBreaker(() => ({ enabled: true, hardStop: true, [cap]: 5 }));
    const sample = { ts: 1, input: 8, output: 0, cacheCreation: 0, cacheRead: 0, usd: 8 };
    const known = { agentId: 'known', sample };
    const other = { agentId: 'other', sample: null };
    const partial = breaker.tick([known, other], 100000);
    assert.match(breaker.floorCoverage, label);
    assert.equal(partial[0].action, 'steer');
    assert.equal(partial[1].action, 'none');
    const under = new CircuitBreaker(() => ({ enabled: true, [cap]: 9 }));
    assert.deepEqual(under.tick([known, other], 100000).map(d => d.action), ['none', 'none']);
    other.sample = { ...sample, input: 0, usd: 0 };
    const complete = new CircuitBreaker(() => ({ enabled: true, [cap]: 5 })).tick([known, other], 200000);
    assert.equal(complete[0].action, 'steer');
    assert.equal(complete[1].action, 'none');
    breaker.tick([known, { ...other, sample: null }], 300000);
    breaker.tick([], 400000);
    assert.equal(breaker.floorCoverage, '');
  });
}
