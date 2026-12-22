/**
 * OS Kernel `flock()` Mutex Layer (SSOT Rev 1.3 M-WP4).
 *
 * Eliminates post-reboot PID-reuse false locks by holding an authentic POSIX `fcntl.flock(LOCK_EX)`
 * descriptor for the lifetime of the lock handle. When the owner process exits, crashes, or the
 * host reboots, the OS kernel closes the pipe/fd immediately and releases the lock automatically.
 * Zero synchronous `spawnSync` calls on the event loop (`SE-R1` / `SE-R2`).
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const FLOCK_HELPER_PY = [
  'import errno, fcntl, os, sys',
  'target, mode, meta = sys.argv[1], sys.argv[2], sys.argv[3]',
  'os.makedirs(os.path.dirname(target), exist_ok=True)',
  'fd = os.open(target, os.O_CREAT | os.O_RDWR, 0o600)',
  'flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if mode == "nb" else 0)',
  'try:',
  '    fcntl.flock(fd, flags)',
  'except OSError as exc:',
  '    if exc.errno in (errno.EACCES, errno.EAGAIN):',
  '        sys.stdout.write("BUSY\\n"); sys.stdout.flush(); sys.exit(11)',
  '    raise',
  'os.ftruncate(fd, 0)',
  'os.write(fd, (meta + "\\n").encode("utf-8"))',
  'os.fsync(fd)',
  'sys.stdout.write("LOCKED\\n")',
  'sys.stdout.flush()',
  'sys.stdin.read()',
].join('\n');

export class FlockBusyError extends Error {
  constructor(lockPath) {
    super(`Kernel flock is busy: ${lockPath}`);
    this.name = 'FlockBusyError';
    this.code = 'flock_busy';
    this.lockPath = lockPath;
  }
}

export async function acquireKernelFlock(lockPath, {
  nonBlocking = true,
  timeoutMs = 15_000,
  ownerTag = '',
} = {}) {
  const resolved = path.resolve(lockPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const meta = JSON.stringify({
    pid: process.pid,
    ownerTag: ownerTag || 'rednote-steward',
    acquiredAt: new Date().toISOString(),
  });

  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-u', '-c', FLOCK_HELPER_PY, resolved, nonBlocking ? 'nb' : 'wait', meta], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stderr = '';
    let released = false;

    const killHolder = () => {
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { if (child.exitCode == null) child.kill('SIGKILL'); } catch {}
      }, 400).unref();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killHolder();
      const err = new Error(`Timed out acquiring kernel flock (${timeoutMs}ms): ${resolved}`);
      err.code = 'flock_timeout';
      reject(err);
    }, Math.max(200, timeoutMs));

    const release = async () => {
      if (released) return { released: true, unchanged: true };
      released = true;
      if (child.exitCode != null) return { released: true };
      await new Promise((done) => {
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          done();
        }, 1500);
        child.once('close', () => {
          clearTimeout(killTimer);
          done();
        });
        try { child.stdin.end(); } catch { clearTimeout(killTimer); done(); }
      });
      return { released: true };
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (settled) return;
      if (stdout.includes('LOCKED\n')) {
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: true,
          lockPath: resolved,
          holderPid: child.pid,
          ownerPid: process.pid,
          release,
        });
      } else if (stdout.includes('BUSY\n')) {
        settled = true;
        clearTimeout(timer);
        killHolder();
        reject(new FlockBusyError(resolved));
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4096);
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 11 || stdout.includes('BUSY')) {
        reject(new FlockBusyError(resolved));
      } else {
        reject(new Error(`Kernel flock helper exited (${code}): ${stderr.trim() || stdout.trim()}`));
      }
    });
  });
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
