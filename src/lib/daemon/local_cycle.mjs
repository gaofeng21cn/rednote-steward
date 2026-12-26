import { readJsonSafe } from './accounts.mjs';
import { ensureOpencliBridgeHealthy } from './accounts.mjs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import PQueue from 'p-queue';
import writeFileAtomic from 'write-file-atomic';
import { runBoardSyncForAccount } from '../board_sync.mjs';
import { runCollectionSyncForAccount } from '../collection_sync.mjs';
import {
  assertPackageCompliance,
  auditTextCompliance,
  fitBodyToXhsBudget,
  preflightPackageCompliance,
  sanitizeTextForProfile,
} from '../compliance.mjs';
import { listAccounts, stateRoot } from '../config.mjs';
import { Controller } from '../controller.mjs';
import { verifyRemoteCoverMatchesLocal } from '../cover-evidence.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError, withKernelFlock } from '../flock.mjs';
import { runOpencli } from '../opencli.mjs';
import { pub03AccountFgLockPath, pub03UrgentVideoFlagPath } from '../original_backfill.mjs';
import {
  atomicWriteJsonFile,
  LocalQueueTaskProvider,
  MatrixHttpTaskProvider,
  utcNowIso,
} from '../outbox.mjs';
import {
  buildGovernancePreset,
  evaluateDailyPublishQuota,
  evaluateEditQuotaBlock,
  evaluateGovernancePreflight,
  evaluatePublishDiversityGuard,
  evaluateTrafficAutoFreeze,
  evaluateWarmupPublishBlock,
  getStoredGovernancePolicy,
  isActionHeldByCooldownPolicy,
  listGovernancePresets,
  resolveWarmupStagePolicy,
} from '../governance.mjs';
import { AccountSoftBlockStateMachine, buildQuarantineGuardDigest, cstDateString, summarizePublishError } from '../soft-block-cooldown.mjs';
import {
  CST_OFFSET_MS,
  COVER_SSIM_MIN_THRESHOLD,
  XHS_CDN_DOMAIN,
  HTTPS_PROTO,
  HTTP_PROTO,
  DELETED_NOTE_SIGNAL_RE,
  NOTE_EDIT_CAP_100024_RE,
  INVALID_TOPIC_PUNCT_RE,
  MEDIA_KIND_MISMATCH_RE,
  HARD_TERMINAL_PLATFORM_CODES,
  DEFAULT_BANNED_TOPICS,
  PROFILE_DEFAULTS,
} from './constants.mjs';
export { HARD_TERMINAL_PLATFORM_CODES };

export async function healAccountQueueBeforeDispatch(controller, alias, { stageRoot = '/tmp/opl-publish-stage' } = {}) {
  try {
    await controller.healAccountBlockersLive({
      account: alias,
      reconcileQuotaBlockers: true,
      reconcileDeadRunning: true,
      window: 'background',
    });
  } catch {
    try { controller.healAccountBlockers({ account: alias }); } catch {}
  }
  try {
    const chk = controller.checkpoint({ account: alias });
    for (const blk of (chk?.blockers || [])) {
      if (!blk?.id) continue;
      if (['running', 'needs_review', 'submitted'].includes(blk.state)) {
        const rec = await controller.reconcile(blk.id, { window: 'background' }).catch(() => null);
        if (rec?.state === 'verified') continue;
        await controller.reconcile(blk.id, {
          absent: true,
          reason: 'Auto-reconciled stale pre-dispatch blocker after live readback check',
          window: 'background',
        }).catch(async () => {
          await controller.cancel(blk.id, { reason: 'Auto-cancelled pre-dispatch unsubmitted blocker' }).catch(() => {});
        });
      }
    }
    if (typeof controller.plan === 'function') {
      const normalizedPrefix = `${path.resolve(stageRoot)}${path.sep}`;
      const planned = controller.plan({ account: alias })?.tasks || [];
      for (const t of planned) {
        if (!['draft', 'queued'].includes(t?.state) || t?.write_started_at) continue;
        const mPath = String(t.manifest_path || '');
        if (mPath && (mPath.startsWith(normalizedPrefix) || mPath.startsWith('/tmp/opl-publish-stage/')) && !fs.existsSync(mPath)) {
          try {
            controller.cancel(t.id, { reason: 'Auto-cancelled stale staged lease task after stage directory cleanup' });
          } catch {}
        }
      }
    }
    const chkAfter = controller.checkpoint({ account: alias });
    if (chkAfter?.paused && Number(chkAfter?.counts?.running || 0) === 0) {
      controller.resume({ account: alias });
    }
  } catch {}
}


