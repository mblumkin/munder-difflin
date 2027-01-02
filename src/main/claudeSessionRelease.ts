/**
 * Free a Claude conversation before `--resume` reopens it.
 *
 * 0.5.3, user report: Restart & Continue in Monitors answered that the Claude
 * session was already active, attach to it or stop it; the user stopped it
 * from a new terminal window and then it worked. Claude Code 2.1 keeps a
 * registry of live sessions and refuses `--resume <id>` while anything in it
 * holds that id: "Run `claude agents` to find its id, then `claude attach <id>`
 * to open it, or `claude stop <id>` first to resume it here."
 *
 * Two holders exist on disk under the Claude config dir:
 *   sessions/<pid>.json    an interactive process: {pid, sessionId, procStart}.
 *                          Ours is the old agent process, still exiting when
 *                          the respawn starts, or left behind by a shell.
 *   jobs/<short>/state.json a background session run by Claude's daemon:
 *                          {sessionId, daemonShort, state}. `claude stop <short>`
 *                          ends it and keeps the conversation.
 *
 * Reading is pure (tested against fixture dirs); stopping is the caller's.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFile } from 'node:child_process';

export interface SessionHolder {
  kind: 'interactive' | 'background';
  /** interactive: the process holding the session. */
  pid?: number;
  /** interactive: the process start time Claude recorded, to refuse a reused pid. */
  procStart?: string;
  /** background: the id `claude stop` takes. */
  shortId?: string;
  state?: string;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Background states that no longer hold a session. 'done' is NOT one of them:
 *  it means the turn finished and the session sits idle, still holding the id
 *  (`claude agents --json` lists it as active). Background jobs are never stopped automatically. */
const FINISHED_JOB_STATES = new Set(['stopped', 'completed', 'exited', 'killed']);

export function findSessionHolders(sessionId: string, claudeDir: string, selfPid = process.pid): SessionHolder[] {
  const out: SessionHolder[] = [];
  if (!sessionId) return out;
  let names: string[] = [];
  try { names = readdirSync(join(claudeDir, 'sessions')); } catch { /* none */ }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const j = readJson(join(claudeDir, 'sessions', name));
    if (!j || j.sessionId !== sessionId || typeof j.pid !== 'number' || j.pid === selfPid) continue;
    out.push({ kind: 'interactive', pid: j.pid, procStart: typeof j.procStart === 'string' ? j.procStart : undefined });
  }
  let jobs: string[] = [];
  try { jobs = readdirSync(join(claudeDir, 'jobs')); } catch { /* none */ }
  for (const dir of jobs) {
    const j = readJson(join(claudeDir, 'jobs', dir, 'state.json'));
    if (!j || (j.sessionId !== sessionId && j.resumeSessionId !== sessionId)) continue;
    const state = typeof j.state === 'string' ? j.state : undefined;
    if (state && FINISHED_JOB_STATES.has(state)) continue;
    out.push({ kind: 'background', shortId: typeof j.daemonShort === 'string' ? j.daemonShort : basename(dir), state });
  }
  return out;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function run(file: string, args: string[], timeoutMs: number, env = process.env): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, env }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout ?? '') });
    });
  });
}

export interface ClaudeOwner { dir: string; hive: string; seat: string }

function ownerFile(owner: ClaudeOwner): string {
  return join(owner.dir, createHash('sha256').update(JSON.stringify([owner.hive, owner.seat])).digest('hex') + '.json');
}

async function utcStart(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === 'win32') return;
  const r = await run('ps', ['-o', 'lstart=', '-p', String(pid)], 3000, { ...process.env, TZ: 'UTC', LC_ALL: 'C' });
  return r.ok ? r.out.trim().replace(/\s+/g, ' ') || undefined : undefined;
}

/** A terminal can exit or be replaced before ps answers. Never attribute its successor to it. */
export async function rememberClaudeProcess(owner: ClaudeOwner, pid: number, stillOwned: () => boolean): Promise<void> {
  try {
    const start = await utcStart(pid);
    if (!start || !stillOwned()) return;
    mkdirSync(owner.dir, { recursive: true, mode: 0o700 });
    const file = ownerFile(owner);
    const tmp = file + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify({ seat: owner.seat, hive: owner.hive, pid, start }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* A missing record disables automatic release. */ }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Only a recorded orphan of this seat. A typed session id alone proves no ownership. */
export async function releaseClaudeSession(
  sessionId: string, claudeDir: string, owner: ClaudeOwner, inUse: (pid: number) => boolean, waitMs = 3000
): Promise<string[]> {
  const recorded = readJson(ownerFile(owner));
  if (!recorded || recorded.seat !== owner.seat || recorded.hive !== owner.hive ||
      typeof recorded.pid !== 'number' || typeof recorded.start !== 'string') return [];
  const { pid, start } = recorded;
  const orphan = async () => {
    if (!start || await utcStart(pid) !== start) return false;
    const current = readJson(ownerFile(owner));
    return current?.pid === pid && current.start === start && current.seat === owner.seat && current.hive === owner.hive &&
      findSessionHolders(sessionId, claudeDir).some(h => h.kind === 'interactive' && h.pid === pid &&
        h.procStart?.trim().replace(/\s+/g, ' ') === start) && !inUse(pid);
  };
  if (!(await orphan())) return [];
  try { process.kill(pid, 'SIGTERM'); } catch { return []; }
  const until = Date.now() + waitMs;
  while (alive(pid) && Date.now() < until) await sleep(100);
  if (alive(pid) && await orphan()) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    await sleep(200);
  }
  return [`term ${pid} ${alive(pid) ? 'still alive' : 'ok'}`];
}
