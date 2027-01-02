import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

// AEON-5604. Only the commit child gets Trace2. Its private index directory
// is removed by doCommit's finally, including on failures and retries.
// Match the mirror refspec in Hive's post-commit hook, not other Git pushes.
export function mirrorTime(file: string): { ms: number; code: number | null } | null {
  try {
    if (statSync(file).size > 1024 * 1024) return null;
    const pushes = new Set<string>();
    let commit = '', complete = false, ms = 0, code: number | null = null;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.event === 'start' && Array.isArray(e.argv)) {
        if (!commit && (e.argv.includes('commit') || (e.argv.includes('hook') && e.argv.includes('post-commit')))) commit = e.sid;
        else if (commit && e.sid.startsWith(commit + '/') && e.argv.includes('push') &&
                 e.argv.includes('refs/heads/main:refs/heads/hive-main')) pushes.add(e.sid);
      }
      if (e.event !== 'exit') continue;
      if (e.sid === commit) complete = true;
      if (pushes.delete(e.sid)) {
        if (!Number.isFinite(e.t_abs) || e.t_abs < 0 || !Number.isInteger(e.code)) return null;
        ms += e.t_abs * 1000;
        code = e.code;
      }
    }
    return commit && complete && !pushes.size ? { ms, code } : null;
  } catch { return null; } // Missing or incomplete trace is unknown, never a measured zero.
}

// A missing, replaced, truncated, or non-text log must take the usual path.
export function onlyTimingRows(diff: string): boolean {
  const lines = diff.split('\n');
  const hunk = lines.findIndex(line => line.startsWith('@@ '));
  if (hunk < 0 || lines.some(line => /^(new file|deleted file|old mode|new mode) /.test(line))) return false;
  const added = lines.slice(hunk + 1);
  if (added.at(-1) === '') added.pop();
  return added.length > 0 && added.every(line => {
    if (!line.startsWith('+{')) return false;
    try { return JSON.parse(line.slice(1)).kind === 'hive-commit-timing'; }
    catch { return false; }
  });
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

export class CommitTiming {
  private readonly start = performance.now();
  private queuedMs = 0;
  private lockWaitMs = 0;
  private retryMs = 0;
  private readonly commands: Record<string, number> = {};
  private mirrorMs: number | null = 0;
  private mirrorExit: number | null = null;
  private attempts = 0;
  outcome: 'noop' | 'committed' | 'failed' = 'noop';

  dequeue(): void { this.queuedMs = performance.now() - this.start; }

  waited(start: number, lock: boolean): void {
    const ms = performance.now() - start;
    if (lock) this.lockWaitMs += ms;
    else this.retryMs += ms;
  }

  trace(env: NodeJS.ProcessEnv): string {
    return join(dirname(env.GIT_INDEX_FILE!), 'commit-' + (++this.attempts) + '.trace');
  }

  command(name: string, start: number, trace?: string): void {
    const elapsed = performance.now() - start;
    this.commands[name] = (this.commands[name] ?? 0) + elapsed;
    if (!trace) return;
    const push = mirrorTime(trace);
    if (!push || push.ms > elapsed) this.mirrorMs = null;
    else if (this.mirrorMs !== null) {
      this.mirrorMs += push.ms;
      if (push.code !== null) this.mirrorExit = push.code;
    }
  }

  event(): Record<string, unknown> {
    const total = performance.now() - this.start;
    const inclusive = Object.values(this.commands).reduce((sum, n) => sum + n, 0);
    // Individual command times include hooks. Only the top-level phase
    // totals are additive. If the trace failed, retain inclusive times only.
    return {
      kind: 'hive-commit-timing', outcome: this.outcome, attempts: this.attempts,
      totalMs: round(total), queuedMs: round(this.queuedMs), lockWaitMs: round(this.lockWaitMs),
      retryMs: round(this.retryMs), gitMs: this.mirrorMs === null ? null : round(inclusive - this.mirrorMs),
      mirrorMs: this.mirrorMs === null ? null : round(this.mirrorMs), mirrorExit: this.mirrorExit,
      otherMs: round(total - this.queuedMs - this.lockWaitMs - this.retryMs - inclusive),
      commands: Object.fromEntries(Object.entries(this.commands).map(([k, v]) => [k, round(v)]))
    };
  }
}
