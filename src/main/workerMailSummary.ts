import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileIdentity } from './damagedFile';
import type { HiveMessage } from './hive';

type Order = { reqId: string; from: string; orderId?: string };
type Request = Pick<HiveMessage, 'id' | 'from' | 'act' | 'conversation' | 'subject' | 'work'>;

/** Keep the dispatch identifiable in the inbox, filed mail and settlement
 * receipts even after a restart loses the live record. Agent outbox ids
 * are replaced by the router, which never generates this suffix. */
export function workerOrderId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(8).toString('hex')}-order`;
}

export function isWorkerOrder(msg: Partial<HiveMessage>, order: Order): boolean {
  if (msg.act !== 'request' || !msg.id) return false;
  if (order.orderId) return msg.id === order.orderId;
  // An unmarked legacy message could be a follow-up. Keep it visible.
  return msg.from === order.from && msg.conversation === `worker-${order.reqId}`
    && !msg.in_reply_to && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{16}-order$/.test(msg.id);
}

export function notifyUnreadSenders(workerId: string, requests: Request[], send: (mail: Partial<HiveMessage>) => void): void {
  for (const m of requests) {
    try {
      send({
        to: m.from, act: 'inform', in_reply_to: m.id, conversation: m.conversation, work: m.work, requires_reply: false,
        subject: `[no one is there to answer — "${workerId}" is archived] ${m.subject}`,
        body: `Your ${m.act} to ${workerId} was filed in its inbox, but ${workerId} has no live terminal (archived), `
          + 'so it will only be read if it is restored or re-hired under the same id. '
          + 'If you need this done now, route it to an agent on the live roster or hire one.'
      });
    } catch (e) { console.error('[worker] unread notice failed:', m.id, e); }
  }
}

interface Summary {
  done: { at: number; body: string } | null;
  followUpAt: number;
  handoffAt: number;
}
const filed = new Map<string, { stamp: string; summary: Summary }>();

/** Filed messages are immutable. A move, removal or replacement of the directory
 * invalidates its summary. Live mail may be edited in place and is always read. */
export function workerMailSummary(dir: string, order?: Order): Summary {
  const archived = ['.done', '.sent'].includes(basename(dir));
  const identity = archived ? fileIdentity(dir) : null;
  const stamp = identity && order ? JSON.stringify([identity, order.orderId, order.reqId, order.from]) : identity;
  const cached = filed.get(dir);
  if (stamp && cached?.stamp === stamp) return cached.summary;
  const summary: Summary = { done: null, followUpAt: -Infinity, handoffAt: -Infinity };
  let files: string[];
  try { files = readdirSync(dir); } catch { filed.delete(dir); return summary; }
  let complete = true;
  for (const file of files) {
    if (!file.endsWith('.json') || (basename(dir) === '.sent' && file.startsWith('bad-'))) continue;
    const full = join(dir, file);
    try {
      const msg = JSON.parse(readFileSync(full, 'utf8'));
      const at = Date.parse(msg.created_at ?? '');
      if ((msg.from === 'god' || msg.act === 'request' || msg.act === 'query')
        && Number.isFinite(at) && !(order && isWorkerOrder(msg, order))) {
        summary.followUpAt = Math.max(summary.followUpAt, at);
      }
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
