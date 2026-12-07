import { readFileSync } from 'node:fs';
import { fileIdentity } from './damagedFile';

type Archive = { tasks?: unknown };
// Only the current floor's archive is retained. Read-only callers may share
// its parse; callers handing data to another owner must copy it first.
let last: { path: string; identity: string; doc: Archive } | undefined;

export function readTaskArchive(path: string): Archive {
  const identity = fileIdentity(path);
  if (identity && last?.path === path && last.identity === identity) return last.doc;
  const doc: Archive = JSON.parse(readFileSync(path, 'utf8'));
  if (identity) last = { path, identity, doc };
  return doc;
}
