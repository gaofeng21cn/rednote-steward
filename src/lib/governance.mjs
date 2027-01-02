import { getAccountPolicy, setAccountPolicy } from './catalog.mjs';
import { cstDateString } from './soft-block-cooldown.mjs';

export const GOVERNANCE_SCHEMA = 'rednote.governance_policy.v1';
const CST_OFFSET_MS = 8 * 3600 * 1000;
const EDIT_KINDS = new Set(['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel']);
const HOLD_ACTIONS = Object.freeze(['publish_new', 'swap_copy', 'swap_cover', 'republish_deleted', 'swap_carousel', 'original_backfill']);
const BASE_COOL = { max_same_series_per_day: 1, min_distinct_series_gap: 5, twin_series_cooldown_days: 30, auto_freeze_median_views_24h: 20, auto_freeze_exposure_wow_pct: -35 };

export const parseIsoMsAny = (v) => { const ms = v ? Date.parse(String(v).trim()) : NaN; return Number.isFinite(ms) ? ms : null; };
export const normalizeSeriesFamilyBase = (sid) => String(sid || '').trim().toLowerCase().replace(/_(?:papercut_theatre|paper_theatre|papercut_s\d+|paper_s\d+|theatre_s\d+|s\d+)$/i, '');
const cstHourOf = (ms) => new Date(ms + CST_OFFSET_MS).getUTCHours();

