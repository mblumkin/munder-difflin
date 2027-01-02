import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

function deadHolder(lock: string): string | null {
  try {
    const text = readFileSync(join(lock, 'holder'), 'utf8');
    const owner = Number(/\bowner=(\d+)/.exec(text)?.[1]);
    if (!Number.isSafeInteger(owner) || owner <= 0) return null;
    try { process.kill(owner, 0); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return text;
    }
  } catch { /* Unknown ownership must be respected. */ }
  return null;
}

/** One immediate attempt, with one retry after recovering a provably dead
 * owner. No sleeps or shell process on the Electron thread. */
export function withTaskLock<T>(root: string, work: () => T): T {
  mkdirSync(root, {recursive:true});
  const lock = join(root, 'tasks.json.lock');
  const busy = () => new Error('Task ledger is busy. Nothing was written. Retry the task edit.');
  const checkRecovery = () => {
    try { lstatSync(join(root, 'tasks.json.recovery')); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
    throw busy();
  };
  checkRecovery();
  try { mkdirSync(lock); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const previous = deadHolder(lock);
    if (!previous) throw busy();
    checkRecovery();
    const stale = lock + '.stale.' + randomUUID();
    try { renameSync(lock, stale); } catch { throw busy(); }
    let verified = false;
    try { verified = readFileSync(join(stale, 'holder'), 'utf8') === previous; } catch { /* unavailable ownership */ }
    if (!verified) {
      try { renameSync(stale, lock); } catch (error) { console.error('[tasks] could not restore lock:', error); }
      throw busy();
    }
    rmSync(stale, { recursive:true });
    try { mkdirSync(lock); } catch { throw busy(); }
  }
  try {
    checkRecovery();
    writeFileSync(join(lock, 'holder'), new Date().toISOString() + ' pid=' + process.pid + ' owner=' + process.pid + '\n');
    return work();
  } finally { rmSync(lock, {recursive:true}); }
}
