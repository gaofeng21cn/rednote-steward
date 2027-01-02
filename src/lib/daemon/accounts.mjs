import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { listAccounts, stateRoot } from '../config.mjs';
import { runOpencli } from '../opencli.mjs';
import { HARD_TERMINAL_PLATFORM_CODES, PROFILE_DEFAULTS } from './constants.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

export async function ensureOpencliBridgeHealthy() {
  const st = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  if (String(st.stdout || '').includes('Daemon: running')) return { ok: true, restarted: false };
  await runOpencli(['daemon', 'restart'], { timeoutMs: 25_000 });
  const st2 = await runOpencli(['daemon', 'status'], { timeoutMs: 12_000 });
  return { ok: String(st2.stdout || '').includes('Daemon: running'), restarted: true };
}

export async function readJsonSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(await fsp.readFile(filePath, 'utf8')); } catch { return fallback; }
}

export function countLedgerStats(ledgerDoc, todayCst) {
  const rows = Array.isArray(ledgerDoc?.rows) ? ledgerDoc.rows : [];
  let activeTotal = 0, todayCount = 0, latestPublishedMs = null, duplicateActiveNoteIds = 0;
  const seen = new Set();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const inactive = r.platform_note_status === 'deleted_on_platform'
      || ['deleted_on_platform', 'superseded'].includes(String(r.live_edit_terminal_state || ''))
      || ['deleted_on_platform', 'superseded_by_republish', 'superseded'].includes(String(r.status || ''));
    const pubRaw = String(r.published_at || r.created_at || '').trim();
    if (pubRaw.slice(0, 10) === todayCst) todayCount += 1;
    if (pubRaw) {
      const ms = Date.parse(pubRaw.includes('T') ? pubRaw : `${pubRaw.slice(0, 16).replace(' ', 'T')}:00+08:00`);
      if (Number.isFinite(ms) && (latestPublishedMs === null || ms > latestPublishedMs)) latestPublishedMs = ms;
    }
    if (inactive) continue;
    activeTotal += 1;
    const nid = String(r.note_id || '').trim();
    if (!nid) continue;
    if (seen.has(nid)) duplicateActiveNoteIds += 1;
    else { if (seen.size >= 10_000) seen.delete(seen.values().next().value); seen.add(nid); }
  }
  return { totalRows: rows.length, activeTotal, todayCount, latestPublishedMs, duplicateActiveNoteIds };
}

