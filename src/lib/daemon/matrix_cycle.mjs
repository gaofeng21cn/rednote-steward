import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import PQueue from 'p-queue';
import { defaultProfilesRoot, probeProfileResourceUsage, recycleBrowserProfileSlot } from '../browser-profiles.mjs';
import { runCreatorCardMetrics } from '../creator_card_metrics.mjs';
import { listAccounts } from '../config.mjs';
import { acquireCanonicalMultiFlock, FlockBusyError } from '../flock.mjs';
import { getWarmOpencliPoolStats } from '../opencli.mjs';
import { pub03AccountFgLockPath } from '../original_backfill.mjs';
import { atomicWriteJsonFile, utcNowIso } from '../outbox.mjs';
import { evaluateDailyPublishQuota, evaluateEditQuotaBlock, evaluateTrafficAutoFreeze, evaluateWarmupPublishBlock, isActionHeldByCooldownPolicy, resolveWarmupStagePolicy } from '../governance.mjs';
import { cstDateString } from '../soft-block-cooldown.mjs';
import { countLedgerStats, ensureOpencliBridgeHealthy, readJsonSafe, resolveManagedAccountsMetadata } from './accounts.mjs';
import { CST_OFFSET_MS, HARD_TERMINAL_PLATFORM_CODES } from './constants.mjs';
import { executeClaimedMatrixLease } from './lease_executor.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };
export const optionsShouldWritePrimaryStatus = (accountFilter, actionKindsFilter) => (!accountFilter?.length) && (!actionKindsFilter?.length);

export async function runShadowReconcileCycle({ matrixProvider, runtimeDir, stateDir, accountsConfigPath = null, startedAtMs = Date.now(), cycleIndex = 1 }) {
  const nowMs = Date.now(), nowIso = utcNowIso(nowMs), todayCst = cstDateString(nowMs);
  const legacyStatus = await readJsonSafe(path.join(runtimeDir, 'pub03_status.json'), {});
  const hubSnap = await matrixProvider.fetchDashboardSnapshot().catch(() => null);
  const accountsCfg = await resolveManagedAccountsMetadata({ accountsConfigPath, hubSnapshot: hubSnap });
  const accountComparisons = {};
  let diffCount = 0, duplicatePublishCount = 0;
  for (const aid of new Set([...Object.keys(legacyStatus?.accounts || {}), ...Object.keys(accountsCfg || {})])) {
    const la = legacyStatus?.accounts?.[aid] || {}, adoc = accountsCfg[aid] || {};
    const ledgerDoc = await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'content_ledger.json'), null);
    const hasLocal = Array.isArray(ledgerDoc?.rows), st = countLedgerStats(ledgerDoc || { rows: [] }, todayCst);
    duplicatePublishCount += st.duplicateActiveNoteIds;
    const sp = resolveWarmupStagePolicy(adoc, nowMs);
    const rows = hasLocal ? st.totalRows : Number(adoc?.hub_account_snapshot?.live_published_count ?? la.ledger_rows ?? 0);
    const legRows = Number(la.ledger_rows ?? rows);
    const okRow = !hasLocal || legacyStatus?.accounts?.[aid] == null || Math.abs(rows - legRows) <= 1;
    if (!okRow || st.duplicateActiveNoteIds > 0) diffCount += 1;
    accountComparisons[aid] = { ledgerRows: rows, legacyReportedRows: legRows, activeLiveNotes: hasLocal ? st.activeTotal : Number(adoc?.hub_account_snapshot?.live_published_count || 0), todayPublished: `${st.todayCount}/${sp.dailyCap}`, legacyTodayPublished: String(la.today_published || `${st.todayCount}/${sp.dailyCap}`), warmupStage: sp.days, duplicateActiveNoteIds: st.duplicateActiveNoteIds, consistent: okRow && st.duplicateActiveNoteIds === 0 };
  }
  const hubInvariantsOk = hubSnap ? hubSnap.invariants_ok !== false : true;
  if (!hubInvariantsOk) diffCount += 1;
  const record = { schema: 'rednote.steward.dualrun_reconcile.v1', cycle: cycleIndex, observedAt: nowIso, elapsedSeconds: Math.round((nowMs - startedAtMs) / 1000), legacyDaemonPid: legacyStatus?.pid || null, stewardShadowPid: process.pid, hubReachable: Boolean(hubSnap), hubInvariantsOk, outboxPending: matrixProvider.outbox.pendingCount(), diffCount, duplicatePublishCount, accounts: accountComparisons };
  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await fsp.appendFile(path.join(runtimeDir, 'rednote_steward_dualrun_reconcile.jsonl'), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  await atomicWriteJsonFile(path.join(runtimeDir, 'rednote_steward_daemon_status.json'), { mode: 'shadow-reconcile', provider: 'matrix-http', ...record });
  return record;
}

