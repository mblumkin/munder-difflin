import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

type Destination = '.done' | '.failed';
interface Receipt { ino: number; sub?: Destination; name?: string }

/** Claim before dispatch. After interruption an unresolved claim needs operator
 * inspection: repeating its callback could start a second worker. */
export class RequestArchive {
  private readonly retryAt = new Map<string, number>();
  constructor(private now = Date.now, private report = (message: string) => console.error(message)) {}

  async run(file: string, execute: () => Promise<void> | void): Promise<void> {
    if ((this.retryAt.get(file) ?? 0) > this.now()) return;
    const marker = file + '.receipt';
    const recovery = `If no worker started, delete ${marker}. If a worker started, move ${file} to .done.`;
    try {
      const ino = statSync(file).ino;
      if (existsSync(marker)) {
        const receipt: Receipt = JSON.parse(readFileSync(marker, 'utf8'));
        if (receipt.ino === ino) {
          if (!receipt.sub || !receipt.name) throw Error(`Interrupted dispatch. ${recovery}`);
          if (!['.done', '.failed'].includes(receipt.sub) || basename(receipt.name) !== receipt.name) throw Error('invalid archive receipt');
          this.move(file, receipt.sub, receipt.name);
          return;
        }
        unlinkSync(marker);
      }
      writeFileSync(marker, JSON.stringify({ ino }), { flag: 'wx' });
      this.retryAt.delete(file);
      try { await execute(); } catch (error) {
        this.defer(file, `${String(error)}. ${recovery}`);
        return;
      }
      // A deferred request can run on the next tick.
      if (existsSync(marker) && !this.retryAt.has(file)) unlinkSync(marker);
    } catch (error) {
      this.defer(file, error);
    }
  }

  finish(file: string, sub: Destination, name = basename(file)): void {
    try {
      const marker = file + '.receipt';
      const receipt: Receipt = {ino: statSync(file).ino, sub, name};
      writeFileSync(marker + '.tmp', JSON.stringify(receipt));
      renameSync(marker + '.tmp', marker);
      this.move(file, sub, name);
    } catch (error) {
      this.defer(file, error);
    }
  }

  private move(file: string, sub: Destination, name: string): void {
    const dir = join(dirname(file), sub);
    mkdirSync(dir, {recursive:true});
    renameSync(file, join(dir, name));
    unlinkSync(file + '.receipt');
    this.retryAt.delete(file);
  }

  private defer(file: string, error: unknown): void {
    if (!this.retryAt.has(file)) this.report(`[worker] request held at ${file}: ${String(error)}`);
    this.retryAt.set(file, this.now() + 60_000);
  }
}
