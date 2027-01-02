import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runBoardSyncForAccount } from '../board_sync.mjs';
import { runCollectionSyncForAccount } from '../collection_sync.mjs';
import { assertPackageCompliance } from '../compliance.mjs';
import { verifyRemoteCoverMatchesLocal } from '../cover-evidence.mjs';
import { resolveWarmupStagePolicy } from '../governance.mjs';
import { runOpencli } from '../opencli.mjs';
import { pub03UrgentVideoFlagPath } from '../original_backfill.mjs';
import { atomicWriteJsonFile, utcNowIso } from '../outbox.mjs';
import { buildQuarantineGuardDigest, summarizePublishError } from '../soft-block-cooldown.mjs';
import { ensureOpencliBridgeHealthy } from './accounts.mjs';
import { COVER_SSIM_MIN_THRESHOLD, DELETED_NOTE_SIGNAL_RE, HARD_TERMINAL_PLATFORM_CODES, MEDIA_KIND_MISMATCH_RE, NOTE_EDIT_CAP_100024_RE } from './constants.mjs';
import { extractAndSanitizeStagedCopy, fetchXhsCdnCoverBytesWithSafeRedirects, parseEpisodeNumber, sanitizeAsciiSeriesId } from './copy_sanitizer.mjs';
import { archiveNoteCommentsBeforeEditCapDelete, classifyPublishDefectCode, evaluateEditCap100024Strategy, isEditCapLockAckAccepted, resolveMetricsForEditCap } from './edit_cap_100024.mjs';
import { updateRuntimeLedgerMirror } from './ledger_mirror.mjs';
import { healAccountQueueBeforeDispatch } from './local_cycle.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

const isHex24 = (s) => /^[a-f0-9]{24}$/.test(s);
const clipQuery = (s) => String(s || '').replace(/\s+/g, ' ').trim().replace(/[？?！!。，,、：:；;]+$/g, '').trim().slice(0, 12);

