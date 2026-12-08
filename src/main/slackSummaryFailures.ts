import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** Terminal delivery failures, keyed by card and credential fingerprint.
 * An empty fingerprint allows one replay after a settings repair. */
export class SlackSummaryFailures {
  private entries: Map<string, string>;
  constructor(private file: string) {
    try {
      this.entries = new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8'))));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.entries = new Map();
    }
  }

  has(id: string): boolean { return this.entries.has(id); }
  paused(id: string, credential: string): boolean { return this.entries.get(id) === credential; }
  pause(id: string, credential: string): void { this.entries.set(id, credential); this.save(); }
  forget(id: string): void { if (this.entries.delete(id)) this.save(); }
  rearm(): void {
    if (!this.entries.size) return;
    for (const id of this.entries.keys()) this.entries.set(id, '');
    this.save();
  }
  private save(): void {
    const tmp = this.file + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries)), {mode:0o600});
      renameSync(tmp, this.file);
    } catch (error) { console.error('[slack] could not persist failed summary ledger:', error); }
  }
}
