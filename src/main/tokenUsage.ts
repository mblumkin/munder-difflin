/**
 * TOKENS USED PER AGENT, BY QUARTER HOUR (0.5.6, the token limits of
 * @shared/tokenLimits). The usage samples are cumulative and restart with the
 * app, and the cost ledger is trimmed to a few megabytes, so neither can say
 * what an agent used this week. This keeps the answer: the breaker beat hands
 * every live sample here, the increase since the last one is added to the
 * quarter hour it arrived in, and quarters older than 33 days are dropped.
 *
 * THE INCREASE. Per agent the last session id and work token total are kept.
 *   same session, higher     the difference
 *   same session, lower      the app restarted and the counter with it: the
 *                            new total is all new
 *   a new session            its total is all new
 *   never seen before        nothing: the first sample is the baseline, so a
 *                            session already under way when this build first
 *                            runs is not counted as one burst
 * Only samples with a session id come here: the beat gives the ledger the
 * same ones (a live session), and a transcript read has none.
 *
 * On disk at `<hive>/token-usage.json`, out of the hive's history
 * (HIVE_IGNORE_LINES), written at most once a minute. Free of `electron`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DamagedFiles, shapeProblem } from './damagedFile';
import type { AgentUsageSample } from './usage';

const QUARTER = 15 * 60_000;
const KEEP_MS = 33 * 24 * 3600_000;
const WRITE_EVERY_MS = 60_000;

interface State {
  v: 1;
  last: Record<string, { session: string; value: number }>;
  /** agent id → quarter hour start (ms, as a key) → tokens. */
  buckets: Record<string, Record<string, number>>;
}

/** Work tokens: input, output and context newly written to the cache. */
export function workTokens(s: Pick<AgentUsageSample, 'input' | 'output' | 'cacheCreation'>): number {
  const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  return n(s.input) + n(s.output) + n(s.cacheCreation);
}

interface Reading {
  agent: string;
  session: string;
  value: number;
  now: number;
}

interface Ledger {
  state: State;
  loaded: boolean;
  dirty: boolean;
  lastWrite: number;
  // Before the first successful read, only the delta for each agent's first
  // sample depends on disk. Later deltas can already be bucketed normally.
  first: Map<string, Reading>;
}

function emptyState(): State {
  return { v: 1, last: {}, buckets: {} };
}

function addTokens(state: State, agent: string, quarter: string, value: number): void {
  const mine = (state.buckets[agent] ??= {});
  mine[quarter] = (mine[quarter] ?? 0) + value;
}

function applyReading(state: State, r: Reading): number {
  const prev = state.last[r.agent];
  let add = 0;
  if (prev) {
    const reset = prev.session !== r.session || r.value < prev.value;
    add = reset ? r.value : r.value - prev.value;
  }
  state.last[r.agent] = { session: r.session, value: r.value };
  addTokens(state, r.agent, String(Math.floor(r.now / QUARTER) * QUARTER), add);
  return add;
}

export class TokenUsage {
  private readonly ledgers = new Map<string | null, Ledger>();

  constructor(private readonly file: () => string | null) {}

  private load(f: string | null): Ledger {
    let ledger = this.ledgers.get(f);
    if (!ledger) {
      ledger = { state: emptyState(), loaded: !f, dirty: false, lastWrite: 0, first: new Map() };
      this.ledgers.set(f, ledger);
    }
    if (ledger.loaded || !f) return ledger;
    let disk = emptyState();
    let bytes: Buffer | undefined;
    try {
      bytes = readFileSync(f);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return ledger;
    }
    if (bytes) {
      let parsed: unknown;
      try { parsed = JSON.parse(bytes.toString('utf8')); } catch { /* quarantine below */ }
      if (shapeProblem(parsed, 'object')) {
        if (!DamagedFiles.saveDamagedCopy(f, bytes)) return ledger;
      } else {
        const raw = parsed as Partial<State>;
        disk = { v: 1, last: raw.last ?? {}, buckets: raw.buckets ?? {} };
      }
    }
    for (const r of ledger.first.values()) applyReading(disk, r);
    for (const [agent, quarters] of Object.entries(ledger.state.buckets)) {
      for (const [quarter, value] of Object.entries(quarters)) addTokens(disk, agent, quarter, value);
    }
    Object.assign(disk.last, ledger.state.last);
    ledger.first.clear();
    ledger.state = disk;
    ledger.loaded = true;
    return ledger;
  }

  /** One live sample from the beat. Answers the work tokens it added. */
  record(sample: AgentUsageSample, now: number): number {
    if (!sample.sessionId) return 0;
    const ledger = this.load(this.file());
    const r = { agent: sample.agentId, session: sample.sessionId, value: workTokens(sample), now };
    const prev = ledger.state.last[r.agent];
    const quarter = String(Math.floor(now / QUARTER) * QUARTER);
    if (prev?.session === r.session && prev.value === r.value && ledger.state.buckets[r.agent]?.[quarter] !== undefined) return 0;
    if (!ledger.loaded && !prev) ledger.first.set(r.agent, r);
    ledger.dirty = true;
    return applyReading(ledger.state, r);
  }

  /** Tokens this agent used from `start` on, by whole quarter hours: the
   *  quarter `start` falls in counts. */
  usedSince(agentId: string, start: number): number {
    return this.sumSince(this.load(this.file()).state, agentId, start) ?? 0;
  }

  /** Distinguish an observed zero from a period with no measured quarter. */
  measuredSince(agentId: string, start: number): number | null {
    const ledger = this.load(this.file());
    return ledger.loaded ? this.sumSince(ledger.state, agentId, start) : null;
  }

  private sumSince(state: State, agentId: string, start: number): number | null {
    const from = Math.floor(start / QUARTER) * QUARTER;
    let sum: number | null = null;
    for (const [quarter, value] of Object.entries(state.buckets[agentId] ?? {})) {
      if (Number(quarter) >= from) sum = (sum ?? 0) + value;
    }
    return sum;
  }

  /** Write when something changed and a minute has passed, or `force`.
   *  Quarters past the window go first. */
  flush(now: number, force = false): void {
    const current = this.file();
    for (const [f, ledger] of this.ledgers) {
      if (f && ledger.dirty && (force || now - ledger.lastWrite >= WRITE_EVERY_MS)) {
        if (this.load(f).loaded) this.write(f, ledger, now);
      }
      if (f !== current && (!f || !ledger.dirty)) this.ledgers.delete(f);
    }
  }

  private write(f: string, ledger: Ledger, now: number): void {
    const s = ledger.state;
    for (const [id, mine] of Object.entries(s.buckets)) {
      for (const k of Object.keys(mine)) if (now - Number(k) > KEEP_MS) delete mine[k];
      if (!Object.keys(mine).length) delete s.buckets[id];
    }
    try {
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, JSON.stringify(s), 'utf8');
      renameSync(tmp, f);
      ledger.dirty = false;
      ledger.lastWrite = now;
    } catch { /* the next beat tries again */ }
  }
}
