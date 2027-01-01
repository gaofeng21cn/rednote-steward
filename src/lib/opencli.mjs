import { fork, spawn } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateRoot } from './config.mjs';
import { createProgressReader } from './progress.mjs';

const runner = fileURLToPath(new URL('../opencli-runner.mjs', import.meta.url));
const workerScript = fileURLToPath(new URL('../opencli-worker.mjs', import.meta.url));
const VALID_WINDOWS = new Set(['background', 'foreground']);
const VALID_TRACES = new Set(['off', 'on', 'retain-on-failure']);

const MAX_WARM_WORKERS = 4;
const MAX_REQUESTS_PER_WORKER = 60;
const WORKER_READY_TIMEOUT_MS = 15_000;

const warmPool = new Map();
let warmReqSeq = 0;
const warmStats = {
  warmHits: 0,
  coldSpawns: 0,
  workerBoots: 0,
  workerRecycles: 0,
};

export function getWarmOpencliPoolStats() {
  return {
    ...warmStats,
    activeWorkers: [...warmPool.entries()].map(([slotKey, entry]) => ({
      slotKey,
      pid: entry.child?.pid || null,
      busy: entry.busy,
      ready: entry.ready,
      requestsCompleted: entry.requestsCompleted,
    })),
  };
}

function unrefWorkerHandle(entry) {
  try { entry.child?.unref?.(); } catch {}
  try { entry.child?.channel?.unref?.(); } catch {}
}

function refWorkerHandle(entry) {
  try { entry.child?.ref?.(); } catch {}
  try { entry.child?.channel?.ref?.(); } catch {}
}

function destroyWarmWorker(slotKey, { forceKill = false } = {}) {
  const entry = warmPool.get(slotKey);
  if (!entry) return;
  warmPool.delete(slotKey);
  warmStats.workerRecycles += 1;
  try {
    if (entry.child && !entry.child.killed) {
      if (forceKill) {
        entry.child.kill('SIGTERM');
        const esc = setTimeout(() => {
          try { entry.child.kill('SIGKILL'); } catch {}
        }, 2500);
        esc.unref?.();
      } else {
        if (entry.child.connected) {
          try { entry.child.send({ type: 'shutdown' }); } catch {}
          try { entry.child.disconnect(); } catch {}
        }
        const esc = setTimeout(() => {
          try { if (!entry.child.killed) entry.child.kill('SIGTERM'); } catch {}
        }, 1500);
        esc.unref?.();
      }
    }
  } catch {}
}

export async function shutdownWarmOpencliPool() {
  for (const key of [...warmPool.keys()]) {
    destroyWarmWorker(key, { forceKill: false });
  }
}

function ensureWarmWorker(slotKey) {
  const existing = warmPool.get(slotKey);
  if (existing && existing.child && !existing.child.killed && existing.child.connected) {
    return existing;
  }
  if (existing) warmPool.delete(slotKey);

  if (warmPool.size >= MAX_WARM_WORKERS) {
    let victimKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of warmPool.entries()) {
      if (!v.busy && v.lastUsedAtMs < oldestTs) {
        oldestTs = v.lastUsedAtMs;
        victimKey = k;
      }
    }
    if (!victimKey) return null;
    destroyWarmWorker(victimKey, { forceKill: false });
  }

  const child = fork(workerScript, [], {
    execArgv: [],
    env: { ...process.env },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  warmStats.workerBoots += 1;

  const entry = {
    slotKey,
    child,
    ready: false,
    busy: false,
    requestsCompleted: 0,
    lastUsedAtMs: Date.now(),
    activeHandler: null,
    readyPromise: null,
  };

  let resolveReady;
  let rejectReady;
  entry.readyPromise = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  const readyTimer = setTimeout(() => {
    if (!entry.ready) {
      destroyWarmWorker(slotKey, { forceKill: true });
      rejectReady(new Error('warm opencli worker startup timed out'));
    }
  }, WORKER_READY_TIMEOUT_MS);
  readyTimer.unref?.();

  child.on('message', msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      clearTimeout(readyTimer);
      entry.ready = true;
      resolveReady(entry);
      return;
    }
    if (entry.activeHandler) {
      entry.activeHandler(msg);
    }
  });

  const onExitOrError = err => {
    clearTimeout(readyTimer);
    if (warmPool.get(slotKey) === entry) {
      warmPool.delete(slotKey);
    }
    if (!entry.ready) {
      rejectReady(err instanceof Error ? err : new Error('warm opencli worker exited before ready'));
    }
    if (entry.activeHandler) {
      const handler = entry.activeHandler;
      entry.activeHandler = null;
      handler({ type: 'worker_crash', error: err instanceof Error ? err.message : 'worker exited unexpectedly' });
    }
  };

  child.once('exit', code => onExitOrError(new Error(`warm opencli worker exited (${code ?? 'signal'})`)));
  child.once('error', onExitOrError);

  unrefWorkerHandle(entry);
  warmPool.set(slotKey, entry);
  return entry;
}