export async function resolveManagedAccountsMetadata({ accountsConfigPath = null, hubSnapshot = null, stewardHome = stateRoot(), boundAccounts = null } = {}) {
  const boundList = Array.isArray(boundAccounts) ? boundAccounts : listAccounts();
  const externalCfg = (await readJsonSafe(accountsConfigPath || process.env.XHS_OPS_ACCOUNTS_CONFIG || path.join(stewardHome, 'daemon-accounts.json'), null)) || {};
  const cfgAccounts = externalCfg?.accounts && typeof externalCfg.accounts === 'object' ? externalCfg.accounts : externalCfg;
  const hubAccounts = hubSnapshot?.accounts && typeof hubSnapshot.accounts === 'object' ? hubSnapshot.accounts : {};
  const hubMeta = hubSnapshot?.overview?.accounts_meta && typeof hubSnapshot.overview.accounts_meta === 'object' ? hubSnapshot.overview.accounts_meta : {};
  const hubWarmup = hubSnapshot?.warmup_status && typeof hubSnapshot.warmup_status === 'object' ? hubSnapshot.warmup_status : {};

  const ids = new Set([...Object.keys(hubAccounts), ...Object.keys(hubMeta), ...Object.keys(cfgAccounts || {}).filter((k) => k !== 'schema' && k !== 'schemaVersion')]);
  for (const b of boundList) {
    if (!b?.alias) continue;
    ids.add(b.accountId
      || Object.keys(cfgAccounts || {}).find((cid) => cfgAccounts[cid]?.alias === b.alias || cfgAccounts[cid]?.platforms?.xiaohongshu?.account_alias === b.alias)
      || Object.keys(hubMeta).find((cid) => hubMeta[cid]?.account_alias === b.alias || hubMeta[cid]?.alias === b.alias)
      || b.alias);
  }

  const out = {};
  for (const aid of ids) {
    const c = (cfgAccounts && typeof cfgAccounts[aid] === 'object') ? cfgAccounts[aid] : {};
    const ha = hubAccounts[aid] || {}, hm = hubMeta[aid] || {}, hw = hubWarmup[aid] || null;
    const alias = String(c?.platforms?.xiaohongshu?.account_alias || c?.alias || hm.account_alias || hm.alias || aid).trim();
    const bound = boundList.find((b) => b.alias === alias) || boundList.find((b) => b.alias === aid) || null;
    const complianceProfile = String(c.compliance_profile || hm.compliance_profile
      || ((alias === 'medical' || alias === 'clinician' || aid.includes('clinician') || aid.includes('med')) ? 'medical-science'
        : ((alias === 'anthropologist' || aid.includes('anthropolog') || aid.includes('humanities')) ? 'humanities-editorial' : 'general')));
    const preset = PROFILE_DEFAULTS[complianceProfile] || PROFILE_DEFAULTS.general;
    const baseCap = Number(hm.daily_publish_quota_guard ?? ha.warmup_daily_cap ?? hm?.platforms?.xiaohongshu?.daily_publish_quota_guard
      ?? c?.platforms?.xiaohongshu?.daily_publish_quota_guard ?? c?.daily_quota_guard ?? preset.dailyQuotaGuard ?? 50);
    const warmupPolicy = hm.warmup_policy || (hw ? { enabled: true, ramp_stages: [{ days: `D${Number(hw.day_offset || 0) + 1}`, day_offset_start: Number(hw.day_offset || 0), day_offset_end: Number(hw.day_offset || 0), daily_cap: Number(hw.daily_cap ?? 0), mount_collections: Number(hw.day_offset || 0) >= 7 }] } : null) || c.warmup_policy || null;
    out[aid] = {
      account_id: aid, alias,
      userId: String(c?.platforms?.xiaohongshu?.uid || c.userId || bound?.userId || '').trim(),
      profile: bound?.profile || null, bound,
      status: String(c.status || hm.status || 'active').trim().toLowerCase(),
      publish_station_id: String(c.publish_station_id || c?.bindings?.publish_station_id || hm.publish_station_id || 'PUB-03').trim(),
      display_name: String(c.display_name || ha.display_name || hm.display_name || bound?.name || aid).trim(),
      complianceProfile,
      bannedTopics: Array.isArray(c.banned_topics) ? c.banned_topics : (Array.isArray(hm.banned_topics) ? hm.banned_topics : []),
      copyRewrites: Array.isArray(c.copy_rewrites) ? c.copy_rewrites : (Array.isArray(hm.copy_rewrites) ? hm.copy_rewrites : []),
      anchorTopic: String(c.anchor_topic || hm.anchor_topic || preset.anchorTopic || '').trim(),
      defaultTopics: Array.isArray(c.default_topics) ? c.default_topics : (Array.isArray(hm.default_topics) ? hm.default_topics : preset.fallbackTopics),
      defaultDeclarations: c?.platforms?.xiaohongshu?.default_declarations || c.default_declarations || preset.defaultDeclarations || {},
      dailyQuotaGuard: ha.warmup_daily_cap != null ? Number(ha.warmup_daily_cap) : baseCap,
      republish_daily_reserve: c?.platforms?.xiaohongshu?.republish_daily_reserve ?? c?.republish_daily_reserve ?? hm?.republish_daily_reserve ?? null,
      warmup_policy: warmupPolicy,
      cooldown_policy: (hm.cooldown_policy && typeof hm.cooldown_policy === 'object') ? hm.cooldown_policy : ((c.cooldown_policy && typeof c.cooldown_policy === 'object') ? c.cooldown_policy : null),
      hub_account_snapshot: ha,
    };
  }
  return out;
}
