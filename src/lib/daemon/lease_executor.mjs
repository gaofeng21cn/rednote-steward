import { healAccountQueueBeforeDispatch } from './local_cycle.mjs';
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

import { readJsonSafe, resolveManagedAccountsMetadata } from './accounts.mjs';
import { extractAndSanitizeStagedCopy, fetchXhsCdnCoverBytesWithSafeRedirects, parseEpisodeNumber, sanitizeAsciiSeriesId, splitTieredTopics } from './copy_sanitizer.mjs';
import { archiveNoteCommentsBeforeEditCapDelete, classifyPublishDefectCode, evaluateEditCap100024Strategy, isEditCapLockAckAccepted, resolveMetricsForEditCap } from './edit_cap_100024.mjs';
import { updateRuntimeLedgerMirror } from './ledger_mirror.mjs';

export async function executeClaimedMatrixLease({
  lease,
  accountMeta,
  matrixProvider,
  guardMachine,
  controller,
  stateDir,
  lockDir,
  sessionState,
  windowMode = 'foreground',
  dryRun = false,
  verifyCoverSsimFn = null,
  enablePostPublishHooks = true,
  runOpencliFn = runOpencli,
}) {
  const leaseId = String(lease.lease_id || '');
  const claimToken = String(lease.claim_token || '');
  const episodeKey = String(lease.episode_key || '');
  const actionKind = String(lease.action_kind || 'publish_new');
  const accountId = accountMeta.account_id;
  const alias = accountMeta.alias;
  const payload = lease.input_payload || {};
  const liveBinding = payload.live_binding || {};
  const sourceNoteId = String(liveBinding.note_id || '').trim().toLowerCase();
  const isCarouselSwap = actionKind === 'swap_carousel';
  const isCopyOnly = actionKind === 'swap_copy';
  const isCoverOnly = actionKind === 'swap_cover';
  const isEditAction = isCoverOnly || isCopyOnly || actionKind === 'swap_video' || isCarouselSwap;
  const complianceOk = payload.compliance_ok === undefined || payload.compliance_ok === null
    ? 1
    : Number(payload.compliance_ok);
  const forceRepublishOnEditCap = Boolean(payload.force_republish_on_edit_cap) || complianceOk === 0;
  const inputDigest = String(
    (isCopyOnly
      ? (payload?.desired_copy_sha256 || payload?.bundle_manifest_sha256 || payload?.stages?.cover?.artifact_sha256)
      : isCoverOnly
        ? (payload?.stages?.cover?.artifact_sha256 || payload?.stages?.video?.artifact_sha256)
        : (payload?.stages?.video?.artifact_sha256 || payload?.stages?.cover?.artifact_sha256))
    || lease.artifact_uri
    || 'matrix-v3-digest',
  );
  const quarantineDigest = buildQuarantineGuardDigest(lease, inputDigest);

  let epGuard = guardMachine.getEpisodeState(episodeKey, accountId, {
    inputDigest,
    quarantineDigest,
    actionKind,
    boundNoteId: sourceNoteId || null,
    liveBindingState: String(liveBinding.live_state || ''),
    forceRepublishOnEditCap: Boolean(liveBinding.edit_cap_review_required) ? false : forceRepublishOnEditCap,
  });
  // Single-source Hub authority: non-100024 local `quarantined` rows must never block a lease
  // actively dispatched by StateHub (`:18950`) with a positive `manifest_epoch`.
  const leaseManifestEpoch = Number(lease?.manifest_epoch ?? payload?.manifest_epoch ?? 0) || 0;
  if (
    !epGuard.eligible
    && epGuard.state === 'quarantined'
    && leaseId
    && claimToken
    && leaseManifestEpoch > 0
    && !/note_edit_cap_100024|(?<![0-9])100024(?![0-9])/.test(String(epGuard.lastError || ''))
    && typeof guardMachine.resetEpisodeToEligible === 'function'
  ) {
    guardMachine.resetEpisodeToEligible(episodeKey, accountId, {
      boundNoteId: sourceNoteId || null,
      reason: `delegated_to_state_hub_epoch_${leaseManifestEpoch}`,
    });
    epGuard = guardMachine.getEpisodeState(episodeKey, accountId, {
      inputDigest,
      quarantineDigest,
      actionKind,
      boundNoteId: sourceNoteId || null,
      liveBindingState: String(liveBinding.live_state || ''),
      forceRepublishOnEditCap: Boolean(liveBinding.edit_cap_review_required) ? false : forceRepublishOnEditCap,
    });
  }
  if (!epGuard.eligible) {
    const lastErrStr = String(epGuard.lastError || '');
    const isEditCap100024 = /note_edit_cap_100024|(?<![0-9])100024(?![0-9])/.test(lastErrStr);
    if (
      epGuard.state === 'quarantined'
      && isEditCap100024
      && !forceRepublishOnEditCap
      && /^[a-f0-9]{24}$/.test(sourceNoteId)
      && leaseId
      && claimToken
      && typeof matrixProvider.acknowledgeTask === 'function'
    ) {
      const lockAck = await matrixProvider.acknowledgeTask(
        {
          leaseId,
          claimToken,
          episodeKey,
          accountId,
          actionKind,
        },
        {
          idempotencyKey: `editcap100024:${accountId}:${episodeKey}:${sourceNoteId}:${inputDigest.slice(0, 16)}`,
          liveState: 'published',
          noteId: sourceNoteId,
          editCapLocked: true,
          editCapWaivedSha256: inputDigest,
        },
      ).catch(() => ({ ok: false, acked: false }));
      if (isEditCapLockAckAccepted(lockAck)) {
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', {
          verifiedDigest: inputDigest,
          boundNoteId: sourceNoteId,
        });
        return {
          ok: true,
          skipped: true,
          preservedEditCap100024: true,
          editCapLockedAcked: true,
          editCapWaivedSha256: inputDigest,
          leaseId,
          episodeKey,
          accountId,
          actionKind,
          noteId: sourceNoteId,
          outboxAck: lockAck,
          reason: 'note_edit_cap_100024_locked_aligned',
        };
      }
    }
    if (
      epGuard.state === 'quarantined'
      && !isEditCap100024
      && leaseId
      && claimToken
      && typeof matrixProvider.reportPublishFailure === 'function'
    ) {
      const rep = await matrixProvider.reportPublishFailure(leaseId, claimToken, {
        episodeKey,
        actionKind,
        errorCode: lastErrStr ? classifyPublishDefectCode(lastErrStr) : 'publish_quarantined_locally',
        errorDetail: lastErrStr || 'episode_quarantined_locally',
        quarantine: true,
      }).catch(() => ({ ok: false }));
      if (rep?.ok && rep?.body?.transient_deferred === true && rep?.body?.quarantined === false) {
        if (typeof guardMachine.resetEpisodeToEligible === 'function') {
          guardMachine.resetEpisodeToEligible(episodeKey, accountId, {
            boundNoteId: sourceNoteId || null,
            reason: `hub_transient_deferred:${lastErrStr || 'cleared'}`,
          });
        }
        return {
          ok: false,
          skipped: true,
          reportedToHub: true,
          clearedLocalQuarantine: true,
          leaseId,
          episodeKey,
          accountId,
          actionKind,
          reason: 'episode_quarantine_cleared_transient_deferred',
        };
      }
      if (rep?.ok) {
        return {
          ok: false,
          skipped: true,
          reportedToHub: true,
          leaseId,
          episodeKey,
          accountId,
          actionKind,
          reason: 'episode_quarantined_reported_to_hub',
        };
      }
    }
    // Extend lease TTL on :18950 for remaining cooldown window (capped at 3600s) so head-of-line
    // backoff/quarantined items yield immediately to sibling episodes without over-parking short retries.
    let skipExtendSec = 3600;
    if (epGuard.cooldownUntil) {
      const remSec = Math.ceil((Date.parse(epGuard.cooldownUntil) - Date.now()) / 1000) + 15;
      skipExtendSec = Math.max(60, Math.min(3600, Number.isFinite(remSec) ? remSec : 3600));
    }
    await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: skipExtendSec }).catch(() => {});
    return {
      ok: false,
      skipped: true,
      leaseId,
      episodeKey,
      accountId,
      actionKind,
      reason: epGuard.state === 'quarantined' ? 'episode_quarantined_locally' : `episode_${epGuard.state}_locally`,
    };
  }

  const urgentFlag = pub03UrgentVideoFlagPath(accountId);
  await fsp.writeFile(urgentFlag, `rednote_steward:${accountId}:${episodeKey}:${utcNowIso()}\n`, 'utf8').catch(() => {});

  const hbTimer = (!dryRun && leaseId && claimToken)
    ? setInterval(() => {
        matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 300 }).catch(() => {});
      }, 90_000)
    : null;
  if (hbTimer && typeof hbTimer.unref === 'function') hbTimer.unref();

  let staged = null;
  let ingestedTaskId = null;
  const resolvedStageRoot = matrixProvider?.artifacts?.stageRoot || '/tmp/opl-publish-stage';
  try {
    staged = await matrixProvider.artifacts.stageLeaseBundle(lease, {
      includeVideo: !isCoverOnly && !isCopyOnly && !isCarouselSwap,
      isCarousel: isCarouselSwap,
    });

    if (isEditAction && !/^[a-f0-9]{24}$/.test(sourceNoteId)) {
      throw new Error(`Invalid or missing 24-hex live_binding.note_id for ${actionKind} on ${episodeKey}`);
    }

    let fallbackLiveNote = null;
    if (isEditAction && !staged.copyFileName && !staged.stagedPostFileName && !dryRun) {
      const liveRead = await controller.note(alias, sourceNoteId, isCarouselSwap ? 'image' : 'video', { window: 'background' }).catch(() => null);
      fallbackLiveNote = liveRead?.note || null;
    }

    const copy = await extractAndSanitizeStagedCopy({
      stageDir: staged.stageDir,
      staged,
      lease,
      accountMeta,
      fallbackNote: fallbackLiveNote,
    });

    const durSec = Number(staged.bundleDoc?.duration_seconds || 90);
    const acctGuard = guardMachine.getAccountState(accountId);
    const declarations = {};
    if (!isCarouselSwap && accountMeta.defaultDeclarations?.original === true && !acctGuard.originalDowngradedToday && !(durSec > 0 && durSec < 10)) {
      declarations.original = true;
    }
    if (accountMeta.defaultDeclarations?.aiGenerated === true) {
      declarations.aiGenerated = true;
    }

    const epNum = parseEpisodeNumber(payload.item_id, copy.title);
    const replacesNoteId = (actionKind === 'republish_deleted' && /^[a-f0-9]{24}$/.test(sourceNoteId))
      ? sourceNoteId
      : null;
    const coverUnchanged = Boolean(
      actionKind === 'swap_video'
      && liveBinding.live_cover_sha256
      && staged.coverSha256
      && String(liveBinding.live_cover_sha256) === String(staged.coverSha256),
    );

    if (actionKind === 'republish_deleted') {
      const tdOrigin = String(liveBinding.takedown_origin || '');
      const tdReviewReq = Boolean(liveBinding.takedown_review_required);
      const tdDelVideo = String(liveBinding.takedown_deleted_video_sha256 || '').trim();
      const tdDelCover = String(liveBinding.takedown_deleted_cover_sha256 || '').trim();
      const tdDelCopy = String(liveBinding.takedown_deleted_copy_sha256 || '').trim();
      const curCopySha = String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || '').trim();
      const videoUnchangedSinceDelete = Boolean(tdDelVideo && staged.videoSha256 && tdDelVideo === String(staged.videoSha256));
      const coverAndCopyUnchangedSinceDelete = Boolean(
        tdDelCover && tdDelCopy
        && staged.coverSha256 && curCopySha
        && tdDelCover === String(staged.coverSha256)
        && tdDelCopy === curCopySha,
      );
      if (tdReviewReq || (tdOrigin !== 'self_edit_cap' && (videoUnchangedSinceDelete || coverAndCopyUnchangedSinceDelete))) {
        const guardErr = new Error(
          `takedown_republish_guard_blocked: Refusing mechanical republish for ${episodeKey} (review_required=${tdReviewReq}, origin=${tdOrigin || 'unknown'}, video_unchanged=${videoUnchangedSinceDelete}, cover_and_copy_unchanged=${coverAndCopyUnchangedSinceDelete})`,
        );
        guardErr.code = 'takedown_republish_guard_blocked';
        throw guardErr;
      }
    }

    const postDoc = isCarouselSwap
      ? {
          schemaVersion: 1,
          account: alias,
          kind: 'edit',
          sourceNoteId,
          title: copy.title,
          body: copy.body,
          topics: copy.topics,
          requiredTopics: [],
          optionalTopics: copy.topics,
          images: staged.slideFileNames || [],
          ...(Object.keys(declarations).length ? { declarations } : {}),
          seriesId: sanitizeAsciiSeriesId(payload.series_id),
          episode: String(epNum).padStart(2, '0'),
          contentType: 'carousel',
        }
      : isEditAction
        ? {
            schemaVersion: 1,
            account: alias,
            kind: 'edit',
            sourceNoteId,
            title: copy.title,
            body: copy.body,
            topics: copy.topics,
            requiredTopics: [],
            optionalTopics: copy.topics,
            images: [],
            ...(isCopyOnly ? {} : { cover: staged.coverFileName }),
            ...((isCoverOnly || isCopyOnly) ? {} : { video: staged.videoFileName }),
            ...(!(isCoverOnly || isCopyOnly) && staged.subtitleFileName ? { subtitle: staged.subtitleFileName } : {}),
            ...(Object.keys(declarations).length ? { declarations } : {}),
            seriesId: sanitizeAsciiSeriesId(payload.series_id),
            episode: String(epNum).padStart(2, '0'),
            contentType: 'video',
          }
        : {
            schemaVersion: 1,
            account: alias,
            kind: 'publish',
            title: copy.title,
            body: copy.body,
            topics: copy.topics,
            requiredTopics: copy.requiredTopics,
            ...(copy.optionalTopics.length ? { optionalTopics: copy.optionalTopics } : {}),
            images: [],
            video: staged.videoFileName,
            cover: staged.coverFileName,
            ...(staged.subtitleFileName ? { subtitle: staged.subtitleFileName } : {}),
            ...(Object.keys(declarations).length ? { declarations } : {}),
            ...(replacesNoteId ? { replacesNoteId } : {}),
            seriesId: sanitizeAsciiSeriesId(payload.series_id),
            episode: String(epNum).padStart(2, '0'),
            contentType: 'video',
          };

    const postJsonPath = path.join(staged.stageDir, 'post.json');
    await atomicWriteJsonFile(postJsonPath, postDoc);
    if (isCarouselSwap && accountMeta.complianceProfile && accountMeta.complianceProfile !== 'off') {
      await assertPackageCompliance(postJsonPath, { profile: accountMeta.complianceProfile });
    }

    if (dryRun) {
      const preview = await controller.ingest(postJsonPath, {
        dryRun: true,
        allowCoverRetry: isCoverOnly,
        compliance: accountMeta.complianceProfile,
      });
      await matrixProvider.releaseLease(leaseId, claimToken, { reason: 'dry_run_preview_complete' });
      return {
        ok: true,
        dryRun: true,
        leaseId,
        episodeKey,
        accountId,
        alias,
        actionKind,
        artifactPull: {
          gatewayUrl: staged.gatewayUrl,
          bearerAuthenticated: staged.bearerAuthenticated,
          bundleRelDir: staged.bundleRelDir,
          filesCount: staged.filesDownloaded.length,
          bytesDownloaded: staged.bytesDownloaded,
          coverSha256: staged.coverSha256,
          videoSha256: staged.videoSha256,
        },
        packageFingerprint: preview?.package?.fingerprint || null,
      };
    }

    const targetWaiverSha256 = isCopyOnly
      ? String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || inputDigest)
      : isCoverOnly
        ? String(staged.coverSha256 || payload?.stages?.cover?.artifact_sha256 || inputDigest)
        : String(staged.videoSha256 || payload?.stages?.video?.artifact_sha256 || staged.coverSha256 || inputDigest);

    const resolveEditCap100024 = async ({ failedTask = null, taskIdForLedger = null, preLockedFastPath = false } = {}) => {
      const boundProfile = accountMeta?.profile || accountMeta?.bound?.profile || null;
      let baselineTitle = '';
      if (failedTask?.baseline_note_json) {
        try {
          const parsedBaseline = typeof failedTask.baseline_note_json === 'string'
            ? JSON.parse(failedTask.baseline_note_json)
            : failedTask.baseline_note_json;
          baselineTitle = String(parsedBaseline?.title || '').trim();
        } catch {}
      }
      const probeQueryTitle = baselineTitle || copy.title || String(payload.title || '');
      const { metrics, source: metricsSource } = await resolveMetricsForEditCap({
        stateDir,
        accountId,
        noteId: sourceNoteId,
        queryTitle: probeQueryTitle,
        boundProfile,
        windowMode: 'background',
        runOpencliFn,
      });
      const strategy = evaluateEditCap100024Strategy({
        complianceOk,
        forceRepublishOnEditCap,
        metrics,
      });

      const canExecutePlatformDelete = Boolean(
        !dryRun
        && boundProfile
        && /^[a-f0-9]{24}$/.test(sourceNoteId)
        && (strategy.action === 'auto_delete_republish' || strategy.action === 'archive_comments_and_republish'),
      );

      if (!canExecutePlatformDelete) {
        const effectiveStrategy = (strategy.action === 'auto_delete_republish' || strategy.action === 'archive_comments_and_republish')
          ? (
            strategy.mandatoryComplianceUpgrade
              ? { ...strategy, tier: 4, action: 'hold_viral_review', reason: 'compliance_upgrade_missing_profile_fail_closed_review' }
              : { ...strategy, tier: 2, action: 'waive_preserve_aligned', reason: 'routine_upgrade_missing_profile_fail_closed_waiver' }
          )
          : strategy;
        const isReviewHold = effectiveStrategy.action === 'hold_viral_review';
        let lockAck = null;
        if (/^[a-f0-9]{24}$/.test(sourceNoteId) && leaseId && claimToken && typeof matrixProvider.acknowledgeTask === 'function') {
          const idemTag = isReviewHold
            ? `editcap100024:review:${accountId}:${episodeKey}:${sourceNoteId}:${leaseId}`
            : `editcap100024:waive:${accountId}:${episodeKey}:${sourceNoteId}:${targetWaiverSha256.slice(0, 16)}`;
          lockAck = await matrixProvider.acknowledgeTask(
            {
              leaseId,
              claimToken,
              episodeKey,
              accountId,
              actionKind,
            },
            {
              idempotencyKey: idemTag,
              liveState: 'published',
              noteId: sourceNoteId,
              editCapLocked: true,
              editCapWaivedSha256: isReviewHold ? null : targetWaiverSha256,
              editCapReviewRequired: isReviewHold,
            },
          ).catch(() => ({ ok: false, acked: false }));
        }
        if (isEditCapLockAckAccepted(lockAck)) {
          guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', {
            verifiedDigest: targetWaiverSha256,
            boundNoteId: sourceNoteId,
          });
          return {
            ok: true,
            skipped: true,
            preLockedFastPath,
            preservedEditCap100024: true,
            editCapLockedAcked: true,
            editCapTier: effectiveStrategy.tier,
            editCapStrategy: effectiveStrategy.action,
            editCapWaivedSha256: isReviewHold ? null : targetWaiverSha256,
            editCapReviewRequired: isReviewHold,
            metrics,
            metricsSource,
            classification: {
              kind: 'soft_block',
              category: 'note_edit_cap_100024',
              quarantineEpisode: false,
              pauseAccountOnly: false,
            },
            reason: effectiveStrategy.reason,
            leaseId,
            episodeKey,
            accountId,
            alias,
            actionKind,
            noteId: sourceNoteId,
            outboxAck: lockAck,
          };
        }
        guardMachine.quarantineEpisode(episodeKey, accountId, {
          inputDigest,
          reason: `note_edit_cap_100024_${effectiveStrategy.reason}`,
          boundNoteId: sourceNoteId || null,
        });
        if (leaseId && claimToken) {
          await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
        }
        return {
          ok: false,
          skipped: true,
          preLockedFastPath,
          preservedEditCap100024: true,
          editCapTier: effectiveStrategy.tier,
          editCapStrategy: effectiveStrategy.action,
          metrics,
          metricsSource,
          classification: {
            kind: 'soft_block',
            category: 'note_edit_cap_100024',
            quarantineEpisode: false,
            pauseAccountOnly: false,
          },
          reason: effectiveStrategy.reason,
          leaseId,
          episodeKey,
          accountId,
          alias,
          actionKind,
          noteId: sourceNoteId,
        };
      }

      let commentArchiveReceipt = null;
      if (strategy.action === 'archive_comments_and_republish') {
        commentArchiveReceipt = await archiveNoteCommentsBeforeEditCapDelete({
          stateDir,
          lockDir,
          accountId,
          boundProfile,
          noteId: sourceNoteId,
          episodeKey,
          title: baselineTitle || copy.title,
          metrics,
          windowMode: 'background',
          runOpencliFn,
        });
      }

      const normQuery = (raw) => String(raw || '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[？?！!。，,、：:；;]+$/g, '')
        .trim()
        .slice(0, 12);
      const queryCandidates = [];
      for (const cand of [baselineTitle, copy.title]) {
        const q = normQuery(cand);
        if (q && !queryCandidates.includes(q)) queryCandidates.push(q);
      }
      if (!queryCandidates.length) queryCandidates.push('');

      let delRes = null;
      let delRow = null;
      let deletedConfirmed = false;
      for (let qi = 0; qi < queryCandidates.length; qi += 1) {
        const queryKw = queryCandidates[qi];
        const delArgs = [
          'xiaohongshu',
          'delete-note',
          sourceNoteId,
          ...(queryKw ? ['--query', queryKw] : []),
          '--execute',
          '--max-scrolls',
          '60',
          '--window',
          windowMode,
          '-f',
          'json',
        ];
        delRes = await runOpencliFn(delArgs, { timeoutMs: 120_000, profile: boundProfile });
        delRow = Array.isArray(delRes?.json) ? delRes.json[0] : delRes?.json;
        deletedConfirmed = delRes?.exitCode === 0 && String(delRow?.status || '').toLowerCase() === 'deleted';
        if (deletedConfirmed) break;
        const diagText = `${delRes?.stderr || ''}\n${delRes?.stdout || ''}`;
        if (/note_in_review_retry_later/i.test(diagText)) break;
        if (delRes?.exitCode !== 66) break;
      }
      if (!deletedConfirmed) {
        const diagText = `${delRes?.stderr || ''}\n${delRes?.stdout || ''}`;
        const isPendingReviewOrMissing = delRes?.exitCode === 66
          || /note_in_review_retry_later|审核中|not found in 已发布|not visible in the 已发布/i.test(diagText);
        const errPrefix = isPendingReviewOrMissing ? 'note_delete_pending_review' : 'note_edit_cap_100024';
        const delErr = new Error(
          `${errPrefix} auto-delete unconfirmed for ${sourceNoteId}: exit=${delRes?.exitCode} status=${delRow?.status || 'unknown'}`,
        );
        delErr.code = errPrefix;
        throw delErr;
      }

      guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', {
        boundNoteId: sourceNoteId || null,
        allowForceEditCapDelete: true,
      });
      await updateRuntimeLedgerMirror({
        stateDir,
        lockDir,
        accountId,
        accountMeta,
        lease,
        actionKind: 'republish_deleted',
        noteId: sourceNoteId,
        taskId: taskIdForLedger,
        title: copy.title,
        topics: copy.topics,
        durationSec: durSec,
        videoSha256: staged.videoSha256,
        coverSha256: staged.coverSha256,
        liveState: 'deleted_on_platform',
      });
      const ackDeleted = await matrixProvider.acknowledgeTask(
        { leaseId, claimToken, episodeKey, accountId, actionKind: 'republish_deleted' },
        {
          liveState: 'deleted_on_platform',
          noteId: sourceNoteId,
          deleteOrigin: 'self_edit_cap',
          takedownReason: 'edit_cap_100024_self_delete',
          publishedAt: utcNowIso(),
        },
      );
      return {
        ok: true,
        preLockedFastPath,
        autoDeletedEditCap100024: true,
        editCapTier: strategy.tier,
        editCapStrategy: strategy.action,
        commentArchiveReceipt,
        metrics,
        metricsSource,
        leaseId,
        episodeKey,
        accountId,
        alias,
        actionKind,
        noteId: sourceNoteId,
        outboxAck: ackDeleted,
      };
    };

    await healAccountQueueBeforeDispatch(controller, alias, { stageRoot: resolvedStageRoot });

    if (isEditAction && Boolean(liveBinding.edit_cap_locked)) {
      return await resolveEditCap100024({ preLockedFastPath: true });
    }

    const batchId = `mwp4_${actionKind}_${accountId.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const ing = await controller.ingest(postJsonPath, {
      dryRun: false,
      batchId,
      allowCoverRetry: isCoverOnly,
      compliance: accountMeta.complianceProfile,
    });
    const taskId = String(ing.taskId || ing.task?.id || '');
    if (!taskId) throw new Error('Controller ingest did not return a taskId');
    ingestedTaskId = taskId;

    let execOutcome = null;
    if (ing.state === 'verified') {
      const shownExisting = controller.show(taskId).task;
      execOutcome = {
        ok: true,
        taskId,
        state: 'verified',
        platformNoteId: shownExisting.platform_note_id || sourceNoteId,
        verification: shownExisting.verification,
        readback: shownExisting.readback,
      };
    } else {
      controller.approve(taskId, {
        at: new Date().toISOString(),
        authorization: `matrix-http:${leaseId}`,
        force: true,
      });
      const effCoverVerifier = verifyCoverSsimFn || ((locPath, remUrl) =>
        verifyRemoteCoverMatchesLocal(locPath, remUrl, {
          fetchBytes: (u) => fetchXhsCdnCoverBytesWithSafeRedirects(u),
        }));
      execOutcome = await controller.execute(taskId, {
        dryRun: false,
        window: windowMode,
        coverTimeout: 180,
        pauseOnBreakpoint: false,
        autoRepairCover: true,
        coverUnchanged,
        verifyCoverSsimFn: effCoverVerifier,
      });
    }

    if (!execOutcome?.ok || execOutcome.state !== 'verified') {
      const errMsg = String(execOutcome?.error || `Task ${taskId} ended in state ${execOutcome?.state || 'unknown'}`);
      const errCode = String(execOutcome?.errorCode || execOutcome?.breakpoint?.kind || '');

      if (isEditAction && (errCode === 'deleted_manuscript_requires_republish' || DELETED_NOTE_SIGNAL_RE.test(errMsg))) {
        const delAckAction = isCarouselSwap ? 'swap_carousel' : 'republish_deleted';
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', {
          boundNoteId: sourceNoteId || null,
          allowForceEditCapDelete: true,
        });
        await updateRuntimeLedgerMirror({
          stateDir,
          lockDir,
          accountId,
          accountMeta,
          lease,
          actionKind: delAckAction,
          noteId: sourceNoteId,
          taskId,
          title: copy.title,
          topics: copy.topics,
          durationSec: durSec,
          videoSha256: staged.videoSha256,
          coverSha256: staged.coverSha256,
          liveState: 'deleted_on_platform',
        });
        const ackDeleted = await matrixProvider.acknowledgeTask(
          { leaseId, claimToken, episodeKey, accountId, actionKind: delAckAction },
          {
            liveState: 'deleted_on_platform',
            noteId: sourceNoteId,
            deleteOrigin: 'platform_takedown',
            takedownReason: summarizePublishError(errMsg, 240),
            liveVideoSha256: liveBinding.live_video_sha256 || null,
            liveCoverSha256: liveBinding.live_cover_sha256 || null,
            liveCopySha256: liveBinding.live_copy_sha256 || null,
            publishedAt: utcNowIso(),
          },
        );
        return {
          ok: true,
          fastFailedDeletedNote: true,
          leaseId,
          episodeKey,
          accountId,
          alias,
          actionKind,
          noteId: sourceNoteId,
          outboxAck: ackDeleted,
        };
      }

      if (isCarouselSwap && (errCode === 'media_kind_mismatch' || MEDIA_KIND_MISMATCH_RE.test(errMsg))) {
        const failedTask = controller.show(taskId)?.task;
        if (['draft', 'queued', 'paused', 'needs_review'].includes(failedTask?.state) && !failedTask?.write_started_at) {
          await controller.cancel(taskId, { reason: 'Retiring probed carousel candidate confirmed as video note on platform' }).catch(() => {});
        }
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', { boundNoteId: sourceNoteId || null });
        await updateRuntimeLedgerMirror({
          stateDir,
          lockDir,
          accountId,
          accountMeta,
          lease,
          actionKind: 'swap_carousel',
          noteId: sourceNoteId,
          taskId,
          title: copy.title,
          topics: copy.topics,
          durationSec: durSec,
          videoSha256: staged.videoSha256,
          coverSha256: staged.coverSha256,
          liveState: 'superseded',
        });
        const ackSuperseded = await matrixProvider.acknowledgeTask(
          { leaseId, claimToken, episodeKey, accountId, actionKind: 'swap_carousel' },
          { liveState: 'superseded', noteId: sourceNoteId, publishedAt: utcNowIso() },
        );
        return {
          ok: true,
          retiredMediaKindMismatch: true,
          leaseId,
          episodeKey,
          accountId,
          alias,
          actionKind,
          noteId: sourceNoteId,
          outboxAck: ackSuperseded,
        };
      }

      if (isEditAction && (errCode === 'note_edit_cap_100024' || NOTE_EDIT_CAP_100024_RE.test(errMsg))) {
        const failedTask = controller.show(taskId)?.task;
        if (['draft', 'queued', 'paused', 'needs_review'].includes(failedTask?.state) && !failedTask?.write_started_at) {
          await controller.cancel(taskId, { reason: 'Aborting edit task on code=100024 edit cap' }).catch(() => {});
        }
        return await resolveEditCap100024({ failedTask, taskIdForLedger: taskId, preLockedFastPath: false });
      }

      // Check live reconcile before declaring failure if write had already started (`SM-R3`),
      // NEVER invoking reconcile on hard platform terminal codes so terminal error codes are never swallowed.
      const currentTask = controller.show(taskId)?.task;
      const isHardTerminal = HARD_TERMINAL_PLATFORM_CODES.has(errCode)
        || HARD_TERMINAL_PLATFORM_CODES.has(String(currentTask?.last_error_code || ''))
        || HARD_TERMINAL_PLATFORM_CODES.has(String(currentTask?.phase || ''));
      if (!isHardTerminal && ['needs_review', 'submitted'].includes(currentTask?.state) && currentTask?.write_started_at) {
        const rec = await controller.reconcile(taskId, { window: 'background' }).catch(() => null);
        if (rec?.ok && rec.state === 'verified') {
          execOutcome = rec;
        } else {
          await controller.reconcile(taskId, {
            absent: true,
            reason: `Matrix daemon post-failure absence check: ${summarizePublishError(errMsg, 180)}`,
            window: 'background',
          }).catch(() => {});
        }
      } else if (!isHardTerminal && ['draft', 'queued', 'paused', 'needs_review'].includes(currentTask?.state) && !currentTask?.write_started_at) {
        await controller.cancel(taskId, { reason: `Matrix daemon abort before write: ${summarizePublishError(errMsg, 180)}` }).catch(() => {});
      }

      if (!execOutcome?.ok || execOutcome.state !== 'verified') {
        const execErr = new Error(errMsg);
        const finalCode = errCode || currentTask?.last_error_code || currentTask?.phase || '';
        if (finalCode) execErr.code = finalCode;
        throw execErr;
      }
    }

    const verifiedTask = controller.show(taskId).task;
    const finalNoteId = String(
      execOutcome.platformNoteId
      || verifiedTask?.platform_note_id
      || (isEditAction ? sourceNoteId : ''),
    ).trim().toLowerCase();
    if (!/^[a-f0-9]{24}$/.test(finalNoteId)) {
      throw new Error(`Missing verified 24-hex platform noteId after ${actionKind} on ${episodeKey}`);
    }

    // Verify remote cover pixel SSIM >= 0.92 (skipped for copy-only in-place edits)
    const readbackRow = execOutcome.readback || verifiedTask?.readback || {};
    const localCoverPath = staged.coverFileName ? path.join(staged.stageDir, staged.coverFileName) : null;
    let coverSsim = execOutcome?.verification?.remoteCoverComparison?.score
      ?? verifiedTask?.verification?.remoteCoverComparison?.score
      ?? null;

    if (!isCarouselSwap && !isCopyOnly && localCoverPath && coverSsim == null && readbackRow?.cover?.url) {
      const verifier = verifyCoverSsimFn || ((locPath, remUrl) =>
        verifyRemoteCoverMatchesLocal(locPath, remUrl, {
          fetchBytes: (u) => fetchXhsCdnCoverBytesWithSafeRedirects(u),
        }));
      let cmp = await verifier(localCoverPath, readbackRow.cover.url);
      if (!cmp || typeof cmp.score !== 'number') {
        await new Promise((r) => setTimeout(r, 600));
        cmp = await verifier(localCoverPath, readbackRow.cover.url);
      }
      if (cmp && typeof cmp.score === 'number') {
        coverSsim = Number(cmp.score.toFixed(4));
      }
    }
    if (coverSsim != null && coverSsim < COVER_SSIM_MIN_THRESHOLD) {
      const ssimErr = new Error(`Live cover SSIM ${coverSsim} below required threshold ${COVER_SSIM_MIN_THRESHOLD} on note ${finalNoteId}`);
      ssimErr.code = 'cover_ssim_below_threshold';
      throw ssimErr;
    }

    const liveVideoSha256 = (isCoverOnly || isCopyOnly)
      ? String(liveBinding.live_video_sha256 || staged.videoSha256 || '')
      : String(staged.videoSha256 || '');
    const liveCoverSha256 = isCopyOnly
      ? String(liveBinding.live_cover_sha256 || staged.coverSha256 || '')
      : String(staged.coverSha256 || '');
    const liveCopySha256 = String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || '');
    const publishedAt = utcNowIso();

    guardMachine.recordOutcome({
      accountId,
      episodeKey,
      inputDigest,
      actionName: actionKind,
      allowRepublishPromotion: actionKind === 'republish_deleted',
      boundNoteId: finalNoteId,
      error: null,
    });

    if (isEditAction) {
      sessionState.liveEditsVerified[accountId] = (sessionState.liveEditsVerified[accountId] || 0) + 1;
      sessionState.lastEditAtMs = sessionState.lastEditAtMs || {};
      sessionState.lastEditAtMs[accountId] = Date.now();
    } else {
      sessionState.publishesVerified[accountId] = (sessionState.publishesVerified[accountId] || 0) + 1;
    }
    sessionState.lastWriteAtMs[accountId] = Date.now();

    await updateRuntimeLedgerMirror({
      stateDir,
      lockDir,
      accountId,
      accountMeta,
      lease,
      actionKind,
      noteId: finalNoteId,
      taskId,
      title: copy.title,
      topics: copy.topics,
      durationSec: durSec,
      videoSha256: liveVideoSha256,
      coverSha256: liveCoverSha256,
      copySha256: liveCopySha256,
      replacesNoteId,
      liveState: 'published',
    });

    if (!isEditAction && replacesNoteId) {
      try {
        controller.catalogConsolidate(alias, finalNoteId, {
          supersededNoteId: replacesNoteId,
          seriesId: sanitizeAsciiSeriesId(payload.series_id),
          episode: String(epNum).padStart(2, '0'),
          contentType: 'video',
          reason: `Compliant republish superseding deleted platform note ${replacesNoteId}`,
        });
      } catch {}
    }

    const stagePol = resolveWarmupStagePolicy(accountMeta);
    if (!isEditAction && enablePostPublishHooks && stagePol.mountCollections) {
      await runBoardSyncForAccount(controller, alias, {
        assignNote: finalNoteId,
        seriesId: String(payload.series_id || ''),
        noteTitle: copy.title,
        window: 'background',
      }).catch(() => {});
      await runCollectionSyncForAccount(controller, alias, {
        assignNote: finalNoteId,
        seriesId: String(payload.series_id || ''),
        noteTitle: copy.title,
        window: 'background',
      }).catch(() => {});
    }

    const outboxAck = await matrixProvider.acknowledgeTask(
      {
        leaseId,
        claimToken,
        episodeKey,
        accountId,
        actionKind,
      },
      {
        liveState: 'published',
        noteId: finalNoteId,
        liveVideoSha256,
        liveCoverSha256,
        liveCopySha256,
        liveCoverSsim: coverSsim,
        replacesNoteId,
        publishedAt,
      },
    );

    return {
      ok: true,
      leaseId,
      episodeKey,
      accountId,
      alias,
      actionKind,
      taskId,
      noteId: finalNoteId,
      liveVideoSha256,
      liveCoverSha256,
      liveCopySha256,
      liveCoverSsim: coverSsim,
      artifactPull: {
        gatewayUrl: staged.gatewayUrl,
        bearerAuthenticated: staged.bearerAuthenticated,
        prefetchHit: staged.prefetchHit,
        bundleRelDir: staged.bundleRelDir,
        filesDownloaded: staged.filesDownloaded,
        bytesDownloaded: staged.bytesDownloaded,
        elapsedMs: staged.elapsedMs,
      },
      outboxAck,
    };
  } catch (err) {
    if (ingestedTaskId) {
      try {
        const orphan = controller.show(ingestedTaskId)?.task;
        if (['draft', 'queued'].includes(orphan?.state) && !orphan?.write_started_at) {
          controller.cancel(ingestedTaskId, {
            reason: `Cancelled unstarted staged task on dispatch error: ${summarizePublishError(err, 140)}`,
          });
        }
      } catch {}
    }
    const outcome = guardMachine.recordOutcome({
      accountId,
      episodeKey,
      inputDigest,
      quarantineDigest,
      actionName: actionKind,
      boundNoteId: sourceNoteId || null,
      error: err,
    });
    if (outcome.triggerOpencliHeal) {
      await ensureOpencliBridgeHealthy().catch(() => {});
    }
    if (outcome.triggerBlockerHeal) {
      await healAccountQueueBeforeDispatch(controller, alias, { stageRoot: resolvedStageRoot }).catch(() => {});
    }
    if (outcome?.classification?.category === 'security_rate_limit_300013' && outcome?.cooldownUntil) {
      const sbFlag = path.join(os.tmpdir(), `opl-publisher-softblock-${String(accountId || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_')}.active`);
      await atomicWriteJsonFile(sbFlag, {
        account_id: accountId,
        reason: 'security_rate_limit_300013',
        resume_at: outcome.cooldownUntil,
        resume_epoch: Math.floor(Date.parse(outcome.cooldownUntil) / 1000),
      }).catch(() => {});
    }
    // Zero dangling lease invariant (WP-V3.2-5 5C): EVERY non-ok exit explicitly settles the :18950 lease
    // via bounded heartbeatLease, reportPublishFailure, or immediate releaseLease (0 lease_ttl_expired).
    if (leaseId && claimToken) {
      if (outcome?.classification?.category === 'note_edit_cap_100024') {
        await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
      } else if (outcome?.classification?.category === 'note_delete_pending_review') {
        const remSec = outcome?.cooldownUntil
          ? Math.ceil((Date.parse(outcome.cooldownUntil) - Date.now()) / 1000) + 15
          : 315;
        const parkSec = Math.max(60, Math.min(3600, Number.isFinite(remSec) ? remSec : 315));
        await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: parkSec }).catch(() => {});
      } else if (outcome?.classification?.kind === 'content_defect' && (outcome?.episodeState === 'quarantined' || outcome?.episodeQuarantined)) {
        const rep = typeof matrixProvider.reportPublishFailure === 'function'
          ? await matrixProvider.reportPublishFailure(leaseId, claimToken, {
              episodeKey,
              actionKind,
              errorCode: classifyPublishDefectCode(err),
              errorDetail: summarizePublishError(err, 600),
              quarantine: true,
            }).catch(() => ({ ok: false }))
          : { ok: false };
        if (
          rep?.ok
          && (
            rep?.body?.state === 'quarantined'
            || rep?.body?.quarantined === true
            || rep?.body?.transient_deferred === true
          )
          && typeof guardMachine.resetEpisodeToEligible === 'function'
        ) {
          // Hub accepted quarantine/deferral -> drop local shadow quarantine immediately so `:18950` stays single source of truth.
          guardMachine.resetEpisodeToEligible(episodeKey, accountId, {
            boundNoteId: sourceNoteId || null,
            reason: 'delegated_quarantine_to_state_hub',
          });
        }
        if (!rep?.ok) {
          if (typeof matrixProvider.releaseLease === 'function') {
            await matrixProvider.releaseLease(leaseId, claimToken, {
              reason: `${err?.code || 'content_defect_quarantined'}:${summarizePublishError(err, 180)}`,
            }).catch(async () => {
              await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
            });
          } else {
            await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
          }
        }
      } else {
        await matrixProvider.releaseLease(leaseId, claimToken, {
          reason: `${err?.code || outcome?.classification?.category || 'execution_failed'}:${summarizePublishError(err, 180)}`,
        }).catch(() => {});
      }
    }
    return {
      ok: false,
      leaseId,
      episodeKey,
      accountId,
      alias,
      actionKind,
      error: err?.message ?? String(err),
      ...outcome,
    };
  } finally {
    if (hbTimer) clearInterval(hbTimer);
    if (staged?.stageDir) {
      await matrixProvider.artifacts.cleanupStageDir(staged.stageDir).catch(() => {});
    }
    await fsp.rm(urgentFlag, { force: true }).catch(() => {});
  }
}


