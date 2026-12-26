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

import { readJsonSafe } from './accounts.mjs';
export function normalizeEngagementRow(r) {
  if (!r || typeof r !== 'object') return null;
  const src = (r.metrics && typeof r.metrics === 'object') ? r.metrics : r;
  const toInt = (val) => {
    const n = Number(val ?? 0);
    return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
  };
  return {
    views: toInt(src.views ?? src.view_count ?? src.read_count),
    likes: toInt(src.likes ?? src.liked_count ?? src.like_count),
    collects: toInt(src.collects ?? src.collected_count ?? src.collect_count),
    comments: toInt(src.comments ?? src.comment_count),
  };
}

export async function lookupMetricsForEditCap({ stateDir, accountId, noteId, matrixRoot = process.env.OPL_MATRIX_ROOT || null } = {}) {
  const targetId = String(noteId || '').trim().toLowerCase();
  if (!accountId || !/^[a-f0-9]{24}$/.test(targetId)) return null;
  const candidates = [];
  if (stateDir) {
    candidates.push(path.join(stateDir, 'ledgers', accountId, 'metrics', 'xhs_metrics_snapshot.json'));
    candidates.push(path.join(stateDir, 'ledgers', accountId, 'xhs_metrics_snapshot.json'));
  }
  if (matrixRoot) {
    candidates.push(path.join(matrixRoot, 'accounts', accountId, 'publish', 'metrics', 'xhs_metrics_snapshot.json'));
  }
  const seen = new Set();
  for (const metPath of candidates) {
    if (seen.has(metPath) || !fs.existsSync(metPath)) continue;
    seen.add(metPath);
    const doc = await readJsonSafe(metPath, null);
    if (!doc || typeof doc !== 'object') continue;
    const rawRows = doc.rows ?? doc.notes ?? doc.items ?? [];
    const rows = Array.isArray(rawRows) ? rawRows : (rawRows && typeof rawRows === 'object' ? Object.values(rawRows) : []);
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      if (String(r.note_id || r.id || '').trim().toLowerCase() !== targetId) continue;
      return normalizeEngagementRow(r);
    }
  }
  return null;
}

