/**
 * Fallback-only model → price table (USD per million tokens).
 *
 * The LIVE telemetry path does NOT use this. Claude Code emits a pre-computed,
 * per-model `cost_usd` on every `api_request` log and a `claude_code.cost.usage`
 * metric (verified by the 7A.1 spike), so the collector (`telemetry.ts`) trusts
 * Claude's own figure. This table exists solely for the OFFLINE transcript
 * reconciler (`transcript.ts`), which runs when telemetry is off and must
 * estimate cost from raw token counts.
 *
 * It supersedes the old hard-coded Sonnet-for-everyone constants that lived in
 * `transcript.ts` (cost bug #1 — Opus undercosted ~5×, Haiku overcosted). Prices
 * are now matched per model family. This is the ONE place per-model pricing
 * lives; both the transcript backend and the collector's fallback import it.
 */

/** USD per million tokens for one model family. */
export interface ModelPrice {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

// Anthropic list prices, USD per million tokens. Approximate, fallback-only —
// the live path uses Claude's own per-model cost, so drift here is harmless.
const OPUS: ModelPrice = { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 };
const SONNET: ModelPrice = { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 };
const HAIKU: ModelPrice = { inputPerM: 0.8, outputPerM: 4, cacheReadPerM: 0.08, cacheWritePerM: 1.0 };
// Fable fell through to the Sonnet default, which estimates it at under a third of its real rate.
const FABLE: ModelPrice = { inputPerM: 10, outputPerM: 50, cacheReadPerM: 0.25, cacheWritePerM: 12.5 };

/**
 * Rates for one specific model id, checked before the family constants.
 *
 * A family constant assumes a generation's prices hold for the next one, and Opus 5.5 is where
 * that stopped being true: it shipped BELOW the family at $4/$20, and its cache reads are 0.05x
 * base input rather than the usual 0.1x, so neither number can be derived from the family row.
 * Every rate here is from Anthropic's published table, 5-minute cache writes:
 * https://platform.claude.com/docs/en/about-claude/pricing
 */
const PER_ID: Record<string, ModelPrice> = {
  // Standard short-context API equivalents, 30-minute cache writes (developers.openai.com/api/docs/pricing).
  'gpt-6.3-astra': { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.4, cacheWritePerM: 10 },
  'gpt-6.2-astra': { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.4, cacheWritePerM: 10 },
  'gpt-6.2-sol': { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 },
  'gpt-6-astra': { inputPerM: 10, outputPerM: 50, cacheReadPerM: 1, cacheWritePerM: 12.5 },
  'claude-opus-5-6': { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 },
  'claude-opus-5-5': { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 },
};
// Sonnet 5.5 and 5.6 are priced below the Sonnet family row, so they get their
// own: $2 in, $10 out, $0.10 cache read (0.05 times input), $2.50 for a 5 minute
// cache write (platform.claude.com pricing, read 25 Dec 2026). Claude Code
// 2.1.358's own costUSD for a live Sonnet 5.6 call agrees on the cache read.
const SONNET_5_5: ModelPrice = { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 };
// Fable 5.2 (10 Nov 2026): $8 in, $40 out, $0.20 cache read (0.025 times
// input), $10 for a 5 minute cache write (platform.claude.com pricing). Like
// the rows above, the one cache write rate is the 5 minute one (1.25 times
// input); a 1 hour write lists at $16.
const FABLE_5_2: ModelPrice = { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.2, cacheWritePerM: 10 };
// GPT-6.1 Sol (OpenAI, Codex; 10 Nov 2026): $2 in, $0.10 cached input, $10
// out (developers.openai.com model page). OpenAI charges no extra to write a
// cache, so a cache write is priced as plain input.
const GPT_6_1_SOL: ModelPrice = { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2 };

/** When the model id is unknown, assume Sonnet (the historical default). */
const DEFAULT_PRICE: ModelPrice = SONNET;

/**
 * Strip Claude Code's variant suffix so `claude-opus-4-8[1m]` (the form the
 * `token.usage` metric carries) and `claude-opus-4-8` (the base id the
 * `api_request` log carries) resolve to the same family. Case is preserved;
 * matching is done case-insensitively in `priceFor`.
 */
export function normalizeModel(model: string | undefined | null): string {
  return (model ?? '').trim().replace(/\[[^\]]*\]\s*$/, '');
}

/** Resolve a model id to its price row by family, falling back to Sonnet. */
export function priceFor(model: string | undefined | null): ModelPrice {
  const m = normalizeModel(model).toLowerCase();
  const exact = PER_ID[m];
  if (exact) return exact;
  // A dated row for one model beats its family's row, so these come first.
  if (/sonnet-5-[56](?![0-9])/.test(m)) return SONNET_5_5;
  if (/fable-5-2(?![0-9])/.test(m)) return FABLE_5_2;
  if (/gpt-6\.1-sol(?![0-9])/.test(m)) return GPT_6_1_SOL;
  if (m.includes('fable')) return FABLE;
  if (m.includes('opus')) return OPUS;
  if (m.includes('haiku')) return HAIKU;
  if (m.includes('sonnet')) return SONNET;
  return DEFAULT_PRICE;
}

/** Token split used by the cost estimator (matches `AgentUsage` token fields). */
export interface TokenSplit {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Estimate USD cost for a token split using the model's fallback price row.
 * Used only by the transcript reconciler; the live path trusts Claude's cost.
 */
export function estimateCostUsd(model: string | undefined | null, tokens: TokenSplit): number {
  const p = priceFor(model);
  return (
    (tokens.inputTokens / 1_000_000) * p.inputPerM +
    (tokens.outputTokens / 1_000_000) * p.outputPerM +
    (tokens.cacheReadTokens / 1_000_000) * p.cacheReadPerM +
    (tokens.cacheWriteTokens / 1_000_000) * p.cacheWritePerM
  );
}

/** A fleet estimate requires a known Codex rate. An unknown model has no dollar measurement. */
export function codexFleetCost(model: string | null, tokens: TokenSplit): number | null {
  const id = normalizeModel(model).toLowerCase();
  // Rollouts observed so far report zero writes. The accounting overlap for a positive value is unknown.
  if (tokens.cacheWriteTokens !== 0) return null;
  if (!id.startsWith('gpt-') || (!Object.hasOwn(PER_ID, id) && id !== 'gpt-6.1-sol')) return null;
  return estimateCostUsd(id, tokens);
}
