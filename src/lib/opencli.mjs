import { fork, spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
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
const warmStats = { warmHits: 0, coldSpawns: 0, workerBoots: 0, workerRecycles: 0 };

export const getWarmOpencliPoolStats = () => ({
  ...warmStats,
  activeWorkers: [...warmPool.entries()].map(([slotKey, e]) => ({
    slotKey, pid: e.child?.pid || null, busy: e.busy, ready: e.ready, requestsCompleted: e.requestsCompleted,
  })),
});

const toggleRef = (e, ref) => {
  for (const t of [e.child, e.child?.channel]) try { t?.[ref ? 'ref' : 'unref']?.(); } catch {}
};

function destroyWarmWorker(slotKey, { forceKill = false } = {}) {
  const entry = warmPool.get(slotKey);
  if (!entry) return;
  warmPool.delete(slotKey);
  warmStats.workerRecycles += 1;
  const c = entry.child;
  if (!c || c.killed) return;
  try {
    if (!forceKill && c.connected) {
      try { c.send({ type: 'shutdown' }); } catch {}
      try { c.disconnect(); } catch {}
    } else if (forceKill) c.kill('SIGTERM');
    const esc = setTimeout(() => { try { if (forceKill || !c.killed) c.kill(forceKill ? 'SIGKILL' : 'SIGTERM'); } catch {} }, forceKill ? 2500 : 1500);
    esc.unref?.();
  } catch {}
}

export async function shutdownWarmOpencliPool() {
  for (const key of [...warmPool.keys()]) destroyWarmWorker(key, { forceKill: false });
}

function ensureWarmWorker(slotKey) {
  const existing = warmPool.get(slotKey);
  if (existing?.child && !existing.child.killed && existing.child.connected) return existing;
  if (existing) warmPool.delete(slotKey);
  if (warmPool.size >= MAX_WARM_WORKERS) {
    let victim = null, oldest = Infinity;
    for (const [k, v] of warmPool.entries()) if (!v.busy && v.lastUsedAtMs < oldest) { oldest = v.lastUsedAtMs; victim = k; }
    if (!victim) return null;
    destroyWarmWorker(victim, { forceKill: false });
  }
  const child = fork(workerScript, [], { execArgv: [], env: { ...process.env }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  warmStats.workerBoots += 1;
  let resolveReady, rejectReady;
  const entry = {
    slotKey, child, ready: false, busy: false, requestsCompleted: 0, lastUsedAtMs: Date.now(), activeHandler: null,
    readyPromise: new Promise((res, rej) => { resolveReady = res; rejectReady = rej; }),
  };
  const readyTimer = setTimeout(() => {
    if (!entry.ready) { destroyWarmWorker(slotKey, { forceKill: true }); rejectReady(new Error('warm opencli worker startup timed out')); }
  }, WORKER_READY_TIMEOUT_MS);
  readyTimer.unref?.();
  child.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { clearTimeout(readyTimer); entry.ready = true; resolveReady(entry); return; }
    entry.activeHandler?.(msg);
  });
  const onStop = (err) => {
    clearTimeout(readyTimer);
    if (warmPool.get(slotKey) === entry) warmPool.delete(slotKey);
    if (!entry.ready) rejectReady(err instanceof Error ? err : new Error('warm opencli worker exited before ready'));
    if (entry.activeHandler) {
      const h = entry.activeHandler;
      entry.activeHandler = null;
      h({ type: 'worker_crash', error: err instanceof Error ? err.message : 'worker exited unexpectedly' });
    }
  };
  child.once('exit', (code) => onStop(new Error(`warm opencli worker exited (${code ?? 'signal'})`)));
  child.once('error', onStop);
  toggleRef(entry, false);
  warmPool.set(slotKey, entry);
  return entry;
}

const shouldUseWarmOpencli = (args) => !process.env.XHS_OPS_OPENCLI_BIN && process.env.XHS_OPS_WARM_OPENCLI !== '0'
  && Array.isArray(args) && args.length > 0 && args[0] !== 'daemon';

function computeBrowserTimeoutSeconds(timeoutMs) {
  const def = Math.max(1, Math.floor((timeoutMs - Math.min(5000, timeoutMs / 2)) / 1000));
  const cfg = process.env.XHS_OPS_BROWSER_TIMEOUT != null ? Number(process.env.XHS_OPS_BROWSER_TIMEOUT) : null;
  return Number.isInteger(cfg) && cfg >= 1 ? Math.min(cfg, Math.max(1, Math.floor(timeoutMs / 1000))) : def;
}

export function resolveWindow(mode = 'read', explicitWindow) {
  const envW = mode === 'write' ? process.env.XHS_OPS_WRITE_WINDOW : process.env.XHS_OPS_READ_WINDOW;
  const val = String([explicitWindow, envW, process.env.XHS_OPS_WINDOW, 'background'].find((v) => typeof v === 'string' && v.trim()) || 'background').trim();
  if (!VALID_WINDOWS.has(val)) throw new Error(`Invalid browser window "${val}"; expected background or foreground`);
  return val;
}

export function resolveTrace(mode = 'read', explicitTrace) {
  const raw = explicitTrace ?? (mode === 'write' ? process.env.XHS_OPS_TRACE : undefined);
  if (raw == null || String(raw).trim() === '') return null;
  const t = String(raw).trim().toLowerCase();
  const norm = ['1', 'true'].includes(t) ? 'on' : ['0', 'false'].includes(t) ? 'off' : t;
  if (!VALID_TRACES.has(norm)) throw new Error(`Invalid trace mode "${raw}"; expected off, on, or retain-on-failure`);
  return norm;
}

export function browserArgsFor({ mode = 'read', window, keepTab = false, trace } = {}) {
  const resolvedTrace = resolveTrace(mode, trace);
  return ['--window', resolveWindow(mode, window), '--keep-tab', keepTab ? 'true' : 'false', ...(resolvedTrace ? ['--trace', resolvedTrace] : []), '-f', 'json'];
}

export function extractJson(stdout) {
  try { return JSON.parse(stdout.trim()); } catch {}
  for (const [i, ch] of [...stdout].entries()) {
    if (ch !== '{' && ch !== '[') continue;
    try { return JSON.parse(stdout.slice(i).trim()); } catch {}
  }
  return null;
}

function makeRunState(onProgress, onProgressError) {
  const st = { stdout: '', stderr: '', timedOut: false, settled: false, spawnSetupError: false, progress: [] };
  st.appendDiag = (v) => { st.stderr = (st.stderr + v).slice(-2 * 1024 * 1024); };
  st.reader = createProgressReader((ev) => {
    if (st.progress.length < 200) st.progress.push(ev);
    if (!onProgress || st.spawnSetupError) return;
    try { onProgress(ev); } catch (err) {
      st.spawnSetupError = true;
      st.appendDiag(`Progress persistence failed: ${err.message}\n`);
      onProgressError();
    }
  }, st.appendDiag);
  return st;
}

function runOpencliColdSpawn(args, { timeoutMs = 300_000, profile, onSpawn, onProgress } = {}) {
  warmStats.coldSpawns += 1;
  return new Promise((resolve) => {
    const override = process.env.XHS_OPS_OPENCLI_BIN;
    const env = { ...process.env, OPENCLI_BROWSER_COMMAND_TIMEOUT: String(computeBrowserTimeoutSeconds(timeoutMs)) };
    if (onProgress) env.XHS_OPS_PROGRESS = '1';
    if (profile) env.OPENCLI_PROFILE = profile;
    const child = spawn(override || process.execPath, override ? args : [runner, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let escalation;
    const st = makeRunState(onProgress, () => child.kill('SIGTERM'));
    const finish = (code) => {
      if (st.settled) return;
      st.settled = true;
      clearTimeout(timer); clearTimeout(escalation);
      st.reader.end();
      resolve({ exitCode: st.spawnSetupError ? -1 : code ?? -1, stdout: st.stdout, stderr: st.stderr, timedOut: st.timedOut, json: extractJson(st.stdout), progress: st.progress });
    };
    if (child.pid && onSpawn) try { onSpawn(child.pid); } catch (err) { st.spawnSetupError = true; st.stderr += `${err.message}\n`; child.kill('SIGTERM'); }
    const timer = setTimeout(() => { st.timedOut = true; child.kill('SIGTERM'); escalation = setTimeout(() => child.kill('SIGKILL'), 5000); }, timeoutMs);
    child.stdout.on('data', (c) => { st.stdout += c; });
    child.stderr.on('data', (c) => { st.reader.write(c); });
    child.on('error', (err) => { st.stderr += `${err.message}\n`; finish(-1); });
    child.on('close', finish);
  });
}

async function runOpencliViaWarmPool(args, opts = {}) {
  const { timeoutMs = 300_000, profile, onSpawn, onProgress } = opts;
  const slotKey = profile ? String(profile) : '__default__';
  if (warmPool.get(slotKey)?.busy) return runOpencliColdSpawn(args, opts);
  const entry = ensureWarmWorker(slotKey);
  if (!entry || entry.busy) return runOpencliColdSpawn(args, opts);
  entry.busy = true;
  entry.lastUsedAtMs = Date.now();
  toggleRef(entry, true);
  try { await entry.readyPromise; } catch { entry.busy = false; toggleRef(entry, false); return runOpencliColdSpawn(args, opts); }
  if (!entry.child || entry.child.killed || !entry.child.connected) {
    entry.busy = false;
    destroyWarmWorker(slotKey, { forceKill: true });
    return runOpencliColdSpawn(args, opts);
  }
  warmStats.warmHits += 1;
  const reqId = ++warmReqSeq;
  return new Promise((resolve) => {
    let finishRef = () => {};
    const st = makeRunState(onProgress, () => { destroyWarmWorker(slotKey, { forceKill: true }); finishRef(-1); });
    const finish = (code) => {
      if (st.settled) return;
      st.settled = true;
      clearTimeout(timer);
      entry.activeHandler = null;
      entry.busy = false;
      entry.lastUsedAtMs = Date.now();
      st.reader.end();
      if (!st.timedOut && !st.spawnSetupError && warmPool.get(slotKey) === entry) {
        entry.requestsCompleted += 1;
        if (entry.requestsCompleted >= MAX_REQUESTS_PER_WORKER) destroyWarmWorker(slotKey, { forceKill: false });
        else toggleRef(entry, false);
      } else toggleRef(entry, false);
      resolve({ exitCode: st.spawnSetupError ? -1 : (code ?? -1), stdout: st.stdout, stderr: st.stderr, timedOut: st.timedOut, json: extractJson(st.stdout), progress: st.progress });
    };
    finishRef = finish;
    if (entry.child.pid && onSpawn) {
      try { onSpawn(entry.child.pid); } catch (err) { st.spawnSetupError = true; st.stderr += `${err.message}\n`; destroyWarmWorker(slotKey, { forceKill: true }); finish(-1); return; }
    }
    const timer = setTimeout(() => { st.timedOut = true; destroyWarmWorker(slotKey, { forceKill: true }); finish(-1); }, timeoutMs);
    entry.activeHandler = (msg) => {
      if (msg.type === 'worker_crash') { st.appendDiag(`${msg.error || 'warm worker crashed'}\n`); finish(-1); return; }
      if (msg.id !== reqId) return;
      if (msg.type === 'stdout') st.stdout += String(msg.chunk ?? '');
      else if (msg.type === 'stderr') st.reader.write(Buffer.from(String(msg.chunk ?? ''), 'utf8'));
      else if (msg.type === 'done') finish(Number.isInteger(msg.exitCode) ? msg.exitCode : 0);
    };
    try {
      entry.child.send({
        type: 'exec', id: reqId, args,
        envPatch: {
          OPENCLI_PROFILE: profile ? String(profile) : (process.env.OPENCLI_PROFILE ?? null),
          XHS_OPS_PROGRESS: onProgress ? '1' : null,
          OPENCLI_BROWSER_COMMAND_TIMEOUT: String(computeBrowserTimeoutSeconds(timeoutMs)),
          XHS_OPS_HOME: process.env.XHS_OPS_HOME ?? null,
          XHS_OPS_STATE_ROOT: process.env.XHS_OPS_STATE_ROOT ?? null,
          OPL_PUB03_RUNTIME_ROOT: process.env.OPL_PUB03_RUNTIME_ROOT ?? null,
          XHS_OPS_FAILURE_SCREENSHOT: process.env.XHS_OPS_FAILURE_SCREENSHOT ?? null,
          XHS_OPS_FAILURE_SNAPSHOT_DIR: process.env.XHS_OPS_FAILURE_SNAPSHOT_DIR ?? null,
        },
      });
    } catch (err) { st.appendDiag(`${err.message}\n`); destroyWarmWorker(slotKey, { forceKill: true }); finish(-1); }
  });
}

export const runOpencli = (args, options = {}) => shouldUseWarmOpencli(args) ? runOpencliViaWarmPool(args, options) : runOpencliColdSpawn(args, options);
export const readAccount = (profile, { window } = {}) => runOpencli(['xiaohongshu', 'steward-account', ...browserArgsFor({ mode: 'read', window })], { timeoutMs: 60_000, profile });
export const readInventory = (limit = 30, profile, { includeMeta = false, window } = {}) => runOpencli(['xiaohongshu', 'inventory', '--limit', String(limit), ...(includeMeta ? ['--include-meta', 'true'] : []), ...browserArgsFor({ mode: 'read', window })], { profile });
export const readNote = (id, profile, noteType = 'normal', { coverHash = false, window } = {}) => runOpencli(['xiaohongshu', 'steward-read-note', id, '--note-type', noteType, ...(coverHash ? ['--cover-hash', 'true'] : []), ...browserArgsFor({ mode: 'read', window })], { profile });
export const readMetrics = (limit = 120, profile, { window } = {}) => runOpencli(['xiaohongshu', 'creator-notes-summary', '--limit', String(limit), '--timeout', '600', ...browserArgsFor({ mode: 'read', window })], { timeoutMs: 660_000, profile });
export const readDrafts = (type = 'video', profile, { window } = {}) => runOpencli(['xiaohongshu', 'drafts', '--type', type, ...browserArgsFor({ mode: 'read', window })], { timeoutMs: 120_000, profile });
export const deleteDraft = (id, type = 'video', profile, { execute = false, window } = {}) => runOpencli(['xiaohongshu', 'draft-delete', id, '--type', type, ...(execute ? ['--execute'] : []), ...browserArgsFor({ mode: 'write', window })], { timeoutMs: 120_000, profile });

function declarationArgs(task) {
  const args = [];
  for (const [k, flag] of [['original', '--original'], ['aiGenerated', '--ai-declaration']]) {
    const v = task.declarations?.[k];
    if (v == null) continue;
    if (typeof v !== 'boolean') throw new Error(`declarations.${k} must be a boolean`);
    args.push(flag, String(v));
  }
  return args;
}

const imagePathsArg = (images) => {
  const paths = images.map((i) => i.path);
  return paths.some((p) => String(p).includes(',')) ? JSON.stringify(paths) : paths.join(',');
};

function resolveBoundedTimeout(explicit, envKey, min, max, label) {
  const raw = explicit ?? process.env[envKey];
  if (raw == null || raw === '') return null;
  const sec = Number(raw);
  if (!Number.isInteger(sec) || sec < min || sec > max) throw new Error(`${label} must be between ${min} and ${max} seconds`);
  return sec;
}

function appendCommonWriteArgs(args, task, { prepareOnly = false, keepTab = false, window, uploadTimeout, coverTimeout, trace } = {}) {
  if (Array.isArray(task.required_topics)) args.push('--required-topics', task.required_topics.length ? task.required_topics.join(',') : '__none__');
  const upSec = resolveBoundedTimeout(uploadTimeout, 'XHS_OPS_UPLOAD_TIMEOUT', 10, 3600, 'XHS_OPS_UPLOAD_TIMEOUT');
  if (task.video && upSec != null) args.push('--upload-timeout', String(upSec));
  const covSec = resolveBoundedTimeout(coverTimeout, 'XHS_OPS_COVER_TIMEOUT', 10, 900, 'XHS_OPS_COVER_TIMEOUT');
  if (covSec != null) args.push('--cover-timeout', String(covSec));
  args.push(...declarationArgs(task), ...(prepareOnly ? ['--prepare-only', 'true'] : []), ...browserArgsFor({ mode: 'write', window, keepTab, trace }));
  return args;
}

export function publishArgs(task, opts = {}) {
  const args = ['xiaohongshu', 'steward-publish', task.body, '--title', task.title];
  args.push(...(task.video ? ['--video', task.video.path] : ['--images', imagePathsArg(task.images)]));
  if (task.cover) args.push('--cover', task.cover.path);
  args.push('--topics', task.topics.join(','));
  return appendCommonWriteArgs(args, task, opts);
}

export function editArgs(task, opts = {}) {
  const args = ['xiaohongshu', 'edit-note', task.source_note_id, '--title', task.title, '--content', task.body, '--topics', task.topics.join(',')];
  if (task.images.length) args.push('--images', imagePathsArg(task.images));
  if (task.video) args.push('--video', task.video.path);
  if (task.cover) args.push('--cover', task.cover.path);
  return appendCommonWriteArgs(args, task, opts);
}

export const rowOf = (value) => Array.isArray(value) ? value[0] : value;

const IDENTITY_MEM_CACHE = new Map();
const identityCachePath = (home = null) => { try { const r = home || stateRoot(); return r ? path.join(r, 'identity-cache.json') : null; } catch { return null; } };
const identityTtlMs = () => {
  const raw = process.env.XHS_OPS_IDENTITY_TTL_SEC;
  if (raw != null && String(raw).trim() !== '') { const s = Number(raw); return Number.isFinite(s) && s > 0 ? s * 1000 : 0; }
  return process.env.XHS_OPS_OPENCLI_BIN ? 0 : 15 * 60 * 1000;
};

export async function invalidateVerifiedIdentity(profile, { home = null } = {}) {
  if (!profile) IDENTITY_MEM_CACHE.clear();
  else for (const k of [...IDENTITY_MEM_CACHE.keys()]) if (k.startsWith(`${profile}:`)) IDENTITY_MEM_CACHE.delete(k);
  const file = identityCachePath(home);
  if (!file) return;
  try {
    if (!profile) { await fsp.unlink(file).catch(() => {}); return; }
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(raw)) if (k.startsWith(`${profile}:`)) delete raw[k];
      await fsp.writeFile(file, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
    }
  } catch {}
}

export async function verifiedIdentity(account, { window, forceRefresh = false, home = null } = {}) {
  const ttlMs = forceRefresh ? 0 : identityTtlMs();
  const key = `${account.profile}:${account.userId}`;
  const now = Date.now();
  const file = identityCachePath(home);
  if (ttlMs > 0) {
    const mem = IDENTITY_MEM_CACHE.get(key);
    if (mem && (now - mem.verifiedAtMs) < ttlMs) return mem.identity;
    if (file) try {
      const rec = JSON.parse(await fsp.readFile(file, 'utf8'))?.[key];
      if (rec?.identity?.userId === account.userId && (now - Number(rec.verifiedAtMs || 0)) < ttlMs) { IDENTITY_MEM_CACHE.set(key, rec); return rec.identity; }
    } catch {}
  }
  const resp = await readAccount(account.profile, { window });
  const identity = rowOf(resp.json);
  if (resp.exitCode !== 0 || identity?.logged_in !== true) { await invalidateVerifiedIdentity(account.profile); throw new Error(resp.stderr.trim() || 'Xiaohongshu login required'); }
  if (!identity.userId || String(identity.userId) !== account.userId) {
    await invalidateVerifiedIdentity(account.profile);
    throw new Error(`Account identity mismatch: expected ${account.userId}, observed ${identity?.userId ?? 'unavailable'}`);
  }
  if (ttlMs > 0) {
    const entry = { identity, verifiedAtMs: now };
    IDENTITY_MEM_CACHE.set(key, entry);
    if (file) try {
      let disk = {};
      try { disk = JSON.parse(await fsp.readFile(file, 'utf8')) || {}; } catch {}
      disk[key] = entry;
      await fsp.writeFile(file, `${JSON.stringify(disk)}\n`, { mode: 0o600 });
    } catch {}
  }
  return identity;
}
