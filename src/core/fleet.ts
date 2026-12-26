/**
 * THE LIVE FLEET SNAPSHOT.
 *
 * `<hive>/fleet.json` is what Michael reads to see who is on the floor: one
 * row per agent from the registry, with its breaker level, tokens, spend and
 * inbox backlog. The `floor` field (whether the launch picker has been
 * dismissed) is the window's answer, which the caller passes in.
 */
import { join } from 'node:path';
import type { HiveManager } from '../main/hive';
import { isLive } from '../shared/agentLive';
import type { TelemetryCollector } from '../main/telemetry';
import type { CostLedgerTotals } from '../main/costLifetime';
import type { CircuitBreaker } from '../main/breaker';

import type { CodexUsageTail, CodexRateLimitsTail } from '../main/codexUsage';
import { codexFleetCost } from '../main/pricing';

export interface FleetDeps {
  hive: HiveManager;
  telemetry: Pick<TelemetryCollector, 'snapshot'>;
  costTotals: Pick<CostLedgerTotals, 'refresh' | 'usdFor'>;
  breaker: Pick<CircuitBreaker, 'levelFor'>;
  codexUsageFor: (id: string) => (CodexUsageTail & { model: string | null }) | undefined;
  codexLimitsFor: (id: string) => CodexRateLimitsTail | undefined;
  /** The hook listener's own health, published as `hooks`. */
  hookHealth: () => unknown;
  /** An agent's context as its status line last said it (the hook listener's `contextFor`). */
  contextFor: (agentId: string) => { tokens: number; limit: number } | undefined;
  /** Whether the floor has been let start: the window's answer in the app. */
  floor: () => string;
}

/** Build + write the live fleet snapshot Michael reads (`<hive>/fleet.json`).
 *  Always-on (independent of the heartbeat) since `claude agents` can't see the
 *  hive's sibling sessions. PII-free; never throws (called from a timer). */
export function writeFleet(d: FleetDeps): void {
  const { hive, telemetry, costTotals, breaker } = d;
  if (!hive.enabled()) return;
  try {
    const reg = hive.registry();
    const snap = telemetry.snapshot();
    const usageById = new Map(snap.usage.map((u) => [u.agentId, u]));
    const now = Date.now();
    // Async + incremental; returns immediately and never throws into the timer.
    const hiveRoot = hive.root();
    if (hiveRoot) void costTotals.refresh(join(hiveRoot, 'cost-ledger.jsonl'));
    const agents = Object.entries(reg.agents)
      .filter(([, a]) => isLive(a) || a.sleeping)
      .map(([id, a]) => {
        const codex = a.provider === 'codex' ? d.codexUsageFor(id) : undefined;
        const u = codex ?? usageById.get(id);
        const spans = snap.spans[id] ?? [];
        const tokens = u ? u.input + u.output + u.cacheRead + u.cacheCreation : 0;
        // `usd` is LIFETIME (reset-corrected). Until the first fold completes we
        // fall back to the session figure rather than publishing a cold $0. An
        // agent hired since the last full fold is not in it yet, so the session
        // figure is also the floor.
        const lifetime = costTotals.usdFor(id);
        const estimate = codex && codexFleetCost(codex.model, { inputTokens: codex.input, outputTokens: codex.output,
          cacheReadTokens: codex.cacheRead, cacheWriteTokens: codex.cacheCreation });
        const dollars = codex ? estimate : usageById.get(id)?.usd;
        const sessionUsd = dollars == null ? (a.provider === 'codex' ? null : 0) : Number(dollars.toFixed(4));
        const limits = a.provider === 'codex' ? d.codexLimitsFor(id) : undefined;
        // The context fill god's roster shows as ctx NN%, so any
        // agent can watch it and ask for a compact (compact-requests/).
        const ctx = codex?.context ?? d.contextFor(id);
        return {
          id,
          sleeping: a.sleeping === true,
          status: a.sleeping ? 'sleeping' : a.status,
          name: a.name,
          role: a.role ?? (a.isGod ? 'orchestrator' : 'agent'),
          cwd: a.cwd,
          isGod: !!a.isGod,
          breaker: breaker.levelFor(id),
          tokens,
          usd: lifetime === null || (codex && lifetime === 0) ? sessionUsd : Number(Math.max(lifetime, sessionUsd ?? 0).toFixed(4)),
          ...(a.provider === 'codex' ? {
            sessionUsdSource: estimate != null ? 'standard-api-estimate' : null,
            rate_limits: limits ? Object.fromEntries([
              ['as_of', new Date(limits.ts).toISOString()],
              ...limits.windows.filter(w => w.kind === 'weekly' || w.kind === '5h').map(w => [
                w.kind, { used_percent: w.usedPercent, resets_at: w.resetsAt === null ? null : w.resetsAt / 1000 }
              ])
            ]) : null
          } : {}),
          sessionUsd,
          lastTool: spans.length ? spans[spans.length - 1].tool : null,
          lastActiveSecAgo: u ? Math.round((now - u.ts) / 1000) : null,
          inboxBacklog: hive.inboxBacklog(id),
          onHold: !!a.onHold,
          contextTokens: ctx?.tokens ?? null,
          contextLimit: ctx?.limit ?? null,
          contextPct: ctx && ctx.limit > 0 ? Math.round((ctx.tokens / ctx.limit) * 100) : null
        };
      });
    // `hooks` is the hook socket's own health: god and the operator can read
    // from fleet.json whether the socket path hooks (SessionStart, the status
    // line, non Claude shims) are being enforced at all.
    hive.writeFleetSnapshot({ ts: now, floor: d.floor(), agents, hooks: d.hookHealth() });
  } catch (e) {
    console.error('[fleet] snapshot failed:', e);
  }
}