function shouldUseWarmOpencli(args) {
  if (process.env.XHS_OPS_OPENCLI_BIN) return false;
  if (process.env.XHS_OPS_WARM_OPENCLI === '0') return false;
  if (!Array.isArray(args) || args.length === 0) return false;
  if (args[0] === 'daemon') return false;
  return true;
}

function computeBrowserTimeoutSeconds(timeoutMs) {
  const defaultBrowserSeconds = Math.max(1, Math.floor((timeoutMs - Math.min(5000, timeoutMs / 2)) / 1000));
  const configuredBrowserTimeout = process.env.XHS_OPS_BROWSER_TIMEOUT != null
    ? Number(process.env.XHS_OPS_BROWSER_TIMEOUT)
    : null;
  return Number.isInteger(configuredBrowserTimeout) && configuredBrowserTimeout >= 1
    ? Math.min(configuredBrowserTimeout, Math.max(1, Math.floor(timeoutMs / 1000)))
    : defaultBrowserSeconds;
}

export function resolveWindow(mode = 'read', explicitWindow) {
  const envWindow = mode === 'write' ? process.env.XHS_OPS_WRITE_WINDOW : process.env.XHS_OPS_READ_WINDOW;
  const candidate = [explicitWindow, envWindow, process.env.XHS_OPS_WINDOW, 'background']
    .find(value => typeof value === 'string' && value.trim().length > 0);
  const value = String(candidate || 'background').trim();
  if (!VALID_WINDOWS.has(value)) {
    throw new Error(`Invalid browser window "${value}"; expected background or foreground`);
  }
  return value;
}

