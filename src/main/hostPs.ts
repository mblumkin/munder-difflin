/**
 * AEON-4893: the read-only process list a sandboxed seat cannot read itself
 * (its sandbox denies /bin/ps), served by the integration broker as
 * `GET /host/ps` (integrationBroker.ts) and read by the hive's `bin/host-ps`.
 *
 * Only office processes are listed, never everything the person's user runs:
 * their own apps' command lines can carry private paths and URLs. A process is
 * listed when it descends from the app, holds a floor ticket or the floor hold,
 * or its command line names a path inside one of the office folders (the
 * harness home with the hive and its worktrees, a seat's working folder, the
 * Claude temp folders). Anything else answers as if it did not exist.
 *
 * Never the environment (ps is not given `e`), and token-looking values in a
 * command line are blanked before it is cut to 512 characters.
 *
 * DEPENDENCY-FREE of electron: main wires the inputs (index.ts).
 */
import { execFile } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export interface HostPsRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  state: string;
  /** ISO UTC, to the second, derived from the elapsed time. */
  started: string;
  elapsedS: number;
  tty: string;
  command: string;
}

export interface HostPsScope {
  /** The app's own pid; its descendants are listed. */
  appPid: number;
  /** Only this user's processes. */
  uid: number;
  /** Office folders; a command naming a path inside one is listed (hostPsRoots). */
  roots: string[];
  /** Holders of a floor ticket or the floor hold (floorPids). */
  floorPids: ReadonlySet<number>;
}

export const MAX_COMMAND_CHARS = 512;
export const MAX_ANSWER_BYTES = 256 * 1024;
export const PS_TIMEOUT_MS = 10_000;
export const RATE_PER_MINUTE = 30;

/** ps fields, numeric columns first so the command can hold spaces. */
export const PS_ARGS = ['-axww', '-o', 'pid=,ppid=,pgid=,uid=,stat=,etime=,tty=,command='];

/** `[[dd-]hh:]mm:ss` to seconds; null when it is not that shape. */
export function parseEtime(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!m) return null;
  const [, d, h, mi, s] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(s);
}

/** Parse PS_ARGS output. Null when any line is not that shape, so a changed ps
 *  is reported as unreadable rather than listed wrong. */
export function parseHostPs(output: string, nowMs: number): HostPsRow[] | null {
  const rows: HostPsRow[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    // PITFALL: uid can be negative (nobody is -2 on macOS); one unparsed line would void the whole table.
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s(.*)$/.exec(line);
    if (!m) return null;
    const elapsedS = parseEtime(m[6]);
    if (elapsedS === null) return null;
    const started = new Date(Math.floor(nowMs / 1000) * 1000 - elapsedS * 1000).toISOString().replace(/\.000Z$/, 'Z');
    rows.push({
      pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]),
      state: m[5], started, elapsedS, tty: m[7], command: m[8].trim()
    });
  }
  return rows;
}

