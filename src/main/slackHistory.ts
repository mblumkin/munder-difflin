/**
 * The Slack ledger on disk: every message a Slack thread pushed at us, and
 * every post we made back (a worker's direct reply through the loopback
 * endpoint, the done-summary poller, the app's own `slack:reply`). Before it existed the app
 * could post to Slack and had no record that it had.
 *
 * Same shape and the same reasons as triggerHistory.ts: its own file in
 * userData (append-heavy, disposable, never able to cost the user a setting),
 * newest first on disk, capped, every disk touch wrapped so recording an event
 * can never fail the event. The row shape and the cap live in
 * shared/slackHistory.ts, where the test can reach them without electron.
 *
 * SECURITY: rows are built field by field; the bot token never reaches this
 * module. Text is the Slack message body as posted or received.
 */
import { officePaths } from '../core/paths';
import { readHistoryFile, writeHistoryFile, historyArray } from './historyFile';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseSlackHistory, withSlackHistoryEntry, type SlackHistoryEntry, type SlackHistoryInput } from '../shared/slackHistory';

function historyPath(): string {
  return join(officePaths().userData(), 'slack-history.json');
}

function readAll(): SlackHistoryEntry[] | null {
  return readHistoryFile(historyPath(), text => parseSlackHistory(historyArray(text)));
}

function writeAll(entries: SlackHistoryEntry[]): void {
  writeHistoryFile(historyPath(), JSON.stringify(entries, null, 2));
}

/** Newest first. */
export function listSlackHistory(): SlackHistoryEntry[] {
  return readAll() ?? [];
}

export function appendSlackHistory(input: SlackHistoryInput): SlackHistoryEntry {
  const current = readAll();
  const { entry, next } = withSlackHistoryEntry(current ?? [], input, randomBytes(8).toString('hex'), Date.now());
  if (current) writeAll(next);
  return entry;
}