export function resolveTrace(mode = 'read', explicitTrace) {
  const raw = explicitTrace ?? (mode === 'write' ? process.env.XHS_OPS_TRACE : undefined);
  if (raw == null || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim().toLowerCase();
  const normalized = ['1', 'true'].includes(trimmed) ? 'on'
    : ['0', 'false'].includes(trimmed) ? 'off'
    : trimmed;
  if (!VALID_TRACES.has(normalized)) {
    throw new Error(`Invalid trace mode "${raw}"; expected off, on, or retain-on-failure`);
  }
  return normalized;
}

export function browserArgsFor({ mode = 'read', window, keepTab = false, trace } = {}) {
  const resolvedWindow = resolveWindow(mode, window);
  const resolvedTrace = resolveTrace(mode, trace);
  const args = ['--window', resolvedWindow, '--keep-tab', keepTab ? 'true' : 'false'];
  if (resolvedTrace) {
    args.push('--trace', resolvedTrace);
  }
  args.push('-f', 'json');
  return args;
}

export function extractJson(stdout) {
  try { return JSON.parse(stdout.trim()); } catch { /* OpenCLI may prefix diagnostics. */ }
  for (const [index, char] of [...stdout].entries()) {
    if (char !== '{' && char !== '[') continue;
    try { return JSON.parse(stdout.slice(index).trim()); } catch { /* next candidate */ }
  }
  return null;
}

function runOpencliColdSpawn(args, { timeoutMs = 300_000, profile, onSpawn, onProgress } = {}) {
  warmStats.coldSpawns += 1;
  return new Promise(resolve => {
    const override = process.env.XHS_OPS_OPENCLI_BIN;
    const executable = override || process.execPath;
    const argv = override ? args : [runner, ...args];
    const env = { ...process.env };
    if (onProgress) env.XHS_OPS_PROGRESS = '1';
    if (profile) env.OPENCLI_PROFILE = profile;
    env.OPENCLI_BROWSER_COMMAND_TIMEOUT = String(computeBrowserTimeoutSeconds(timeoutMs));
    const child = spawn(executable, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, settled = false, escalation, spawnSetupError = false;
    const progress = [];
    const appendDiagnostic = value => { stderr = (stderr + value).slice(-2 * 1024 * 1024); };
    const progressReader = createProgressReader(event => {
      if (progress.length < 200) progress.push(event);
      if (!onProgress || spawnSetupError) return;
      try { onProgress(event); }
      catch (error) {
        spawnSetupError = true;
        appendDiagnostic(`Progress persistence failed: ${error.message}\n`);
        child.kill('SIGTERM');
      }
    }, appendDiagnostic);
    if (child.pid && onSpawn) {
      try { onSpawn(child.pid); } catch (error) { spawnSetupError = true; stderr += `${error.message}\n`; child.kill('SIGTERM'); }
    }
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(escalation);
      progressReader.end();
      resolve({ exitCode: spawnSetupError ? -1 : code ?? -1, stdout, stderr, timedOut, json: extractJson(stdout), progress });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { progressReader.write(chunk); });
    child.on('error', error => { stderr += `${error.message}\n`; finish(-1); });
    child.on('close', finish);
  });
}

async function runOpencliViaWarmPool(args, { timeoutMs = 300_000, profile, onSpawn, onProgress } = {}) {
  const slotKey = profile ? String(profile) : '__default__';
  const existing = warmPool.get(slotKey);
  if (existing?.busy) {
    return runOpencliColdSpawn(args, { timeoutMs, profile, onSpawn, onProgress });
  }
  const entry = ensureWarmWorker(slotKey);
  if (!entry || entry.busy) {
    return runOpencliColdSpawn(args, { timeoutMs, profile, onSpawn, onProgress });
  }

  entry.busy = true;
  entry.lastUsedAtMs = Date.now();
  refWorkerHandle(entry);

  try {
    await entry.readyPromise;
  } catch {
    entry.busy = false;
    unrefWorkerHandle(entry);
    return runOpencliColdSpawn(args, { timeoutMs, profile, onSpawn, onProgress });
  }

  if (!entry.child || entry.child.killed || !entry.child.connected) {
    entry.busy = false;
    destroyWarmWorker(slotKey, { forceKill: true });
    return runOpencliColdSpawn(args, { timeoutMs, profile, onSpawn, onProgress });
  }

  warmStats.warmHits += 1;
  const reqId = ++warmReqSeq;
  const browserSeconds = computeBrowserTimeoutSeconds(timeoutMs);

  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let spawnSetupError = false;
    const progress = [];
    const appendDiagnostic = value => { stderr = (stderr + value).slice(-2 * 1024 * 1024); };
    const progressReader = createProgressReader(event => {
      if (progress.length < 200) progress.push(event);
      if (!onProgress || spawnSetupError) return;
      try {
        onProgress(event);
      } catch (error) {
        spawnSetupError = true;
        appendDiagnostic(`Progress persistence failed: ${error.message}\n`);
        destroyWarmWorker(slotKey, { forceKill: true });
        finish(-1);
      }
    }, appendDiagnostic);

    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      entry.activeHandler = null;
      entry.busy = false;
      entry.lastUsedAtMs = Date.now();
      progressReader.end();

      if (!timedOut && !spawnSetupError && warmPool.get(slotKey) === entry) {
        entry.requestsCompleted += 1;
        if (entry.requestsCompleted >= MAX_REQUESTS_PER_WORKER) {
          destroyWarmWorker(slotKey, { forceKill: false });
        } else {
          unrefWorkerHandle(entry);
        }
      } else {
        unrefWorkerHandle(entry);
      }

      resolve({
        exitCode: spawnSetupError ? -1 : (code ?? -1),
        stdout,
        stderr,
        timedOut,
        json: extractJson(stdout),
        progress,
      });
    };

    if (entry.child.pid && onSpawn) {
      try {
        onSpawn(entry.child.pid);
      } catch (error) {
        spawnSetupError = true;
        stderr += `${error.message}\n`;
        destroyWarmWorker(slotKey, { forceKill: true });
        finish(-1);
        return;
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      destroyWarmWorker(slotKey, { forceKill: true });
      finish(-1);
    }, timeoutMs);

    entry.activeHandler = msg => {
      if (msg.type === 'worker_crash') {
        appendDiagnostic(`${msg.error || 'warm worker crashed'}\n`);
        finish(-1);
        return;
      }
      if (msg.id !== reqId) return;
      if (msg.type === 'stdout') {
        stdout += String(msg.chunk ?? '');
      } else if (msg.type === 'stderr') {
        progressReader.write(Buffer.from(String(msg.chunk ?? ''), 'utf8'));
      } else if (msg.type === 'done') {
        finish(Number.isInteger(msg.exitCode) ? msg.exitCode : 0);
      }
    };

    try {
      entry.child.send({
        type: 'exec',
        id: reqId,
        args,
        envPatch: {
          OPENCLI_PROFILE: profile ? String(profile) : (process.env.OPENCLI_PROFILE ?? null),
          XHS_OPS_PROGRESS: onProgress ? '1' : null,
          OPENCLI_BROWSER_COMMAND_TIMEOUT: String(browserSeconds),
          XHS_OPS_HOME: process.env.XHS_OPS_HOME ?? null,
          XHS_OPS_STATE_ROOT: process.env.XHS_OPS_STATE_ROOT ?? null,
          OPL_PUB03_RUNTIME_ROOT: process.env.OPL_PUB03_RUNTIME_ROOT ?? null,
          XHS_OPS_FAILURE_SCREENSHOT: process.env.XHS_OPS_FAILURE_SCREENSHOT ?? null,
          XHS_OPS_FAILURE_SNAPSHOT_DIR: process.env.XHS_OPS_FAILURE_SNAPSHOT_DIR ?? null,
        },
      });
    } catch (error) {
      appendDiagnostic(`${error.message}\n`);
      destroyWarmWorker(slotKey, { forceKill: true });
      finish(-1);
    }
  });
}

