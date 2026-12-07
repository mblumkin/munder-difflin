import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { writeAtomic } from './atomicTextFile';

/** A missing ledger is new. An unreadable one must survive the next event. */
export function readHistoryFile<T>(file: string, parse: (text: string) => T[]): T[] | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    console.warn(`[history] Could not read ${file} (${code ?? 'unknown error'}); will retry on the next read.`);
    return null;
  }
  try { return parse(text); } catch { /* Preserve the malformed ledger before starting fresh. */ }

  const backup = `${file}.unreadable-${Date.now()}-${randomUUID()}`;
  try {
    if (!lstatSync(file).isFile()) throw new Error('not a regular ledger');
    renameSync(file, backup);
  } catch {
    console.warn(`[history] Could not move unreadable ledger ${file} to ${backup}; recording is paused for this ledger.`);
    return null;
  }
  console.warn(`[history] Moved unreadable ledger ${file} to ${backup}; recording will resume with an empty ledger.`);
  return [];
}

export function historyArray(text: string): unknown[] {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error('expected an array of history rows');
  return rows;
}

export function writeHistoryFile(file: string, text: string): void {
  try { writeAtomic(file, text); } catch { /* recording must never fail the event */ }
}
