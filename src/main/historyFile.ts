import { readFileSync } from 'node:fs';
import { writeAtomic } from './atomicTextFile';

/** A missing ledger is new. An unreadable one must survive the next event. */
export function readHistoryFile<T>(file: string, parse: (text: string) => T[]): T[] | null {
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null; }
  try { return parse(text); } catch { return null; }
}

export function historyArray(text: string): unknown[] {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error('expected an array of history rows');
  return rows;
}

export function writeHistoryFile(file: string, text: string): void {
  try { writeAtomic(file, text); } catch { /* recording must never fail the event */ }
}
