/**
 * Multi-Account Lock-Coordinated Zero-Reupload Original-Declaration Backfill Steward
 * (`original_backfill`, SSOT Rev 1.3 M-WP4).
 *
 * Replaces `xhs_original_backfill_steward.py` natively inside `rednote-steward`:
 * - Zero dependency on `matrix.json`: discovers accounts from `rednote-steward` bindings
 * - Yields immediately when urgent video publish/edit flags or locks are active
 * - Acquires canonical OS kernel `flock()` only for bounded micro-batches (`--batch-size`, default 4)
 * - 3-tier priority ordering (`tier1_180d_ready` -> `tier2_180d_remaining` -> `tier3_older_history`)
 * - Monotonic checkpoint persistence (`atomicWriteJsonFile`) & optional runtime ledger stamping
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { listAccounts, stateRoot } from './config.mjs';
import { readJsonFileSafe, resolveAccountIdentity } from './collection_sync.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

export function publisherAccountFgLockPath(accountId) {
  const safe = String(accountId || 'default').trim().replace(/[^a-zA-Z0-9_.-]+/g, '_');
  return path.join('/tmp', `opl-publisher-fg-${safe}.lock`);
}

export function publisherUrgentVideoFlagPath(accountId) {
  const safe = String(accountId || 'default').trim().replace(/[^a-zA-Z0-9_.-]+/g, '_');
  return path.join('/tmp', `opl-publisher-urgent-video-${safe}.active`);
}

export const pub03AccountFgLockPath = publisherAccountFgLockPath;
export const pub03UrgentVideoFlagPath = publisherUrgentVideoFlagPath;

export async function isUrgentVideoSessionActive(accountId, maxAgeSec = 180) {
  const nowMs = Date.now();
  for (const fp of [publisherUrgentVideoFlagPath(accountId), '/tmp/opl-publisher-urgent-video-edit.active']) {
    try {
      const st = await fsp.stat(fp);
      if ((nowMs - st.mtimeMs) < maxAgeSec * 1000) return true;
    } catch {}
  }
  return false;
}

export async function isOriginalBackfillHeldByCooldown(
  accountId,
  {
    cooldownPolicies = null,
    accountsConfigPath = null,
    hubSnapshot = null,
    stewardHome = stateRoot(),
    nowMs = Date.now(),
  } = {},
) {
  let cpol = cooldownPolicies && typeof cooldownPolicies === 'object' ? cooldownPolicies[accountId] : null;
  if (!cpol && hubSnapshot?.overview?.accounts_meta?.[accountId]?.cooldown_policy) {
    cpol = hubSnapshot.overview.accounts_meta[accountId].cooldown_policy;
  }
  if (!cpol) {
    const cfgCandidate = accountsConfigPath
      || process.env.XHS_OPS_ACCOUNTS_CONFIG
      || path.join(stewardHome, 'daemon-accounts.json');
    const cfgDoc = await readJsonFileSafe(cfgCandidate, null);
    const cfgAccounts = cfgDoc?.accounts && typeof cfgDoc.accounts === 'object' ? cfgDoc.accounts : cfgDoc;
    if (cfgAccounts && typeof cfgAccounts[accountId]?.cooldown_policy === 'object') {
      cpol = cfgAccounts[accountId].cooldown_policy;
    }
  }
  if (!cpol || typeof cpol !== 'object' || !cpol.enabled) {
    return { held: false, until: null, reason: null };
  }
  const writeHoldMs = cpol.write_hold_until ? Date.parse(String(cpol.write_hold_until)) : NaN;
  if (Number.isFinite(writeHoldMs) && writeHoldMs > nowMs) {
    return { held: true, until: String(cpol.write_hold_until), reason: String(cpol.reason || 'write_hold_active') };
  }
  const holdRaw = cpol.action_holds?.original_backfill;
  const holdMs = holdRaw ? Date.parse(String(holdRaw)) : NaN;
  if (Number.isFinite(holdMs) && holdMs > nowMs) {
    return { held: true, until: String(holdRaw), reason: String(cpol.reason || 'action_hold:original_backfill') };
  }
  return { held: false, until: null, reason: null };
}

export function buildOrderedOriginalBackfillQueue(auditDoc, upgradedNoteSet, alreadyHandled, { includeOlder = true, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const cutoff180 = nowSec - 180 * 86_400;
  const tier1 = [];
  const tier2 = [];
  const tier3 = [];

  for (const item of (auditDoc?.eligibleNotes || [])) {
    const nid = String(item?.id || '').trim().toLowerCase();
    if (!nid || alreadyHandled.has(nid)) continue;
    const ts = Number(item.timestampSec || 0);
    const in180 = ts >= cutoff180 || ts === 0;
    if (in180) {
      if (upgradedNoteSet.has(nid)) tier1.push(item);
      else tier2.push(item);
    } else if (includeOlder) {
      tier3.push(item);
    }
  }

  tier1.sort((a, b) => Number(b.timestampSec || 0) - Number(a.timestampSec || 0));
  tier2.sort((a, b) => Number(b.timestampSec || 0) - Number(a.timestampSec || 0));
  tier3.sort((a, b) => Number(b.timestampSec || 0) - Number(a.timestampSec || 0));

  return {
    queue: [...tier1, ...tier2, ...tier3],
    breakdown: {
      tier1_180d_ready: tier1.length,
      tier2_180d_remaining: tier2.length,
      tier3_older_history: tier3.length,
    },
  };
}

async function loadUpgradedNoteSet(accountId, stateDir) {
  const ready = new Set();
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  const doc = await readJsonFileSafe(ledPath, { rows: [] });
  for (const r of (doc?.rows || [])) {
    const nid = String(r?.note_id || '').trim().toLowerCase();
    if (!nid) continue;
    const pubAt = String(r.published_at || r.created_at || '');
    if (r.upgraded_at || r.remastered_at || r.live_edition || pubAt.startsWith('2026-12-2')) {
      ready.add(nid);
    }
  }
  return ready;
}

async function stampRuntimeLedgerOriginalDeclared(accountId, noteIds, stateDir, lockDir) {
  if (!noteIds.length) return 0;
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  if (!fs.existsSync(ledPath)) return 0;
  const nidSet = new Set(noteIds.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  const ledgerLockPath = path.join(lockDir, `ledger-${accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  const handle = await acquireKernelFlock(ledgerLockPath, { nonBlocking: false, timeoutMs: 10_000, ownerTag: `orig-ledger:${accountId}` });
  try {
    const doc = await readJsonFileSafe(ledPath, null);
    if (!doc || !Array.isArray(doc.rows)) return 0;
    let updated = 0;
    const nowIso = new Date().toISOString();
    for (const row of doc.rows) {
      const rnid = String(row?.note_id || '').trim().toLowerCase();
      if (nidSet.has(rnid) && !row.declared_original) {
        row.declared_original = true;
        row.original_declared_at = nowIso;
        updated += 1;
      }
    }
    if (updated > 0) {
      doc.updated_at = nowIso;
      await atomicWriteJsonFile(ledPath, doc);
    }
    return updated;
  } finally {
    await handle.release();
  }
}

async function withAccountBrowserMutex(accountId, lockDir, { useSharedPub03Lock = true, nonBlocking = false } = {}, work) {
  const localLock = path.join(lockDir, `acct-${accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  const lockPaths = useSharedPub03Lock ? [localLock, pub03AccountFgLockPath(accountId)] : [localLock];
  const multi = await acquireCanonicalMultiFlock(lockPaths, {
    timeoutMs: nonBlocking ? 50 : 120_000,
    ownerTag: `original_backfill:${accountId}`,
  });
  try {
    return await work();
  } finally {
    await multi.release();
  }
}

export async function runOriginalBackfill(controller, options = {}) {
  const stewardHome = stateRoot();
  const lockDir = path.resolve(options.lockDir || path.join(stewardHome, 'locks'));
  const checkpointDir = path.resolve(options.checkpointDir || path.join(stewardHome, 'checkpoints'));
  const stateDir = path.resolve(options.stateDir || process.env.OPL_STATE_DIR || path.join(os.homedir(), '.opl', 'autocast-state'));
  await fsp.mkdir(lockDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(checkpointDir, { recursive: true, mode: 0o700 });

  const auditOnly = Boolean(options.auditOnly || options['audit-only']);
  const dryRun = Boolean(options.dryRun || options['dry-run']);
  const once = Boolean(options.once);
  const only180d = Boolean(options.only180d || options['180d-only']);
  const includeOlder = !only180d && (options.includeOlder ?? options['include-older'] ?? true);
  const batchSize = Math.max(1, Math.min(25, Number(options.batchSize ?? options['batch-size'] ?? 4) || 4));
  const maxPerAccount = Math.max(1, Number(options.maxPerAccount ?? options['max-per-account'] ?? 2000) || 2000);
  const delayMs = Math.max(400, Number(options.delayMs ?? options['delay-ms'] ?? 2200) || 2200);
  const useSharedPub03Lock = options.useSharedPub03Lock !== false;

  const boundAccounts = listAccounts();
  const rawAccounts = options.accounts
    ? (Array.isArray(options.accounts) ? options.accounts : String(options.accounts).split(','))
    : boundAccounts.map((a) => a.alias);

  const targets = [];
  const MAX_SEEN_ALIASES = 64;
  const seenAliases = new Set();
  for (const item of rawAccounts) {
    const ident = resolveAccountIdentity(item, boundAccounts);
    if (!ident.alias || seenAliases.has(ident.alias)) continue;
    if (!ident.bound) continue;
    if (seenAliases.size >= MAX_SEEN_ALIASES) {
      seenAliases.delete(seenAliases.values().next().value);
    }
    seenAliases.add(ident.alias);
    targets.push(ident);
  }
  if (!targets.length) {
    return { ok: true, kind: 'original_backfill', status: 'no_bound_accounts', accounts: {} };
  }

  let runnerLock = null;
  if (!auditOnly && !dryRun) {
    try {
      runnerLock = await acquireKernelFlock(path.join(lockDir, 'original-backfill-runner.flock'), {
        nonBlocking: true,
        ownerTag: 'original_backfill_runner',
      });
    } catch (err) {
      if (err instanceof FlockBusyError) {
        return { ok: true, kind: 'original_backfill', status: 'already_running_skip' };
      }
      throw err;
    }
  }

  try {
    const perAcct = {};
    const auditAccount = async (ident) => {
      const ckptPath = path.join(checkpointDir, `checkpoint-original-backfill-${ident.accountId}.json`);
      const prevCkpt = (await readJsonFileSafe(ckptPath, {})) || {};
      const auditDoc = await withAccountBrowserMutex(ident.accountId, lockDir, { useSharedPub03Lock }, () =>
        controller.originalAudit(ident.alias, {
          all: includeOlder,
          days: includeOlder ? 0 : 180,
          window: 'background',
        }),
      );
      const declaredAll = auditDoc?.declaredNotes || [];
      await stampRuntimeLedgerOriginalDeclared(
        ident.accountId,
        declaredAll.map((n) => n?.id).filter(Boolean),
        stateDir,
        lockDir,
      );
      const upgradedSet = await loadUpgradedNoteSet(ident.accountId, stateDir);
      const handled = new Set();
      const { queue, breakdown } = buildOrderedOriginalBackfillQueue(auditDoc, upgradedSet, handled, { includeOlder });

      const nextRunEpoch = Number(prevCkpt.run_epoch || 0) + 1;
      const ckpt = {
        schema: 'rednote.original_backfill_checkpoint.v1',
        host: os.hostname(),
        account_id: ident.accountId,
        alias: ident.alias,
        runner_pid: process.pid,
        run_epoch: nextRunEpoch,
        phase: auditOnly ? 'audited' : (queue.length === 0 ? 'drained' : 'batching'),
        updated_at: new Date().toISOString(),
        total_posted_on_platform: Number(auditDoc?.totalPostedOnPlatform || 0),
        full_history: {
          in_scope_count: Number(auditDoc?.inScopeCount || 0),
          declared_count: Number(auditDoc?.declaredCount || 0),
          eligible_backfill_count: Number(auditDoc?.eligibleBackfillCount || queue.length),
          ineligible_short_video_count: Number(auditDoc?.ineligibleShortVideoCount || 0),
        },
        queue_breakdown: breakdown,
        remaining_queue: queue.length,
        session_declared_verified: auditOnly ? Number(prevCkpt.session_declared_verified || 0) : 0,
        last_verified_note: prevCkpt.last_verified_note || null,
      };
      await atomicWriteJsonFile(ckptPath, ckpt);
      return { ident, ckptPath, ckpt, queue, handled, doneCount: 0, audited: true, cooldownUntilMs: 0 };
    };

    for (const ident of targets) {
      const holdInfo = await isOriginalBackfillHeldByCooldown(ident.accountId, {
        cooldownPolicies: options.cooldownPolicies || null,
        accountsConfigPath: options.accountsConfigPath || null,
        hubSnapshot: options.hubSnapshot || null,
        stewardHome,
        nowMs: options.nowMs != null ? Number(options.nowMs) : Date.now(),
      });
      if (holdInfo.held) {
        const ckptPath = path.join(checkpointDir, `checkpoint-original-backfill-${ident.accountId}.json`);
        perAcct[ident.accountId] = {
          ident,
          ckptPath,
          ckpt: {
            schema: 'rednote.original_backfill_checkpoint.v1',
            account_id: ident.accountId,
            alias: ident.alias,
            phase: 'held_by_cooldown',
            held_until: holdInfo.until,
            reason: holdInfo.reason,
            updated_at: new Date().toISOString(),
          },
          queue: [],
          handled: new Set(),
          doneCount: 0,
          audited: true,
          cooldownUntilMs: 0,
          heldByCooldown: true,
        };
        continue;
      }
      if (auditOnly || dryRun) {
        perAcct[ident.accountId] = await auditAccount(ident);
      } else {
        const ckptPath = path.join(checkpointDir, `checkpoint-original-backfill-${ident.accountId}.json`);
        perAcct[ident.accountId] = {
          ident,
          ckptPath,
          ckpt: (await readJsonFileSafe(ckptPath, {})) || {},
          queue: [],
          handled: new Set(),
          doneCount: 0,
          audited: false,
          cooldownUntilMs: 0,
        };
      }
    }

    if (auditOnly) {
      return {
        ok: true,
        kind: 'original_backfill',
        mode: 'audit-only',
        accounts: Object.fromEntries(Object.entries(perAcct).map(([k, v]) => [k, v.ckpt])),
      };
    }

    while (true) {
      let progressedAny = false;
      let activeRemaining = false;

      for (const ident of targets) {
        const st = perAcct[ident.accountId];
        if (st.audited && (!st.queue.length || st.doneCount >= maxPerAccount)) {
          if (!st.queue.length && st.ckpt.phase !== 'drained') {
            st.ckpt.phase = 'drained';
            st.ckpt.updated_at = new Date().toISOString();
            await atomicWriteJsonFile(st.ckptPath, st.ckpt);
          }
          continue;
        }
        activeRemaining = true;
        if (Date.now() < st.cooldownUntilMs) continue;

        if (!dryRun && await isUrgentVideoSessionActive(ident.accountId)) {
          continue;
        }

        if (!st.audited) {
          try {
            Object.assign(st, await auditAccount(ident));
            progressedAny = true;
          } catch {
            st.cooldownUntilMs = Date.now() + 45_000;
            continue;
          }
          if (!st.queue.length) continue;
          if (!dryRun && await isUrgentVideoSessionActive(ident.accountId)) continue;
        }

        const batch = st.queue.splice(0, batchSize);
        const plan = batch.map((it) => ({
          id: it.id,
          type: it.type || 'normal',
          title: it.title || '',
        }));

        let res;
        try {
          res = await withAccountBrowserMutex(ident.accountId, lockDir, { useSharedPub03Lock }, () =>
            controller.originalDeclare(ident.alias, {
              plan,
              delayMs,
              dryRun,
              window: dryRun ? 'background' : 'foreground',
            }),
          );
        } catch {
          st.queue.unshift(...batch);
          st.cooldownUntilMs = Date.now() + 25_000;
          continue;
        }

        progressedAny = true;
        const verifiedIds = [];
        for (const itemRes of (res?.results || [])) {
          const rnid = String(itemRes?.noteId || '').trim().toLowerCase();
          const rstat = String(itemRes?.status || '');
          if (rnid) st.handled.add(rnid);
          if (rstat === 'declared_verified') {
            st.doneCount += 1;
            if (rnid) verifiedIds.push(rnid);
            st.ckpt.session_declared_verified = st.doneCount;
            st.ckpt.full_history.declared_count = Number(st.ckpt.full_history.declared_count || 0) + 1;
            st.ckpt.full_history.eligible_backfill_count = Math.max(0, Number(st.ckpt.full_history.eligible_backfill_count || 0) - 1);
            st.ckpt.last_verified_note = {
              note_id: rnid,
              title: itemRes.title || '',
              type: itemRes.noteType || '',
              verified_by: itemRes.verifiedBy || '',
              at: new Date().toISOString(),
            };
          } else if (rstat === 'already_declared' && rnid) {
            verifiedIds.push(rnid);
          } else if (rstat === 'stopped_breakpoint') {
            st.cooldownUntilMs = Date.now() + 180_000;
          }
        }

        if (verifiedIds.length && !dryRun) {
          await stampRuntimeLedgerOriginalDeclared(ident.accountId, verifiedIds, stateDir, lockDir);
        }
        st.ckpt.remaining_queue = st.queue.length;
        if (st.queue.length === 0) {
          st.ckpt.phase = 'drained';
        }
        st.ckpt.updated_at = new Date().toISOString();
        await atomicWriteJsonFile(st.ckptPath, st.ckpt);
      }

      if (once || !activeRemaining) break;
      await new Promise((r) => setTimeout(r, progressedAny ? 1800 : 5000));
    }

    return {
      ok: true,
      kind: 'original_backfill',
      dryRun,
      accounts: Object.fromEntries(Object.entries(perAcct).map(([k, v]) => [k, v.ckpt])),
    };
  } finally {
    if (runnerLock) await runnerLock.release();
  }
}
