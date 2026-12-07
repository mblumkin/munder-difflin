/**
 * The roster on disk — agents, their notes, worktree paths, archived and
 * restorable entries, and parked message queues, stored as one JSON file beside
 * the hive.
 *
 * WHY THIS EXISTS. This is the UI floor (cards, notes, queues, worktrees).
 * Hive identity — id, role, cwd, session — lives in `<harnessHome>/hive/registry.json`
 * and is what agents read. The two must not drift: `description` here is the
 * same durable job string as registry `role`, never live status (pause/idle).
 *
 * All of that used to live only in the renderer's localStorage,
 * and localStorage is partitioned by ORIGIN. A dev run loads the renderer from
 * `http://localhost:5173` and a packaged build loads it from `file://`, so the
 * two never see each other's storage: switching between them showed an empty
 * floor and no notes, even though the hive on disk (sessions, memory, inboxes,
 * tasks) was right there and intact. A file keyed on `harnessHome` is shared by
 * both, because it is addressed by path rather than by page origin.
 *
 * localStorage is still written exactly as before. This file is an ADDITION, not
 * a migration away from it — if anything here fails, the renderer falls back to
 * the storage it has always used and nothing is lost.
 *
 * Durability rules, in order of how much they matter:
 *   1. Never lose a roster. Every write first copies the previous file into
 *      `roster-backups/`. Nothing in that folder is ever overwritten, and the
 *      backup on every write stays: it is the cheapest insurance in the app.
 *      The FOLDER is capped, though. It used to be unbounded, which on a busy
 *      floor is thousands of copies a day of a file that changes on every note,
 *      rename, archive and queue move, and it sits under harnessHome so even a
 *      full `app:resetAll` never cleared it. See shared/retention.ts for the
 *      rule: the newest 50 always, plus one per day for the last 30 days.
 *   2. Never write a truncated file. Writes go to a temp file and are renamed
 *      into place, so a crash mid-write leaves the previous file untouched.
 *   3. Never let an empty renderer erase a full roster. See `write`.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reapRosterBackups } from './retention';

/** Backups written between two prunes. Small enough that the folder is never
 *  far over its cap inside one run, large enough that a directory listing is
 *  not paid on every note the user types. */
const PRUNE_EVERY = 25;

/** What the renderer mirrors to disk. The inner agent shape is deliberately
 *  opaque here — the renderer's store owns it, and repeating it would mean
 *  editing this file every time an agent gains a field. Main only counts. */
export interface RosterSnapshot {
  version: 1;
  savedAt: string;
  agents: unknown[];
  archived: unknown[];
  restorable: unknown[];
  queues: Record<string, unknown[]>;
  selectedId: string | null;
}

export interface RosterWriteResult {
  ok: boolean;
  /** Set when the write was deliberately declined; the file is unchanged. */
  skipped?: 'empty-first-write';
  error?: string;
}

export function rosterPath(home: string): string {
  return join(home, 'roster.json');
}

export function rosterBackupDir(home: string): string {
  return join(home, 'roster-backups');
}

function isSnapshot(v: unknown): v is RosterSnapshot {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<RosterSnapshot>;
  return Array.isArray(s.agents) && Array.isArray(s.archived) && Array.isArray(s.restorable);
}

function entryCount(s: RosterSnapshot): number {
  return s.agents.length + s.archived.length + s.restorable.length;
}

/**
 * Reads and writes one home folder's roster.
 *
 * A class rather than free functions because the empty-guard needs to know
 * whether THIS run has written yet, and a module-level flag would be invisible
 * shared state that no test could reset. One instance per process in `index.ts`;
 * tests make their own. The instance lives in MAIN, so a renderer reload reuses
 * it: the guard's state survives reloads (the 2026-08-16 incident was two
 * refusal-worthy writes in one run, minutes apart) and re-arms only on a fresh
 * app launch.
 */