export function runOpencli(args, options = {}) {
  if (shouldUseWarmOpencli(args)) {
    return runOpencliViaWarmPool(args, options);
  }
  return runOpencliColdSpawn(args, options);
}

export function readAccount(profile, { window } = {}) {
  return runOpencli(['xiaohongshu', 'steward-account', ...browserArgsFor({ mode: 'read', window })], { timeoutMs: 60_000, profile });
}

export function readInventory(limit = 30, profile, { includeMeta = false, window } = {}) {
  return runOpencli([
    'xiaohongshu',
    'inventory',
    '--limit',
    String(limit),
    ...(includeMeta ? ['--include-meta', 'true'] : []),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile });
}

export function readNote(id, profile, noteType = 'normal', { coverHash = false, window } = {}) {
  return runOpencli([
    'xiaohongshu',
    'steward-read-note',
    id,
    '--note-type',
    noteType,
    ...(coverHash ? ['--cover-hash', 'true'] : []),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile });
}

export function readMetrics(limit = 120, profile, { window } = {}) {
  return runOpencli([
    'xiaohongshu',
    'creator-notes-summary',
    '--limit',
    String(limit),
    '--timeout',
    '600',
    ...browserArgsFor({ mode: 'read', window }),
  ], { timeoutMs: 660_000, profile });
}

