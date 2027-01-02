import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { listAccounts, stateRoot } from './config.mjs';
import { readJsonFileSafe, resolveAccountIdentity } from './collection_sync.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

const safeId = (s, fb = 'default') => String(s || fb).trim().replace(/[^a-zA-Z0-9_.-]+/g, '_');
export const publisherAccountFgLockPath = (accountId) => path.join('/tmp', `opl-publisher-fg-${safeId(accountId)}.lock`);
export const publisherUrgentVideoFlagPath = (accountId) => path.join('/tmp', `opl-publisher-urgent-video-${safeId(accountId)}.active`);
export const pub03AccountFgLockPath = publisherAccountFgLockPath;
export const pub03UrgentVideoFlagPath = publisherUrgentVideoFlagPath;

export async function isUrgentVideoSessionActive(accountId, maxAgeSec = 180) {
  const now = Date.now();
  for (const fp of [publisherUrgentVideoFlagPath(accountId), '/tmp/opl-publisher-urgent-video-edit.active']) {
    try { if ((now - (await fsp.stat(fp)).mtimeMs) < maxAgeSec * 1000) return true; } catch {}
  }
  return false;
}

export async function isOriginalBackfillHeldByCooldown(accountId, { cooldownPolicies = null, accountsConfigPath = null, hubSnapshot = null, stewardHome = stateRoot(), nowMs = Date.now() } = {}) {
  let cpol = cooldownPolicies?.[accountId] || hubSnapshot?.overview?.accounts_meta?.[accountId]?.cooldown_policy || null;
  if (!cpol) {
    const cfg = await readJsonFileSafe(accountsConfigPath || process.env.XHS_OPS_ACCOUNTS_CONFIG || path.join(stewardHome, 'daemon-accounts.json'), null);
    cpol = (cfg?.accounts || cfg)?.[accountId]?.cooldown_policy || null;
  }
  if (!cpol || typeof cpol !== 'object' || !cpol.enabled) return { held: false, until: null, reason: null };
  for (const [raw, fbReason] of [[cpol.write_hold_until, 'write_hold_active'], [cpol.action_holds?.original_backfill, 'action_hold:original_backfill']]) {
    const ms = raw ? Date.parse(String(raw)) : NaN;
    if (Number.isFinite(ms) && ms > nowMs) return { held: true, until: String(raw), reason: String(cpol.reason || fbReason) };
  }
  return { held: false, until: null, reason: null };
}

