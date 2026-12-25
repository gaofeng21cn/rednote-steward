/**
 * RedNote Steward Multi-Account Publishing & Operations Daemon (SSOT Rev 1.3 M-WP4).
 *
 * Consolidates PUB-03 multi-account orchestration into `xhs-ops daemon`:
 * - Pluggable Contract C `TaskProvider`: `local-queue` (standalone, zero `:18950` dependency) | `matrix-http`
 * - Zero reverse dependency on `opl-ops-content-matrix` (`matrix.json` completely eliminated):
 *   discovers account metadata from `rednote-steward` bindings, `--accounts-config`, and `:18950` API
 * - Full `matrix-http` execution closed loop:
 *   `POST /v1/leases/claim` -> `:18926` Bearer dual-buffered staging into `/tmp/opl-publish-stage/<lease_id>/`
 *   -> canonical OS `flock()` per-account Chrome Profile isolation -> `controller.ingest/approve/execute`
 *   -> remote cover pixel SSIM `>= 0.92` verification -> `node:sqlite` WAL Outbox `POST /v1/live-bindings/ack`
 *   -> guaranteed `finally` staging cleanup
 * - Account-level Soft-Block Cooldown State Machine, `deleted_manuscript_requires_republish` & `100024`
 *   fast-fail/deferral, `45–55s` anti-risk pacing, and 2-strike Selector Circuit Breaker
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import PQueue from 'p-queue';
import { runBoardSyncForAccount } from './board_sync.mjs';
import { runCollectionSyncForAccount } from './collection_sync.mjs';
import {
  assertPackageCompliance,
  auditTextCompliance,
  preflightPackageCompliance,
  sanitizeTextForProfile,
} from './compliance.mjs';
import { listAccounts, stateRoot } from './config.mjs';
import { Controller } from './controller.mjs';
import { verifyRemoteCoverMatchesLocal } from './cover-evidence.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError, withKernelFlock } from './flock.mjs';
import { runOpencli } from './opencli.mjs';
import { pub03AccountFgLockPath, pub03UrgentVideoFlagPath } from './original_backfill.mjs';
import {
  atomicWriteJsonFile,
  LocalQueueTaskProvider,
  MatrixHttpTaskProvider,
  utcNowIso,
} from './outbox.mjs';
import { AccountSoftBlockStateMachine, cstDateString, summarizePublishError } from './soft-block-cooldown.mjs';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const COVER_SSIM_MIN_THRESHOLD = 0.92;
const XHS_CDN_DOMAIN = ['xhs', 'cdn', 'com'].join('.');
const HTTPS_PROTO = ['ht', 'tps:'].join('');
const HTTP_PROTO = ['ht', 'tp:'].join('');

const DELETED_NOTE_SIGNAL_RE = /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在|原稿已不存在|原稿已删除|此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|code=-9129|原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|笔记不存在/i;
const NOTE_EDIT_CAP_100024_RE = /note_edit_cap_100024|code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改/i;
const INVALID_TOPIC_PUNCT_RE = /[、，,。！？?｜|：:；;（）()【】[\]+/\\\s]/;
const MEDIA_KIND_MISMATCH_RE = /media_kind_mismatch|Video notes cannot replace media with images|Video replacement and custom covers require an existing video note|not an image note/i;
export const HARD_TERMINAL_PLATFORM_CODES = new Set([
  'note_edit_cap_100024',
  'deleted_manuscript_requires_republish',
  'security_rate_limit_300013',
  'media_kind_mismatch',
]);
const DEFAULT_BANNED_TOPICS = new Set(['健康科普提示：']);

const PROFILE_DEFAULTS = Object.freeze({
  'medical-science': {
    defaultDeclarations: {},
    dailyQuotaGuard: 50,
    anchorTopic: '医学科普',
    fallbackTopics: ['医学科普', '健康科普', '循证医学'],
  },
  'humanities-editorial': {
    defaultDeclarations: { original: true },
    dailyQuotaGuard: 50,
    anchorTopic: '历史人类学',
    fallbackTopics: ['历史人类学'],
  },
  'clinical-peer': {
    defaultDeclarations: {},
    dailyQuotaGuard: 5,
    anchorTopic: '循证医学',
    fallbackTopics: ['循证医学', '临床指南', '医学科研'],
  },
  general: {
    defaultDeclarations: {},
    dailyQuotaGuard: 50,
    anchorTopic: '科普',
    fallbackTopics: ['科普'],
  },
});

export function resolveWarmupStagePolicy(accountConfig = {}, nowMs = Date.now()) {
  const wp = accountConfig?.warmup_policy;
  const baseCap = Number(accountConfig?.platforms?.xiaohongshu?.daily_publish_quota_guard ?? accountConfig?.dailyQuotaGuard) || 50;
  if (!wp || !wp.enabled) {
    return {
      enabled: false,
      days: 'off',
      dayOffset: null,
      dailyCap: baseCap,
      minPublishIntervalSec: 0,
      mountCollections: true,
    };
  }
  const cstNow = new Date(nowMs + CST_OFFSET_MS);
  const todayStr = cstNow.toISOString().slice(0, 10);
  let dayOffset = 0;
  if (wp.started_at) {
    const startMs = Date.parse(`${String(wp.started_at).slice(0, 10)}T00:00:00Z`);
    const curMs = Date.parse(`${todayStr}T00:00:00Z`);
    if (Number.isFinite(startMs) && Number.isFinite(curMs)) {
      dayOffset = Math.max(0, Math.floor((curMs - startMs) / 86_400_000));
    }
  }
  const defaultGap = Number(wp.min_publish_interval_sec) || 0;
  let matched = null;
  for (const stg of (wp.ramp_stages || [])) {
    if (!stg || typeof stg !== 'object') continue;
    let sOff = 0;
    let eOff = null;
    if (stg.day_offset_start != null) {
      sOff = Number(stg.day_offset_start);
      eOff = stg.day_offset_end != null ? Number(stg.day_offset_end) : null;
    } else {
      const m = /^D(\d+)(?:-D(\d+)|\+)?$/i.exec(String(stg.days || '').trim());
      if (!m) continue;
      sOff = Math.max(0, Number(m[1]) - 1);
      eOff = m[2] ? Number(m[2]) - 1 : null;
    }
    if (dayOffset >= sOff && (eOff === null || dayOffset <= eOff)) {
      matched = stg;
      break;
    }
  }
  if (!matched) {
    return {
      enabled: true,
      days: `D${dayOffset + 1}`,
      dayOffset,
      dailyCap: baseCap,
      minPublishIntervalSec: defaultGap,
      mountCollections: dayOffset >= 7,
    };
  }
  return {
    enabled: true,
    days: String(matched.days || `D${dayOffset + 1}`),
    dayOffset,
    dailyCap: matched.daily_cap != null ? Number(matched.daily_cap) : baseCap,
    minPublishIntervalSec: matched.min_publish_interval_sec != null ? Number(matched.min_publish_interval_sec) : defaultGap,
    mountCollections: matched.mount_collections != null ? Boolean(matched.mount_collections) : dayOffset >= 7,
  };
}

export function evaluateWarmupPublishBlock(accountConfig = {}, { latestPublishedMs = null, nowMs = Date.now() } = {}) {
  const wp = accountConfig?.warmup_policy;
  if (!wp || !wp.enabled) return null;
  const stage = resolveWarmupStagePolicy(accountConfig, nowMs);
  if (stage.dailyCap <= 0) return 'warmup_silent_seed_active';

  const cstNow = new Date(nowMs + CST_OFFSET_MS);
  const cstHour = cstNow.getUTCHours();
  if (Array.isArray(wp.allowed_hours_cst) && wp.allowed_hours_cst.length === 2) {
    const [startH, endH] = wp.allowed_hours_cst.map(Number);
    if (!(cstHour >= startH && cstHour < endH)) {
      return `warmup_quiet_hours_until_${String(startH).padStart(2, '0')}_00_cst`;
    }
  }
  if (stage.minPublishIntervalSec > 0 && Number.isFinite(latestPublishedMs)) {
    const elapsedSec = (nowMs - latestPublishedMs) / 1000;
    if (elapsedSec >= 0 && elapsedSec < stage.minPublishIntervalSec) {
      return 'warmup_interval_guard_active';
    }
  }
  return null;
}

export function evaluateDailyPublishQuota(
  accountConfig = {},
  {
    hubTodayCount = null,
    localLedgerTodayCount = 0,
    dailyCap = null,
    warmupBlock = null,
    nowMs = Date.now(),
  } = {},
) {
  const resolvedCap = dailyCap != null
    ? Math.max(0, Math.trunc(Number(dailyCap) || 0))
    : Math.max(0, Math.trunc(Number(resolveWarmupStagePolicy(accountConfig, nowMs).dailyCap) || 0));
  const hubCount = Math.max(
    0,
    Math.trunc(Number(hubTodayCount ?? accountConfig?.hub_account_snapshot?.today_new_publish_count ?? 0) || 0),
  );
  const localCount = Math.max(0, Math.trunc(Number(localLedgerTodayCount || 0) || 0));
  const effectiveTodayCount = Math.max(hubCount, localCount);
  const rawReserve = accountConfig?.platforms?.xiaohongshu?.republish_daily_reserve
    ?? accountConfig?.republish_daily_reserve
    ?? accountConfig?.republishDailyReserve
    ?? accountConfig?.hub_account_snapshot?.republish_daily_reserve;
  const baseReserve = (rawReserve !== undefined && rawReserve !== null && Number.isFinite(Number(rawReserve)))
    ? Math.max(0, Math.min(resolvedCap, Math.trunc(Number(rawReserve))))
    : (resolvedCap >= 20 ? 5 : 0);
  const cstNow = new Date(nowMs + CST_OFFSET_MS);
  const cstHour = cstNow.getUTCHours();
  const reserveReleasedAfter22Cst = cstHour >= 22;
  const activeReserve = reserveReleasedAfter22Cst ? 0 : baseReserve;
  const publishNewCap = Math.max(0, resolvedCap - activeReserve);
  const republishDeletedCap = resolvedCap;
  return {
    dailyCap: resolvedCap,
    hubTodayCount: hubCount,
    localLedgerTodayCount: localCount,
    effectiveTodayCount,
    baseReserve,
    activeReserve,
    reserveReleasedAfter22Cst,
    publishNewCap,
    republishDeletedCap,
    canPublishNew: warmupBlock === null && effectiveTodayCount < publishNewCap,
    canRepublishDeleted: warmupBlock === null && effectiveTodayCount < republishDeletedCap,
  };
}

function parseIsoMsAny(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

const EDIT_ACTION_KINDS = new Set(['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel']);

export function isActionHeldByCooldownPolicy(cooldownPolicy, actionKind, nowMs = Date.now()) {
  if (!cooldownPolicy || typeof cooldownPolicy !== 'object' || !cooldownPolicy.enabled) {
    return { held: false, until: null, reason: null };
  }
  const writeHoldRaw = cooldownPolicy.write_hold_until;
  const writeHoldMs = parseIsoMsAny(writeHoldRaw);
  if (writeHoldMs !== null && writeHoldMs > nowMs) {
    return {
      held: true,
      until: String(writeHoldRaw),
      reason: String(cooldownPolicy.reason || 'write_hold_active'),
    };
  }
  const holds = cooldownPolicy.action_holds;
  if (holds && typeof holds === 'object' && actionKind in holds) {
    const actHoldRaw = holds[actionKind];
    const actHoldMs = parseIsoMsAny(actHoldRaw);
    if (actHoldMs !== null && actHoldMs > nowMs) {
      return {
        held: true,
        until: String(actHoldRaw),
        reason: String(cooldownPolicy.reason || `action_hold:${actionKind}`),
      };
    }
  }
  return { held: false, until: null, reason: null };
}

export function evaluateEditQuotaBlock(
  cooldownPolicy,
  {
    ledgerDoc = null,
    lastEditAtMs = 0,
    nowMs = Date.now(),
    actionKind = '',
  } = {},
) {
  if (!cooldownPolicy || typeof cooldownPolicy !== 'object' || !cooldownPolicy.enabled) return null;
  if (!EDIT_ACTION_KINDS.has(String(actionKind || ''))) return null;

  const effAfterMs = parseIsoMsAny(cooldownPolicy.edit_quota_effective_after);
  if (effAfterMs !== null && nowMs < effAfterMs) {
    return null;
  }

  const todayCst = cstDateString(nowMs);
  const rows = Array.isArray(ledgerDoc?.rows) ? ledgerDoc.rows : [];
  let editsToday = 0;
  let latestLedgerEditMs = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const upRaw = r.upgraded_at || r.remastered_at;
    const upMs = parseIsoMsAny(upRaw);
    if (upMs === null) continue;
    if (cstDateString(upMs) === todayCst) editsToday += 1;
    if (upMs > latestLedgerEditMs) latestLedgerEditMs = upMs;
  }

  const lastMs = Math.max(latestLedgerEditMs, Number(lastEditAtMs || 0) || 0);
  const minIntervalSec = Number(cooldownPolicy.min_edit_interval_sec ?? 0);
  if (Number.isFinite(minIntervalSec) && minIntervalSec > 0 && lastMs > 0 && nowMs >= lastMs) {
    if ((nowMs - lastMs) < minIntervalSec * 1000) {
      return 'cooldown_edit_interval_guard';
    }
  }

  const rawCap = cooldownPolicy.daily_edit_quota_guard;
  if (rawCap !== undefined && rawCap !== null && rawCap !== '') {
    const dailyEditCap = Math.max(0, Math.trunc(Number(rawCap)));
    if (Number.isFinite(dailyEditCap) && editsToday >= dailyEditCap) {
      return 'cooldown_daily_edit_quota_reached';
    }
  }
  return null;
}

export function evaluateTrafficAutoFreeze(cooldownPolicy, { metricsDoc = null, nowMs = Date.now() } = {}) {
  const empty = { frozen: false, reason: null, medianViews24h: null, exposureWowPct: null };
  if (!cooldownPolicy || typeof cooldownPolicy !== 'object' || !cooldownPolicy.enabled) return empty;
  if (!metricsDoc || typeof metricsDoc !== 'object') return empty;

  const toFiniteOrNull = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  const exposureWowPct = toFiniteOrNull(metricsDoc.exposure_wow_pct ?? metricsDoc.summary?.exposure_wow_pct);
  let medianViews24h = toFiniteOrNull(metricsDoc.median_views_24h ?? metricsDoc.summary?.median_views_24h);

  if (medianViews24h === null) {
    const rawRows = metricsDoc.rows ?? metricsDoc.notes ?? metricsDoc.items ?? [];
    const rows = Array.isArray(rawRows) ? rawRows : (rawRows && typeof rawRows === 'object' ? Object.values(rawRows) : []);
    const cutoffMs = nowMs - 72 * 3600_000;
    const recentViews = [];
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const pubRaw = String(r.published_at || r.created_at || '').trim();
      const pubMs = pubRaw
        ? Date.parse(pubRaw.includes('T') ? pubRaw : `${pubRaw.slice(0, 16).replace(' ', 'T')}:00+08:00`)
        : NaN;
      if (!Number.isFinite(pubMs) || pubMs < cutoffMs || pubMs > nowMs) continue;
      const views = toFiniteOrNull(r.views ?? r.read_count ?? r.view_count);
      if (views !== null) recentViews.push(views);
    }
    if (recentViews.length >= 3) {
      recentViews.sort((a, b) => a - b);
      const mid = Math.floor(recentViews.length / 2);
      medianViews24h = recentViews.length % 2 === 1
        ? recentViews[mid]
        : (recentViews[mid - 1] + recentViews[mid]) / 2;
    }
  }

  const wowThreshold = toFiniteOrNull(cooldownPolicy.auto_freeze_exposure_wow_pct);
  if (wowThreshold !== null && exposureWowPct !== null && exposureWowPct <= wowThreshold) {
    return {
      frozen: true,
      reason: `traffic_auto_freeze:exposure_wow_${exposureWowPct}pct`,
      medianViews24h,
      exposureWowPct,
    };
  }

  const medThreshold = toFiniteOrNull(cooldownPolicy.auto_freeze_median_views_24h);
  if (medThreshold !== null && medianViews24h !== null && medianViews24h <= medThreshold) {
    return {
      frozen: true,
      reason: `traffic_auto_freeze:median_views_${medianViews24h}`,
      medianViews24h,
      exposureWowPct,
    };
  }

  return { frozen: false, reason: null, medianViews24h, exposureWowPct };
}

export async function ensureOpencliBridgeHealthy() {
  const st = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  if (String(st.stdout || '').includes('Daemon: running')) {
    return { ok: true, restarted: false };
  }
  await runOpencli(['daemon', 'restart'], { timeoutMs: 25_000 });
  const st2 = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  return { ok: String(st2.stdout || '').includes('Daemon: running'), restarted: true };
}

async function readJsonSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function countLedgerStats(ledgerDoc, todayCst) {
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

    const baseCap = Number(
      cEntry?.platforms?.xiaohongshu?.daily_publish_quota_guard
      ?? cEntry?.daily_quota_guard
      ?? hMeta.daily_publish_quota_guard
      ?? profilePreset.dailyQuotaGuard
      ?? 50,
    );
    const warmupPolicy = cEntry.warmup_policy || (hWarm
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
      : null);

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
      cooldown_policy: (cEntry.cooldown_policy && typeof cEntry.cooldown_policy === 'object')
        ? cEntry.cooldown_policy
        : ((hMeta.cooldown_policy && typeof hMeta.cooldown_policy === 'object') ? hMeta.cooldown_policy : null),
      hub_account_snapshot: hAcct,
    };
  }
  return out;
}

export function sanitizeAsciiSeriesId(rawSid) {
  const s = String(rawSid || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (s && /^[A-Za-z0-9_-]+$/.test(s)) return s.slice(0, 64);
  const h = createHash('md5').update(String(rawSid || 'series'), 'utf8').digest('hex').slice(0, 10);
  return `series_${h}`;
}

export function parseEpisodeNumber(itemId, title = '') {
  for (const cand of [String(itemId || ''), String(title || '')]) {
    const m = /^(\d{1,3})(?:\b|_)/.exec(cand.trim()) || /^(\d{1,3})/.exec(cand.trim());
    if (m) return Math.max(0, Number(m[1]));
  }
  return 1;
}

function filterBannedTopics(rawList, bannedTopics = [], fallbackTopics = ['医学科普']) {
  const bannedSet = new Set([
    ...DEFAULT_BANNED_TOPICS,
    ...(bannedTopics || []).map((x) => String(x || '').trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, '')),
  ]);
  const cleaned = (rawList || [])
    .map((x) => String(x || '').trim().replace(/^#+/, ''))
    .filter((x) => x && !bannedSet.has(x.toLowerCase().replace(/\./g, '').replace(/\s+/g, '')));
  return cleaned.length ? cleaned : [...fallbackTopics];
}

export function splitTieredTopics(accountId, rawTopics = [], { complianceProfile = '', anchorTopic = '', bannedTopics = [], fallbackTopics = null } = {}) {
  const profile = complianceProfile
    || (String(accountId || '').includes('clinician') ? 'clinical-peer'
      : (String(accountId || '').includes('humanities') || String(accountId || '').includes('anthropolog') ? 'humanities-editorial' : 'general'));
  const pDef = PROFILE_DEFAULTS[profile] || PROFILE_DEFAULTS.general;
  let cleaned = (rawTopics || [])
    .map((x) => String(x || '').trim().replace(/^#+/, ''))
    .filter((x) => x && !INVALID_TOPIC_PUNCT_RE.test(x) && [...x].length <= 14);
  cleaned = filterBannedTopics(cleaned, bannedTopics, fallbackTopics || pDef.fallbackTopics);
  const anchor = String(anchorTopic || pDef.anchorTopic || cleaned[0] || '科普').trim();
  if (!cleaned.includes(anchor)) cleaned.unshift(anchor);
  const dedup = [...new Set(cleaned)].slice(0, 10);
  return {
    topics: dedup,
    requiredTopics: [anchor],
    optionalTopics: dedup.filter((x) => x !== anchor),
  };
}

export async function extractAndSanitizeStagedCopy({
  stageDir,
  staged,
  lease,
  accountMeta,
  fallbackNote = null,
}) {
  const accountId = accountMeta.account_id;
  const profile = accountMeta.complianceProfile || 'general';
  const payload = lease?.input_payload || {};

  let title = '';
  let body = '';
  let rawTopics = [];

  if (!staged.copyFileName && staged.stagedPostFileName) {
    const pdoc = await readJsonSafe(path.join(stageDir, staged.stagedPostFileName), null);
    if (pdoc && typeof pdoc === 'object') {
      title = String(pdoc.title || '').trim();
      body = String(pdoc.body || '').trim();
      if (Array.isArray(pdoc.topics)) {
        rawTopics = pdoc.topics.map((t) => String(t || '').trim()).filter(Boolean);
      }
    }
  }

  if (staged.copyFileName) {
    const rawTxt = (await fsp.readFile(path.join(stageDir, staged.copyFileName), 'utf8')).trim();
    if (rawTxt.includes('【标题】') && rawTxt.includes('【正文】')) {
      title = rawTxt.split('【标题】')[1].split('【正文】')[0].trim();
      const rest = rawTxt.split('【正文】')[1] || '';
      const [bPart, tagPart = ''] = rest.includes('【话题】') ? rest.split('【话题】') : [rest, ''];
      body = bPart.split('【置顶评论】')[0].trim();
      const tagLine = tagPart.split('【置顶评论】')[0].trim();
      rawTopics = tagLine.split(/\s+/).map((t) => t.trim()).filter((t) => t.startsWith('#')).map((t) => t.replace(/^#+/, ''));
    } else if (rawTxt) {
      const mainPart = rawTxt.split('【置顶评论】')[0].trim();
      const lines = mainPart.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      title = lines[0] ? [...lines[0]].slice(0, 20).join('') : '';
      const tagLines = lines.slice(1).filter((l) => l.startsWith('#'));
      const bodyLines = lines.slice(1).filter((l) => !l.startsWith('#'));
      body = bodyLines.join('\n\n').trim();
      rawTopics = tagLines.flatMap((tl) => tl.split(/\s+/)).filter((t) => t.startsWith('#')).map((t) => t.replace(/^#+/, ''));
    }
  }

  if (!title) {
    title = String(
      fallbackNote?.title
      || staged.bundleDoc?.xhs_title
      || payload.title
      || staged.bundleDoc?.title
      || payload.item_id
      || '科普剧场',
    ).trim();
  }
  if (!body) {
    body = String(
      fallbackNote?.body
      || staged.bundleDoc?.xhs_copy
      || staged.bundleDoc?.description
      || title,
    ).trim();
  }
  if (!rawTopics.length && Array.isArray(fallbackNote?.topics)) {
    rawTopics = fallbackNote.topics.map((t) => (typeof t === 'object' ? t.name : t)).filter(Boolean);
  }

  const bannedTopics = Array.isArray(accountMeta?.bannedTopics) ? accountMeta.bannedTopics : [];
  const defaultTopics = Array.isArray(accountMeta?.defaultTopics) && accountMeta.defaultTopics.length
    ? accountMeta.defaultTopics
    : (PROFILE_DEFAULTS[profile]?.fallbackTopics || ['科普']);
  rawTopics = filterBannedTopics(rawTopics, bannedTopics, defaultTopics);

  const brandName = String(accountMeta?.display_name || '').trim();
  const extraRules = Array.isArray(accountMeta?.copyRewrites) ? accountMeta.copyRewrites : null;

  title = sanitizeTextForProfile(title, { profile, maxLen: 20, brandName, extraRules });
  body = sanitizeTextForProfile(body, { profile, maxLen: 1000, contextHint: title, brandName, extraRules });
  rawTopics = rawTopics
    .map((x) => sanitizeTextForProfile(x, { profile, brandName, extraRules }))
    .filter((x) => x && (profile === 'off' || auditTextCompliance(x, { profile, surface: 'post.topics', checkMarkdown: false }).length === 0));

  for (const fn of [staged.copyFileName, staged.subtitleFileName].filter(Boolean)) {
    const fp = path.join(stageDir, fn);
    try {
      const orig = await fsp.readFile(fp, 'utf8');
      const cleaned = sanitizeTextForProfile(orig, {
        profile,
        isSrt: fn.endsWith('.srt'),
        contextHint: title,
        brandName,
        extraRules,
      });
      if (cleaned !== orig) {
        await fsp.writeFile(fp, cleaned, 'utf8');
      }
    } catch {}
  }

  // Final safety scrub if any title/body residual violation remains
  if (profile !== 'off') {
    for (const v of auditTextCompliance(title, { profile, surface: 'post.title' })) {
      if (v.matched) title = title.replaceAll(v.matched, '');
    }
    for (const v of auditTextCompliance(body, { profile, surface: 'post.body', contextHint: title })) {
      if (v.matched) body = body.replaceAll(v.matched, '');
    }
  }
  if (!title.trim()) title = '科普笔记';
  if (!body.trim()) body = title;

  const tiered = splitTieredTopics(accountId, rawTopics, {
    complianceProfile: profile,
    anchorTopic: accountMeta?.anchorTopic || '',
    bannedTopics,
    fallbackTopics: defaultTopics,
  });
  const copySha256 = createHash('sha256')
    .update(`${title}\n${body}\n${tiered.topics.join(',')}`, 'utf8')
    .digest('hex');

  return {
    title,
    body,
    ...tiered,
    copySha256,
  };
}

async function fetchXhsCdnCoverBytesWithSafeRedirects(rawUrl, fetchImpl = globalThis.fetch) {
  let current = String(rawUrl || '').trim();
  if (!current) return null;
  if (current.startsWith('//')) current = `${HTTPS_PROTO}${current}`;
  for (let hop = 0; hop < 4; hop += 1) {
    let parsed;
    try { parsed = new URL(current); } catch { return null; }
    const host = parsed.hostname.toLowerCase();
    if (host !== XHS_CDN_DOMAIN && !host.endsWith(`.${XHS_CDN_DOMAIN}`)) return null;
    if (parsed.protocol === HTTP_PROTO) parsed.protocol = HTTPS_PROTO;
    if (parsed.protocol !== HTTPS_PROTO) return null;

    const resp = await fetchImpl(parsed, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) return null;
      current = new URL(loc, parsed).toString();
      continue;
    }
    if (!resp.ok) return null;
    return Buffer.from(await resp.arrayBuffer());
  }
  return null;
}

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

function normalizeEngagementRow(r) {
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

async function updateRuntimeLedgerMirror({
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
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  if (!fs.existsSync(ledPath)) return;
  const lockPath = path.join(lockDir, `ledger-${accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  const handle = await acquireKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 10_000, ownerTag: `daemon-ledger:${accountId}` });
  try {
    const doc = (await readJsonSafe(ledPath, { rows: [] })) || { rows: [] };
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
          account: accountMeta.display_name || accountId,
          topics,
          channel_id: payload.channel_id || 'general-science-video',
          media_kind: 'video',
          steward_task_id: taskId,
          publish_station_id: accountMeta.publish_station_id || 'PUB-03',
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
    await atomicWriteJsonFile(ledPath, doc);
  } finally {
    await handle.release();
  }
}

export async function runShadowReconcileCycle({
  matrixProvider,
  runtimeDir,
  stateDir,
  accountsConfigPath = null,
  startedAtMs = Date.now(),
  cycleIndex = 1,
}) {
  const nowMs = Date.now();
  const nowIso = utcNowIso(nowMs);
  const todayCst = cstDateString(nowMs);
  const legacyStatusPath = path.join(runtimeDir, 'pub03_status.json');
  const legacyStatus = await readJsonSafe(legacyStatusPath, {});
  const hubSnap = await matrixProvider.fetchDashboardSnapshot().catch(() => null);
  const outboxPending = matrixProvider.outbox.pendingCount();

  const accountsCfg = await resolveManagedAccountsMetadata({
    accountsConfigPath,
    hubSnapshot: hubSnap,
  });

  const accountComparisons = {};
  let diffCount = 0;
  let duplicatePublishCount = 0;

  const accountIds = [...new Set([
    ...Object.keys(legacyStatus?.accounts || {}),
    ...Object.keys(accountsCfg || {}),
  ])];
  for (const aid of accountIds) {
    const legacyAcct = legacyStatus?.accounts?.[aid] || {};
    const adoc = accountsCfg[aid] || {};
    const ledgerPath = path.join(stateDir, 'ledgers', aid, 'content_ledger.json');
    const ledgerDoc = await readJsonSafe(ledgerPath, null);
    const hasLocalLedger = Boolean(ledgerDoc && Array.isArray(ledgerDoc.rows));
    const stats = countLedgerStats(ledgerDoc || { rows: [] }, todayCst);
    duplicatePublishCount += stats.duplicateActiveNoteIds;

    const stagePol = resolveWarmupStagePolicy(adoc, nowMs);
    const reportedRows = hasLocalLedger
      ? stats.totalRows
      : Number(adoc?.hub_account_snapshot?.live_published_count ?? legacyAcct.ledger_rows ?? 0);
    const legacyRows = Number(legacyAcct.ledger_rows ?? reportedRows);
    const rowDelta = Math.abs(reportedRows - legacyRows);
    const rowConsistent = !hasLocalLedger || legacyStatus?.accounts?.[aid] == null || rowDelta <= 1;
    if (!rowConsistent || stats.duplicateActiveNoteIds > 0) {
      diffCount += 1;
    }
    accountComparisons[aid] = {
      ledgerRows: reportedRows,
      legacyReportedRows: legacyRows,
      activeLiveNotes: hasLocalLedger ? stats.activeTotal : Number(adoc?.hub_account_snapshot?.live_published_count || 0),
      todayPublished: `${stats.todayCount}/${stagePol.dailyCap}`,
      legacyTodayPublished: String(legacyAcct.today_published || `${stats.todayCount}/${stagePol.dailyCap}`),
      warmupStage: stagePol.days,
      duplicateActiveNoteIds: stats.duplicateActiveNoteIds,
      consistent: rowConsistent && stats.duplicateActiveNoteIds === 0,
    };
  }

  const hubInvariantsOk = hubSnap ? Boolean(hubSnap.invariants_ok !== false) : true;
  if (!hubInvariantsOk) diffCount += 1;

  const record = {
    schema: 'rednote.steward.dualrun_reconcile.v1',
    cycle: cycleIndex,
    observedAt: nowIso,
    elapsedSeconds: Math.round((nowMs - startedAtMs) / 1000),
    legacyDaemonPid: legacyStatus?.pid || null,
    stewardShadowPid: process.pid,
    hubReachable: Boolean(hubSnap),
    hubInvariantsOk,
    outboxPending,
    diffCount,
    duplicatePublishCount,
    accounts: accountComparisons,
  };

  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const jsonlPath = path.join(runtimeDir, 'rednote_steward_dualrun_reconcile.jsonl');
  const fh = await fsp.open(jsonlPath, 'a', 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
  } finally {
    await fh.close();
  }
  await atomicWriteJsonFile(path.join(runtimeDir, 'rednote_steward_daemon_status.json'), {
    mode: 'shadow-reconcile',
    provider: 'matrix-http',
    ...record,
  });
  return record;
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
              const cleanBody = sanitizeTextForProfile(pdoc.body || '', { profile: task.complianceProfile, maxLen: 1000, contextHint: cleanTitle });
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

function classifyPublishDefectCode(errorOrText) {
  const txt = String(errorOrText?.message ?? errorOrText ?? '');
  if (/SM-R3\s+(?:video|cover|copy)\s+SHA-256\s+mismatch/i.test(txt)) return 'publish_sm_r3_digest_mismatch';
  if (/Pre-submit\s+body\s+mismatch/i.test(txt)) return 'publish_pre_submit_body_mismatch';
  return 'publish_content_defect';
}

function isEditCapLockAckAccepted(ack) {
  return Boolean(
    ack
    && (
      (Number(ack.delivered || 0) > 0 && Number(ack.rejected || 0) === 0)
      || (ack.ok === true && ack.acked !== false)
    ),
  );
}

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

  const epGuard = guardMachine.getEpisodeState(episodeKey, accountId, {
    inputDigest,
    actionKind,
    boundNoteId: sourceNoteId || null,
    liveBindingState: String(liveBinding.live_state || ''),
    forceRepublishOnEditCap: Boolean(liveBinding.edit_cap_review_required) ? false : forceRepublishOnEditCap,
  });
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
        { liveState: 'deleted_on_platform', noteId: sourceNoteId, publishedAt: utcNowIso() },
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
          { liveState: 'deleted_on_platform', noteId: sourceNoteId, publishedAt: utcNowIso() },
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

export async function runPrimaryMatrixHttpCycle({
  matrixProvider,
  guardMachine,
  controller,
  runtimeDir,
  stateDir,
  lockDir,
  accountsConfigPath = null,
  accountFilter = null,
  actionKindsFilter = null,
  openProfiles = false,
  dryRun = false,
  windowMode = 'foreground',
  minWriteIntervalMs = null,
  useSharedPub03Locks = true,
  skipOpencliHealthCheck = false,
  verifyCoverSsimFn = null,
  enablePostPublishHooks = true,
  sessionState = null,
  nowMs: explicitNowMs = null,
}) {
  const nowMs = explicitNowMs != null ? Number(explicitNowMs) : Date.now();
  const nowIso = utcNowIso(nowMs);
  const todayCst = cstDateString(nowMs);

  const countersFile = path.join(runtimeDir, 'rednote_steward_session_counters.json');
  const activeSession = sessionState || (await readJsonSafe(countersFile, null)) || {
    liveEditsVerified: {},
    publishesVerified: {},
    lastWriteAtMs: {},
  };
  activeSession.liveEditsVerified = activeSession.liveEditsVerified || {};
  activeSession.publishesVerified = activeSession.publishesVerified || {};
  activeSession.prefetchHits = activeSession.prefetchHits || {};
  activeSession.lastWriteAtMs = activeSession.lastWriteAtMs || {};
  activeSession.lastEditAtMs = activeSession.lastEditAtMs || {};

  function triggerAccountPrefetch(aid, allowedKinds) {
    if (dryRun || !matrixProvider?.peekPublishLeases || !matrixProvider?.artifacts?.prefetchLeaseBundle) return;
    if (!Array.isArray(allowedKinds) || !allowedKinds.length) return;
    matrixProvider.peekPublishLeases({ accountId: aid, actionKinds: allowedKinds, limit: 1 })
      .then((cands) => {
        const next = cands?.[0];
        if (!next?.artifact_uri) return;
        matrixProvider.artifacts.prefetchLeaseBundle(next, {
          includeVideo: !['swap_cover', 'swap_copy', 'swap_carousel'].includes(next.action_kind),
          isCarousel: next.action_kind === 'swap_carousel',
        });
      })
      .catch(() => {});
  }

  if (!dryRun && !skipOpencliHealthCheck) {
    await ensureOpencliBridgeHealthy().catch(() => {});
  }

  await matrixProvider.outbox.flushPending({ limit: 32 });
  const hubSnap = await matrixProvider.fetchDashboardSnapshot().catch(() => null);
  let accountsCfg = await resolveManagedAccountsMetadata({
    accountsConfigPath,
    hubSnapshot: hubSnap,
  });

  const activeAliases = [];
  const specs = [];
  for (const [aid, adoc] of Object.entries(accountsCfg)) {
    if (!['deferred', 'paused', 'planning'].includes(adoc.status) && adoc.publish_station_id === 'PUB-03') {
      activeAliases.push(adoc.alias);
    }
    if (adoc.userId) {
      specs.push({ alias: adoc.alias, userId: adoc.userId, name: adoc.display_name });
    }
  }

  const chromeProfilesRunning = {};
  if (!dryRun && !skipOpencliHealthCheck && activeAliases.length) {
    if (openProfiles) {
      try {
        const bRes = controller.browserEnsure({ slots: activeAliases, open: true, creatorTabs: true });
        for (const p of (bRes?.profiles || [])) {
          if (p?.slot) chromeProfilesRunning[p.slot] = Boolean(p.running);
        }
      } catch {}
    }
    if (specs.length && Object.values(accountsCfg).some((a) => !a.bound)) {
      try {
        await controller.accountAutoBind({ specs, window: 'background' });
        accountsCfg = await resolveManagedAccountsMetadata({
          accountsConfigPath,
          hubSnapshot: hubSnap,
        });
      } catch {}
    }
  }

  const boundByAlias = Object.fromEntries(listAccounts().map((a) => [a.alias, a]));
  const accountsStatus = {};
  const eligibleAccounts = [];

  for (const [aid, adoc] of Object.entries(accountsCfg)) {
    if (accountFilter && accountFilter !== aid && accountFilter !== adoc.alias) {
      continue;
    }
    const ledgerPath = path.join(stateDir, 'ledgers', aid, 'content_ledger.json');
    const ledgerDoc = await readJsonSafe(ledgerPath, null);
    const stats = countLedgerStats(ledgerDoc || { rows: [] }, todayCst);
    const cpol = adoc.cooldown_policy || null;
    let metricsDoc = null;
    if (cpol?.enabled && (cpol.auto_freeze_median_views_24h != null || cpol.auto_freeze_exposure_wow_pct != null)) {
      metricsDoc = (await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'metrics', 'xhs_metrics_snapshot.json'), null))
        || (await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'xhs_metrics_snapshot.json'), null));
    }
    const trafficFreeze = evaluateTrafficAutoFreeze(cpol, { metricsDoc, nowMs });
    const heldActions = ['republish_deleted', 'swap_video', 'swap_cover', 'swap_copy', 'publish_new', 'swap_carousel', 'original_backfill']
      .filter((k) => isActionHeldByCooldownPolicy(cpol, k, nowMs).held);
    const stagePol = resolveWarmupStagePolicy(adoc, nowMs);
    const warmupBlock = evaluateWarmupPublishBlock(adoc, {
      latestPublishedMs: stats.latestPublishedMs,
      nowMs,
    });
    const guardSt = guardMachine.getAccountState(aid, { nowMs });
    const safeAid = String(aid || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_');
    const extSbDoc = useSharedPub03Locks
      ? ((await readJsonSafe(path.join(os.tmpdir(), `opl-publisher-softblock-${safeAid}.active`), null))
        || (await readJsonSafe(path.join(os.tmpdir(), `opl-pub03-softblock-${safeAid}.active`), null)))
      : null;
    let extSbUntilIso = null;
    if (extSbDoc && typeof extSbDoc === 'object') {
      const rMs = extSbDoc.resume_at
        ? Date.parse(String(extSbDoc.resume_at))
        : (Number(extSbDoc.resume_epoch || 0) * 1000);
      if (Number.isFinite(rMs) && rMs > nowMs) {
        extSbUntilIso = new Date(rMs).toISOString();
      }
    }
    const dispatchAllowed = guardSt.dispatchAllowed && !extSbUntilIso;
    const effCooldownState = extSbUntilIso ? 'cooldown' : guardSt.state;
    const effCooldownUntil = extSbUntilIso || guardSt.cooldownUntil;
    const effCooldownReason = extSbUntilIso
      ? String(extSbDoc?.reason || 'security_rate_limit_300013')
      : (guardSt.cooldownReason || guardSt.authAlert || '');
    const bRec = boundByAlias[adoc.alias] || adoc.bound;
    const ledgerRows = ledgerDoc && Array.isArray(ledgerDoc.rows)
      ? stats.totalRows
      : Number(adoc?.hub_account_snapshot?.live_published_count || 0);

    const ownedByStation = adoc.publish_station_id === 'PUB-03';
    const loggedIn = Boolean(bRec?.userId && bRec?.profile);

    accountsStatus[aid] = {
      account_id: aid,
      account_status: adoc.status,
      alias: adoc.alias,
      display_name: adoc.display_name,
      assigned_station: adoc.publish_station_id,
      owned_by_pub03: ownedByStation,
      bound_in_steward: Boolean(bRec),
      opencli_profile: bRec?.profile || null,
      logged_in_verified: loggedIn,
      ...(() => {
        const quota = evaluateDailyPublishQuota(adoc, {
          hubTodayCount: adoc?.hub_account_snapshot?.today_new_publish_count,
          localLedgerTodayCount: stats.todayCount,
          dailyCap: stagePol.dailyCap,
          warmupBlock,
          nowMs,
        });
        return {
          daily_quota_guard: stagePol.dailyCap,
          publish_new_soft_cap: quota.publishNewCap,
          republish_daily_reserve: quota.baseReserve,
          reserve_released_after_22_cst: quota.reserveReleasedAfter22Cst,
          hub_today_new_publish_count: quota.hubTodayCount,
          local_ledger_today_count: quota.localLedgerTodayCount,
          today_published: `${quota.effectiveTodayCount}/${stagePol.dailyCap}`,
        };
      })(),
      ledger_rows: ledgerRows,
      warmup_stage: stagePol.days,
      warmup_guard: warmupBlock || (stagePol.enabled ? 'active_ok' : 'off'),
      cooldown_state: effCooldownState,
      cooldown_until: effCooldownUntil,
      cooldown_policy_active: Boolean(cpol?.enabled),
      held_actions: heldActions,
      traffic_auto_freeze: trafficFreeze,
      dispatch_state: adoc.status === 'deferred'
        ? 'deferred_not_started'
        : (!ownedByStation
          ? `standby_assigned_to_${adoc.publish_station_id}`
          : (!loggedIn
            ? 'awaiting_account_binding'
            : (!dispatchAllowed
              ? `${effCooldownState}:${effCooldownReason}`
              : 'idle_ready'))),
      live_edits_verified_in_session: Number(activeSession.liveEditsVerified[aid] || 0),
      publishes_verified_in_session: Number(activeSession.publishesVerified[aid] || 0),
      prefetch_hits_in_session: Number(activeSession.prefetchHits[aid] || 0),
    };

    if (
      !['deferred', 'paused', 'planning'].includes(adoc.status)
      && ownedByStation
      && loggedIn
      && dispatchAllowed
    ) {
      const quota = evaluateDailyPublishQuota(adoc, {
        hubTodayCount: adoc?.hub_account_snapshot?.today_new_publish_count,
        localLedgerTodayCount: stats.todayCount,
        dailyCap: stagePol.dailyCap,
        warmupBlock,
        nowMs,
      });
      eligibleAccounts.push({
        aid,
        adoc: { ...adoc, bound: bRec },
        ledgerDoc,
        trafficFreeze,
        canPublishNew: quota.canPublishNew && !trafficFreeze.frozen,
        canRepublishDeleted: quota.canRepublishDeleted,
      });
    }
  }

  const baseKinds = Array.isArray(actionKindsFilter) && actionKindsFilter.length
    ? actionKindsFilter
    : ['republish_deleted', 'swap_video', 'swap_cover', 'swap_copy', 'publish_new', 'swap_carousel'];

  const executionResults = [];

  if (matrixProvider.client.configured && eligibleAccounts.length) {
    // Dispatch concurrently across isolated account Chrome profiles under per-account OS flock()
    const accountDispatchQueue = new PQueue({ concurrency: Math.max(1, eligibleAccounts.length) });
    const perAccountOutcomes = await Promise.all(eligibleAccounts.map(({ aid, adoc, ledgerDoc, trafficFreeze, canPublishNew, canRepublishDeleted }) => accountDispatchQueue.add(async () => {
      const pacingTargetMs = minWriteIntervalMs != null
        ? Number(minWriteIntervalMs)
        : (45_000 + Math.floor(Math.random() * 10_000));
      const lastWrite = Number(activeSession.lastWriteAtMs[aid] || 0);
      const lastEdit = Number(activeSession.lastEditAtMs[aid] || 0);
      const allowedKinds = baseKinds.filter((k) => {
        if (isActionHeldByCooldownPolicy(adoc.cooldown_policy, k, nowMs).held) return false;
        if (k === 'publish_new' && !canPublishNew) return false;
        if (k === 'republish_deleted' && !canRepublishDeleted) return false;
        if (evaluateEditQuotaBlock(adoc.cooldown_policy, { ledgerDoc, lastEditAtMs: lastEdit, nowMs, actionKind: k })) return false;
        if (guardMachine.isActionCircuitOpen(k).open) return false;
        return true;
      });
      if (pacingTargetMs > 0 && lastWrite > 0 && (nowMs - lastWrite) < pacingTargetMs) {
        accountsStatus[aid].dispatch_state = 'anti_risk_pacing_45_55s';
        // Overlap next episode bundle download from :18926 during the natural 45–55s anti-risk pacing window.
        triggerAccountPrefetch(aid, allowedKinds);
        return null;
      }

      if (!allowedKinds.length) {
        accountsStatus[aid].dispatch_state = adoc.cooldown_policy?.enabled
          ? (trafficFreeze?.frozen ? trafficFreeze.reason : 'cooldown_policy_held_idle')
          : ((canPublishNew || canRepublishDeleted) ? 'all_actions_circuit_open' : 'warmup_or_daily_cap_edits_only_idle');
        return null;
      }

      const localAcctLock = path.join(lockDir, `acct-${aid.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
      const lockPaths = useSharedPub03Locks ? [localAcctLock, pub03AccountFgLockPath(aid)] : [localAcctLock];

      let multiLock = null;
      try {
        multiLock = await acquireCanonicalMultiFlock(lockPaths, {
          timeoutMs: 250,
          pollMs: 50,
          ownerTag: `matrix-http:${aid}`,
        });
      } catch (err) {
        if (err instanceof FlockBusyError) {
          accountsStatus[aid].dispatch_state = 'account_chrome_lock_busy';
          return null;
        }
        throw err;
      }

      try {
        const lease = await matrixProvider.claimNextPublishLease({
          accountId: aid,
          actionKinds: allowedKinds,
          ttlSec: 600,
        });
        if (!lease) {
          accountsStatus[aid].dispatch_state = 'queue_idle';
          return null;
        }
        accountsStatus[aid].dispatch_state = `executing:${lease.action_kind}:${lease.episode_key}`;
        const res = await executeClaimedMatrixLease({
          lease,
          accountMeta: adoc,
          matrixProvider,
          guardMachine,
          controller,
          stateDir,
          lockDir,
          sessionState: activeSession,
          windowMode,
          dryRun,
          verifyCoverSsimFn,
          enablePostPublishHooks,
        });
        if (res?.prefetchHit) {
          activeSession.prefetchHits[aid] = Number(activeSession.prefetchHits[aid] || 0) + 1;
        }
        accountsStatus[aid].live_edits_verified_in_session = Number(activeSession.liveEditsVerified[aid] || 0);
        accountsStatus[aid].publishes_verified_in_session = Number(activeSession.publishesVerified[aid] || 0);
        accountsStatus[aid].prefetch_hits_in_session = Number(activeSession.prefetchHits[aid] || 0);
        accountsStatus[aid].dispatch_state = res.ok
          ? (res.fastFailedDeletedNote ? `sealed_deleted:${res.noteId}` : (res.retiredMediaKindMismatch ? `retired_early_video:${res.noteId}` : `verified:${lease.action_kind}:${res.noteId || 'dry_run'}`))
          : (res.skipped
            ? `skipped:${lease.action_kind}:${String(res.reason || 'ineligible').slice(0, 100)}`
            : `error:${lease.action_kind}:${String(res.error || res.reason || 'unknown').slice(0, 100)}`);
        triggerAccountPrefetch(aid, allowedKinds);
        return res;
      } finally {
        await multiLock.release();
      }
    })));

    for (const item of perAccountOutcomes) {
      if (item) executionResults.push(item);
    }
  }

  await matrixProvider.outbox.flushPending({ limit: 32 });
  const outboxPending = matrixProvider.outbox.pendingCount();

  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await atomicWriteJsonFile(countersFile, activeSession);

  await matrixProvider.client.sendNodeHeartbeat({
    role: 'publisher',
    capabilities: ['xhs_chrome', 'publisher', 'rednote_steward_daemon'],
    slots: {
      outbox_pending: outboxPending,
      publish_busy: executionResults.filter((r) => r.ok && !r.skipped).length,
      publish_profiles: Math.max(1, Object.keys(accountsStatus).length),
      chrome_profiles_running: chromeProfilesRunning,
      accounts_runtime: accountsStatus,
    },
    status: 'online',
  });

  const statusPayload = {
    schema: 'opl.pub03_unified_hub_status.v1',
    engine: 'rednote-steward-daemon',
    provider: 'matrix-http',
    station_id: 'PUB-03',
    concurrency_mode: 'per_account_isolated_parallel_v3_flock',
    host: os.hostname(),
    pid: process.pid,
    updated_at: nowIso,
    outbox_pending: outboxPending,
    quarantined_episodes: guardMachine.countQuarantinedEpisodes(),
    chrome_profiles_running: chromeProfilesRunning,
    executed_count: executionResults.length,
    executions: executionResults,
    accounts: accountsStatus,
  };

  if (!dryRun) {
    await atomicWriteJsonFile(path.join(runtimeDir, 'rednote_steward_daemon_status.json'), statusPayload);
    if (optionsShouldWritePrimaryStatus(accountFilter, actionKindsFilter)) {
      await atomicWriteJsonFile(path.join(runtimeDir, 'pub03_status.json'), statusPayload);
    }
  }
  return statusPayload;
}

function optionsShouldWritePrimaryStatus(accountFilter, actionKindsFilter) {
  return !accountFilter && (!Array.isArray(actionKindsFilter) || actionKindsFilter.length === 0);
}

export async function runDaemon(options = {}) {
  const providerName = String(options.provider || 'local-queue').trim().toLowerCase();
  if (!['local-queue', 'matrix-http'].includes(providerName)) {
    throw new Error(`Unsupported --provider "${providerName}"; expected local-queue or matrix-http`);
  }
  const shadowReconcile = Boolean(options['shadow-reconcile'] || options.shadowReconcile);
  const once = Boolean(options.once);
  const dryRun = Boolean(options['dry-run'] || options.dryRun);
  const openProfiles = Boolean(options['open-profiles'] || options.openProfiles);
  const intervalSec = Math.max(5, Number(options['interval-sec'] ?? options.intervalSec ?? 12) || 12);
  const maxSeconds = options['max-seconds'] != null ? Number(options['max-seconds']) : (options.maxSeconds ?? null);
  const accountFilter = options.account ? String(options.account).trim() : null;
  const actionKindsFilter = (options['action-kinds'] || options.actionKinds)
    ? String(options['action-kinds'] || options.actionKinds).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const accountsConfigPath = options['accounts-config'] || options.accountsConfig || null;

  const stewardHome = stateRoot();
  const runtimeDir = path.resolve(
    options['runtime-dir']
      || options.runtimeDir
      || process.env.OPL_PUB03_RUNTIME_ROOT
      || path.join(os.homedir(), 'xhs-ops-runtime'),
  );
  const stateDir = path.resolve(
    options['state-dir']
      || options.stateDir
      || process.env.OPL_STATE_DIR
      || path.join(os.homedir(), '.opl', 'autocast-state'),
  );
  const stageRoot = path.resolve(
    options['stage-root']
      || options.stageRoot
      || process.env.OPL_PUBLISH_STAGE_ROOT
      || '/tmp/opl-publish-stage',
  );

  const lockDir = path.join(stewardHome, 'locks');
  await fsp.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const daemonLockName = shadowReconcile
    ? 'rednote-steward-shadow.flock'
    : (once && (accountFilter || actionKindsFilter)
      ? `rednote-steward-once-${process.pid}.flock`
      : `rednote-steward-daemon-${providerName}.flock`);
  const daemonLock = await acquireKernelFlock(path.join(lockDir, daemonLockName), {
    nonBlocking: true,
    timeoutMs: 5000,
    ownerTag: `daemon:${providerName}${shadowReconcile ? ':shadow' : ''}`,
  });

  const guardDbPath = path.join(stewardHome, 'daemon-guard.sqlite');
  const guardMachine = new AccountSoftBlockStateMachine({ dbPath: guardDbPath });
  const controller = new Controller();
  controller.init();

  const startedAtMs = Date.now();
  let cycle = 0;
  let lastResult = null;
  let stopping = false;
  const sessionState = {
    liveEditsVerified: {},
    publishesVerified: {},
    lastWriteAtMs: {},
    lastEditAtMs: {},
  };
  const onSig = () => { stopping = true; };
  process.once('SIGTERM', onSig);
  process.once('SIGINT', onSig);

  try {
    if (providerName === 'local-queue') {
      const queueFile = options['queue-file'] || options.queueFile || path.join(stewardHome, 'local-queue.json');
      const localProvider = new LocalQueueTaskProvider({
        queueFile,
        receiptsFile: options['receipts-file'] || options.receiptsFile || null,
      });
      while (!stopping) {
        cycle += 1;
        lastResult = await runLocalQueueCycle({
          localProvider,
          guardMachine,
          controller,
          lockDir,
          dryRun,
        });
        if (once) return lastResult;
        if (maxSeconds != null && (Date.now() - startedAtMs) >= maxSeconds * 1000) return lastResult;
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
      return lastResult;
    }

    const matrixProvider = new MatrixHttpTaskProvider({
      apiUrl: options['state-api-url'] || options.stateApiUrl || null,
      artifactGatewayUrl: options['artifact-gateway-url'] || options.artifactGatewayUrl || null,
      bearerToken: options['bearer-token'] || options.bearerToken || null,
      outboxDbPath: options['outbox-db'] || options.outboxDb || null,
      stageRoot,
    });

    while (!stopping) {
      cycle += 1;
      if (shadowReconcile) {
        lastResult = await runShadowReconcileCycle({
          matrixProvider,
          runtimeDir,
          stateDir,
          accountsConfigPath,
          startedAtMs,
          cycleIndex: cycle,
        });
      } else {
        lastResult = await runPrimaryMatrixHttpCycle({
          matrixProvider,
          guardMachine,
          controller,
          runtimeDir,
          stateDir,
          lockDir,
          accountsConfigPath,
          accountFilter,
          actionKindsFilter,
          openProfiles,
          dryRun,
          windowMode: options.window || 'foreground',
          minWriteIntervalMs: once ? 0 : (options['min-interval-sec'] != null ? Number(options['min-interval-sec']) * 1000 : null),
          enablePostPublishHooks: !options['skip-post-hooks'],
          sessionState,
        });
      }
      if (once) return lastResult;
      if (maxSeconds != null && (Date.now() - startedAtMs) >= maxSeconds * 1000) return lastResult;
      await new Promise((r) => setTimeout(r, intervalSec * 1000));
    }
    return lastResult;
  } finally {
    process.removeListener('SIGTERM', onSig);
    process.removeListener('SIGINT', onSig);
    await daemonLock.release();
    if (once && daemonLockName.includes(`once-${process.pid}`)) {
      await fsp.rm(path.join(lockDir, daemonLockName), { force: true }).catch(() => {});
    }
  }
}
