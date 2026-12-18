'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { parseCodexUsageTail } = loadTs('src/main/codexUsage.ts');
const { parseCodexRateLimitsTail } = loadTs('src/shared/usageLimits.ts');
const { writeFleet } = loadTs('src/core/fleet.ts');

test('a Codex fleet row uses session totals, last-turn context, and its own last numbered windows', () => {
  const timestamp = '2026-12-07T00:00:00Z';
  const event = (info, rate_limits) => JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'token_count', info, rate_limits } });
  const info = { total_token_usage: { input_tokens: 100000, cached_input_tokens: 80000, cache_write_input_tokens: 0, output_tokens: 1000 },
    last_token_usage: { total_tokens: 25000 }, model_context_window: 100000 };
  const rollout = [event(info, { primary: { used_percent: 38, window_minutes: 10080, resets_at: 1800000000 } }),
    event(info, { primary: null, secondary: null })].join('\n');
  const usage = { ...parseCodexUsageTail(rollout), model: 'gpt-6.2-astra' };
  const limits = parseCodexRateLimitsTail(rollout);
  let rows;
  writeFleet({
    hive: { enabled: () => true, root: () => null, registry: () => ({ agents: { pam: { provider: 'codex' }, other: { provider: 'codex' } } }),
      inboxBacklog: () => 0, writeFleetSnapshot: snapshot => { rows = snapshot.agents; } },
    telemetry: { snapshot: () => ({ usage: [], spans: {} }) }, costTotals: { usdFor: () => null },
    contextFor: () => undefined, breaker: { levelFor: () => 'healthy' }, floor: () => 'ready', hookHealth: () => ({}),
    codexUsageFor: id => id === 'pam' ? usage : undefined, codexLimitsFor: id => id === 'pam' ? limits : undefined
  });
  const { tokens, contextTokens, contextLimit, contextPct, sessionUsd, usd, rate_limits } = rows[0];
  console.log(JSON.stringify({ tokens, contextTokens, contextLimit, contextPct, sessionUsd, usd, rate_limits }));
  assert.equal(tokens, 101000);
  assert.deepEqual([contextTokens, contextLimit, contextPct], [25000, 100000, 25]);
  assert.equal(sessionUsd, 0.232);
  assert.equal(usd, sessionUsd);
  assert.deepEqual(rate_limits.weekly, { used_percent: 38, resets_at: 1800000000 });
  assert.equal(rows[1].rate_limits, null);
});

test('missing context and unknown Codex prices stay unmeasured', () => {
  const { codexFleetCost } = loadTs('src/main/pricing.ts');
  const counts = { inputTokens: 12, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  assert.equal(codexFleetCost('unpriced-model', counts), null);
  assert.equal(codexFleetCost('gpt-6.3-astra', { ...counts, inputTokens: 1e6, outputTokens: 1e6 }), 48);
  assert.equal(codexFleetCost('gpt-6.2-astra', { ...counts, cacheWriteTokens: 2 }), null);
  const rec = { type: 'event_msg', timestamp: '2026-12-07T00:00:00Z', payload: { type: 'token_count',
    info: { total_token_usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 1 } } } };
  assert.equal(parseCodexUsageTail(JSON.stringify(rec)).context, undefined);
});
