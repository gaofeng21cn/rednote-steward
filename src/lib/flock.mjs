/**
 * Cross-platform in-process file lock layer backed by `proper-lockfile` (`SE-R1` / `SE-R2`).
 *
 * Replaces per-lock `spawn('python3', ...)` subprocess forks with in-process atomic lockfile
 * acquisition, automatic heartbeat updates, and crash-stale lock reclamation.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';

export class FlockBusyError extends Error {
  constructor(lockPath) {
    super(`File lock is busy: ${lockPath}`);
    this.name = 'FlockBusyError';
    this.code = 'flock_busy';
    this.lockPath = lockPath;
  }
}

export async function acquireKernelFlock(lockPath, {
  nonBlocking = true,
  timeoutMs = 15_000,
  ownerTag = '',
  staleMs = 60_000,
} = {}) {
  const resolved = path.resolve(lockPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const fh = await fs.open(resolved, 'a', 0o600);
  await fh.close();

  const maxWait = Math.max(200, Number(timeoutMs) || 15_000);
  const retries = nonBlocking
    ? 0
    : {
        retries: Math.max(1, Math.ceil(maxWait / 100)),
        factor: 1,
        minTimeout: 50,
        maxTimeout: 150,
      };

  let unlockFn;
  try {
    unlockFn = await lockfile.lock(resolved, {
      realpath: false,
      stale: Math.max(5_000, Number(staleMs) || 60_000),
      update: Math.max(2_000, Math.floor((Number(staleMs) || 60_000) / 3)),
      retries,
    });
  } catch (error) {
    if (error?.code === 'ELOCKED') {
      throw new FlockBusyError(resolved);
    }
    throw error;
  }

  const meta = JSON.stringify({
    pid: process.pid,
    ownerTag: ownerTag || 'rednote-steward',
    acquiredAt: new Date().toISOString(),
  });
  await fs.writeFile(resolved, `${meta}\n`, { mode: 0o600 }).catch(() => {});

  let released = false;
  const release = async () => {
    if (released) return { released: true, unchanged: true };
    released = true;
    try {
      await unlockFn();
    } catch {}
    return { released: true };
  };

  return {
    ok: true,
    lockPath: resolved,
    holderPid: process.pid,
    ownerPid: process.pid,
    release,
  };
}

export async function withKernelFlock(lockPath, options, fn) {
  const work = typeof options === 'function' ? options : fn;
  const opts = typeof options === 'function' ? {} : (options || {});
  const lock = await acquireKernelFlock(lockPath, opts);
  try {
    return await work(lock);
  } finally {
    await lock.release();
  }
}

export async function acquireCanonicalMultiFlock(lockPaths, { timeoutMs = 15_000, pollMs = 150, ownerTag = '' } = {}) {
  const ordered = [...new Set(lockPaths.map((p) => path.resolve(p)))].sort();
  const deadline = Date.now() + Math.max(300, timeoutMs);
  while (true) {
    const held = [];
    let busyPath = null;
    for (const target of ordered) {
      try {
        const handle = await acquireKernelFlock(target, { nonBlocking: true, timeoutMs: 3000, ownerTag });
        held.push(handle);
      } catch (err) {
        if (err?.code === 'flock_busy') {
          busyPath = target;
          break;
        }
        for (const h of held.reverse()) await h.release();
        throw err;
      }
    }
    if (!busyPath) {
      return {
        locks: held,
        async release() {
          for (const h of [...held].reverse()) {
            await h.release();
          }
        },
      };
    }
    for (const h of held.reverse()) await h.release();
    if (Date.now() >= deadline) {
      throw new FlockBusyError(busyPath);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
