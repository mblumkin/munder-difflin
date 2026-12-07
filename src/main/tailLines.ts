/**
 * The last lines of a file, read from the end (0.5.5, Stanley's idle audit
 * item 9). logTail read the whole of log.jsonl (2.3 MB on the founder's
 * floor, and it only grows) to hand back its last 200 lines, every 3 to 5
 * seconds from MemoryScreen and the Command Center. This reads backwards in
 * chunks until it has the lines it needs, so the cost follows the lines
 * asked for, not the size of the file.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const CHUNK = 64 * 1024;

/** Up to `n` last non-empty lines of `path`, oldest first. [] when unreadable. */
export function tailLines(path: string, n: number): string[] {
  if (!(n > 0)) return [];
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return []; }
  try {
    let pos = fstatSync(fd).size;
    const lines: string[] = [];
    // A line may span several chunks, even in the middle of a UTF-8 character.
    const fragments: Buffer[] = [];
    function finishLine(first: Buffer): void {
      if (!first.length && !fragments.length) return;
      const line = fragments.length
        ? Buffer.concat([first, ...fragments.reverse()]).toString('utf8')
        : first.toString('utf8');
      fragments.length = 0;
      if (line.trim()) lines.push(line);
    }
    while (pos > 0 && lines.length < n) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const count = readSync(fd, buf, got, len - got, pos + got);
        if (!count) return [];
        got += count;
      }
      let end = len;
      while (end > 0 && lines.length < n) {
        const newline = buf.lastIndexOf(10, end - 1);
        if (newline < 0) {
          fragments.push(buf.subarray(0, end));
          break;
        }
        finishLine(buf.subarray(newline + 1, end));
        end = newline;
      }
    }
    if (pos === 0 && lines.length < n) finishLine(Buffer.alloc(0));
    return lines.reverse();
  } catch {
    return [];
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}