export async function runPrimaryMatrixHttpCycle({
  matrixProvider, guardMachine, controller, runtimeDir, stateDir, lockDir, accountsConfigPath = null,
  accountFilter = null, actionKindsFilter = null, openProfiles = false, dryRun = false, windowMode = 'foreground',
  minWriteIntervalMs = null, useSharedPub03Locks = true, skipOpencliHealthCheck = false, verifyCoverSsimFn = null,
  enablePostPublishHooks = true, enableMetricsAutoSync = null, metricsSyncIntervalMs = 6 * 3600 * 1000,
  runCreatorMetricsFn = runCreatorCardMetrics, enableBrowserWatchdog = null, browserMaxRssMb = null,
  browserMaxExecsBeforeRecycle = null, browserRecycleCooldownMs = 5 * 60 * 1000, profilesRoot = null,
  probeProfileUsageFn = probeProfileResourceUsage, recycleProfileSlotFn = recycleBrowserProfileSlot,
  shouldStop = () => false, sessionState = null, nowMs: explicitNowMs = null,
}) {
  const nowMs = explicitNowMs != null ? Number(explicitNowMs) : Date.now(), nowIso = utcNowIso(nowMs), todayCst = cstDateString(nowMs);
  const countersFile = path.join(runtimeDir, 'rednote_steward_session_counters.json');
  const activeSession = sessionState || (await readJsonSafe(countersFile, null)) || {};
  for (const k of ['liveEditsVerified', 'publishesVerified', 'prefetchHits', 'browserRecycles', 'execsAtLastBrowserRecycle', 'lastBrowserRecycleAtMs', 'lastWriteAtMs', 'lastEditAtMs', 'lastMetricsSyncAtMs']) activeSession[k] ||= {};
  const resolvedProfilesRoot = profilesRoot || defaultProfilesRoot();
  const watchdogEnabled = enableBrowserWatchdog != null ? Boolean(enableBrowserWatchdog) : (!dryRun && !skipOpencliHealthCheck && openProfiles && process.env.XHS_OPS_CHROME_WATCHDOG !== '0');
  const maxRssMb = Number(browserMaxRssMb ?? process.env.XHS_OPS_CHROME_MAX_RSS_MB ?? 950);
  const maxExecs = Number(browserMaxExecsBeforeRecycle ?? process.env.XHS_OPS_CHROME_MAX_EXECS_BEFORE_RECYCLE ?? 40);
  const prefetch = (aid, kinds) => {
    if (dryRun || shouldStop?.() || !matrixProvider?.peekPublishLeases || !matrixProvider?.artifacts?.prefetchLeaseBundle || !kinds?.length) return;
    matrixProvider.peekPublishLeases({ accountId: aid, actionKinds: kinds, limit: 1 }).then((cs) => {
      const c = cs?.[0];
      if (!c?.artifact_uri) return;
      const isCar = c.action_kind === 'swap_carousel' || c.input_payload?.media_kind === 'image_carousel';
      return matrixProvider.artifacts.prefetchLeaseBundle(c, { includeVideo: !isCar && !['swap_cover', 'swap_copy'].includes(c.action_kind), isCarousel: isCar });
    }).catch(() => {});
  };
  if (!dryRun && !skipOpencliHealthCheck) await ensureOpencliBridgeHealthy().catch(() => {});
  await matrixProvider.outbox.flushPending({ limit: 32 });
  const hubSnap = await matrixProvider.fetchDashboardSnapshot().catch(() => null);
  if (matrixProvider.client?.configured && !hubSnap) return { ok: false, dry_run: Boolean(dryRun), dispatch_state: 'hub_snapshot_unavailable_fail_closed', error: 'hub_snapshot_unavailable_fail_closed', accounts: {}, executions: [] };
  let accountsCfg = await resolveManagedAccountsMetadata({ accountsConfigPath, hubSnapshot: hubSnap });
  const autoSlots = String(process.env.XHS_OPS_AUTO_LAUNCH_SLOTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rawActive = Object.values(accountsCfg).filter((a) => !['deferred', 'paused', 'planning'].includes(a.status) && a.publish_station_id === 'PUB-03').map((a) => a.alias);
  const activeAliases = [...autoSlots.filter((s) => rawActive.includes(s)), ...rawActive.filter((s) => !autoSlots.includes(s))];
  const specs = Object.values(accountsCfg).filter((a) => a.userId).map((a) => ({ alias: a.alias, userId: a.userId, name: a.display_name }));
  const chromeProfilesRunning = {};
  if (!dryRun && !skipOpencliHealthCheck && activeAliases.length) {
    if (openProfiles) try { for (const p of controller.browserEnsure({ slots: activeAliases, viewportOrder: activeAliases, open: true, creatorTabs: process.env.XHS_OPS_NO_CREATOR_TABS !== '1' })?.profiles || []) if (p?.slot) chromeProfilesRunning[p.slot] = Boolean(p.running); } catch {}
    if (specs.length && Object.values(accountsCfg).some((a) => !a.bound)) try { await controller.accountAutoBind({ specs, window: 'background' }); accountsCfg = await resolveManagedAccountsMetadata({ accountsConfigPath, hubSnapshot: hubSnap }); } catch {}
  }
  const boundByAlias = Object.fromEntries(listAccounts().map((a) => [a.alias, a]));
  const accountsStatus = {}, eligibleAccounts = [];
  for (const [aid, adoc] of Object.entries(accountsCfg)) {
    if (accountFilter && accountFilter !== aid && accountFilter !== adoc.alias) continue;
    const ledgerDoc = await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'content_ledger.json'), null);
    const stats = countLedgerStats(ledgerDoc || { rows: [] }, todayCst), cpol = adoc.cooldown_policy || null;
    const metricsDoc = (cpol?.enabled && (cpol.auto_freeze_median_views_24h != null || cpol.auto_freeze_exposure_wow_pct != null)) ? ((await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'metrics', 'xhs_metrics_snapshot.json'), null)) || (await readJsonSafe(path.join(stateDir, 'ledgers', aid, 'xhs_metrics_snapshot.json'), null))) : null;
    const trafficFreeze = evaluateTrafficAutoFreeze(cpol, { metricsDoc, nowMs });
    const heldActions = ['republish_deleted', 'swap_video', 'swap_cover', 'swap_copy', 'publish_new', 'swap_carousel', 'original_backfill'].filter((k) => isActionHeldByCooldownPolicy(cpol, k, nowMs).held);
    const sp = resolveWarmupStagePolicy(adoc, nowMs), warmupBlock = evaluateWarmupPublishBlock(adoc, { latestPublishedMs: stats.latestPublishedMs, nowMs });
    const guardSt = guardMachine.getAccountState(aid, { nowMs });
    const safeAid = String(aid || 'default').replace(/[^A-Za-z0-9_.-]+/g, '_');
    const extSb = useSharedPub03Locks ? ((await readJsonSafe(path.join(os.tmpdir(), `opl-publisher-softblock-${safeAid}.active`), null)) || (await readJsonSafe(path.join(os.tmpdir(), `opl-pub03-softblock-${safeAid}.active`), null))) : null;
    const extMs = extSb && typeof extSb === 'object' ? (extSb.resume_at ? Date.parse(String(extSb.resume_at)) : Number(extSb.resume_epoch || 0) * 1000) : NaN;
    const extUntil = Number.isFinite(extMs) && extMs > nowMs ? new Date(extMs).toISOString() : null;
    const dispatchAllowed = guardSt.dispatchAllowed && !extUntil;
    const effState = extUntil ? 'cooldown' : guardSt.state, effUntil = extUntil || guardSt.cooldownUntil;
    const effReason = extUntil ? String(extSb?.reason || 'security_rate_limit_300013') : (guardSt.cooldownReason || guardSt.authAlert || '');
    const bRec = boundByAlias[adoc.alias] || adoc.bound, owned = adoc.publish_station_id === 'PUB-03', loggedIn = Boolean(bRec?.userId && bRec?.profile);
    const quota = evaluateDailyPublishQuota(adoc, { hubTodayCount: adoc?.hub_account_snapshot?.today_new_publish_count, localLedgerTodayCount: stats.todayCount, dailyCap: sp.dailyCap, warmupBlock, nowMs });
    accountsStatus[aid] = {
      account_id: aid, account_status: adoc.status, alias: adoc.alias, display_name: adoc.display_name, assigned_station: adoc.publish_station_id,
      owned_by_pub03: owned, bound_in_steward: Boolean(bRec), opencli_profile: bRec?.profile || null, logged_in_verified: loggedIn,
      daily_quota_guard: sp.dailyCap, publish_new_soft_cap: quota.publishNewCap, republish_daily_reserve: quota.baseReserve,
      reserve_released_after_22_cst: quota.reserveReleasedAfter22Cst, hub_today_new_publish_count: quota.hubTodayCount,
      local_ledger_today_count: quota.localLedgerTodayCount, today_published: `${quota.effectiveTodayCount}/${sp.dailyCap}`,
      ledger_rows: Array.isArray(ledgerDoc?.rows) ? stats.totalRows : Number(adoc?.hub_account_snapshot?.live_published_count || 0),
      warmup_stage: sp.days, warmup_guard: warmupBlock || (sp.enabled ? 'active_ok' : 'off'),
      cooldown_state: effState, cooldown_until: effUntil, cooldown_policy_active: Boolean(cpol?.enabled), held_actions: heldActions, traffic_auto_freeze: trafficFreeze,
      dispatch_state: adoc.status === 'deferred' ? 'deferred_not_started' : (!owned ? `standby_assigned_to_${adoc.publish_station_id}` : (!loggedIn ? 'awaiting_account_binding' : (!dispatchAllowed ? `${effState}:${effReason}` : 'idle_ready'))),
      live_edits_verified_in_session: Number(activeSession.liveEditsVerified[aid] || 0), publishes_verified_in_session: Number(activeSession.publishesVerified[aid] || 0),
      prefetch_hits_in_session: Number(activeSession.prefetchHits[aid] || 0), browser_recycles_in_session: Number(activeSession.browserRecycles[aid] || 0),
    };
    if (!['deferred', 'paused', 'planning'].includes(adoc.status) && owned && loggedIn && dispatchAllowed) {
      eligibleAccounts.push({ aid, adoc: { ...adoc, bound: bRec }, ledgerDoc, trafficFreeze, canPublishNew: quota.canPublishNew && !trafficFreeze.frozen, canRepublishDeleted: quota.canRepublishDeleted });
    }
  }
  const baseKinds = actionKindsFilter?.length ? actionKindsFilter : ['republish_deleted', 'swap_video', 'swap_cover', 'swap_copy', 'publish_new', 'swap_carousel'];
  const executionResults = [];
  const maybeRecycle = async (aid, adoc) => {
    if (!watchdogEnabled || !adoc?.alias || shouldStop?.()) return;
    const usage = probeProfileUsageFn(path.join(resolvedProfilesRoot, adoc.alias));
    if (usage && typeof usage === 'object') { accountsStatus[aid].chrome_rss_mb = Number(usage.rssMb || 0); accountsStatus[aid].chrome_pid_count = Number(usage.pidCount || 0); }
    const lastRec = Number(activeSession.lastBrowserRecycleAtMs[aid] || 0);
    if (lastRec > 0 && nowMs - lastRec < browserRecycleCooldownMs) return;
    const totalExecs = Number(activeSession.publishesVerified[aid] || 0) + Number(activeSession.liveEditsVerified[aid] || 0);
    const since = totalExecs - Number(activeSession.execsAtLastBrowserRecycle[aid] || 0);
    const rssHit = Number.isFinite(maxRssMb) && maxRssMb > 0 && usage?.running && Number(usage.rssMb || 0) >= maxRssMb;
    const execHit = Number.isFinite(maxExecs) && maxExecs > 0 && since >= maxExecs;
    if (!rssHit && !execHit) return;
    try {
      const rr = await recycleProfileSlotFn({ slot: adoc.alias, viewportOrder: activeAliases, profilesRoot: resolvedProfilesRoot, creatorTabs: process.env.XHS_OPS_NO_CREATOR_TABS !== '1', autoBindSpecs: specs });
      if (rr?.ok) {
        activeSession.browserRecycles[aid] = Number(activeSession.browserRecycles[aid] || 0) + 1;
        activeSession.lastBrowserRecycleAtMs[aid] = nowMs; activeSession.execsAtLastBrowserRecycle[aid] = totalExecs;
        accountsStatus[aid].browser_recycles_in_session = activeSession.browserRecycles[aid];
        accountsStatus[aid].last_browser_recycle_reason = rssHit ? `rss_${usage.rssMb}mb_ge_${maxRssMb}mb` : `execs_${since}_ge_${maxExecs}`;
        if (rr.afterUsage) { accountsStatus[aid].chrome_rss_mb = Number(rr.afterUsage.rssMb || 0); accountsStatus[aid].chrome_pid_count = Number(rr.afterUsage.pidCount || 0); }
      }
    } catch {}
  };
  if (matrixProvider.client.configured && eligibleAccounts.length) {
    const queue = new PQueue({ concurrency: Math.max(1, eligibleAccounts.length) });
    for (const item of await Promise.all(eligibleAccounts.map(({ aid, adoc, ledgerDoc, trafficFreeze, canPublishNew, canRepublishDeleted }) => queue.add(async () => {
      if (shouldStop?.()) { accountsStatus[aid].dispatch_state = 'draining_sigterm'; return null; }
      const paceMs = minWriteIntervalMs != null ? Number(minWriteIntervalMs) : (45_000 + Math.floor(Math.random() * 10_000));
      const allowedKinds = baseKinds.filter((k) => !isActionHeldByCooldownPolicy(adoc.cooldown_policy, k, nowMs).held && (k !== 'publish_new' || canPublishNew) && (k !== 'republish_deleted' || canRepublishDeleted) && !evaluateEditQuotaBlock(adoc.cooldown_policy, { ledgerDoc, lastEditAtMs: Number(activeSession.lastEditAtMs[aid] || 0), nowMs, actionKind: k }) && !guardMachine.isActionCircuitOpen(k).open);
      if (paceMs > 0 && Number(activeSession.lastWriteAtMs[aid] || 0) > 0 && nowMs - Number(activeSession.lastWriteAtMs[aid]) < paceMs) { accountsStatus[aid].dispatch_state = 'anti_risk_pacing_45_55s'; prefetch(aid, allowedKinds); return null; }
      const localLock = path.join(lockDir, `acct-${aid.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
      const lockPaths = useSharedPub03Locks ? [localLock, pub03AccountFgLockPath(aid)] : [localLock];
      if (!allowedKinds.length) {
        accountsStatus[aid].dispatch_state = adoc.cooldown_policy?.enabled ? (trafficFreeze?.frozen ? trafficFreeze.reason : 'cooldown_policy_held_idle') : ((canPublishNew || canRepublishDeleted) ? 'all_actions_circuit_open' : 'warmup_or_daily_cap_edits_only_idle');
        if (watchdogEnabled) {
          let lk = null;
          try { lk = await acquireCanonicalMultiFlock(lockPaths, { timeoutMs: 100, pollMs: 25, ownerTag: `watchdog:${aid}` }); await maybeRecycle(aid, adoc); } catch {} finally { await lk?.release().catch(() => {}); }
        }
        return null;
      }
      let lock;
      try { lock = await acquireCanonicalMultiFlock(lockPaths, { timeoutMs: 250, pollMs: 50, ownerTag: `matrix-http:${aid}` }); }
      catch (err) { if (err instanceof FlockBusyError) { accountsStatus[aid].dispatch_state = 'account_chrome_lock_busy'; return null; } throw err; }
      try {
        if (shouldStop?.()) { accountsStatus[aid].dispatch_state = 'draining_sigterm'; return null; }
        const lease = await matrixProvider.claimNextPublishLease({ accountId: aid, actionKinds: allowedKinds, ttlSec: 600 });
        if (!lease) { accountsStatus[aid].dispatch_state = 'queue_idle'; await maybeRecycle(aid, adoc); return null; }
        accountsStatus[aid].dispatch_state = `executing:${lease.action_kind}:${lease.episode_key}`;
        const res = await executeClaimedMatrixLease({ lease, accountMeta: adoc, matrixProvider, guardMachine, controller, stateDir, lockDir, sessionState: activeSession, windowMode, dryRun, verifyCoverSsimFn, enablePostPublishHooks });
        if (res?.prefetchHit) activeSession.prefetchHits[aid] = Number(activeSession.prefetchHits[aid] || 0) + 1;
        Object.assign(accountsStatus[aid], { live_edits_verified_in_session: Number(activeSession.liveEditsVerified[aid] || 0), publishes_verified_in_session: Number(activeSession.publishesVerified[aid] || 0), prefetch_hits_in_session: Number(activeSession.prefetchHits[aid] || 0) });
        accountsStatus[aid].dispatch_state = res.ok
          ? (res.fastFailedDeletedNote ? `sealed_deleted:${res.noteId}` : (res.retiredMediaKindMismatch ? `retired_early_video:${res.noteId}` : `verified:${lease.action_kind}:${res.noteId || 'dry_run'}`))
          : (res.skipped ? `skipped:${lease.action_kind}:${String(res.reason || 'ineligible').slice(0, 100)}` : `error:${lease.action_kind}:${String(res.error || res.reason || 'unknown').slice(0, 100)}`);
        prefetch(aid, allowedKinds);
        return res;
      } finally { await lock.release(); }
    })))) if (item) executionResults.push(item);
  }
  const cstHour = new Date(nowMs + CST_OFFSET_MS).getUTCHours();
  if ((enableMetricsAutoSync != null ? Boolean(enableMetricsAutoSync) : (!dryRun && !skipOpencliHealthCheck)) && !shouldStop?.() && matrixProvider.client.configured && !executionResults.length && cstHour >= 8 && cstHour <= 23) {
    const idle = new Set(['queue_idle', 'warmup_or_daily_cap_edits_only_idle', 'cooldown_policy_held_idle']);
    for (const { aid, adoc } of eligibleAccounts) {
      if (!idle.has(accountsStatus[aid]?.dispatch_state)) continue;
      if (Number(activeSession.lastMetricsSyncAtMs[aid] || 0) > 0 && nowMs - Number(activeSession.lastMetricsSyncAtMs[aid]) < metricsSyncIntervalMs) continue;
      try { const mr = await runCreatorMetricsFn(controller, { account: adoc.alias || aid, hubAccountId: aid, limit: 300, minAgeSeconds: Math.max(300, Math.floor(metricsSyncIntervalMs / 1000) - 3600), window: 'background', matrixProvider, pushOnFreshSkip: true }); if (mr?.ok) { activeSession.lastMetricsSyncAtMs[aid] = nowMs; accountsStatus[aid].last_metrics_sync_at = nowIso; } } catch {}
      break;
    }
  }
  await matrixProvider.outbox.flushPending({ limit: 32 });
  const outboxPending = matrixProvider.outbox.pendingCount();
  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await atomicWriteJsonFile(countersFile, activeSession);
  const warmPoolStats = getWarmOpencliPoolStats();
  await matrixProvider.client.sendNodeHeartbeat({ role: 'publisher', capabilities: ['xhs_chrome', 'publisher', 'rednote_steward_daemon'], slots: { outbox_pending: outboxPending, publish_busy: executionResults.filter((r) => r.ok && !r.skipped).length, publish_profiles: Math.max(1, Object.keys(accountsStatus).length), chrome_profiles_running: chromeProfilesRunning, warm_opencli_hits: warmPoolStats.warmHits, accounts_runtime: accountsStatus }, status: 'online' });
  const statusPayload = { schema: 'opl.pub03_unified_hub_status.v1', engine: 'rednote-steward-daemon', provider: 'matrix-http', station_id: 'PUB-03', concurrency_mode: 'per_account_isolated_parallel_v3_flock', host: os.hostname(), pid: process.pid, updated_at: nowIso, outbox_pending: outboxPending, quarantined_episodes: guardMachine.countQuarantinedEpisodes(), chrome_profiles_running: chromeProfilesRunning, warm_opencli_pool: warmPoolStats, executed_count: executionResults.length, executions: executionResults, accounts: accountsStatus };
  if (!dryRun) {
    await atomicWriteJsonFile(path.join(runtimeDir, 'rednote_steward_daemon_status.json'), statusPayload);
    if (optionsShouldWritePrimaryStatus(accountFilter, actionKindsFilter)) await atomicWriteJsonFile(path.join(runtimeDir, 'pub03_status.json'), statusPayload);
  }
  return statusPayload;
}
