import { readFileSync, statSync } from 'node:fs';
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

/** A bounded, current hive hold prevents an otherwise idle worker from being reaped. */
export function shouldReapIdleWorker(
  hiveRoot: string | null, workerId: string, spawnedAt: number,
  idleMs: number, timeoutMs: number, now = Date.now(), standing = false
): boolean {
  if (standing || idleMs <= timeoutMs) return false;
  if (!hiveRoot || !/^worker-[A-Za-z0-9._-]+$/.test(workerId)) return true;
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
