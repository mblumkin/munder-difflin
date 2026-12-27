import { readFileSync, readdirSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';

export const STANDING_TEMP_NOTE =
  'You are a standing temp. Report progress with "act":"inform" and stay available between assignments. '
  + 'Only send "act":"done" after god releases this hiring by creating agents/god/releases/<your worker id>.';

/** A prior hiring's release or a done sent before permission cannot end this hiring. */
export function standingReleaseAllowsDone(root: string | null, id: string, hired: number, done: number): boolean {
  if (!root || !/^worker-[A-Za-z0-9._-]+$/.test(id)) return false;
  try {
    const release = statSync(join(root, 'agents', 'god', 'releases', id));
    return release.isFile() && hired < release.mtimeMs && release.mtimeMs <= done;
  } catch { return false; }
}

/** The hive's backstop (bin/floor-hold.mjs BACKSTOP_S). Like the hive, it ends only tag and ledger holds: a pid or
 *  epoch hold ends on its own condition, however long that takes. */
const FLOOR_HOLD_BACKSTOP_MS = 8 * 3_600_000;

/** Only ESRCH proves a process is gone; EPERM is a live one. */
function pidGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Boot time, or null when the system will not say (a sandbox refuses uptime): then no boot rule, as in the hive. */
function bootedAt(now: number): number | null {
  try { return now - uptime() * 1000; } catch { return null; }
}

/** Does a live floor hold stop everyone, or does this worker own a live run in the floor queue? */
function waitsOnFloor(hiveRoot: string, workerId: string, workerName: string, spawnedAt: number, now: number): boolean {
  const locks = join(hiveRoot, 'locks');
  try {
    const file = join(locks, 'floor-hold');
    const until = /^until=(.+)$/m.exec(readFileSync(file, 'utf8'))?.[1].trim();
    const written = statSync(file).mtimeMs;
    const pid = /^pid:([1-9]\d*)$/.exec(until ?? '');
    const epoch = /^epoch:(\d+)$/.exec(until ?? '');
    // As in the hive (AEON-3391): a pid hold written before the last boot may name a pid that is now another program.
    const boot = bootedAt(now);
    const pidOver = pid && ((boot !== null && written < boot) || pidGone(Number(pid[1])));
    const backstop = /^(tag|ledger):/.test(until ?? '') && now - written >= FLOOR_HOLD_BACKSTOP_MS;
    if (until && !backstop && !pidOver && !(epoch && now >= Number(epoch[1]) * 1000)) return true;
  } catch { /* no hold */ }
  const queue = join(locks, 'gate-queue');
  let names: string[];
  try { names = readdirSync(queue); } catch { return false; }
  return names.some((name) => {
    try {
      const lines = readFileSync(join(queue, name), 'utf8').split(/\r?\n/);
      // The queue writes the display name (bin/floor-queue.mjs agent=), the name reap's cleanup also matches.
      if (![`agent=${workerId}`, `agent=${workerName}`, `seat=${workerId}`].some((l) => lines.includes(l))) return false;
      const at = Date.parse(lines.find((l) => l.startsWith('at='))?.slice(3) ?? '');
      const pid = Number(lines.find((l) => /^pid=[1-9]\d*$/.test(l))?.slice(4));
      // at= is in seconds; an earlier worker's ticket must not protect a reused id.
      return at + 1000 >= spawnedAt && pid > 0 && !pidGone(pid);
    } catch { return false; } // settled while we looked
  });
}

/** When each worker was last seen waiting on the floor. Its idle clock restarts there: without that, the hold's
 *  end would reap every waiting temp at once, before the news of it could wake them. */
const waitedAt = new Map<string, number>();

/** A current hold or floor wait prevents an otherwise idle worker from being reaped. */
export function shouldReapIdleWorker(
  hiveRoot: string | null, workerId: string, spawnedAt: number,
  idleMs: number, timeoutMs: number, now = Date.now(), standing = false, workerName = workerId
): boolean {
  // Runs every tick per worker, so the floor is read only once the silence is worth asking about.
  if (standing || idleMs <= timeoutMs / 2) return false;
  const known = hiveRoot && /^worker-[A-Za-z0-9._-]+$/.test(workerId);
  const key = `${workerId}\t${spawnedAt}`;
  if (known && waitsOnFloor(hiveRoot, workerId, workerName, spawnedAt, now)) { waitedAt.set(key, now); return false; }
  if (Math.min(idleMs, now - (waitedAt.get(key) ?? 0)) <= timeoutMs) return false;
  if (!known) return true;
  try {
    const hold = JSON.parse(readFileSync(join(hiveRoot, 'agents', workerId, 'parked.json'), 'utf8')) as {
      holder?: unknown; reason?: unknown; since?: unknown; expected_by?: unknown;
    };
    if (hold.holder !== workerId || typeof hold.reason !== 'string' || !hold.reason.trim()) return true;
    const since = Date.parse(String(hold.since ?? ''));
    const expectedBy = Date.parse(String(hold.expected_by ?? ''));
    // hold.sh stamps seconds, while spawnedAt has milliseconds. A prior worker's
    // persisted marker must not protect a reused id after a new spawn.
    if (!Number.isFinite(since) || since + 1000 <= spawnedAt || since > now + 120_000) return true;
    if (!Number.isFinite(expectedBy) || expectedBy < since || now > expectedBy + 120_000) return true;
    return false;
  } catch {
    return true; // absent or malformed marker cannot establish a live hold
  }
}


/** A boot notice includes expired parks too: the reset can fall during the outage. */
export function disconnectedParkedWorkers(root: string, agents: Record<string, { archived?: boolean }>,
  running: string[], now = Date.now()): string[] {
  const parked: string[] = [];
  for (const [id, entry] of Object.entries(agents)) {
    if (entry.archived || running.includes(id) || !/^worker-[A-Za-z0-9._-]+$/.test(id)) continue;
    try {
      const hold = JSON.parse(readFileSync(join(root, 'agents', id, 'parked.json'), 'utf8'));
      const since = Date.parse(hold?.since);
      const until = Date.parse(hold?.expected_by);
      if (hold?.kind === 'park' && hold.holder === id && since <= now && until >= since)
        parked.push(until < now ? id + ' (hold expired)' : id);
    } catch { /* A missing or invalid record is not a park. */ }
  }
  return parked;
}