export class RosterStore {
  /** Set once this store has written successfully. The empty-guard applies only
   *  before that: see `write`. */
  private wrote = false;
  /** Disambiguates backups made inside the same millisecond. Two writes in one
   *  tick used to produce the same filename, and the second silently replaced
   *  the first — a backup folder that quietly loses backups is worse than none. */
  private backupSeq = 0;
  /** Backups written since the last prune. See `backup`. */
  private sinceReap = 0;

  constructor(private readonly getHome: () => string | null) {}

  private home(): string | null {
    try { return this.getHome(); } catch { return null; }
  }

  /** The stored roster, or null when there isn't one (or it can't be parsed).
   *  Null means "no opinion" — the renderer then keeps using localStorage, so a
   *  corrupt file degrades to the old behaviour instead of to an empty floor. */
  read(): RosterSnapshot | null {
    const home = this.home();
    if (!home) return null;
    try {
      const p = rosterPath(home);
      if (!existsSync(p)) return null;
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      return isSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Write the roster, keeping the previous contents as a backup.
   *
   * THE EMPTY-GUARD. The dangerous sequence is: open the packaged build for the
   * first time, its localStorage is empty (different origin), the store boots
   * with zero agents, and the first mirror write flattens a file that holds a
   * real roster. So an empty write is refused until this run has landed a
   * NON-empty write — only then has the renderer proven it actually holds a
   * roster, and a later empty write means the user really removed their agents
   * (refusing those would make deletion impossible). The guard must survive a
   * refusal: a renderer reload used to re-send the same empty snapshot, and
   * because the first refusal disarmed the guard, the second empty write went
   * through and flattened the file (seen live 2026-08-16 20:40:03). The previous
   * file is backed up either way, so even a wrong call here is recoverable.
   */
  write(snap: unknown): RosterWriteResult {
    const home = this.home();
    if (!home) return { ok: false, error: 'no harnessHome' };
    if (!isSnapshot(snap)) return { ok: false, error: 'invalid snapshot' };
    const p = rosterPath(home);
    try {
      mkdirSync(home, { recursive: true });
      const existing = !this.wrote && entryCount(snap) === 0 ? this.read() : null;

      if (existing && entryCount(existing) > 0) {
        // Back it up anyway: what is on disk right now is exactly what we are
        // protecting, and a copy of it costs nothing. `wrote` stays false: the
        // guard disarms only when a non-empty write lands, never on a refusal.
        this.backup(home, p, 'declined');
        console.warn('[roster] refused to overwrite a non-empty roster with an empty one');
        return { ok: false, skipped: 'empty-first-write' };
      }

      this.backup(home, p, this.wrote ? 'write' : 'run-start');

      const body: RosterSnapshot = {
        version: 1,
        savedAt: new Date().toISOString(),
        agents: snap.agents,
        archived: snap.archived,
        restorable: snap.restorable,
        queues: snap.queues && typeof snap.queues === 'object' ? snap.queues : {},
        selectedId: typeof snap.selectedId === 'string' ? snap.selectedId : null
      };
      // Temp + rename: `rename` is atomic within a filesystem, so a crash leaves
      // either the old file or the new one, never half of either.
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
      renameSync(tmp, p);
      this.wrote = true;
      return { ok: true };
    } catch (e) {
      try { rmSync(`${p}.tmp`, { force: true }); } catch { /* noop */ }
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Retire the active roster during a full reset: copied into `roster-backups/`
   * first, then the live file is removed.
   *
   * Reset wipes the hive, and the roster must not be left behind as the one
   * survivor — pointing the home folder back here afterwards would show a floor
   * full of agents whose sessions, memory and inboxes no longer exist. Archived
   * before deletion, so the reset can be recovered from the latest backup.
   */
  archive(): { recoveryPath: string; error: string } | undefined {
    const home = this.home();
    if (!home) return;
    const p = rosterPath(home);
    try {
      if (!existsSync(p)) return;
      this.backup(home, p, 'reset');
      rmSync(p, { force: true });
    } catch (error) {
      return { recoveryPath: p, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Copy the current roster into the backup folder, then keep the folder inside
   * its cap.
   *
   * The backup on every write is right and it stays. What was wrong was the
   * folder: the last line of defence does not need three thousand copies of the
   * same roster, and nothing else ever removed them. `reapRosterBackups` keeps
   * the newest 50 plus one per day for a month, which covers both recoveries
   * that actually happen: the bad write noticed in the next minute, and the
   * agent noticed missing some day last week.
   *
   * Pruned on a counter rather than on every write because the reap reads the
   * whole directory, and this runs on every note and every queue move. The
   * hourly sweep in main/retention.ts catches an app that writes fewer than
   * PRUNE_EVERY backups in a run.
   */
  private backup(home: string, p: string, reason: string): void {
    try {
      if (reason !== 'reset' && !existsSync(p)) return;
      const dir = rosterBackupDir(home);
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      this.backupSeq += 1;
      const fresh = `roster-${stamp}-${this.backupSeq}-${reason}.json`;
      copyFileSync(p, join(dir, fresh));
    } catch (error) {
      if (reason === 'reset') throw error;
      return; // Ordinary saves may continue if the backup folder is unavailable.
    }
    this.sinceReap += 1;
    if (this.sinceReap >= PRUNE_EVERY) {
      this.sinceReap = 0;
      try { reapRosterBackups(home); } catch { /* a failed prune must never block the write */ }
    }
  }
}

export interface RosterRegistryView {
  /** The registry's archived flag for an id, or undefined when it has no entry. */
  archived(id: string): boolean | undefined;
  /** True while the id owns a live PTY in this process. */
  live(id: string): boolean;
  godId?: string | null;
}

/**
 * Bring a roster snapshot into line with registry.json (AEON-3836).
 *
 * A finished worker row (worker-*) that the registry has archived and that owns
 * no live PTY never stays a live or restorable row: it moves to `archived`, so no
 * roster load or restore pass can respawn a released worker. Every startup also
 * archives non-worker agents in the registry (archiveOrphanedAgents), so those
 * keep their place and stay restorable. In the other direction, a row the app
 * archived that the registry still has live is returned in `toArchive`, for the
 * caller to archive through hive.setArchived (which writes registry.json and logs).
 */
export function reconcileRosterWithRegistry(
  snap: RosterSnapshot, reg: RosterRegistryView
): { snap: RosterSnapshot; toArchive: string[] } {
  const idOf = (row: unknown): string | null => {
    const id = row && typeof row === 'object' ? (row as { id?: unknown }).id : undefined;
    return typeof id === 'string' && id ? id : null;
  };
  const retired = (row: unknown): boolean => {
    const id = idOf(row);
    return !!id && id.startsWith('worker-') && reg.archived(id) === true && !reg.live(id);
  };
  const moved = [...snap.agents, ...snap.restorable].filter(retired);
  const toArchive: string[] = [];
  for (const row of snap.archived) {
    const id = idOf(row);
    if (id && id !== reg.godId && reg.archived(id) === false && !reg.live(id) && !toArchive.includes(id)) toArchive.push(id);
  }
  if (moved.length === 0) return { snap, toArchive };
  const movedIds = new Set(moved.map(idOf));
  const archived = snap.archived.filter((row) => !movedIds.has(idOf(row)));
  for (const row of moved) {
    const { ptyId: _pty, carrying: _c, currentStation: _s, ...rest } = row as Record<string, unknown>;
    if (!archived.some((r) => idOf(r) === idOf(row))) archived.push({ ...rest, archived: true, status: 'idle', action: 'archived' });
  }
  return {
    snap: {
      ...snap,
      agents: snap.agents.filter((row) => !retired(row)),
      restorable: snap.restorable.filter((row) => !retired(row)),
      archived,
      selectedId: snap.selectedId && movedIds.has(snap.selectedId) ? null : snap.selectedId
    },
    toArchive
  };
}
