import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileIdentity } from './damagedFile';

interface Summary {
  done: { at: number; body: string } | null;
  godAt: number;
  handoffAt: number;
}
const filed = new Map<string, { stamp: string; summary: Summary }>();

/** Filed messages are immutable. A move, removal or replacement of the directory
 * invalidates its summary. Live mail may be edited in place and is always read. */
export function workerMailSummary(dir: string): Summary {
  const archived = ['.done', '.sent'].includes(basename(dir));
  const stamp = archived ? fileIdentity(dir) : null;
  const cached = filed.get(dir);
  if (stamp && cached?.stamp === stamp) return cached.summary;
  const summary: Summary = { done: null, godAt: -Infinity, handoffAt: -Infinity };
  let files: string[];
  try { files = readdirSync(dir); } catch { filed.delete(dir); return summary; }
  let complete = true;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const full = join(dir, file);
    try {
      const msg = JSON.parse(readFileSync(full, 'utf8'));
      const at = Date.parse(msg.created_at ?? '');
      if (msg.from === 'god' && Number.isFinite(at)) summary.godAt = Math.max(summary.godAt, at);
      if (msg.act === 'done') {
        const doneAt = Number.isFinite(at) ? at : statSync(full).mtimeMs;
        if (!summary.done || doneAt > summary.done.at) {
          const body = typeof msg.body === 'string' && msg.body.trim() ? msg.body : typeof msg.subject === 'string' ? msg.subject : '';
          summary.done = { at: doneAt, body };
        }
      }
      if (msg.act === 'inform' && /HANDOFF\.md/.test(`${msg.subject ?? ''}\n${msg.body ?? ''}`)) {
        summary.handoffAt = Math.max(summary.handoffAt, Number.isFinite(at) ? at : Infinity);
      }
    } catch { complete = false; }
  }
  if (stamp && complete) filed.set(dir, { stamp, summary });
  return summary;
}
