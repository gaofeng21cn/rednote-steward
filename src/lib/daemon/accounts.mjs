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

export async function ensureOpencliBridgeHealthy() {
  const st = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  if (String(st.stdout || '').includes('Daemon: running')) {
    return { ok: true, restarted: false };
  }
  await runOpencli(['daemon', 'restart'], { timeoutMs: 25_000 });
  const st2 = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  return { ok: String(st2.stdout || '').includes('Daemon: running'), restarted: true };
}

export async function readJsonSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function countLedgerStats(ledgerDoc, todayCst) {
  const rows = Array.isArray(ledgerDoc?.rows) ? ledgerDoc.rows : [];
  let activeTotal = 0;
  let todayCount = 0;
  let latestPublishedMs = null;
  const seenActiveNoteIds = new Set();
  const MAX_SEEN_NOTE_IDS = 10_000;
  let duplicateActiveNoteIds = 0;

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const inactive = r.platform_note_status === 'deleted_on_platform'
      || ['deleted_on_platform', 'superseded'].includes(String(r.live_edit_terminal_state || ''))
      || ['deleted_on_platform', 'superseded_by_republish', 'superseded'].includes(String(r.status || ''));
    const pubRaw = String(r.published_at || r.created_at || '').trim();
    if (pubRaw.slice(0, 10) === todayCst) todayCount += 1;
    if (pubRaw) {
      const parsedMs = Date.parse(pubRaw.includes('T') ? pubRaw : `${pubRaw.slice(0, 16).replace(' ', 'T')}:00+08:00`);
      if (Number.isFinite(parsedMs) && (latestPublishedMs === null || parsedMs > latestPublishedMs)) {
        latestPublishedMs = parsedMs;
      }
    }
    if (!inactive) {
      activeTotal += 1;
      const nid = String(r.note_id || '').trim();
      if (nid) {
        if (seenActiveNoteIds.has(nid)) duplicateActiveNoteIds += 1;
        else {
          if (seenActiveNoteIds.size >= MAX_SEEN_NOTE_IDS) {
            seenActiveNoteIds.delete(seenActiveNoteIds.values().next().value);
          }
          seenActiveNoteIds.add(nid);
        }
      }
    }
  }
  return { totalRows: rows.length, activeTotal, todayCount, latestPublishedMs, duplicateActiveNoteIds };
}

/**
 * Resolves account metadata with ZERO dependency on `opl-ops-content-matrix` / `matrix.json`.
 * Combines:
 * 1. Standard `rednote-steward` `listAccounts()` (`~/.local/share/rednote-steward/accounts.json`)
 * 2. Optional standalone `--accounts-config` / `XHS_OPS_ACCOUNTS_CONFIG` / `<XHS_OPS_HOME>/daemon-accounts.json`
 * 3. `:18950` `GET /v1/dashboard-snapshot` (`accounts`, `overview.accounts_meta`, `warmup_status`)
 */