export function readDrafts(type = 'video', profile, { window } = {}) {
  return runOpencli([
    'xiaohongshu',
    'drafts',
    '--type',
    type,
    ...browserArgsFor({ mode: 'read', window }),
  ], { timeoutMs: 120_000, profile });
}

export function deleteDraft(id, type = 'video', profile, { execute = false, window } = {}) {
  return runOpencli([
    'xiaohongshu',
    'draft-delete',
    id,
    '--type',
    type,
    ...(execute ? ['--execute'] : []),
    ...browserArgsFor({ mode: 'write', window }),
  ], { timeoutMs: 120_000, profile });
}

function declarationArgs(task) {
  const desired = task.declarations;
  if (!desired) return [];
  const args = [];
  for (const [key, flag] of [['original', '--original'], ['aiGenerated', '--ai-declaration']]) {
    if (desired[key] == null) continue;
    if (typeof desired[key] !== 'boolean') throw new Error(`declarations.${key} must be a boolean`);
    args.push(flag, String(desired[key]));
  }
  return args;
}

function imagePathsArg(images) {
  const paths = images.map(image => image.path);
  return paths.some(imagePath => String(imagePath).includes(',')) ? JSON.stringify(paths) : paths.join(',');
}

function resolveUploadTimeout(uploadTimeout) {
  const raw = uploadTimeout ?? process.env.XHS_OPS_UPLOAD_TIMEOUT;
  if (raw == null || raw === '') return null;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) {
    throw new Error('XHS_OPS_UPLOAD_TIMEOUT must be between 10 and 3600 seconds');
  }
  return seconds;
}

function resolveCoverTimeout(coverTimeout) {
  const raw = coverTimeout ?? process.env.XHS_OPS_COVER_TIMEOUT;
  if (raw == null || raw === '') return null;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 900) {
    throw new Error('XHS_OPS_COVER_TIMEOUT must be between 10 and 900 seconds');
  }
  return seconds;
}

export function publishArgs(task, { prepareOnly = false, keepTab = false, window, uploadTimeout, coverTimeout, trace } = {}) {
  const args = ['xiaohongshu', 'steward-publish', task.body, '--title', task.title];
  if (task.video) args.push('--video', task.video.path);
  else args.push('--images', imagePathsArg(task.images));
  if (task.cover) args.push('--cover', task.cover.path);
  args.push('--topics', task.topics.join(','));
  if (Array.isArray(task.required_topics)) {
    args.push('--required-topics', task.required_topics.length ? task.required_topics.join(',') : '__none__');
  }
  const uploadSeconds = resolveUploadTimeout(uploadTimeout);
  if (task.video && uploadSeconds != null) args.push('--upload-timeout', String(uploadSeconds));
  const coverSeconds = resolveCoverTimeout(coverTimeout);
  if (coverSeconds != null) args.push('--cover-timeout', String(coverSeconds));
  args.push(
    ...declarationArgs(task),
    ...(prepareOnly ? ['--prepare-only', 'true'] : []),
    ...browserArgsFor({ mode: 'write', window, keepTab, trace }),
  );
  return args;
}

export function editArgs(task, { prepareOnly = false, keepTab = false, window, uploadTimeout, coverTimeout, trace } = {}) {
  const args = ['xiaohongshu', 'edit-note', task.source_note_id, '--title', task.title,
    '--content', task.body, '--topics', task.topics.join(',')];
  if (Array.isArray(task.required_topics)) {
    args.push('--required-topics', task.required_topics.length ? task.required_topics.join(',') : '__none__');
  }
  if (task.images.length) args.push('--images', imagePathsArg(task.images));
  if (task.video) args.push('--video', task.video.path);
  if (task.cover) args.push('--cover', task.cover.path);
  const uploadSeconds = resolveUploadTimeout(uploadTimeout);
  if (task.video && uploadSeconds != null) args.push('--upload-timeout', String(uploadSeconds));
  const coverSeconds = resolveCoverTimeout(coverTimeout);
  if (coverSeconds != null) args.push('--cover-timeout', String(coverSeconds));
  args.push(
    ...declarationArgs(task),
    ...(prepareOnly ? ['--prepare-only', 'true'] : []),
    ...browserArgsFor({ mode: 'write', window, keepTab, trace }),
  );
  return args;
}