export async function resolveMetricsForEditCap({
  stateDir,
  accountId,
  noteId,
  queryTitle = '',
  boundProfile = null,
  windowMode = 'background',
  runOpencliFn = runOpencli,
  matrixRoot = process.env.OPL_MATRIX_ROOT || null,
} = {}) {
  const targetId = String(noteId || '').trim().toLowerCase();
  if (!accountId || !/^[a-f0-9]{24}$/.test(targetId)) {
    return { metrics: null, source: 'unavailable' };
  }
  if (boundProfile && typeof runOpencliFn === 'function') {
    const queryKw = String(queryTitle || '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[？?！!。，,、：:；;]+$/g, '')
      .trim()
      .slice(0, 12);
    try {
      const probeArgs = [
        'xiaohongshu',
        'steward-card-metrics',
        '--note-id',
        targetId,
        ...(queryKw ? ['--query', queryKw] : []),
        '--window',
        windowMode,
        '-f',
        'json',
      ];
      const probeRes = await runOpencliFn(probeArgs, { timeoutMs: 45_000, profile: boundProfile });
      if (probeRes?.exitCode === 0 && probeRes?.json) {
        const unwrapped = Array.isArray(probeRes.json) ? probeRes.json[0] : probeRes.json;
        const noteList = Array.isArray(unwrapped?.notes)
          ? unwrapped.notes
          : (Array.isArray(probeRes.json) ? probeRes.json : []);
        const hit = noteList.find(
          (n) => n && typeof n === 'object' && String(n.id || n.note_id || '').trim().toLowerCase() === targetId,
        );
        if (hit) {
          const parsed = normalizeEngagementRow(hit);
          if (parsed) {
            return { metrics: parsed, source: 'live_card_probe' };
          }
        }
      }
    } catch {}
  }
  const snapMetrics = await lookupMetricsForEditCap({ stateDir, accountId, noteId: targetId, matrixRoot });
  if (snapMetrics) {
    return { metrics: snapMetrics, source: 'local_snapshot' };
  }
  return { metrics: null, source: 'unavailable' };
}

export function evaluateEditCap100024Strategy({
  complianceOk = 1,
  forceRepublishOnEditCap = false,
  metrics = null,
} = {}) {
  const mandatoryComplianceUpgrade = Number(complianceOk ?? 1) === 0 || forceRepublishOnEditCap === true;
  const hasMetrics = Boolean(
    metrics
    && typeof metrics === 'object'
    && Number.isFinite(Number(metrics.comments))
    && Number.isFinite(Number(metrics.likes))
    && Number.isFinite(Number(metrics.collects)),
  );
  if (!hasMetrics) {
    if (!mandatoryComplianceUpgrade) {
      return {
        tier: 2,
        action: 'waive_preserve_aligned',
        mandatoryComplianceUpgrade: false,
        hasMetrics: false,
        reason: 'routine_upgrade_metrics_unavailable_fail_closed_waiver',
      };
    }
    return {
      tier: 4,
      action: 'hold_viral_review',
      mandatoryComplianceUpgrade: true,
      hasMetrics: false,
      reason: 'compliance_upgrade_metrics_unavailable_fail_closed_review',
    };
  }
  const comments = Math.max(0, Math.trunc(Number(metrics.comments)));
  const likes = Math.max(0, Math.trunc(Number(metrics.likes)));
  const collects = Math.max(0, Math.trunc(Number(metrics.collects)));
  if (comments === 0 && likes <= 20 && collects <= 20) {
    return {
      tier: 1,
      action: 'auto_delete_republish',
      mandatoryComplianceUpgrade,
      hasMetrics: true,
      reason: 'low_engagement_zero_comments_auto_republish',
    };
  }
  if (!mandatoryComplianceUpgrade) {
    return {
      tier: 2,
      action: 'waive_preserve_aligned',
      mandatoryComplianceUpgrade: false,
      hasMetrics: true,
      reason: 'routine_upgrade_preserve_engagement_watermark_waiver',
    };
  }
  if (comments >= 1 && comments < 20 && likes < 200 && collects < 200) {
    return {
      tier: 3,
      action: 'archive_comments_and_republish',
      mandatoryComplianceUpgrade: true,
      hasMetrics: true,
      reason: 'compliance_upgrade_moderate_engagement_archive_and_republish',
    };
  }
  return {
    tier: 4,
    action: 'hold_viral_review',
    mandatoryComplianceUpgrade: true,
    hasMetrics: true,
    reason: 'compliance_upgrade_viral_engagement_hold_for_review',
  };
}

export async function archiveNoteCommentsBeforeEditCapDelete({
  stateDir,
  lockDir,
  accountId,
  boundProfile,
  noteId,
  episodeKey,
  title = '',
  metrics = null,
  windowMode = 'background',
  runOpencliFn = runOpencli,
} = {}) {
  const targetId = String(noteId || '').trim().toLowerCase();
  if (!stateDir || !lockDir || !accountId || !boundProfile || !/^[a-f0-9]{24}$/.test(targetId)) {
    const argErr = new Error(`note_edit_cap_100024 comment archive missing required context for ${targetId || 'unknown'}`);
    argErr.code = 'note_edit_cap_100024';
    throw argErr;
  }
  const probeRes = await runOpencliFn(
    ['xiaohongshu', 'steward-comments', 'mentions', '--pages', '5', '--window', windowMode, '-f', 'json'],
    { timeoutMs: 60_000, profile: boundProfile },
  );
  const payload = Array.isArray(probeRes?.json) ? probeRes.json[0] : probeRes?.json;
  if (probeRes?.exitCode !== 0 || !payload || typeof payload !== 'object' || payload.error) {
    const probeErr = new Error(
      `note_edit_cap_100024 comment archive probe failed for ${targetId}: exit=${probeRes?.exitCode} err=${payload?.error || 'invalid_payload'}`,
    );
    probeErr.code = 'note_edit_cap_100024';
    throw probeErr;
  }
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const matchedComments = rawItems
    .filter((it) => it && typeof it === 'object' && String(it.note_id || '').trim().toLowerCase() === targetId)
    .map((it) => ({
      comment_id: String(it.comment_id || ''),
      notification_id: String(it.notification_id || ''),
      user_id: String(it.user_id || ''),
      user_nickname: String(it.user_nickname || ''),
      comment_content: String(it.comment_content || ''),
      target_comment: String(it.target_comment || ''),
      timestamp: Number(it.timestamp || 0),
      note_xsec_token: String(it.note_xsec_token || ''),
    }));

  const archivePath = path.join(stateDir, 'ledgers', accountId, 'archived_edit_cap_comments.json');
  const safeAcct = String(accountId).replace(/[^A-Za-z0-9_.-]/g, '_');
  const lockPath = path.join(lockDir, `comment-archive-${safeAcct}.flock`);
  const archivedAt = utcNowIso();
  await withKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 10_000, ownerTag: `comment-archive:${accountId}` }, async () => {
    const existingDoc = (await readJsonSafe(archivePath, null)) || {
      schema: 'rednote.archived_edit_cap_comments.v1',
      account_id: accountId,
      entries: [],
    };
    const entries = Array.isArray(existingDoc.entries) ? existingDoc.entries : [];
    const prevEntry = entries.find((e) => e && String(e.note_id || '').toLowerCase() === targetId);
    const mergedMap = new Map();
    for (const oldC of (prevEntry?.comments || [])) {
      const key = String(oldC?.comment_id || oldC?.notification_id || JSON.stringify(oldC));
      mergedMap.set(key, oldC);
    }
    for (const newC of matchedComments) {
      const key = String(newC?.comment_id || newC?.notification_id || JSON.stringify(newC));
      mergedMap.set(key, newC);
    }
    const mergedComments = [...mergedMap.values()];
    const nextEntries = entries.filter((e) => !e || String(e.note_id || '').toLowerCase() !== targetId);
    nextEntries.push({
      note_id: targetId,
      episode_key: String(episodeKey || ''),
      account_id: accountId,
      note_title: String(title || ''),
      metrics_at_archive: metrics,
      expected_comment_count: Number(metrics?.comments ?? 0),
      archived_comments_count: mergedComments.length,
      archived_at: archivedAt,
      comments: mergedComments,
    });
    const nextDoc = {
      schema: 'rednote.archived_edit_cap_comments.v1',
      account_id: accountId,
      updated_at: archivedAt,
      entries: nextEntries,
    };
    await atomicWriteJsonFile(archivePath, nextDoc);
    // SM-R3 mandatory disk readback verification before allowing destructive delete-note
    const verifyDoc = await readJsonSafe(archivePath, null);
    const verifiedEntry = Array.isArray(verifyDoc?.entries)
      ? verifyDoc.entries.find((e) => e && String(e.note_id || '').toLowerCase() === targetId && e.episode_key === String(episodeKey || ''))
      : null;
    if (!verifiedEntry || !Array.isArray(verifiedEntry.comments)) {
      const rbErr = new Error(`SM-R3 readback verification failed for comment archive ${archivePath} on ${targetId}`);
      rbErr.code = 'note_edit_cap_100024';
      throw rbErr;
    }
  });
  return {
    archivePath,
    archivedCommentsCount: matchedComments.length,
    archivedAt,
  };
}


export function classifyPublishDefectCode(errorOrText) {
  const txt = String(errorOrText?.message ?? errorOrText ?? '');
  if (/SM-R3\s+(?:video|cover|copy)\s+SHA-256\s+mismatch/i.test(txt)) return 'publish_sm_r3_digest_mismatch';
  if (/Pre-submit\s+body\s+mismatch/i.test(txt)) return 'publish_pre_submit_body_mismatch';
  return 'publish_content_defect';
}

export function isEditCapLockAckAccepted(ack) {
  return Boolean(
    ack
    && (
      (Number(ack.delivered || 0) > 0 && Number(ack.rejected || 0) === 0)
      || (ack.ok === true && ack.acked !== false)
    ),
  );
}


