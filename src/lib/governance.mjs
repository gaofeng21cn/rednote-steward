/**
 * First-class Account Warmup, Pacing, Cooldown & Risk Governance Engine for RedNote Steward.
 *
 * Keeps Xiaohongshu automation inside platform-safe velocity, diversity, edit-rate,
 * and post-warning cooldown boundaries across BOTH standalone CLI/MCP execution
 * (`controller.execute`) and multi-account daemon orchestration (`daemon.mjs`).
 */
import { getAccountPolicy, setAccountPolicy } from './catalog.mjs';
import { cstDateString } from './soft-block-cooldown.mjs';

export const GOVERNANCE_SCHEMA = 'rednote.governance_policy.v1';
const CST_OFFSET_MS = 8 * 3600 * 1000;
const EDIT_ACTION_KINDS = new Set(['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel']);
const ALL_COOLDOWN_HOLD_ACTIONS = Object.freeze([
  'publish_new',
  'swap_copy',
  'swap_cover',
  'republish_deleted',
  'swap_carousel',
  'original_backfill',
]);

export function parseIsoMsAny(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeSeriesFamilyBase(seriesId) {
  return String(seriesId || '')
    .trim()
    .toLowerCase()
    .replace(/_(?:papercut_theatre|paper_theatre|papercut_s\d+|paper_s\d+|theatre_s\d+|s\d+)$/i, '');
}

export function buildGovernancePreset(
  presetName = 'steady_healthy',
  { nowMs = Date.now(), cooldownDays = 7, allowActions = [], reason = '' } = {},
) {
  const key = String(presetName || 'steady_healthy').trim().toLowerCase();
  const startDateCst = cstDateString(nowMs);
  const allowedSet = new Set((Array.isArray(allowActions) ? allowActions : []).map((x) => String(x || '').trim()).filter(Boolean));

  if (key === 'unrestricted' || key === 'off') {
    return {
      schema: GOVERNANCE_SCHEMA,
      preset: 'unrestricted',
      enabled: false,
      daily_publish_quota_guard: 50,
      warmup_policy: { enabled: false },
      cooldown_policy: { enabled: false, action_holds: {} },
    };
  }

  if (key === 'new_account_warmup') {
    return {
      schema: GOVERNANCE_SCHEMA,
      preset: 'new_account_warmup',
      enabled: true,
      daily_publish_quota_guard: 3,
      warmup_policy: {
        enabled: true,
        started_at: startDateCst,
        phase: 'new_account_warmup',
        allowed_hours_cst: [8, 22],
        min_publish_interval_sec: 14400,
        ramp_stages: [
          { days: 'D1-D7', day_offset_start: 0, day_offset_end: 6, daily_cap: 0, min_publish_interval_sec: 28800, mount_collections: false, goal: '静默养号期：零发布零批改，保持正常阅读浏览画像' },
          { days: 'D8-D14', day_offset_start: 7, day_offset_end: 13, daily_cap: 1, min_publish_interval_sec: 28800, mount_collections: false, goal: '冷启动首周：白天单篇差异化内容试探' },
          { days: 'D15-D21', day_offset_start: 14, day_offset_end: 20, daily_cap: 2, min_publish_interval_sec: 14400, mount_collections: true, goal: '稳步爬坡期：每日最多 2 篇、间隔 >=4h' },
          { days: 'D22+', day_offset_start: 21, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天错峰、跨系列打散' },
        ],
      },
      cooldown_policy: {
        enabled: true,
        reason: reason || 'new_account_warmup_guardrails',
        action_holds: {},
        daily_edit_quota_guard: 2,
        min_edit_interval_sec: 3600,
        max_same_series_per_day: 1,
        min_distinct_series_gap: 5,
        twin_series_cooldown_days: 30,
        auto_freeze_median_views_24h: 20,
        auto_freeze_exposure_wow_pct: -35,
      },
    };
  }

  if (key === 'post_warning_cooldown') {
    const days = Math.max(1, Math.min(30, Math.trunc(Number(cooldownDays) || 7)));
    const holdUntilMs = nowMs + days * 86_400_000;
    const holdDateCst = cstDateString(holdUntilMs);
    const holdUntilIso = `${holdDateCst}T23:59:59+08:00`;
    const actionHolds = {};
    for (const act of ALL_COOLDOWN_HOLD_ACTIONS) {
      if (!allowedSet.has(act)) actionHolds[act] = holdUntilIso;
    }
    return {
      schema: GOVERNANCE_SCHEMA,
      preset: 'post_warning_cooldown',
      enabled: true,
      daily_publish_quota_guard: 2,
      warmup_policy: {
        enabled: true,
        started_at: startDateCst,
        phase: 'post_warning_cooldown_and_safe_ramp',
        allowed_hours_cst: [8, 22],
        min_publish_interval_sec: 14400,
        ramp_stages: [
          { days: `D1-D${days}`, day_offset_start: 0, day_offset_end: days - 1, daily_cap: 0, min_publish_interval_sec: 28800, mount_collections: false, goal: '警告后联合冷静期：零新发零批改，禁批量删帖与刷申诉' },
          { days: `D${days + 1}-D${days + 7}`, day_offset_start: days, day_offset_end: days + 6, daily_cap: 1, min_publish_interval_sec: 28800, mount_collections: true, goal: '恢复观察期：白天单篇高差异化内容验证自然流量回暖' },
          { days: `D${days + 8}-D${days + 14}`, day_offset_start: days + 7, day_offset_end: days + 13, daily_cap: 2, min_publish_interval_sec: 14400, mount_collections: true, goal: '稳态爬坡期：每日最多 2 篇、间隔 >=4h、跨系列打散' },
          { days: `D${days + 15}+`, day_offset_start: days + 14, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天错峰、绝不零点脉冲连发' },
        ],
      },
      cooldown_policy: {
        enabled: true,
        reason: reason || `post_warning_${days}d_cooldown`,
        action_holds: actionHolds,
        daily_edit_quota_guard: 5,
        min_edit_interval_sec: 1800,
        max_same_series_per_day: 1,
        min_distinct_series_gap: 5,
        twin_series_cooldown_days: 30,
        auto_freeze_median_views_24h: 20,
        auto_freeze_exposure_wow_pct: -35,
      },
    };
  }

  if (key === 'steady_healthy') {
    return {
      schema: GOVERNANCE_SCHEMA,
      preset: 'steady_healthy',
      enabled: true,
      daily_publish_quota_guard: 3,
      warmup_policy: {
        enabled: true,
        started_at: startDateCst,
        phase: 'steady_healthy',
        allowed_hours_cst: [8, 22],
        min_publish_interval_sec: 14400,
        ramp_stages: [
          { days: 'D1+', day_offset_start: 0, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天 08:00-22:00、间隔 >=4h、跨系列打散' },
        ],
      },
      cooldown_policy: {
        enabled: true,
        reason: reason || 'steady_healthy_anti_risk_pacing',
        action_holds: {},
        daily_edit_quota_guard: 5,
        min_edit_interval_sec: 1800,
        max_same_series_per_day: 1,
        min_distinct_series_gap: 5,
        twin_series_cooldown_days: 30,
        auto_freeze_median_views_24h: 20,
        auto_freeze_exposure_wow_pct: -35,
      },
    };
  }

  throw new Error(`Unsupported governance preset "${presetName}"; expected new_account_warmup, steady_healthy, post_warning_cooldown, or unrestricted`);
}

export function listGovernancePresets() {
  return [
    {
      id: 'new_account_warmup',
      label: '新号渐进养号',
      summary: 'D1-D7 静默 → D8-D14 每日 1 篇 → D15-D21 每日 2 篇 → D22+ 每日 <=3 篇；编辑上限 2 条/日、间隔 >=1h。',
    },
    {
      id: 'steady_healthy',
      label: '健康稳态运营',
      summary: '每日 <=3 篇、白天 08:00-22:00、间隔 >=4h；同系列每日 <=1 篇、跨系列间隔 >=5、姊妹系列 30 天冷静期；编辑上限 5 条/日、间隔 >=30m。',
    },
    {
      id: 'post_warning_cooldown',
      label: '警告后联合冷静期',
      summary: '冻结 6 类高敏写入（默认 7 天，可放行指定收口动作），解冻后 1→2→<=3 篇/日渐进恢复；附带流量骤降自动熔断。',
    },
    {
      id: 'unrestricted',
      label: '无限制（仅测试/显式覆盖）',
      summary: '关闭本地治理闸门（仍受平台端与状态中枢策略约束）。',
    },
  ];
}

export function resolveWarmupStagePolicy(accountConfig = {}, nowMs = Date.now()) {
  const wp = accountConfig?.warmup_policy;
  const rawBaseCap = accountConfig?.platforms?.xiaohongshu?.daily_publish_quota_guard ?? accountConfig?.dailyQuotaGuard;
  const baseCap = (rawBaseCap !== undefined && rawBaseCap !== null && rawBaseCap !== '' && Number.isFinite(Number(rawBaseCap)))
    ? Math.max(0, Math.trunc(Number(rawBaseCap)))
    : 50;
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
  const cpol = accountConfig?.cooldown_policy || null;
  const rawRepubOverride = cpol?.enabled ? cpol?.republish_deleted_daily_cap : null;
  const repubOverrideCap = (rawRepubOverride !== undefined && rawRepubOverride !== null && Number.isFinite(Number(rawRepubOverride)))
    ? Math.max(0, Math.trunc(Number(rawRepubOverride)))
    : 0;
  const repubHeld = isActionHeldByCooldownPolicy(cpol, 'republish_deleted', nowMs).held;
  const repubOverrideActive = Boolean(cpol?.enabled && !repubHeld && repubOverrideCap > 0);
  const wp = accountConfig?.warmup_policy || null;
  const allowedRange = (Array.isArray(wp?.allowed_hours_cst) && wp.allowed_hours_cst.length === 2)
    ? wp.allowed_hours_cst.map(Number)
    : [8, 22];
  const inQuietHours = !(cstHour >= allowedRange[0] && cstHour < allowedRange[1]);
  const republishDeletedCap = repubOverrideActive ? Math.max(resolvedCap, repubOverrideCap) : resolvedCap;
  const canRepublishDeleted = repubOverrideActive
    ? (!inQuietHours && effectiveTodayCount < republishDeletedCap)
    : (warmupBlock === null && effectiveTodayCount < republishDeletedCap);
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
    republishOverrideActive: repubOverrideActive,
    canPublishNew: warmupBlock === null && effectiveTodayCount < publishNewCap,
    canRepublishDeleted,
  };
}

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

export function evaluatePublishDiversityGuard({
  recentSeries = [],
  recentPublished = [],
  candidateSeriesId = '',
  todaySameSeriesCount = 0,
  cooldownPolicy = null,
  nowMs = Date.now(),
} = {}) {
  if (!cooldownPolicy || typeof cooldownPolicy !== 'object' || !cooldownPolicy.enabled) {
    return { blocked: false, code: null, reason: null };
  }
  const cand = String(candidateSeriesId || '').trim();
  if (!cand) return { blocked: false, code: null, reason: null };

  const maxSame = Number(cooldownPolicy.max_same_series_per_day ?? 0);
  if (Number.isFinite(maxSame) && maxSame > 0 && todaySameSeriesCount >= maxSame) {
    return {
      blocked: true,
      code: 'diversity_same_series_daily_cap',
      reason: `Series "${cand}" already published ${todaySameSeriesCount} time(s) today (cap ${maxSame})`,
    };
  }

  const gapN = Math.max(0, Math.trunc(Number(cooldownPolicy.min_distinct_series_gap ?? 0) || 0));
  if (gapN > 0 && Array.isArray(recentSeries) && recentSeries.length > 0) {
    const window = recentSeries.slice(0, gapN).map((s) => String(s || '').trim()).filter(Boolean);
    if (window.includes(cand)) {
      return {
        blocked: true,
        code: 'diversity_min_series_gap',
        reason: `Series "${cand}" appeared in the last ${gapN} published item(s)`,
      };
    }
  }

  const twinDays = Math.max(0, Number(cooldownPolicy.twin_series_cooldown_days ?? 0) || 0);
  const candBase = normalizeSeriesFamilyBase(cand);
  if (twinDays > 0 && candBase && Array.isArray(recentPublished) && recentPublished.length > 0) {
    const cutoffMs = nowMs - twinDays * 86_400_000;
    for (const item of recentPublished) {
      const otherSid = String(item?.series_id || item?.seriesId || '').trim();
      if (!otherSid || otherSid === cand) continue;
      if (normalizeSeriesFamilyBase(otherSid) !== candBase) continue;
      const ts = parseIsoMsAny(item?.published_at || item?.publishedAt || item?.created_at);
      if (ts !== null && ts >= cutoffMs && ts <= nowMs) {
        return {
          blocked: true,
          code: 'diversity_twin_series_cooldown',
          reason: `Twin series "${otherSid}" shares base "${candBase}" within ${twinDays}d cooldown`,
        };
      }
    }
  }
  return { blocked: false, code: null, reason: null };
}

export function evaluateGovernancePreflight({
  accountConfig = {},
  actionKind = 'publish_new',
  ledgerDoc = null,
  metricsDoc = null,
  hubTodayCount = null,
  localLedgerTodayCount = 0,
  latestPublishedMs = null,
  lastEditAtMs = 0,
  candidateSeriesId = '',
  recentSeries = [],
  recentPublished = [],
  todaySameSeriesCount = 0,
  nowMs = Date.now(),
} = {}) {
  const cpol = accountConfig?.cooldown_policy || null;
  const actionHold = isActionHeldByCooldownPolicy(cpol, actionKind, nowMs);
  const warmupStage = resolveWarmupStagePolicy(accountConfig, nowMs);
  const warmupBlock = actionKind === 'publish_new' || actionKind === 'republish_deleted'
    ? evaluateWarmupPublishBlock(accountConfig, { latestPublishedMs, nowMs })
    : null;
  const publishQuota = evaluateDailyPublishQuota(accountConfig, {
    hubTodayCount,
    localLedgerTodayCount,
    dailyCap: warmupStage.dailyCap,
    warmupBlock,
    nowMs,
  });
  const editBlock = evaluateEditQuotaBlock(cpol, { ledgerDoc, lastEditAtMs, nowMs, actionKind });
  const trafficFreeze = evaluateTrafficAutoFreeze(cpol, { metricsDoc, nowMs });
  const diversityBlock = actionKind === 'publish_new'
    ? evaluatePublishDiversityGuard({
        recentSeries,
        recentPublished,
        candidateSeriesId,
        todaySameSeriesCount,
        cooldownPolicy: cpol,
        nowMs,
      })
    : { blocked: false, code: null, reason: null };

  if (actionHold.held) {
    return { allowed: false, code: 'cooldown_action_held', reason: `${actionHold.reason} (until ${actionHold.until})`, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (actionKind === 'publish_new' && trafficFreeze.frozen) {
    return { allowed: false, code: 'traffic_auto_freeze', reason: trafficFreeze.reason, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (actionKind === 'publish_new' && warmupBlock) {
    return { allowed: false, code: warmupBlock, reason: `Blocked by warmup pacing: ${warmupBlock}`, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (actionKind === 'publish_new' && !publishQuota.canPublishNew) {
    return { allowed: false, code: 'daily_publish_quota_reached', reason: `Daily publish quota reached (${publishQuota.effectiveTodayCount}/${publishQuota.publishNewCap})`, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (actionKind === 'republish_deleted' && !publishQuota.canRepublishDeleted) {
    return { allowed: false, code: warmupBlock || 'daily_publish_quota_reached', reason: `Republish quota/warmup blocked (${publishQuota.effectiveTodayCount}/${publishQuota.republishDeletedCap})`, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (editBlock) {
    return { allowed: false, code: editBlock, reason: `Blocked by edit pacing guard: ${editBlock}`, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  if (diversityBlock.blocked) {
    return { allowed: false, code: diversityBlock.code, reason: diversityBlock.reason, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  }
  return { allowed: true, code: null, reason: null, warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
}

export function getStoredGovernancePolicy(db, { account, accountUserId }) {
  if (!db) return null;
  const res = getAccountPolicy(db, { accountUserId });
  const gov = res?.policy?.governance;
  if (!gov || typeof gov !== 'object') return null;
  return {
    ...gov,
    account: res.policy.account || account || null,
    accountUserId,
    updatedAt: res.policy.updatedAt || null,
  };
}

export function saveStoredGovernancePolicy(db, { account, accountUserId, governance }) {
  if (!governance || typeof governance !== 'object' || Array.isArray(governance)) {
    throw new Error('governance policy must be a JSON object');
  }
  const existing = getAccountPolicy(db, { accountUserId })?.policy || {};
  const merged = {
    ...existing,
    governance: {
      schema: GOVERNANCE_SCHEMA,
      ...governance,
    },
  };
  delete merged.account;
  delete merged.accountUserId;
  delete merged.updatedAt;
  setAccountPolicy(db, { account, accountUserId, policy: merged });
  return getStoredGovernancePolicy(db, { account, accountUserId });
}

export function activateCooldownForAccount(
  db,
  { account, accountUserId, days = 7, reason = '', allowActions = [], nowMs = Date.now() },
) {
  const existing = getStoredGovernancePolicy(db, { account, accountUserId });
  const preset = buildGovernancePreset('post_warning_cooldown', {
    nowMs,
    cooldownDays: days,
    allowActions,
    reason: reason || `operator_cooldown_${days}d`,
  });
  const merged = {
    ...(existing || {}),
    schema: GOVERNANCE_SCHEMA,
    preset: 'post_warning_cooldown',
    enabled: true,
    daily_publish_quota_guard: preset.daily_publish_quota_guard,
    warmup_policy: preset.warmup_policy,
    cooldown_policy: preset.cooldown_policy,
  };
  return saveStoredGovernancePolicy(db, { account, accountUserId, governance: merged });
}