const SECRET_FLAG = /(--?(?:token|api[-_]?key|key|secret|password|passwd)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi;
const SECRET_PAIR = /(\b(?:[A-Za-z_]*(?:token|api[-_]?key|secret|password|passwd)|key)=)("[^"]*"|'[^']*'|[^\s&]+)/gi;
const SECRET_HEADER = /(\b(?:authorization:\s*(?:bearer|basic|token)?|bearer)\s+)("[^"]*"|'[^']*'|\S+)/gi;

/** Blank token-looking values, then cut to MAX_COMMAND_CHARS. */
export function redactCommand(command: string): string {
  const out = command
    .replace(SECRET_HEADER, '$1[redacted]')
    .replace(SECRET_FLAG, '$1[redacted]')
    .replace(SECRET_PAIR, '$1[redacted]');
  return out.length > MAX_COMMAND_CHARS ? out.slice(0, MAX_COMMAND_CHARS) : out;
}

/** The office folders, absolute and normalized. A folder that is the person's
 *  home, the filesystem root or an ancestor of home is dropped: it would list
 *  everything (a seat whose working folder is ~ is not a reason to). */
export function hostPsRoots(harnessHome: string | null | undefined, seatCwds: Iterable<string | undefined>, uid: number, homeDir: string): string[] {
  const home = resolve(homeDir);
  const roots = new Set<string>();
  const add = (p: string | null | undefined): void => {
    if (!p || !p.startsWith('/')) return;
    const r = resolve(p);
    if (r === sep || r === home || home.startsWith(r + sep)) return;
    roots.add(r);
  };
  add(harnessHome);
  for (const cwd of seatCwds) add(cwd);
  add(`/private/tmp/claude-${uid}`);
  add(`/tmp/claude-${uid}`);
  return [...roots];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A test for whether a command line names a path inside one of the roots. */
export function officePathTest(roots: readonly string[]): (command: string) => boolean {
  if (!roots.length) return () => false;
  const re = new RegExp(`(?:^|[\\s='":])(?:${roots.map(escapeRe).join('|')})(?:[/\\s'"]|$)`);
  return command => re.test(command);
}

/** The rows the route may show: same user, and descended from the app, a floor
 *  holder, or naming an office path. */
export function hiveRelated(rows: readonly HostPsRow[], scope: HostPsScope): HostPsRow[] {
  const mine = rows.filter(r => r.uid === scope.uid);
  const fromApp = new Set<number>();
  for (let i = 0, parents = [scope.appPid]; i < parents.length; i++) {
    for (const r of mine) {
      if (r.ppid === parents[i] && r.pid !== scope.appPid && !fromApp.has(r.pid)) { fromApp.add(r.pid); parents.push(r.pid); }
    }
  }
  const office = officePathTest(scope.roots);
  return mine.filter(r => fromApp.has(r.pid) || scope.floorPids.has(r.pid) || office(r.command));
}

/** Pids named by the floor queue's tickets and the floor hold (`pid=N`,
 *  `until=pid:N`). Unreadable files are skipped. */
export async function floorPids(hiveRoot: string | null | undefined): Promise<Set<number>> {
  const pids = new Set<number>();
  if (!hiveRoot) return pids;
  const read = async (path: string): Promise<void> => {
    try {
      if (!(await lstat(path)).isFile()) return;
      for (const line of (await readFile(path, 'utf8')).split(/\r?\n/)) {
        const m = /^(?:pid=|until=pid:)(\d+)$/.exec(line.trim());
        if (m) pids.add(Number(m[1]));
      }
    } catch { /* settled while reading */ }
  };
  const queue = join(hiveRoot, 'locks', 'gate-queue');
  let names: string[] = [];
  try { names = await readdir(queue); } catch { /* no queue */ }
  await Promise.all([...names.map(name => read(join(queue, name))), read(join(hiveRoot, 'locks', 'floor-hold'))]);
  return pids;
}

export interface HostPsQuery { pid?: number; pgid?: number; self?: true }

/** `?pid=N`, `?pgid=N`, `?self=1` (the calling seat's own terminal and what
 *  runs under it) or nothing (every office process). Anything else is refused. */
export function parseHostPsQuery(search: string): HostPsQuery | { error: string } {
  const params = new URLSearchParams(search);
  const out: HostPsQuery = {};
  const seen = new Set<string>();
  for (const [k, v] of params) {
    if (seen.has(k)) return { error: `${k.slice(0, 32)} given twice` };
    seen.add(k);
    if (k === 'self') {
      if (v !== '1') return { error: 'self takes only 1' };
      out.self = true;
    } else if (k === 'pid' || k === 'pgid') {
      if (!/^[1-9]\d{0,9}$/.test(v)) return { error: `${k} must be a positive whole number` };
      out[k] = Number(v);
    } else {
      return { error: `unknown parameter ${k.slice(0, 32)}; use ?pid=N, ?pgid=N or ?self=1` };
    }
  }
  if (seen.size > 1) return { error: 'give one of pid, pgid or self' };
  return out;
}

/** The answer for one query: the matching office rows, commands redacted,
 *  sorted by pid, cut to MAX_ANSWER_BYTES. A pid outside the office reads as
 *  absent, the same as one that does not exist. `selfPid` is the calling
 *  seat's terminal; `self` lists it and its descendants. */
export function hostPsAnswer(rows: readonly HostPsRow[], scope: HostPsScope, query: HostPsQuery, selfPid?: number): { rows: HostPsRow[]; truncated: boolean } {
  let shown = hiveRelated(rows, scope);
  if (query.pid !== undefined) shown = shown.filter(r => r.pid === query.pid);
  if (query.pgid !== undefined) shown = shown.filter(r => r.pgid === query.pgid);
  if (query.self) {
    const tree = new Set<number>(selfPid ? [selfPid] : []);
    for (let grew = true; grew;) {
      grew = false;
      for (const r of shown) if (tree.has(r.ppid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; }
    }
    shown = shown.filter(r => tree.has(r.pid));
  }
  shown = shown.map(r => ({ ...r, command: redactCommand(r.command) })).sort((a, b) => a.pid - b.pid);
  // One serialization per row; the envelope and commas are counted in the budget. PITFALL: budget the
  // longer envelope (false is one byte longer than true), or an uncut answer can end one byte over the cap.
  let budget = MAX_ANSWER_BYTES - Buffer.byteLength(JSON.stringify({ rows: [], truncated: false }));
  let keep = 0;
  for (const r of shown) {
    budget -= Buffer.byteLength(JSON.stringify(r)) + (keep ? 1 : 0);
    if (budget < 0) break;
    keep++;
  }
  return { rows: shown.slice(0, keep), truncated: keep < shown.length };
}

/** The host's process table, read with a fixed argv and no shell. */
export function readHostPs(nowMs = Date.now()): Promise<HostPsRow[] | null> {
  if (process.platform === 'win32') return Promise.resolve(null);
  return new Promise(res => {
    execFile('/bin/ps', PS_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      res(err ? null : parseHostPs(String(stdout), nowMs));
    });
  });
}

/** One call at a time per seat, and RATE_PER_MINUTE a minute. */
export class HostPsLimiter {
  private readonly busy = new Set<string>();
  private readonly calls = new Map<string, number[]>();

  constructor(private readonly perMinute = RATE_PER_MINUTE) {}

  take(workerId: string, nowMs = Date.now()): 'ok' | 'busy' | 'rate' {
    if (this.busy.has(workerId)) return 'busy';
    const recent = (this.calls.get(workerId) ?? []).filter(t => nowMs - t < 60_000);
    if (recent.length >= this.perMinute) { this.calls.set(workerId, recent); return 'rate'; }
    recent.push(nowMs);
    this.calls.set(workerId, recent);
    this.busy.add(workerId);
    return 'ok';
  }

  done(workerId: string): void {
    this.busy.delete(workerId);
  }
}

export interface HostPsEvent {
  kind: 'host-ps';
  agentId: string;
  query: HostPsQuery;
  status: number;
  rows: number;
  ms: number;
  error?: string;
}

export interface HostPsDeps {
  read: () => Promise<HostPsRow[] | null>;
  scope: () => Promise<HostPsScope>;
  limiter: HostPsLimiter;
  log?: (event: HostPsEvent) => void;
  now?: () => number;
}

/** The whole route behind the broker's token check: limits, the read, the
 *  filter, and one audit line per call, refused or not. `selfPid` is the
 *  caller's own terminal, for `?self=1`; a token with none gets 404. */
export async function hostPsRequest(workerId: string, search: string, deps: HostPsDeps, selfPid?: number): Promise<{ status: number; body: unknown }> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const query = parseHostPsQuery(search);
  const finish = (status: number, body: unknown, rows = 0, error?: string): { status: number; body: unknown } => {
    try { deps.log?.({ kind: 'host-ps', agentId: workerId, query: 'error' in query ? {} : query, status, rows, ms: now() - t0, ...(error ? { error } : {}) }); } catch { /* the log never fails the call */ }
    return { status, body };
  };
  if ('error' in query) return finish(400, { error: query.error, code: 'bad_request' }, 0, 'bad_request');
  if (query.self && !selfPid) return finish(404, { error: 'this token has no terminal of its own', code: 'no_terminal' }, 0, 'no_terminal');
  const slot = deps.limiter.take(workerId, t0);
  if (slot === 'busy') return finish(429, { error: 'one process list at a time per seat', code: 'busy' }, 0, 'busy');
  if (slot === 'rate') return finish(429, { error: `at most ${RATE_PER_MINUTE} process lists a minute per seat`, code: 'rate_limited' }, 0, 'rate_limited');
  try {
    const rows = await deps.read();
    if (!rows) return finish(503, { error: 'the process table could not be read', code: 'ps_failed' }, 0, 'ps_failed');
    const answer = hostPsAnswer(rows, await deps.scope(), query, selfPid);
    return finish(200, answer, answer.rows.length);
  } catch {
    return finish(500, { error: 'the process list failed', code: 'internal' }, 0, 'internal');
  } finally {
    deps.limiter.done(workerId);
  }
}