export function buildGovernancePreset(presetName = 'steady_healthy', { nowMs = Date.now(), cooldownDays = 7, allowActions = [], reason = '' } = {}) {
  const key = String(presetName || 'steady_healthy').trim().toLowerCase();
  const started_at = cstDateString(nowMs);
  if (key === 'unrestricted' || key === 'off') return { schema: GOVERNANCE_SCHEMA, preset: 'unrestricted', enabled: false, daily_publish_quota_guard: 50, warmup_policy: { enabled: false }, cooldown_policy: { enabled: false, action_holds: {} } };
  if (key === 'new_account_warmup') return {
    schema: GOVERNANCE_SCHEMA, preset: key, enabled: true, daily_publish_quota_guard: 3,
    warmup_policy: { enabled: true, started_at, phase: key, allowed_hours_cst: [8, 22], min_publish_interval_sec: 14400, ramp_stages: [
      { days: 'D1-D7', day_offset_start: 0, day_offset_end: 6, daily_cap: 0, min_publish_interval_sec: 28800, mount_collections: false, goal: '静默养号期：零发布零批改，保持正常阅读浏览画像' },
      { days: 'D8-D14', day_offset_start: 7, day_offset_end: 13, daily_cap: 1, min_publish_interval_sec: 28800, mount_collections: false, goal: '冷启动首周：白天单篇差异化内容试探' },
      { days: 'D15-D21', day_offset_start: 14, day_offset_end: 20, daily_cap: 2, min_publish_interval_sec: 14400, mount_collections: true, goal: '稳步爬坡期：每日最多 2 篇、间隔 >=4h' },
      { days: 'D22+', day_offset_start: 21, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天错峰、跨系列打散' },
    ] },
    cooldown_policy: { enabled: true, reason: reason || 'new_account_warmup_guardrails', action_holds: {}, daily_edit_quota_guard: 2, min_edit_interval_sec: 3600, ...BASE_COOL },
  };
  if (key === 'post_warning_cooldown') {
    const days = Math.max(1, Math.min(30, Math.trunc(Number(cooldownDays) || 7)));
    const allowed = new Set((Array.isArray(allowActions) ? allowActions : []).map((x) => String(x || '').trim()).filter(Boolean));
    const until = `${cstDateString(nowMs + days * 86_400_000)}T23:59:59+08:00`;
    return {
      schema: GOVERNANCE_SCHEMA, preset: key, enabled: true, daily_publish_quota_guard: 2,
      warmup_policy: { enabled: true, started_at, phase: 'post_warning_cooldown_and_safe_ramp', allowed_hours_cst: [8, 22], min_publish_interval_sec: 14400, ramp_stages: [
        { days: `D1-D${days}`, day_offset_start: 0, day_offset_end: days - 1, daily_cap: 0, min_publish_interval_sec: 28800, mount_collections: false, goal: '警告后联合冷静期：零新发零批改，禁批量删帖与刷申诉' },
        { days: `D${days + 1}-D${days + 7}`, day_offset_start: days, day_offset_end: days + 6, daily_cap: 1, min_publish_interval_sec: 28800, mount_collections: true, goal: '恢复观察期：白天单篇高差异化内容验证自然流量回暖' },
        { days: `D${days + 8}-D${days + 14}`, day_offset_start: days + 7, day_offset_end: days + 13, daily_cap: 2, min_publish_interval_sec: 14400, mount_collections: true, goal: '稳态爬坡期：每日最多 2 篇、间隔 >=4h、跨系列打散' },
        { days: `D${days + 15}+`, day_offset_start: days + 14, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天错峰、绝不零点脉冲连发' },
      ] },
      cooldown_policy: { enabled: true, reason: reason || `post_warning_${days}d_cooldown`, action_holds: Object.fromEntries(HOLD_ACTIONS.filter((a) => !allowed.has(a)).map((a) => [a, until])), daily_edit_quota_guard: 5, min_edit_interval_sec: 1800, ...BASE_COOL },
    };
  }
  if (key === 'steady_healthy') return {
    schema: GOVERNANCE_SCHEMA, preset: key, enabled: true, daily_publish_quota_guard: 3,
    warmup_policy: { enabled: true, started_at, phase: key, allowed_hours_cst: [8, 22], min_publish_interval_sec: 14400, ramp_stages: [{ days: 'D1+', day_offset_start: 0, day_offset_end: null, daily_cap: 3, min_publish_interval_sec: 14400, mount_collections: true, goal: '长期健康稳态：每日 <=3 篇、白天 08:00-22:00、间隔 >=4h、跨系列打散' }] },
    cooldown_policy: { enabled: true, reason: reason || 'steady_healthy_anti_risk_pacing', action_holds: {}, daily_edit_quota_guard: 5, min_edit_interval_sec: 1800, ...BASE_COOL },
  };
  throw new Error(`Unsupported governance preset "${presetName}"; expected new_account_warmup, steady_healthy, post_warning_cooldown, or unrestricted`);
}

export const listGovernancePresets = () => [
  { id: 'new_account_warmup', label: '新号渐进养号', summary: 'D1-D7 静默 → D8-D14 每日 1 篇 → D15-D21 每日 2 篇 → D22+ 每日 <=3 篇；编辑上限 2 条/日、间隔 >=1h。' },
  { id: 'steady_healthy', label: '健康稳态运营', summary: '每日 <=3 篇、白天 08:00-22:00、间隔 >=4h；同系列每日 <=1 篇、跨系列间隔 >=5、姊妹系列 30 天冷静期；编辑上限 5 条/日、间隔 >=30m。' },
  { id: 'post_warning_cooldown', label: '警告后联合冷静期', summary: '冻结 6 类高敏写入（默认 7 天，可放行指定收口动作），解冻后 1→2→<=3 篇/日渐进恢复；附带流量骤降自动熔断。' },
  { id: 'unrestricted', label: '无限制（仅测试/显式覆盖）', summary: '关闭本地治理闸门（仍受平台端与状态中枢策略约束）。' },
];

export function resolveWarmupStagePolicy(cfg = {}, nowMs = Date.now()) {
  const wp = cfg?.warmup_policy, rawCap = cfg?.platforms?.xiaohongshu?.daily_publish_quota_guard ?? cfg?.dailyQuotaGuard;
  const baseCap = rawCap != null && rawCap !== '' && Number.isFinite(Number(rawCap)) ? Math.max(0, Math.trunc(Number(rawCap))) : 50;
  if (!wp?.enabled) return { enabled: false, days: 'off', dayOffset: null, dailyCap: baseCap, minPublishIntervalSec: 0, mountCollections: true };
  const sMs = wp.started_at ? Date.parse(`${String(wp.started_at).slice(0, 10)}T00:00:00Z`) : NaN;
  const cMs = Date.parse(`${cstDateString(nowMs)}T00:00:00Z`);
  const dayOffset = Number.isFinite(sMs) && Number.isFinite(cMs) ? Math.max(0, Math.floor((cMs - sMs) / 86_400_000)) : 0;
  const defGap = Number(wp.min_publish_interval_sec) || 0;
  const matched = (wp.ramp_stages || []).find((s) => {
    if (!s || typeof s !== 'object') return false;
    let lo = 0, hi = null;
    if (s.day_offset_start != null) { lo = Number(s.day_offset_start); hi = s.day_offset_end != null ? Number(s.day_offset_end) : null; }
    else { const m = /^D(\d+)(?:-D(\d+)|\+)?$/i.exec(String(s.days || '').trim()); if (!m) return false; lo = Math.max(0, Number(m[1]) - 1); hi = m[2] ? Number(m[2]) - 1 : null; }
    return dayOffset >= lo && (hi === null || dayOffset <= hi);
  });
  return matched
    ? { enabled: true, days: String(matched.days || `D${dayOffset + 1}`), dayOffset, dailyCap: matched.daily_cap != null ? Number(matched.daily_cap) : baseCap, minPublishIntervalSec: matched.min_publish_interval_sec != null ? Number(matched.min_publish_interval_sec) : defGap, mountCollections: matched.mount_collections != null ? Boolean(matched.mount_collections) : dayOffset >= 7 }
    : { enabled: true, days: `D${dayOffset + 1}`, dayOffset, dailyCap: baseCap, minPublishIntervalSec: defGap, mountCollections: dayOffset >= 7 };
}

export function evaluateWarmupPublishBlock(cfg = {}, { latestPublishedMs = null, nowMs = Date.now() } = {}) {
  const wp = cfg?.warmup_policy;
  if (!wp?.enabled) return null;
  const stage = resolveWarmupStagePolicy(cfg, nowMs);
  if (stage.dailyCap <= 0) return 'warmup_silent_seed_active';
  if (Array.isArray(wp.allowed_hours_cst) && wp.allowed_hours_cst.length === 2) {
    const [s, e] = wp.allowed_hours_cst.map(Number), h = cstHourOf(nowMs);
    if (!(h >= s && h < e)) return `warmup_quiet_hours_until_${String(s).padStart(2, '0')}_00_cst`;
  }
  return (stage.minPublishIntervalSec > 0 && Number.isFinite(latestPublishedMs) && nowMs >= latestPublishedMs && (nowMs - latestPublishedMs) / 1000 < stage.minPublishIntervalSec) ? 'warmup_interval_guard_active' : null;
}

export function isActionHeldByCooldownPolicy(cp, actionKind, nowMs = Date.now()) {
  if (!cp || typeof cp !== 'object' || !cp.enabled) return { held: false, until: null, reason: null };
  for (const [raw, fallback] of [[cp.write_hold_until, 'write_hold_active'], [cp.action_holds?.[actionKind], `action_hold:${actionKind}`]]) {
    const ms = parseIsoMsAny(raw);
    if (ms !== null && ms > nowMs) return { held: true, until: String(raw), reason: String(cp.reason || fallback) };
  }
  return { held: false, until: null, reason: null };
}

export function evaluateDailyPublishQuota(cfg = {}, { hubTodayCount = null, localLedgerTodayCount = 0, dailyCap = null, warmupBlock = null, nowMs = Date.now() } = {}) {
  const cap = Math.max(0, Math.trunc(Number(dailyCap ?? resolveWarmupStagePolicy(cfg, nowMs).dailyCap) || 0));
  const hub = Math.max(0, Math.trunc(Number(hubTodayCount ?? cfg?.hub_account_snapshot?.today_new_publish_count ?? 0) || 0));
  const local = Math.max(0, Math.trunc(Number(localLedgerTodayCount || 0) || 0));
  const eff = Math.max(hub, local);
  const rawRes = cfg?.platforms?.xiaohongshu?.republish_daily_reserve ?? cfg?.republish_daily_reserve ?? cfg?.republishDailyReserve ?? cfg?.hub_account_snapshot?.republish_daily_reserve;
  const baseReserve = rawRes != null && Number.isFinite(Number(rawRes)) ? Math.max(0, Math.min(cap, Math.trunc(Number(rawRes)))) : (cap >= 20 ? 5 : 0);
  const h = cstHourOf(nowMs), released = h >= 22, publishNewCap = Math.max(0, cap - (released ? 0 : baseReserve));
  const cp = cfg?.cooldown_policy || null, repCapRaw = cp?.enabled ? cp?.republish_deleted_daily_cap : null;
  const repCap = repCapRaw != null && Number.isFinite(Number(repCapRaw)) ? Math.max(0, Math.trunc(Number(repCapRaw))) : 0;
  const repActive = Boolean(cp?.enabled && !isActionHeldByCooldownPolicy(cp, 'republish_deleted', nowMs).held && repCap > 0);
  const [lo, hi] = Array.isArray(cfg?.warmup_policy?.allowed_hours_cst) && cfg.warmup_policy.allowed_hours_cst.length === 2 ? cfg.warmup_policy.allowed_hours_cst.map(Number) : [8, 22];
  const republishDeletedCap = repActive ? Math.max(cap, repCap) : cap;
  return {
    dailyCap: cap, hubTodayCount: hub, localLedgerTodayCount: local, effectiveTodayCount: eff, baseReserve, activeReserve: released ? 0 : baseReserve,
    reserveReleasedAfter22Cst: released, publishNewCap, republishDeletedCap, republishOverrideActive: repActive,
    canPublishNew: warmupBlock === null && eff < publishNewCap,
    canRepublishDeleted: (repActive ? (h >= lo && h < hi) : warmupBlock === null) && eff < republishDeletedCap,
  };
}

export function evaluateEditQuotaBlock(cp, { ledgerDoc = null, lastEditAtMs = 0, nowMs = Date.now(), actionKind = '' } = {}) {
  if (!cp?.enabled || !EDIT_KINDS.has(String(actionKind || ''))) return null;
  const effAfter = parseIsoMsAny(cp.edit_quota_effective_after);
  if (effAfter !== null && nowMs < effAfter) return null;
  const today = cstDateString(nowMs);
  let editsToday = 0, latestMs = 0;
  for (const r of Array.isArray(ledgerDoc?.rows) ? ledgerDoc.rows : []) {
    const ms = parseIsoMsAny(r?.upgraded_at || r?.remastered_at);
    if (ms === null) continue;
    if (cstDateString(ms) === today) editsToday += 1;
    if (ms > latestMs) latestMs = ms;
  }
  const lastMs = Math.max(latestMs, Number(lastEditAtMs || 0) || 0), minIv = Number(cp.min_edit_interval_sec ?? 0);
  if (Number.isFinite(minIv) && minIv > 0 && lastMs > 0 && nowMs >= lastMs && nowMs - lastMs < minIv * 1000) return 'cooldown_edit_interval_guard';
  if (cp.daily_edit_quota_guard != null && cp.daily_edit_quota_guard !== '' && editsToday >= Math.max(0, Math.trunc(Number(cp.daily_edit_quota_guard)))) return 'cooldown_daily_edit_quota_reached';
  return null;
}

export function evaluateTrafficAutoFreeze(cp, { metricsDoc = null, nowMs = Date.now() } = {}) {
  const empty = { frozen: false, reason: null, medianViews24h: null, exposureWowPct: null };
  if (!cp?.enabled || !metricsDoc || typeof metricsDoc !== 'object') return empty;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const exposureWowPct = num(metricsDoc.exposure_wow_pct ?? metricsDoc.summary?.exposure_wow_pct);
  let medianViews24h = num(metricsDoc.median_views_24h ?? metricsDoc.summary?.median_views_24h);
  if (medianViews24h === null) {
    const raw = metricsDoc.rows ?? metricsDoc.notes ?? metricsDoc.items ?? [];
    const views = (Array.isArray(raw) ? raw : Object.values(raw || {})).map((r) => {
      const pub = String(r?.published_at || r?.created_at || '').trim();
      const ms = pub ? Date.parse(pub.includes('T') ? pub : `${pub.slice(0, 16).replace(' ', 'T')}:00+08:00`) : NaN;
      return (Number.isFinite(ms) && ms >= nowMs - 72 * 3600_000 && ms <= nowMs) ? num(r?.views ?? r?.read_count ?? r?.view_count) : null;
    }).filter((x) => x !== null).sort((a, b) => a - b);
    if (views.length >= 3) { const m = Math.floor(views.length / 2); medianViews24h = views.length % 2 ? views[m] : (views[m - 1] + views[m]) / 2; }
  }
  const wowT = num(cp.auto_freeze_exposure_wow_pct), medT = num(cp.auto_freeze_median_views_24h);
  if (wowT !== null && exposureWowPct !== null && exposureWowPct <= wowT) return { frozen: true, reason: `traffic_auto_freeze:exposure_wow_${exposureWowPct}pct`, medianViews24h, exposureWowPct };
  if (medT !== null && medianViews24h !== null && medianViews24h <= medT) return { frozen: true, reason: `traffic_auto_freeze:median_views_${medianViews24h}`, medianViews24h, exposureWowPct };
  return { frozen: false, reason: null, medianViews24h, exposureWowPct };
}

export function evaluatePublishDiversityGuard({ recentSeries = [], recentPublished = [], candidateSeriesId = '', todaySameSeriesCount = 0, cooldownPolicy = null, nowMs = Date.now() } = {}) {
  const ok = { blocked: false, code: null, reason: null }, cand = String(candidateSeriesId || '').trim();
  if (!cooldownPolicy?.enabled || !cand) return ok;
  const maxSame = Number(cooldownPolicy.max_same_series_per_day ?? 0);
  if (maxSame > 0 && todaySameSeriesCount >= maxSame) return { blocked: true, code: 'diversity_same_series_daily_cap', reason: `Series "${cand}" already published ${todaySameSeriesCount} time(s) today (cap ${maxSame})` };
  const gapN = Math.max(0, Math.trunc(Number(cooldownPolicy.min_distinct_series_gap ?? 0) || 0));
  if (gapN > 0 && recentSeries.slice(0, gapN).map((s) => String(s || '').trim()).includes(cand)) return { blocked: true, code: 'diversity_min_series_gap', reason: `Series "${cand}" appeared in the last ${gapN} published item(s)` };
  const twinDays = Math.max(0, Number(cooldownPolicy.twin_series_cooldown_days ?? 0) || 0), base = normalizeSeriesFamilyBase(cand);
  if (twinDays > 0 && base) {
    const twin = recentPublished.find((it) => {
      const o = String(it?.series_id || it?.seriesId || '').trim(), ts = parseIsoMsAny(it?.published_at || it?.publishedAt || it?.created_at);
      return o && o !== cand && normalizeSeriesFamilyBase(o) === base && ts !== null && ts >= nowMs - twinDays * 86_400_000 && ts <= nowMs;
    });
    if (twin) return { blocked: true, code: 'diversity_twin_series_cooldown', reason: `Twin series "${twin.series_id || twin.seriesId}" shares base "${base}" within ${twinDays}d cooldown` };
  }
  return ok;
}

export function evaluateGovernancePreflight({ accountConfig = {}, actionKind = 'publish_new', ledgerDoc = null, metricsDoc = null, hubTodayCount = null, localLedgerTodayCount = 0, latestPublishedMs = null, lastEditAtMs = 0, candidateSeriesId = '', recentSeries = [], recentPublished = [], todaySameSeriesCount = 0, nowMs = Date.now() } = {}) {
  const cpol = accountConfig?.cooldown_policy || null;
  const actionHold = isActionHeldByCooldownPolicy(cpol, actionKind, nowMs);
  const warmupStage = resolveWarmupStagePolicy(accountConfig, nowMs);
  const warmupBlock = ['publish_new', 'republish_deleted'].includes(actionKind) ? evaluateWarmupPublishBlock(accountConfig, { latestPublishedMs, nowMs }) : null;
  const publishQuota = evaluateDailyPublishQuota(accountConfig, { hubTodayCount, localLedgerTodayCount, dailyCap: warmupStage.dailyCap, warmupBlock, nowMs });
  const editBlock = evaluateEditQuotaBlock(cpol, { ledgerDoc, lastEditAtMs, nowMs, actionKind });
  const trafficFreeze = evaluateTrafficAutoFreeze(cpol, { metricsDoc, nowMs });
  const diversityBlock = actionKind === 'publish_new' ? evaluatePublishDiversityGuard({ recentSeries, recentPublished, candidateSeriesId, todaySameSeriesCount, cooldownPolicy: cpol, nowMs }) : { blocked: false, code: null, reason: null };
  const base = { warmupStage, publishQuota, editBlock, actionHold, trafficFreeze, diversityBlock };
  if (actionHold.held) return { allowed: false, code: 'cooldown_action_held', reason: `${actionHold.reason} (until ${actionHold.until})`, ...base };
  if (actionKind === 'publish_new' && trafficFreeze.frozen) return { allowed: false, code: 'traffic_auto_freeze', reason: trafficFreeze.reason, ...base };
  if (actionKind === 'publish_new' && warmupBlock) return { allowed: false, code: warmupBlock, reason: `Blocked by warmup pacing: ${warmupBlock}`, ...base };
  if (actionKind === 'publish_new' && !publishQuota.canPublishNew) return { allowed: false, code: 'daily_publish_quota_reached', reason: `Daily publish quota reached (${publishQuota.effectiveTodayCount}/${publishQuota.publishNewCap})`, ...base };
  if (actionKind === 'republish_deleted' && !publishQuota.canRepublishDeleted) return { allowed: false, code: warmupBlock || 'daily_publish_quota_reached', reason: `Republish quota/warmup blocked (${publishQuota.effectiveTodayCount}/${publishQuota.republishDeletedCap})`, ...base };
  if (editBlock) return { allowed: false, code: editBlock, reason: `Blocked by edit pacing guard: ${editBlock}`, ...base };
  if (diversityBlock.blocked) return { allowed: false, code: diversityBlock.code, reason: diversityBlock.reason, ...base };
  return { allowed: true, code: null, reason: null, ...base };
}

export function getStoredGovernancePolicy(db, { account, accountUserId }) {
  if (!db) return null;
  const res = getAccountPolicy(db, { accountUserId }), gov = res?.policy?.governance;
  return gov && typeof gov === 'object' ? { ...gov, account: res.policy.account || account || null, accountUserId, updatedAt: res.policy.updatedAt || null } : null;
}

export function saveStoredGovernancePolicy(db, { account, accountUserId, governance }) {
  if (!governance || typeof governance !== 'object' || Array.isArray(governance)) throw new Error('governance policy must be a JSON object');
  const existing = { ...(getAccountPolicy(db, { accountUserId })?.policy || {}) };
  delete existing.account; delete existing.accountUserId; delete existing.updatedAt;
  setAccountPolicy(db, { account, accountUserId, policy: { ...existing, governance: { schema: GOVERNANCE_SCHEMA, ...governance } } });
  return getStoredGovernancePolicy(db, { account, accountUserId });
}

export function activateCooldownForAccount(db, { account, accountUserId, days = 7, reason = '', allowActions = [], nowMs = Date.now() }) {
  const existing = getStoredGovernancePolicy(db, { account, accountUserId }) || {};
  const preset = buildGovernancePreset('post_warning_cooldown', { nowMs, cooldownDays: days, allowActions, reason: reason || `operator_cooldown_${days}d` });
  return saveStoredGovernancePolicy(db, { account, accountUserId, governance: { ...existing, schema: GOVERNANCE_SCHEMA, preset: 'post_warning_cooldown', enabled: true, daily_publish_quota_guard: preset.daily_publish_quota_guard, warmup_policy: preset.warmup_policy, cooldown_policy: preset.cooldown_policy } });
}