export async function resolveManagedAccountsMetadata({
  accountsConfigPath = null,
  hubSnapshot = null,
  stewardHome = stateRoot(),
  boundAccounts = null,
} = {}) {
  const boundList = Array.isArray(boundAccounts) ? boundAccounts : listAccounts();
  const cfgCandidate = accountsConfigPath
    || process.env.XHS_OPS_ACCOUNTS_CONFIG
    || path.join(stewardHome, 'daemon-accounts.json');
  const externalCfg = (await readJsonSafe(cfgCandidate, null)) || {};
  const cfgAccounts = externalCfg?.accounts && typeof externalCfg.accounts === 'object'
    ? externalCfg.accounts
    : externalCfg;

  const hubAccounts = hubSnapshot?.accounts && typeof hubSnapshot.accounts === 'object' ? hubSnapshot.accounts : {};
  const hubMeta = hubSnapshot?.overview?.accounts_meta && typeof hubSnapshot.overview.accounts_meta === 'object'
    ? hubSnapshot.overview.accounts_meta
    : {};
  const hubWarmup = hubSnapshot?.warmup_status && typeof hubSnapshot.warmup_status === 'object'
    ? hubSnapshot.warmup_status
    : {};

  const discoveredIds = new Set([
    ...Object.keys(hubAccounts),
    ...Object.keys(hubMeta),
    ...Object.keys(cfgAccounts || {}).filter((k) => k !== 'schema' && k !== 'schemaVersion'),
  ]);
  for (const b of boundList) {
    if (!b?.alias) continue;
    const mappedId = b.accountId
      || Object.keys(cfgAccounts || {}).find((cid) => {
        const entry = cfgAccounts[cid];
        return entry && typeof entry === 'object' && (entry.alias === b.alias || entry?.platforms?.xiaohongshu?.account_alias === b.alias);
      })
      || Object.keys(hubMeta || {}).find((cid) => hubMeta[cid]?.account_alias === b.alias || hubMeta[cid]?.alias === b.alias)
      || b.alias;
    discoveredIds.add(mappedId);
  }

  const out = {};
  for (const aid of discoveredIds) {
    const cEntry = (cfgAccounts && typeof cfgAccounts[aid] === 'object') ? cfgAccounts[aid] : {};
    const hAcct = hubAccounts[aid] || {};
    const hMeta = hubMeta[aid] || {};
    const hWarm = hubWarmup[aid] || null;

    const alias = String(
      cEntry?.platforms?.xiaohongshu?.account_alias
      || cEntry?.alias
      || hMeta.account_alias
      || hMeta.alias
      || aid,
    ).trim();
    const bound = boundList.find((b) => b.alias === alias)
      || boundList.find((b) => b.alias === aid)
      || null;

    const status = String(cEntry.status || hMeta.status || 'active').trim().toLowerCase();
    const stationId = String(
      cEntry.publish_station_id
      || cEntry?.bindings?.publish_station_id
      || hMeta.publish_station_id
      || 'PUB-03',
    ).trim();
    const displayName = String(
      cEntry.display_name
      || hAcct.display_name
      || hMeta.display_name
      || bound?.name
      || aid,
    ).trim();

    const inferCompliance = () => {
      if (cEntry.compliance_profile) return String(cEntry.compliance_profile);
      if (hMeta.compliance_profile) return String(hMeta.compliance_profile);
      if (alias === 'medical' || alias === 'clinician' || aid.includes('clinician') || aid.includes('med')) {
        return 'medical-science';
      }
      if (alias === 'anthropologist' || aid.includes('anthropolog') || aid.includes('humanities')) {
        return 'humanities-editorial';
      }
      return 'general';
    };
    const complianceProfile = inferCompliance();
    const profilePreset = PROFILE_DEFAULTS[complianceProfile] || PROFILE_DEFAULTS.general;

    const rawHubBaseCap = hMeta.daily_publish_quota_guard
      ?? hAcct.warmup_daily_cap
      ?? hMeta?.platforms?.xiaohongshu?.daily_publish_quota_guard;
    const baseCap = Number(
      rawHubBaseCap
      ?? cEntry?.platforms?.xiaohongshu?.daily_publish_quota_guard
      ?? cEntry?.daily_quota_guard
      ?? profilePreset.dailyQuotaGuard
      ?? 50,
    );
    // Hub SSOT (`hMeta` / `hWarm`) strictly takes precedence over local `daemon-accounts.json` fallback.
    const warmupPolicy = hMeta.warmup_policy || (hWarm
      ? {
          enabled: true,
          ramp_stages: [{
            days: `D${Number(hWarm.day_offset || 0) + 1}`,
            day_offset_start: Number(hWarm.day_offset || 0),
            day_offset_end: Number(hWarm.day_offset || 0),
            daily_cap: Number(hWarm.daily_cap ?? 0),
            mount_collections: Number(hWarm.day_offset || 0) >= 7,
          }],
        }
      : null) || cEntry.warmup_policy || null;

    out[aid] = {
      account_id: aid,
      alias,
      userId: String(cEntry?.platforms?.xiaohongshu?.uid || cEntry.userId || bound?.userId || '').trim(),
      profile: bound?.profile || null,
      bound,
      status,
      publish_station_id: stationId,
      display_name: displayName,
      complianceProfile,
      bannedTopics: Array.isArray(cEntry.banned_topics)
        ? cEntry.banned_topics
        : (Array.isArray(hMeta.banned_topics) ? hMeta.banned_topics : []),
      copyRewrites: Array.isArray(cEntry.copy_rewrites)
        ? cEntry.copy_rewrites
        : (Array.isArray(hMeta.copy_rewrites) ? hMeta.copy_rewrites : []),
      anchorTopic: String(cEntry.anchor_topic || hMeta.anchor_topic || profilePreset.anchorTopic || '').trim(),
      defaultTopics: Array.isArray(cEntry.default_topics)
        ? cEntry.default_topics
        : (Array.isArray(hMeta.default_topics) ? hMeta.default_topics : profilePreset.fallbackTopics),
      defaultDeclarations: cEntry?.platforms?.xiaohongshu?.default_declarations
        || cEntry.default_declarations
        || profilePreset.defaultDeclarations
        || {},
      dailyQuotaGuard: hAcct.warmup_daily_cap != null ? Number(hAcct.warmup_daily_cap) : baseCap,
      republish_daily_reserve: (
        cEntry?.platforms?.xiaohongshu?.republish_daily_reserve
        ?? cEntry?.republish_daily_reserve
        ?? hMeta?.republish_daily_reserve
        ?? null
      ),
      warmup_policy: warmupPolicy,
      cooldown_policy: (hMeta.cooldown_policy && typeof hMeta.cooldown_policy === 'object')
        ? hMeta.cooldown_policy
        : ((cEntry.cooldown_policy && typeof cEntry.cooldown_policy === 'object') ? cEntry.cooldown_policy : null),
      hub_account_snapshot: hAcct,
    };
  }
  return out;
}