export async function runLocalQueueCycle({
  localProvider,
  guardMachine,
  controller,
  lockDir,
  dryRun = false,
  autoSanitize = true,
  simulatePlatformFn = null,
}) {
  const tasks = await localProvider.pollEligibleTasks();
  const results = [];

  for (const task of tasks) {
    const acctState = guardMachine.getAccountState(task.accountId);
    if (!acctState.dispatchAllowed) {
      results.push({
        episodeKey: task.episodeKey,
        accountId: task.accountId,
        skipped: true,
        reason: `account_${acctState.state}`,
        cooldownUntil: acctState.cooldownUntil,
      });
      continue;
    }
    const epState = guardMachine.getEpisodeState(task.episodeKey, task.accountId, {
      inputDigest: task.inputDigest,
      actionKind: task.actionKind,
    });
    if (!epState.eligible) {
      results.push({
        episodeKey: task.episodeKey,
        accountId: task.accountId,
        skipped: true,
        reason: `episode_${epState.state}`,
      });
      continue;
    }
    const breaker = guardMachine.isActionCircuitOpen(task.actionKind);
    if (breaker.open) {
      results.push({
        episodeKey: task.episodeKey,
        accountId: task.accountId,
        skipped: true,
        reason: `selector_circuit_open:${breaker.selectorKey}`,
      });
      continue;
    }

    const acctLockPath = path.join(lockDir, `acct-${task.accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
    const itemOutcome = await withKernelFlock(acctLockPath, { nonBlocking: false, timeoutMs: 15_000, ownerTag: `acct:${task.accountId}` }, async () => {
      try {
        let preflightReport = null;
        if (task.packagePath) {
          if (autoSanitize) {
            const postJsonPath = task.packagePath.endsWith('.json') ? task.packagePath : path.join(task.packagePath, 'post.json');
            const pdoc = await readJsonSafe(postJsonPath, null);
            if (pdoc) {
              const cleanTitle = sanitizeTextForProfile(pdoc.title || '', { profile: task.complianceProfile, maxLen: 20 });
              const sanitizedBody = sanitizeTextForProfile(pdoc.body || '', { profile: task.complianceProfile, maxLen: 1000, contextHint: cleanTitle });
              const pTopics = Array.isArray(pdoc.topics) ? pdoc.topics : [];
              const cleanBody = fitBodyToXhsBudget(sanitizedBody, pTopics, 1000);
              if (cleanTitle !== pdoc.title || cleanBody !== pdoc.body) {
                pdoc.title = cleanTitle;
                pdoc.body = cleanBody;
                await atomicWriteJsonFile(postJsonPath, pdoc);
              }
            }
          }
          preflightReport = await preflightPackageCompliance(task.packagePath, { profile: task.complianceProfile });
          if (!preflightReport.ok) {
            const err = new Error(`Compliance preflight blocked (${preflightReport.violationCount} violation(s))`);
            err.code = 'compliance_preflight_failed';
            throw err;
          }
        }

        if (simulatePlatformFn) {
          await simulatePlatformFn(task, { acctState, dryRun });
        } else if (!dryRun && task.packagePath) {
          const ing = await controller.ingest(task.packagePath, { dryRun: false, compliance: task.complianceProfile });
          const tid = ing.taskId || ing.task?.id;
          if (tid) {
            controller.approve(tid, { at: new Date().toISOString(), authorization: 'daemon-local-queue', force: true });
            await controller.execute(tid, { dryRun: false, window: 'foreground', autoRepairCover: true });
          }
        } else if (dryRun && task.packagePath) {
          await controller.ingest(task.packagePath, { dryRun: true, compliance: task.complianceProfile });
        }

        const outcome = guardMachine.recordOutcome({
          accountId: task.accountId,
          episodeKey: task.episodeKey,
          inputDigest: task.inputDigest,
          actionName: task.actionKind,
          error: null,
        });
        await localProvider.acknowledgeTask(task, {
          status: 'completed',
          dryRun,
          complianceProfile: task.complianceProfile,
          packVersion: preflightReport?.packVersion || null,
        });
        return { episodeKey: task.episodeKey, accountId: task.accountId, ok: true, dryRun, ...outcome };
      } catch (err) {
        const outcome = guardMachine.recordOutcome({
          accountId: task.accountId,
          episodeKey: task.episodeKey,
          inputDigest: task.inputDigest,
          actionName: task.actionKind,
          error: err,
        });
        if (outcome.triggerOpencliHeal) {
          await ensureOpencliBridgeHealthy().catch(() => {});
        }
        return {
          episodeKey: task.episodeKey,
          accountId: task.accountId,
          ok: false,
          error: err?.message ?? String(err),
          ...outcome,
        };
      }
    });
    results.push(itemOutcome);
  }

  return {
    ok: true,
    provider: 'local-queue',
    dryRun,
    processed: results.length,
    quarantinedEpisodes: guardMachine.countQuarantinedEpisodes(),
    results,
  };
}


