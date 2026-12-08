import type { Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function isRotationSegment(name: string, base: string): boolean {
  const prefix = base + '.rotation-';
  return name.startsWith(prefix) && /^\d{13}-[a-f0-9-]{36}$/.test(name.slice(prefix.length));
}

export function newestRotation(path: string, entries: Dirent[]): string | undefined {
  const base = basename(path);
  const names = entries.filter(entry => entry.isFile() && isRotationSegment(entry.name, base));
  const newest = names.map(entry => entry.name).sort().pop();
  return newest && join(dirname(path), newest);
}