export async function executeClaimedMatrixLease({
  lease, accountMeta, matrixProvider, guardMachine, controller, stateDir, lockDir, sessionState,
  windowMode = 'foreground', dryRun = false, verifyCoverSsimFn = null, enablePostPublishHooks = true, runOpencliFn = runOpencli,
}) {
  const leaseId = String(lease.lease_id || ''), claimToken = String(lease.claim_token || ''), episodeKey = String(lease.episode_key || '');
  const actionKind = String(lease.action_kind || 'publish_new'), accountId = accountMeta.account_id, alias = accountMeta.alias;
  const payload = lease.input_payload || {}, lb = payload.live_binding || {};
  const sourceNoteId = String(lb.note_id || '').trim().toLowerCase();
  const mediaKind = String(payload.media_kind || 'video').trim().toLowerCase();
  const isCarousel = actionKind === 'swap_carousel' || mediaKind === 'image_carousel', isCopyOnly = actionKind === 'swap_copy', isCoverOnly = actionKind === 'swap_cover';
  const isEdit = isCoverOnly || isCopyOnly || actionKind === 'swap_video' || actionKind === 'swap_carousel';
  const complianceOk = payload.compliance_ok == null ? 1 : Number(payload.compliance_ok);
  const forceRepublish = Boolean(payload.force_republish_on_edit_cap) || complianceOk === 0;
  const inputDigest = String((isCopyOnly ? (payload?.desired_copy_sha256 || payload?.bundle_manifest_sha256 || payload?.stages?.cover?.artifact_sha256)
    : (isCoverOnly ? (payload?.stages?.cover?.artifact_sha256 || payload?.stages?.video?.artifact_sha256) : (payload?.stages?.video?.artifact_sha256 || payload?.stages?.cover?.artifact_sha256))) || lease.artifact_uri || 'matrix-v3-digest');
  const quarantineDigest = buildQuarantineGuardDigest(lease, inputDigest);
  const guardOpts = { inputDigest, quarantineDigest, actionKind, boundNoteId: sourceNoteId || null, liveBindingState: String(lb.live_state || ''), forceRepublishOnEditCap: lb.edit_cap_review_required ? false : forceRepublish };
  let epGuard = guardMachine.getEpisodeState(episodeKey, accountId, guardOpts);
  const epoch = Number(lease?.manifest_epoch ?? payload?.manifest_epoch ?? 0) || 0;
  if (!epGuard.eligible && epGuard.state === 'quarantined' && leaseId && claimToken && epoch > 0 && !NOTE_EDIT_CAP_100024_RE.test(String(epGuard.lastError || '')) && typeof guardMachine.resetEpisodeToEligible === 'function') {
    guardMachine.resetEpisodeToEligible(episodeKey, accountId, { boundNoteId: sourceNoteId || null, reason: `delegated_to_state_hub_epoch_${epoch}` });
    epGuard = guardMachine.getEpisodeState(episodeKey, accountId, guardOpts);
  }
  if (!epGuard.eligible) {
    const errStr = String(epGuard.lastError || ''), isCap = NOTE_EDIT_CAP_100024_RE.test(errStr);
    if (epGuard.state === 'quarantined' && isCap && !forceRepublish && isHex24(sourceNoteId) && leaseId && claimToken && typeof matrixProvider.acknowledgeTask === 'function') {
      const lockAck = await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind }, { idempotencyKey: `editcap100024:${accountId}:${episodeKey}:${sourceNoteId}:${inputDigest.slice(0, 16)}`, liveState: 'published', noteId: sourceNoteId, editCapLocked: true, editCapWaivedSha256: inputDigest }).catch(() => ({ ok: false, acked: false }));
      if (isEditCapLockAckAccepted(lockAck)) {
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', { verifiedDigest: inputDigest, boundNoteId: sourceNoteId });
        return { ok: true, skipped: true, preservedEditCap100024: true, editCapLockedAcked: true, editCapWaivedSha256: inputDigest, leaseId, episodeKey, accountId, actionKind, noteId: sourceNoteId, outboxAck: lockAck, reason: 'note_edit_cap_100024_locked_aligned' };
      }
    }
    if (epGuard.state === 'quarantined' && !isCap && leaseId && claimToken && typeof matrixProvider.reportPublishFailure === 'function') {
      const rep = await matrixProvider.reportPublishFailure(leaseId, claimToken, { episodeKey, actionKind, errorCode: errStr ? classifyPublishDefectCode(errStr) : 'publish_quarantined_locally', errorDetail: errStr || 'episode_quarantined_locally', quarantine: true }).catch(() => ({ ok: false }));
      if (rep?.ok && rep?.body?.transient_deferred === true && rep?.body?.quarantined === false) {
        guardMachine.resetEpisodeToEligible?.(episodeKey, accountId, { boundNoteId: sourceNoteId || null, reason: `hub_transient_deferred:${errStr || 'cleared'}` });
        return { ok: false, skipped: true, reportedToHub: true, clearedLocalQuarantine: true, leaseId, episodeKey, accountId, actionKind, reason: 'episode_quarantine_cleared_transient_deferred' };
      }
      if (rep?.ok) return { ok: false, skipped: true, reportedToHub: true, leaseId, episodeKey, accountId, actionKind, reason: 'episode_quarantined_reported_to_hub' };
    }
    const remSec = epGuard.cooldownUntil ? Math.ceil((Date.parse(epGuard.cooldownUntil) - Date.now()) / 1000) + 15 : 3600;
    await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: Math.max(60, Math.min(3600, Number.isFinite(remSec) ? remSec : 3600)) }).catch(() => {});
    return { ok: false, skipped: true, leaseId, episodeKey, accountId, actionKind, reason: epGuard.state === 'quarantined' ? 'episode_quarantined_locally' : `episode_${epGuard.state}_locally` };
  }

  const urgentFlag = pub03UrgentVideoFlagPath(accountId);
  await fsp.writeFile(urgentFlag, `rednote_steward:${accountId}:${episodeKey}:${utcNowIso()}\n`, 'utf8').catch(() => {});
  const hbTimer = (!dryRun && leaseId && claimToken) ? setInterval(() => { matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 300 }).catch(() => {}); }, 90_000) : null;
  hbTimer?.unref?.();
  const stageRoot = matrixProvider?.artifacts?.stageRoot || '/tmp/opl-publish-stage';
  let staged = null, ingestedTaskId = null;

  try {
    staged = await matrixProvider.artifacts.stageLeaseBundle(lease, { includeVideo: !isCoverOnly && !isCopyOnly && !isCarousel, isCarousel });
    if (isEdit && !isHex24(sourceNoteId)) throw new Error(`Invalid or missing 24-hex live_binding.note_id for ${actionKind} on ${episodeKey}`);
    const fallbackNote = (isEdit && !staged.copyFileName && !staged.stagedPostFileName && !dryRun) ? (await controller.note(alias, sourceNoteId, isCarousel ? 'image' : 'video', { window: 'background' }).catch(() => null))?.note || null : null;
    const copy = await extractAndSanitizeStagedCopy({ stageDir: staged.stageDir, staged, lease, accountMeta, fallbackNote });
    const durSec = Number(staged.bundleDoc?.duration_seconds || 90), acctGuard = guardMachine.getAccountState(accountId);
    const declarations = { ...(!isCarousel && accountMeta.defaultDeclarations?.original === true && !acctGuard.originalDowngradedToday && !(durSec > 0 && durSec < 10) ? { original: true } : {}), ...(accountMeta.defaultDeclarations?.aiGenerated === true ? { aiGenerated: true } : {}) };
    const epNum = parseEpisodeNumber(payload.item_id, copy.title), replacesNoteId = actionKind === 'republish_deleted' && isHex24(sourceNoteId) ? sourceNoteId : null;
    const coverUnchanged = Boolean(actionKind === 'swap_video' && lb.live_cover_sha256 && staged.coverSha256 && String(lb.live_cover_sha256) === String(staged.coverSha256));

    if (actionKind === 'republish_deleted') {
      const origin = String(lb.takedown_origin || ''), reviewReq = Boolean(lb.takedown_review_required);
      const curCopy = String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || '').trim();
      const vidSame = Boolean(lb.takedown_deleted_video_sha256 && staged.videoSha256 && String(lb.takedown_deleted_video_sha256).trim() === String(staged.videoSha256));
      const ccSame = Boolean(lb.takedown_deleted_cover_sha256 && lb.takedown_deleted_copy_sha256 && staged.coverSha256 && curCopy && String(lb.takedown_deleted_cover_sha256).trim() === String(staged.coverSha256) && String(lb.takedown_deleted_copy_sha256).trim() === curCopy);
      if (reviewReq || (origin !== 'self_edit_cap' && (vidSame || ccSame))) throw Object.assign(new Error(`takedown_republish_guard_blocked: Refusing mechanical republish for ${episodeKey} (review_required=${reviewReq}, origin=${origin || 'unknown'}, video_unchanged=${vidSame}, cover_and_copy_unchanged=${ccSame})`), { code: 'takedown_republish_guard_blocked' });
    }

    const basePost = { schemaVersion: 1, account: alias, title: copy.title, body: copy.body, topics: copy.topics, ...(Object.keys(declarations).length ? { declarations } : {}), seriesId: sanitizeAsciiSeriesId(payload.series_id), episode: String(epNum).padStart(2, '0') };
    const postDoc = isCarousel
      ? (isEdit
        ? { ...basePost, kind: 'edit', sourceNoteId, requiredTopics: [], optionalTopics: copy.topics, images: staged.slideFileNames || [], contentType: 'carousel' }
        : { ...basePost, kind: 'publish', requiredTopics: copy.requiredTopics, ...(copy.optionalTopics.length ? { optionalTopics: copy.optionalTopics } : {}), images: staged.slideFileNames || [], contentType: 'carousel' })
      : (isEdit
        ? { ...basePost, kind: 'edit', sourceNoteId, requiredTopics: [], optionalTopics: copy.topics, images: [], ...(isCopyOnly ? {} : { cover: staged.coverFileName }), ...((isCoverOnly || isCopyOnly) ? {} : { video: staged.videoFileName }), ...(!(isCoverOnly || isCopyOnly) && staged.subtitleFileName ? { subtitle: staged.subtitleFileName } : {}), contentType: 'video' }
        : { ...basePost, kind: 'publish', requiredTopics: copy.requiredTopics, ...(copy.optionalTopics.length ? { optionalTopics: copy.optionalTopics } : {}), images: [], video: staged.videoFileName, cover: staged.coverFileName, ...(staged.subtitleFileName ? { subtitle: staged.subtitleFileName } : {}), ...(replacesNoteId ? { replacesNoteId } : {}), contentType: 'video' });
    const postJsonPath = path.join(staged.stageDir, 'post.json');
    await atomicWriteJsonFile(postJsonPath, postDoc);
    if (isCarousel && accountMeta.complianceProfile && accountMeta.complianceProfile !== 'off') await assertPackageCompliance(postJsonPath, { profile: accountMeta.complianceProfile });

    if (dryRun) {
      const preview = await controller.ingest(postJsonPath, { dryRun: true, allowCoverRetry: isCoverOnly, compliance: accountMeta.complianceProfile });
      await matrixProvider.releaseLease(leaseId, claimToken, { reason: 'dry_run_preview_complete' });
      return { ok: true, dryRun: true, leaseId, episodeKey, accountId, alias, actionKind, artifactPull: { gatewayUrl: staged.gatewayUrl, bearerAuthenticated: staged.bearerAuthenticated, bundleRelDir: staged.bundleRelDir, filesCount: staged.filesDownloaded.length, bytesDownloaded: staged.bytesDownloaded, coverSha256: staged.coverSha256, videoSha256: staged.videoSha256 }, packageFingerprint: preview?.package?.fingerprint || null };
    }

    const waiverSha = isCopyOnly ? String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || inputDigest) : (isCoverOnly ? String(staged.coverSha256 || payload?.stages?.cover?.artifact_sha256 || inputDigest) : String(staged.videoSha256 || payload?.stages?.video?.artifact_sha256 || staged.coverSha256 || inputDigest));
    const coverVerifier = verifyCoverSsimFn || ((loc, rem) => verifyRemoteCoverMatchesLocal(loc, rem, { fetchBytes: (u) => fetchXhsCdnCoverBytesWithSafeRedirects(u) }));
    const mirror = (extra) => updateRuntimeLedgerMirror({ stateDir, lockDir, accountId, accountMeta, lease, title: copy.title, topics: copy.topics, durationSec: durSec, ...extra });

    const resolveEditCap = async ({ failedTask = null, taskIdForLedger = null, preLockedFastPath = false } = {}) => {
      const boundProfile = accountMeta?.profile || accountMeta?.bound?.profile || null;
      let baselineTitle = '';
      if (failedTask?.baseline_note_json) try { baselineTitle = String((typeof failedTask.baseline_note_json === 'string' ? JSON.parse(failedTask.baseline_note_json) : failedTask.baseline_note_json)?.title || '').trim(); } catch {}
      const { metrics, source: metricsSource } = await resolveMetricsForEditCap({ stateDir, accountId, noteId: sourceNoteId, queryTitle: baselineTitle || copy.title || String(payload.title || ''), boundProfile, windowMode: 'background', runOpencliFn });
      const strategy = evaluateEditCap100024Strategy({ complianceOk, forceRepublishOnEditCap: forceRepublish, metrics });
      const canDel = Boolean(boundProfile && isHex24(sourceNoteId) && ['auto_delete_republish', 'archive_comments_and_republish'].includes(strategy.action));
      if (!canDel) {
        const eff = ['auto_delete_republish', 'archive_comments_and_republish'].includes(strategy.action)
          ? (strategy.mandatoryComplianceUpgrade ? { ...strategy, tier: 4, action: 'hold_viral_review', reason: 'compliance_upgrade_missing_profile_fail_closed_review' } : { ...strategy, tier: 2, action: 'waive_preserve_aligned', reason: 'routine_upgrade_missing_profile_fail_closed_waiver' })
          : strategy;
        const hold = eff.action === 'hold_viral_review';
        const lockAck = (isHex24(sourceNoteId) && leaseId && claimToken && typeof matrixProvider.acknowledgeTask === 'function')
          ? await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind }, { idempotencyKey: hold ? `editcap100024:review:${accountId}:${episodeKey}:${sourceNoteId}:${leaseId}` : `editcap100024:waive:${accountId}:${episodeKey}:${sourceNoteId}:${waiverSha.slice(0, 16)}`, liveState: 'published', noteId: sourceNoteId, editCapLocked: true, editCapWaivedSha256: hold ? null : waiverSha, editCapReviewRequired: hold }).catch(() => ({ ok: false, acked: false }))
          : null;
        const cls = { kind: 'soft_block', category: 'note_edit_cap_100024', quarantineEpisode: false, pauseAccountOnly: false };
        if (isEditCapLockAckAccepted(lockAck)) {
          guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', { verifiedDigest: waiverSha, boundNoteId: sourceNoteId });
          return { ok: true, skipped: true, preLockedFastPath, preservedEditCap100024: true, editCapLockedAcked: true, editCapTier: eff.tier, editCapStrategy: eff.action, editCapWaivedSha256: hold ? null : waiverSha, editCapReviewRequired: hold, metrics, metricsSource, classification: cls, reason: eff.reason, leaseId, episodeKey, accountId, alias, actionKind, noteId: sourceNoteId, outboxAck: lockAck };
        }
        guardMachine.quarantineEpisode(episodeKey, accountId, { inputDigest, reason: `note_edit_cap_100024_${eff.reason}`, boundNoteId: sourceNoteId || null });
        if (leaseId && claimToken) await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
        return { ok: false, skipped: true, preLockedFastPath, preservedEditCap100024: true, editCapTier: eff.tier, editCapStrategy: eff.action, metrics, metricsSource, classification: cls, reason: eff.reason, leaseId, episodeKey, accountId, alias, actionKind, noteId: sourceNoteId };
      }
      const commentArchiveReceipt = strategy.action === 'archive_comments_and_republish' ? await archiveNoteCommentsBeforeEditCapDelete({ stateDir, lockDir, accountId, boundProfile, noteId: sourceNoteId, episodeKey, title: baselineTitle || copy.title, metrics, windowMode: 'background', runOpencliFn }) : null;
      const queries = [...new Set([baselineTitle, copy.title].map(clipQuery).filter(Boolean))];
      if (!queries.length) queries.push('');
      let delRes = null, delRow = null, deleted = false;
      for (const q of queries) {
        delRes = await runOpencliFn(['xiaohongshu', 'delete-note', sourceNoteId, ...(q ? ['--query', q] : []), '--execute', '--max-scrolls', '60', '--window', windowMode, '-f', 'json'], { timeoutMs: 120_000, profile: boundProfile });
        delRow = Array.isArray(delRes?.json) ? delRes.json[0] : delRes?.json;
        deleted = delRes?.exitCode === 0 && String(delRow?.status || '').toLowerCase() === 'deleted';
        if (deleted || /note_in_review_retry_later/i.test(`${delRes?.stderr || ''}\n${delRes?.stdout || ''}`) || delRes?.exitCode !== 66) break;
      }
      if (!deleted) {
        const diag = `${delRes?.stderr || ''}\n${delRes?.stdout || ''}`;
        const code = (delRes?.exitCode === 66 || /note_in_review_retry_later|审核中|not found in 已发布|not visible in the 已发布/i.test(diag)) ? 'note_delete_pending_review' : 'note_edit_cap_100024';
        throw Object.assign(new Error(`${code} auto-delete unconfirmed for ${sourceNoteId}: exit=${delRes?.exitCode} status=${delRow?.status || 'unknown'}`), { code });
      }
      guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', { boundNoteId: sourceNoteId || null, allowForceEditCapDelete: true });
      await mirror({ actionKind: 'republish_deleted', noteId: sourceNoteId, taskId: taskIdForLedger, videoSha256: staged.videoSha256, coverSha256: staged.coverSha256, liveState: 'deleted_on_platform' });
      const outboxAck = await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind: 'republish_deleted' }, { liveState: 'deleted_on_platform', noteId: sourceNoteId, deleteOrigin: 'self_edit_cap', takedownReason: 'edit_cap_100024_self_delete', publishedAt: utcNowIso() });
      return { ok: true, preLockedFastPath, autoDeletedEditCap100024: true, editCapTier: strategy.tier, editCapStrategy: strategy.action, commentArchiveReceipt, metrics, metricsSource, leaseId, episodeKey, accountId, alias, actionKind, noteId: sourceNoteId, outboxAck };
    };

    await healAccountQueueBeforeDispatch(controller, alias, { stageRoot });
    if (isEdit && lb.edit_cap_locked) return await resolveEditCap({ preLockedFastPath: true });
    const ing = await controller.ingest(postJsonPath, { dryRun: false, batchId: `mwp4_${actionKind}_${accountId.replace(/[^A-Za-z0-9_]/g, '_')}`, allowCoverRetry: isCoverOnly, compliance: accountMeta.complianceProfile });
    const taskId = String(ing.taskId || ing.task?.id || '');
    if (!taskId) throw new Error('Controller ingest did not return a taskId');
    ingestedTaskId = taskId;
    let execOutcome;
    if (ing.state === 'verified') {
      const t = controller.show(taskId).task;
      execOutcome = { ok: true, taskId, state: 'verified', platformNoteId: t.platform_note_id || sourceNoteId, verification: t.verification, readback: t.readback };
    } else {
      controller.approve(taskId, { at: new Date().toISOString(), authorization: `matrix-http:${leaseId}`, force: true });
      execOutcome = await controller.execute(taskId, { dryRun: false, window: windowMode, coverTimeout: 180, pauseOnBreakpoint: false, autoRepairCover: true, coverUnchanged, verifyCoverSsimFn: coverVerifier });
    }
    if (!execOutcome?.ok || execOutcome.state !== 'verified') {
      const errMsg = String(execOutcome?.error || `Task ${taskId} ended in state ${execOutcome?.state || 'unknown'}`);
      const errCode = String(execOutcome?.errorCode || execOutcome?.breakpoint?.kind || '');
      if (isEdit && (errCode === 'deleted_manuscript_requires_republish' || DELETED_NOTE_SIGNAL_RE.test(errMsg))) {
        const ackAct = (isCarousel && isEdit) ? 'swap_carousel' : 'republish_deleted';
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', { boundNoteId: sourceNoteId || null, allowForceEditCapDelete: true });
        await mirror({ actionKind: ackAct, noteId: sourceNoteId, taskId, videoSha256: staged.videoSha256, coverSha256: staged.coverSha256, liveState: 'deleted_on_platform' });
        const outboxAck = await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind: ackAct }, { liveState: 'deleted_on_platform', noteId: sourceNoteId, deleteOrigin: 'platform_takedown', takedownReason: summarizePublishError(errMsg, 240), liveVideoSha256: lb.live_video_sha256 || null, liveCoverSha256: lb.live_cover_sha256 || null, liveCopySha256: lb.live_copy_sha256 || null, publishedAt: utcNowIso() });
        return { ok: true, fastFailedDeletedNote: true, leaseId, episodeKey, accountId, alias, actionKind, noteId: sourceNoteId, outboxAck };
      }
      const curTask = controller.show(taskId)?.task;
      if (isCarousel && isEdit && (errCode === 'media_kind_mismatch' || MEDIA_KIND_MISMATCH_RE.test(errMsg))) {
        if (['draft', 'queued', 'paused', 'needs_review'].includes(curTask?.state) && !curTask?.write_started_at) await controller.cancel(taskId, { reason: 'Retiring probed carousel candidate confirmed as video note on platform' }).catch(() => {});
        guardMachine.sealEpisodeTerminal(episodeKey, accountId, 'deleted_on_platform', { boundNoteId: sourceNoteId || null });
        await mirror({ actionKind: 'swap_carousel', noteId: sourceNoteId, taskId, videoSha256: staged.videoSha256, coverSha256: staged.coverSha256, liveState: 'superseded' });
        const outboxAck = await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind: 'swap_carousel' }, { liveState: 'superseded', noteId: sourceNoteId, publishedAt: utcNowIso() });
        return { ok: true, retiredMediaKindMismatch: true, leaseId, episodeKey, accountId, alias, actionKind, noteId: sourceNoteId, outboxAck };
      }
      if (isEdit && (errCode === 'note_edit_cap_100024' || NOTE_EDIT_CAP_100024_RE.test(errMsg))) {
        if (['draft', 'queued', 'paused', 'needs_review'].includes(curTask?.state) && !curTask?.write_started_at) await controller.cancel(taskId, { reason: 'Aborting edit task on code=100024 edit cap' }).catch(() => {});
        return await resolveEditCap({ failedTask: curTask, taskIdForLedger: taskId });
      }
      const hard = HARD_TERMINAL_PLATFORM_CODES.has(errCode) || HARD_TERMINAL_PLATFORM_CODES.has(String(curTask?.last_error_code || '')) || HARD_TERMINAL_PLATFORM_CODES.has(String(curTask?.phase || ''));
      if (!hard && ['needs_review', 'submitted'].includes(curTask?.state) && curTask?.write_started_at) {
        const rec = await controller.reconcile(taskId, { window: 'background' }).catch(() => null);
        if (rec?.ok && rec.state === 'verified') execOutcome = rec;
        else await controller.reconcile(taskId, { absent: true, reason: `Matrix daemon post-failure absence check: ${summarizePublishError(errMsg, 180)}`, window: 'background' }).catch(() => {});
      } else if (!hard && ['draft', 'queued', 'paused', 'needs_review'].includes(curTask?.state) && !curTask?.write_started_at) {
        await controller.cancel(taskId, { reason: `Matrix daemon abort before write: ${summarizePublishError(errMsg, 180)}` }).catch(() => {});
      }
      if (!execOutcome?.ok || execOutcome.state !== 'verified') {
        const code = errCode || curTask?.last_error_code || curTask?.phase || '';
        throw Object.assign(new Error(errMsg), code ? { code } : {});
      }
    }

    const vt = controller.show(taskId).task;
    const finalNoteId = String(execOutcome.platformNoteId || vt?.platform_note_id || (isEdit ? sourceNoteId : '')).trim().toLowerCase();
    if (!isHex24(finalNoteId)) throw new Error(`Missing verified 24-hex platform noteId after ${actionKind} on ${episodeKey}`);
    const localCover = staged.coverFileName ? path.join(staged.stageDir, staged.coverFileName) : null;
    let coverSsim = execOutcome?.verification?.remoteCoverComparison?.score ?? vt?.verification?.remoteCoverComparison?.score ?? null;
    const remCoverUrl = (execOutcome.readback || vt?.readback)?.cover?.url;
    if (!isCarousel && !isCopyOnly && localCover && coverSsim == null && remCoverUrl) {
      let cmp = await coverVerifier(localCover, remCoverUrl);
      if (!cmp || typeof cmp.score !== 'number') { await new Promise((r) => setTimeout(r, 600)); cmp = await coverVerifier(localCover, remCoverUrl); }
      if (cmp && typeof cmp.score === 'number') coverSsim = Number(cmp.score.toFixed(4));
    }
    if (coverSsim != null && coverSsim < COVER_SSIM_MIN_THRESHOLD) throw Object.assign(new Error(`Live cover SSIM ${coverSsim} below required threshold ${COVER_SSIM_MIN_THRESHOLD} on note ${finalNoteId}`), { code: 'cover_ssim_below_threshold' });

    const liveVideoSha256 = (isCoverOnly || isCopyOnly) ? String(lb.live_video_sha256 || staged.videoSha256 || '') : String(staged.videoSha256 || '');
    const liveCoverSha256 = isCopyOnly ? String(lb.live_cover_sha256 || staged.coverSha256 || '') : String(staged.coverSha256 || '');
    const liveCopySha256 = String(staged.copyFileSha256 || payload?.desired_copy_sha256 || copy.copySha256 || '');
    guardMachine.recordOutcome({ accountId, episodeKey, inputDigest, actionName: actionKind, allowRepublishPromotion: actionKind === 'republish_deleted', boundNoteId: finalNoteId, error: null });
    if (isEdit) { sessionState.liveEditsVerified[accountId] = (sessionState.liveEditsVerified[accountId] || 0) + 1; (sessionState.lastEditAtMs ||= {})[accountId] = Date.now(); }
    else sessionState.publishesVerified[accountId] = (sessionState.publishesVerified[accountId] || 0) + 1;
    sessionState.lastWriteAtMs[accountId] = Date.now();
    await mirror({ actionKind, noteId: finalNoteId, taskId, videoSha256: liveVideoSha256, coverSha256: liveCoverSha256, copySha256: liveCopySha256, replacesNoteId, liveState: 'published' });
    if (!isEdit && replacesNoteId) try { controller.catalogConsolidate(alias, finalNoteId, { supersededNoteId: replacesNoteId, seriesId: sanitizeAsciiSeriesId(payload.series_id), episode: String(epNum).padStart(2, '0'), contentType: 'video', reason: `Compliant republish superseding deleted platform note ${replacesNoteId}` }); } catch {}
    if (!isEdit && enablePostPublishHooks && resolveWarmupStagePolicy(accountMeta).mountCollections) {
      await runBoardSyncForAccount(controller, alias, { assignNote: finalNoteId, seriesId: String(payload.series_id || ''), noteTitle: copy.title, window: 'background' }).catch(() => {});
      await runCollectionSyncForAccount(controller, alias, { assignNote: finalNoteId, seriesId: String(payload.series_id || ''), noteTitle: copy.title, window: 'background' }).catch(() => {});
    }
    const outboxAck = await matrixProvider.acknowledgeTask({ leaseId, claimToken, episodeKey, accountId, actionKind }, { liveState: 'published', noteId: finalNoteId, liveVideoSha256, liveCoverSha256, liveCopySha256, liveCoverSsim: coverSsim, replacesNoteId, publishedAt: utcNowIso() });
    return { ok: true, leaseId, episodeKey, accountId, alias, actionKind, taskId, noteId: finalNoteId, liveVideoSha256, liveCoverSha256, liveCopySha256, liveCoverSsim: coverSsim, artifactPull: { gatewayUrl: staged.gatewayUrl, bearerAuthenticated: staged.bearerAuthenticated, prefetchHit: staged.prefetchHit, bundleRelDir: staged.bundleRelDir, filesDownloaded: staged.filesDownloaded, bytesDownloaded: staged.bytesDownloaded, elapsedMs: staged.elapsedMs }, outboxAck };
  } catch (err) {
    if (ingestedTaskId) try { const o = controller.show(ingestedTaskId)?.task; if (['draft', 'queued'].includes(o?.state) && !o?.write_started_at) controller.cancel(ingestedTaskId, { reason: `Cancelled unstarted staged task on dispatch error: ${summarizePublishError(err, 140)}` }); } catch {}
    const outcome = guardMachine.recordOutcome({ accountId, episodeKey, inputDigest, quarantineDigest, actionName: actionKind, boundNoteId: sourceNoteId || null, error: err });
    if (outcome.triggerOpencliHeal) await ensureOpencliBridgeHealthy().catch(() => {});
    if (outcome.triggerBlockerHeal) await healAccountQueueBeforeDispatch(controller, alias, { stageRoot }).catch(() => {});
    if (outcome?.classification?.category === 'security_rate_limit_300013' && outcome?.cooldownUntil) {
      await atomicWriteJsonFile(path.join(os.tmpdir(), `opl-publisher-softblock-${String(accountId || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_')}.active`), { account_id: accountId, reason: 'security_rate_limit_300013', resume_at: outcome.cooldownUntil, resume_epoch: Math.floor(Date.parse(outcome.cooldownUntil) / 1000) }).catch(() => {});
    }
    if (leaseId && claimToken) {
      const cat = outcome?.classification?.category;
      if (cat === 'note_edit_cap_100024') await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
      else if (cat === 'note_delete_pending_review') {
        const rem = outcome?.cooldownUntil ? Math.ceil((Date.parse(outcome.cooldownUntil) - Date.now()) / 1000) + 15 : 315;
        await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: Math.max(60, Math.min(3600, Number.isFinite(rem) ? rem : 315)) }).catch(() => {});
      } else if (outcome?.classification?.kind === 'content_defect' && (outcome?.episodeState === 'quarantined' || outcome?.episodeQuarantined)) {
        const rep = typeof matrixProvider.reportPublishFailure === 'function' ? await matrixProvider.reportPublishFailure(leaseId, claimToken, { episodeKey, actionKind, errorCode: classifyPublishDefectCode(err), errorDetail: summarizePublishError(err, 600), quarantine: true }).catch(() => ({ ok: false })) : { ok: false };
        if (rep?.ok && (rep?.body?.state === 'quarantined' || rep?.body?.quarantined === true || rep?.body?.transient_deferred === true)) guardMachine.resetEpisodeToEligible?.(episodeKey, accountId, { boundNoteId: sourceNoteId || null, reason: 'delegated_quarantine_to_state_hub' });
        if (!rep?.ok) {
          if (typeof matrixProvider.releaseLease === 'function') await matrixProvider.releaseLease(leaseId, claimToken, { reason: `${err?.code || 'content_defect_quarantined'}:${summarizePublishError(err, 180)}` }).catch(() => matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {}));
          else await matrixProvider.heartbeatLease(leaseId, claimToken, { extendSec: 3600 }).catch(() => {});
        }
      } else await matrixProvider.releaseLease(leaseId, claimToken, { reason: `${err?.code || cat || 'execution_failed'}:${summarizePublishError(err, 180)}` }).catch(() => {});
    }
    return { ok: false, leaseId, episodeKey, accountId, alias, actionKind, error: err?.message ?? String(err), ...outcome };
  } finally {
    if (hbTimer) clearInterval(hbTimer);
    if (staged?.stageDir) await matrixProvider.artifacts.cleanupStageDir(staged.stageDir).catch(() => {});
    await fsp.rm(urgentFlag, { force: true }).catch(() => {});
  }
}