export function rowOf(value) { return Array.isArray(value) ? value[0] : value; }

const IDENTITY_MEM_CACHE = new Map();

function identityCachePath(home = null) {
  try {
    const root = home || stateRoot();
    return root ? path.join(root, 'identity-cache.json') : null;
  } catch {
    return null;
  }
}

function identityTtlMs() {
  const raw = process.env.XHS_OPS_IDENTITY_TTL_SEC;
  if (raw != null && String(raw).trim() !== '') {
    const sec = Number(raw);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }
  if (process.env.XHS_OPS_OPENCLI_BIN) return 0;
  return 15 * 60 * 1000;
}

export async function invalidateVerifiedIdentity(profile, { home = null } = {}) {
  if (!profile) IDENTITY_MEM_CACHE.clear();
  else {
    for (const key of [...IDENTITY_MEM_CACHE.keys()]) {
      if (key.startsWith(`${profile}:`)) IDENTITY_MEM_CACHE.delete(key);
    }
  }
  const cacheFile = identityCachePath(home);
  if (!cacheFile) return;
  try {
    const fsMod = await import('node:fs/promises');
    const raw = JSON.parse(await fsMod.readFile(cacheFile, 'utf8'));
    if (!profile) await fsMod.unlink(cacheFile).catch(() => {});
    else if (raw && typeof raw === 'object') {
      for (const key of Object.keys(raw)) {
        if (key.startsWith(`${profile}:`)) delete raw[key];
      }
      await fsMod.writeFile(cacheFile, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
    }
  } catch {}
}

export async function verifiedIdentity(account, { window, forceRefresh = false, home = null } = {}) {
  const ttlMs = forceRefresh ? 0 : identityTtlMs();
  const cacheKey = `${account.profile}:${account.userId}`;
  const nowMs = Date.now();
  if (ttlMs > 0) {
    const memHit = IDENTITY_MEM_CACHE.get(cacheKey);
    if (memHit && (nowMs - memHit.verifiedAtMs) < ttlMs) return memHit.identity;
    const cacheFile = identityCachePath(home);
    if (cacheFile) {
      try {
        const fsMod = await import('node:fs/promises');
        const disk = JSON.parse(await fsMod.readFile(cacheFile, 'utf8'));
        const rec = disk?.[cacheKey];
        if (rec?.identity?.userId === account.userId && (nowMs - Number(rec.verifiedAtMs || 0)) < ttlMs) {
          IDENTITY_MEM_CACHE.set(cacheKey, rec);
          return rec.identity;
        }
      } catch {}
    }
  }
  const response = await readAccount(account.profile, { window });
  const identity = rowOf(response.json);
  if (response.exitCode !== 0 || identity?.logged_in !== true) {
    await invalidateVerifiedIdentity(account.profile);
    throw new Error(response.stderr.trim() || 'Xiaohongshu login required');
  }
  if (!identity.userId || String(identity.userId) !== account.userId) {
    await invalidateVerifiedIdentity(account.profile);
    throw new Error(`Account identity mismatch: expected ${account.userId}, observed ${identity?.userId ?? 'unavailable'}`);
  }
  if (ttlMs > 0) {
    const entry = { identity, verifiedAtMs: nowMs };
    IDENTITY_MEM_CACHE.set(cacheKey, entry);
    const cacheFile = identityCachePath(home);
    if (cacheFile) {
      try {
        const fsMod = await import('node:fs/promises');
        let disk = {};
        try { disk = JSON.parse(await fsMod.readFile(cacheFile, 'utf8')) || {}; } catch {}
        disk[cacheKey] = entry;
        await fsMod.writeFile(cacheFile, `${JSON.stringify(disk)}\n`, { mode: 0o600 });
      } catch {}
    }
  }
  return identity;
}
