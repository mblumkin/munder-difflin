import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';

const digest = (body: string): string => createHash('sha256').update(body).digest('hex');

/** Keep the interpreter line first, including @echo off for Windows launchers. */
function headerOffset(text: string): number {
  return /^(?:#![^\n]*|@echo off\r?)\n/i.exec(text)?.[0].length ?? 0;
}

/** Adopt a byte-identical legacy tool, or refresh an intact signed body. Leave
 * local edits, links and unrelated files alone, including their permissions. */
export function publishHiveTool(path: string, body: string, trigger: string, executable = false): boolean {
  const cmd = extname(path) === '.cmd';
  const prefix = cmd ? 'rem' : extname(path) === '.cjs' ? '//' : '#';
  const nl = cmd ? '\r\n' : '\n';
  const offset = headerOffset(body);
  const content = body.slice(0, offset) + prefix + ' MD-generated ' + digest(body) + nl +
    prefix + ' trigger: ' + trigger + nl + body.slice(offset);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) {
    writeFileSync(path, content, { flag: 'wx', mode: executable ? 0o755 : 0o644 });
    if (executable) chmodSync(path, 0o755);
    return true;
  }
  const old = st.isFile() ? readFileSync(path, 'utf8') : null;
  if (old !== content) {
    const at = headerOffset(old ?? '');
    const marker = /^(?:\/\/|#|rem) MD-generated ([a-f0-9]{64})\r?\n(?:\/\/|#|rem) trigger: [^\n]+\n/.exec(old?.slice(at) ?? '');
    if (old === null || (old !== body && (!marker || marker[1] !== digest(old.slice(0, at) + old.slice(at + marker[0].length))))) {
      console.warn('[hive] preserving locally owned tool:', path);
      return false;
    }
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, content, { flag: 'wx', mode: st.mode & 0o777 });
      chmodSync(tmp, st.mode & 0o777);
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
  }
  if (executable && !(st.mode & 0o100)) chmodSync(path, (st.mode & 0o777) | 0o100);
  return true;
}