export function buildOrderedOriginalBackfillQueue(auditDoc, upgradedNoteSet, alreadyHandled, { includeOlder = true, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const cutoff = nowSec - 180 * 86_400;
  const t1 = [], t2 = [], t3 = [];
  for (const item of (auditDoc?.eligibleNotes || [])) {
    const nid = String(item?.id || '').trim().toLowerCase();
    if (!nid || alreadyHandled.has(nid)) continue;
    const ts = Number(item.timestampSec || 0);
    if (ts >= cutoff || ts === 0) (upgradedNoteSet.has(nid) ? t1 : t2).push(item);
    else if (includeOlder) t3.push(item);
  }
  const byDesc = (a, b) => Number(b.timestampSec || 0) - Number(a.timestampSec || 0);
  t1.sort(byDesc); t2.sort(byDesc); t3.sort(byDesc);
  return { queue: [...t1, ...t2, ...t3], breakdown: { tier1_180d_ready: t1.length, tier2_180d_remaining: t2.length, tier3_older_history: t3.length } };
}

async function loadUpgradedNoteSet(accountId, stateDir) {
  const ready = new Set();
  const doc = await readJsonFileSafe(path.join(stateDir, 'ledgers', accountId, 'content_ledger.json'), { rows: [] });
  for (const r of (doc?.rows || [])) {
    const nid = String(r?.note_id || '').trim().toLowerCase();
    if (nid && (r.upgraded_at || r.remastered_at || r.live_edition || String(r.published_at || r.created_at || '').startsWith('2026-12-2'))) ready.add(nid);
  }
  return ready;
}

async function stampRuntimeLedgerOriginalDeclared(accountId, noteIds, stateDir, lockDir) {
  if (!noteIds.length) return 0;
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  if (!fs.existsSync(ledPath)) return 0;
  const nidSet = new Set(noteIds.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  const h = await acquireKernelFlock(path.join(lockDir, `ledger-${safeId(accountId)}.flock`), { nonBlocking: false, timeoutMs: 10_000, ownerTag: `orig-ledger:${accountId}` });
  try {
    const doc = await readJsonFileSafe(ledPath, null);
    if (!Array.isArray(doc?.rows)) return 0;
    let updated = 0;
    const nowIso = new Date().toISOString();
    for (const row of doc.rows) {
      if (nidSet.has(String(row?.note_id || '').trim().toLowerCase()) && !row.declared_original) { row.declared_original = true; row.original_declared_at = nowIso; updated += 1; }
    }
    if (updated > 0) { doc.updated_at = nowIso; await atomicWriteJsonFile(ledPath, doc); }
    return updated;
  } finally { await h.release(); }
}

async function withMutex(accountId, lockDir, useShared, work) {
  const local = path.join(lockDir, `acct-${safeId(accountId)}.flock`);
  const multi = await acquireCanonicalMultiFlock(useShared ? [local, pub03AccountFgLockPath(accountId)] : [local], { timeoutMs: 120_000, ownerTag: `original_backfill:${accountId}` });
  try { return await work(); } finally { await multi.release(); }
}

export async function runOriginalBackfill(controller, options = {}) {
  const stewardHome = stateRoot();
  const lockDir = path.resolve(options.lockDir || path.join(stewardHome, 'locks'));
  const checkpointDir = path.resolve(options.checkpointDir || path.join(stewardHome, 'checkpoints'));
  const stateDir = path.resolve(options.stateDir || process.env.OPL_STATE_DIR || path.join(os.homedir(), '.opl', 'autocast-state'));
  await fsp.mkdir(lockDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(checkpointDir, { recursive: true, mode: 0o700 });
  const auditOnly = Boolean(options.auditOnly || options['audit-only']), dryRun = Boolean(options.dryRun || options['dry-run']);
  const once = Boolean(options.once), includeOlder = !(options.only180d || options['180d-only']) && (options.includeOlder ?? options['include-older'] ?? true);
  const batchSize = Math.max(1, Math.min(25, Number(options.batchSize ?? options['batch-size'] ?? 4) || 4));
  const maxPerAccount = Math.max(1, Number(options.maxPerAccount ?? options['max-per-account'] ?? 2000) || 2000);
  const delayMs = Math.max(400, Number(options.delayMs ?? options['delay-ms'] ?? 2200) || 2200);
  const useShared = options.useSharedPub03Lock !== false;
  const bound = listAccounts();
  const rawAccounts = options.accounts ? (Array.isArray(options.accounts) ? options.accounts : String(options.accounts).split(',')) : bound.map((a) => a.alias);
  const targets = [], seen = new Set();
  for (const item of rawAccounts) {
    const ident = resolveAccountIdentity(item, bound);
    if (!ident.alias || seen.has(ident.alias) || !ident.bound) continue;
    if (seen.size >= 64) seen.delete(seen.values().next().value);
    seen.add(ident.alias); targets.push(ident);
  }
  if (!targets.length) return { ok: true, kind: 'original_backfill', status: 'no_bound_accounts', accounts: {} };
  let runnerLock = null;
  if (!auditOnly && !dryRun) try {
    runnerLock = await acquireKernelFlock(path.join(lockDir, 'original-backfill-runner.flock'), { nonBlocking: true, ownerTag: 'original_backfill_runner' });
  } catch (err) {
    if (err instanceof FlockBusyError) return { ok: true, kind: 'original_backfill', status: 'already_running_skip' };
    throw err;
  }
  try {
    const perAcct = {};
    const auditAccount = async (ident) => {
      const ckptPath = path.join(checkpointDir, `checkpoint-original-backfill-${ident.accountId}.json`);
      const prev = (await readJsonFileSafe(ckptPath, {})) || {};
      const auditDoc = await withMutex(ident.accountId, lockDir, useShared, () => controller.originalAudit(ident.alias, { all: includeOlder, days: includeOlder ? 0 : 180, window: 'background' }));
      await stampRuntimeLedgerOriginalDeclared(ident.accountId, (auditDoc?.declaredNotes || []).map((n) => n?.id).filter(Boolean), stateDir, lockDir);
      const handled = new Set();
      const { queue, breakdown } = buildOrderedOriginalBackfillQueue(auditDoc, await loadUpgradedNoteSet(ident.accountId, stateDir), handled, { includeOlder });
      const ckpt = {
        schema: 'rednote.original_backfill_checkpoint.v1', host: os.hostname(), account_id: ident.accountId, alias: ident.alias,
        runner_pid: process.pid, run_epoch: Number(prev.run_epoch || 0) + 1,
        phase: auditOnly ? 'audited' : (!queue.length ? 'drained' : 'batching'), updated_at: new Date().toISOString(),
        total_posted_on_platform: Number(auditDoc?.totalPostedOnPlatform || 0),
        full_history: { in_scope_count: Number(auditDoc?.inScopeCount || 0), declared_count: Number(auditDoc?.declaredCount || 0), eligible_backfill_count: Number(auditDoc?.eligibleBackfillCount || queue.length), ineligible_short_video_count: Number(auditDoc?.ineligibleShortVideoCount || 0) },
        queue_breakdown: breakdown, remaining_queue: queue.length, session_declared_verified: auditOnly ? Number(prev.session_declared_verified || 0) : 0, last_verified_note: prev.last_verified_note || null,
      };
      await atomicWriteJsonFile(ckptPath, ckpt);
      return { ident, ckptPath, ckpt, queue, handled, doneCount: 0, audited: true, cooldownUntilMs: 0 };
    };
    for (const ident of targets) {
      const hold = await isOriginalBackfillHeldByCooldown(ident.accountId, { cooldownPolicies: options.cooldownPolicies || null, accountsConfigPath: options.accountsConfigPath || null, hubSnapshot: options.hubSnapshot || null, stewardHome, nowMs: options.nowMs != null ? Number(options.nowMs) : Date.now() });
      const ckptPath = path.join(checkpointDir, `checkpoint-original-backfill-${ident.accountId}.json`);
      if (hold.held) {
        perAcct[ident.accountId] = { ident, ckptPath, ckpt: { schema: 'rednote.original_backfill_checkpoint.v1', account_id: ident.accountId, alias: ident.alias, phase: 'held_by_cooldown', held_until: hold.until, reason: hold.reason, updated_at: new Date().toISOString() }, queue: [], handled: new Set(), doneCount: 0, audited: true, cooldownUntilMs: 0, heldByCooldown: true };
      } else perAcct[ident.accountId] = (auditOnly || dryRun) ? await auditAccount(ident) : { ident, ckptPath, ckpt: (await readJsonFileSafe(ckptPath, {})) || {}, queue: [], handled: new Set(), doneCount: 0, audited: false, cooldownUntilMs: 0 };
    }
    if (auditOnly) return { ok: true, kind: 'original_backfill', mode: 'audit-only', accounts: Object.fromEntries(Object.entries(perAcct).map(([k, v]) => [k, v.ckpt])) };
    while (true) {
      let progressed = false, active = false;
      for (const ident of targets) {
        const st = perAcct[ident.accountId];
        if (st.audited && (!st.queue.length || st.doneCount >= maxPerAccount)) {
          if (!st.queue.length && st.ckpt.phase !== 'drained') { st.ckpt.phase = 'drained'; st.ckpt.updated_at = new Date().toISOString(); await atomicWriteJsonFile(st.ckptPath, st.ckpt); }
          continue;
        }
        active = true;
        if (Date.now() < st.cooldownUntilMs || (!dryRun && await isUrgentVideoSessionActive(ident.accountId))) continue;
        if (!st.audited) {
          try { Object.assign(st, await auditAccount(ident)); progressed = true; } catch { st.cooldownUntilMs = Date.now() + 45_000; continue; }
          if (!st.queue.length || (!dryRun && await isUrgentVideoSessionActive(ident.accountId))) continue;
        }
        const batch = st.queue.splice(0, batchSize);
        let res;
        try {
          res = await withMutex(ident.accountId, lockDir, useShared, () => controller.originalDeclare(ident.alias, { plan: batch.map((it) => ({ id: it.id, type: it.type || 'normal', title: it.title || '' })), delayMs, dryRun, window: dryRun ? 'background' : 'foreground' }));
        } catch { st.queue.unshift(...batch); st.cooldownUntilMs = Date.now() + 25_000; continue; }
        progressed = true;
        const verifiedIds = [];
        for (const ir of (res?.results || [])) {
          const nid = String(ir?.noteId || '').trim().toLowerCase(), stat = String(ir?.status || '');
          if (nid) st.handled.add(nid);
          if (stat === 'declared_verified') {
            st.doneCount += 1; if (nid) verifiedIds.push(nid);
            st.ckpt.session_declared_verified = st.doneCount;
            st.ckpt.full_history.declared_count = Number(st.ckpt.full_history.declared_count || 0) + 1;
            st.ckpt.full_history.eligible_backfill_count = Math.max(0, Number(st.ckpt.full_history.eligible_backfill_count || 0) - 1);
            st.ckpt.last_verified_note = { note_id: nid, title: ir.title || '', type: ir.noteType || '', verified_by: ir.verifiedBy || '', at: new Date().toISOString() };
          } else if (stat === 'already_declared' && nid) verifiedIds.push(nid);
          else if (stat === 'stopped_breakpoint') st.cooldownUntilMs = Date.now() + 180_000;
        }
        if (verifiedIds.length && !dryRun) await stampRuntimeLedgerOriginalDeclared(ident.accountId, verifiedIds, stateDir, lockDir);
        st.ckpt.remaining_queue = st.queue.length;
        if (!st.queue.length) st.ckpt.phase = 'drained';
        st.ckpt.updated_at = new Date().toISOString();
        await atomicWriteJsonFile(st.ckptPath, st.ckpt);
      }
      if (once || !active) break;
      await new Promise((r) => setTimeout(r, progressed ? 1800 : 5000));
    }
    return { ok: true, kind: 'original_backfill', dryRun, accounts: Object.fromEntries(Object.entries(perAcct).map(([k, v]) => [k, v.ckpt])) };
  } finally { if (runnerLock) await runnerLock.release(); }
}
