import { watchFile, unwatchFile } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { withCodexTranscript } from './codexUsage';

export function codexCliVersion(command: { file: string; args: string[] } | null, cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (!command) return Promise.resolve(null);
  return new Promise(resolveVersion => {
    execFile(command.file, [...command.args, '--version'], { cwd, env, timeout: 3000, maxBuffer: 8192, windowsHide: true }, (err, stdout) => {
      resolveVersion(err ? null : /^codex(?:-cli)?\s+v?(\d+\.\d+\.\d+[\w.+-]*)\s*$/im.exec(stdout)?.[1] ?? null);
    });
  });
}

interface Launch {
  file: string;
  home: string;
  started: number;
  agentId: string;
  model?: string;
  version(): Promise<string | null>;
  log(event: { kind: string; agentId: string; model: string; cliVersion: string | null }): void;
  send(message: { to: string; act: 'inform'; subject: string; body: string }): void;
}

// Only a completed turn's structured API error is evidence. A resumed file also
// contains old turns, and ordinary tool output can quote the entire diagnostic.
function firstTurn(text: string, started: number, ended: number): { refused: boolean; model?: string } | null {
  for (const line of text.split('\n')) {
    if (!line.includes('"task_complete"')) continue;
    try {
      const row = JSON.parse(line);
      const when = Date.parse(row.timestamp);
      if (row.type !== 'event_msg' || row.payload?.type !== 'task_complete' || !(when >= started && when <= ended)) continue;
      let api;
      try { api = JSON.parse(row.payload.error?.message); } catch { return { refused: false }; }
      const error = api?.error;
      return { refused: error?.subreason === 'model_not_in_accessible_catalog' || error?.code === 'model_not_in_accessible_catalog',
        model: typeof error?.message === 'string' ? /^The '([^'\r\n]+)' model\b/.exec(error.message)?.[1] : undefined };
    } catch { /* incomplete JSONL row */ }
  }
  return null;
}

/** Arm at the first prompt. Codex can leave its TUI open after an API error,
 * and its normal Stop hook need not fire. Stop watching after the first turn. */
export function watchCodexLaunch(launch: Launch): { stop(): void; finished: Promise<void> } {
  let active = true;
  let path: string | undefined;
  let ended = Infinity;
  let reading = false;
  let dirty = false;
  let offset = 0;
  let identity = '';
  let partial = Buffer.alloc(0);
  let oversized = false;
  function readFirstCompletion() {
    return withCodexTranscript(launch.file, launch.home, async (file, stat) => {
      const current = stat.dev + '/' + stat.ino;
      if (identity !== current || stat.size < offset) {
        identity = current;
        offset = 0;
        partial = Buffer.alloc(0);
        oversized = false;
      }
      while (offset < stat.size && active) {
        const chunk = Buffer.allocUnsafe(Math.min(65536, stat.size - offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) break;
        offset += bytesRead;
        const data = Buffer.concat([partial, chunk.subarray(0, bytesRead)]);
        let start = 0;
        let newline: number;
        while ((newline = data.indexOf(10, start)) >= 0) {
          const turn = oversized ? null : firstTurn(data.toString('utf8', start, newline), launch.started, ended);
          if (turn) return turn;
          start = newline + 1;
          oversized = false;
        }
        oversized ||= data.length - start > 1024 * 1024;
        partial = oversized ? Buffer.alloc(0) : data.subarray(start);
      }
      return firstTurn(partial.toString('utf8'), launch.started, ended);
    });
  }
  let finish!: () => void;
  const finished = new Promise<void>(done => { finish = done; });
  function finishWatch(): void {
    active = false;
    if (path) unwatchFile(path, changed);
    finish();
  }
  async function changed(): Promise<void> {
    dirty = true;
    if (reading || !active) return;
    reading = true;
    try {
      while (active && dirty) {
        dirty = false;
        const turn = await readFirstCompletion();
        if (!active || !turn) {
          if (ended !== Infinity && !dirty) finishWatch();
          continue;
        }
        if (turn.refused) {
          const model = turn.model || launch.model || '(CLI default)';
          const cliVersion = await launch.version().catch(() => null);
          const subject = 'Codex model unavailable for ' + launch.agentId;
          const body = launch.agentId + ' could not start its first turn with ' + model + ' using Codex CLI ' +
            (cliVersion ?? '(version unavailable)') + '. Codex returned model_not_in_accessible_catalog. Check the seat’s CLI and account model access.';
          try { launch.log({ kind: 'codex-model-unavailable', agentId: launch.agentId, model, cliVersion }); }
          finally { launch.send({ to: 'god', act: 'inform', subject, body }); }
        }
        finishWatch();
      }
    } catch (err) { console.error('[codex] launch failure notice:', err); finishWatch(); }
    finally { reading = false; }
  }
  void (async () => {
    // On a fresh seat the CLI can name its rollout before creating today's directory.
    const sessions = resolve(launch.home, 'sessions');
    const canonical = await realpath(sessions).catch(() => sessions);
    const file = await realpath(launch.file).catch(() => resolve(launch.file));
    const within = [sessions, canonical].some(root => {
      const rel = relative(root, file);
      return rel && !rel.startsWith('..') && !isAbsolute(rel);
    });
    if (!within || !/^rollout-.+\.jsonl$/.test(basename(file))) return finishWatch();
    if (!active) return;
    path = file;
    watchFile(path, { interval: 350 }, changed);
    await changed(); // catches completion between the hook and watch registration
  })().catch(finishWatch);
  return { finished, stop() {
    // A short-lived CLI can have flushed its refusal and exited between polls.
    ended = Date.now();
    void changed();
  } };
}
