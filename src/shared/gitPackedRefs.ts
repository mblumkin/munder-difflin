// These helpers are also embedded in the standalone compactor.
export function packedRefsSnapshot(fs: typeof import('node:fs'), file: string): Buffer | null {
  try { return fs.readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Yield a delay only while another writer owns the lock. The app waits asynchronously.
export function* publishPackedRefs(
  fs: typeof import('node:fs'), platform: NodeJS.Platform, real: string, mine: string, initial: Buffer | null,
  read: typeof packedRefsSnapshot
): Generator<number, Buffer | null, void> {
  if (platform !== 'win32') return initial;
  const updated = read(fs, mine);
  const same = (a: Buffer | null, b: Buffer | null): boolean => a === null || b === null ? a === b : a.equals(b);
  if (same(initial, updated)) return initial;

  const lock = real + '.lock';
  const deadline = performance.now() + 1000;
  let fd: number | null;
  for (let delay = 10; ; delay = Math.min(delay * 2, 100)) {
    try { fd = fs.openSync(lock, 'wx'); break; }
    catch (error) {
      const remaining = deadline - performance.now();
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || remaining <= 0) throw error;
      yield Math.min(delay, remaining);
    }
  }
  let committed = false;
  try {
    if (!same(read(fs, real), initial)) throw new Error('packed-refs changed during this operation');
    if (updated !== null) fs.writeFileSync(fd, updated);
    fs.closeSync(fd);
    fd = null;
    if (updated === null) fs.unlinkSync(real);
    else { fs.renameSync(lock, real); committed = true; }
    return updated;
  } finally {
    try { if (fd !== null) fs.closeSync(fd); }
    finally { if (!committed) fs.unlinkSync(lock); }
  }
}

// The standalone compactor is a synchronous CLI.
export function finishPackedRefsSync(operation: ReturnType<typeof publishPackedRefs>): Buffer | null {
  for (let step = operation.next(); ; step = operation.next()) {
    if (step.done) return step.value;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, step.value);
  }
}
