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
import { parseEpisodeNumber } from './copy_sanitizer.mjs';

export async function updateRuntimeLedgerMirror({
  stateDir,
  lockDir,
  accountId,
  accountMeta,
  lease,
  actionKind,
  noteId,
  taskId,
  title,
  topics,
  durationSec,
  videoSha256,
  coverSha256,
  copySha256 = null,
  replacesNoteId = null,
  liveState = 'published',
}) {
  if (!stateDir || !accountId) return;
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  const isPublishAction = !['swap_cover', 'swap_copy', 'swap_video', 'swap_carousel'].includes(actionKind)
    && liveState !== 'deleted_on_platform'
    && liveState !== 'superseded';
  if (!fs.existsSync(ledPath) && !isPublishAction) return;
  await fsp.mkdir(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `ledger-${accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  const handle = await acquireKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 10_000, ownerTag: `daemon-ledger:${accountId}` });
  try {
    const defaultDoc = { schema: 'opl.content_ledger.v1', account_id: accountId, rows: [] };
    const doc = (await readJsonSafe(ledPath, defaultDoc)) || defaultDoc;
    if (!doc.schema) doc.schema = 'opl.content_ledger.v1';
    if (!doc.account_id) doc.account_id = accountId;
    const rows = Array.isArray(doc.rows) ? doc.rows : [];
    doc.rows = rows;
    const nowIso = new Date().toISOString();
    const payload = lease?.input_payload || {};
    const sid = String(payload.series_id || '').trim();
    const iid = String(payload.item_id || '').trim();

    if (liveState === 'deleted_on_platform' || liveState === 'superseded') {
      for (const r of rows) {
        if (String(r?.note_id || '') === String(noteId || '')) {
          if (liveState === 'deleted_on_platform') r.platform_note_status = 'deleted_on_platform';
          r.live_edit_terminal_state = liveState;
          r.deleted_detected_at = nowIso;
        }
      }
    } else if (actionKind === 'swap_cover' || actionKind === 'swap_copy' || actionKind === 'swap_video' || actionKind === 'swap_carousel') {
      for (const r of rows) {
        if (String(r?.note_id || '') === String(noteId || '') || (sid && r?.series_id === sid && r?.item_id === iid)) {
          if (videoSha256) {
            r.video_sha256 = videoSha256;
            r.live_video_sha256 = videoSha256;
            if ('sha256' in r) r.sha256 = videoSha256;
          }
          if (coverSha256) r.cover_sha256 = coverSha256;
          if (copySha256) r.copy_sha256 = copySha256;
          if (title) r.title = title;
          r.upgraded_at = nowIso;
          r.edit_steward_task_id = taskId;
        }
      }
    } else {
      if (replacesNoteId) {
        for (const r of rows) {
          if (String(r?.note_id || '') === String(replacesNoteId)) {
            r.status = 'superseded_by_republish';
            r.platform_note_status = 'deleted_on_platform';
            r.live_edit_terminal_state = 'superseded';
            r.replaced_by_note_id = noteId;
            r.superseded_at = nowIso;
          }
        }
      }
      if (!rows.some((r) => String(r?.note_id || '') === String(noteId))) {
        rows.push({
          note_id: noteId,
          series_id: sid,
          item_id: iid,
          episode: iid,
          number: parseEpisodeNumber(iid, title),
          episode_number: parseEpisodeNumber(iid, title),
          title,
          account: accountMeta?.display_name || accountId,
          topics,
          channel_id: payload.channel_id || 'general-science-video',
          media_kind: 'video',
          steward_task_id: taskId,
          publish_station_id: accountMeta?.publish_station_id || 'PUB-03',
          published_at: cstDateString() + ' ' + new Date(Date.now() + CST_OFFSET_MS).toISOString().slice(11, 16),
          created_at: nowIso,
          duration_seconds: durationSec,
          sha256: videoSha256,
          video_sha256: videoSha256,
          live_video_sha256: videoSha256,
          cover_sha256: coverSha256,
          status: 'published',
          verified: true,
          ...(replacesNoteId ? { replaces_note_id: replacesNoteId } : {}),
        });
      }
    }
    doc.updated_at = nowIso;
    await fsp.mkdir(path.dirname(ledPath), { recursive: true });
    await writeFileAtomic(ledPath, `${JSON.stringify(doc, null, 2)}\n`);
  } finally {
    await handle.release();
  }
}


