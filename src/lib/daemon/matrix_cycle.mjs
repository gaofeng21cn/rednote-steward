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
import { runCreatorCardMetrics } from '../creator_card_metrics.mjs';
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

import { countLedgerStats, readJsonSafe, resolveManagedAccountsMetadata } from './accounts.mjs';
import { executeClaimedMatrixLease } from './lease_executor.mjs';
import { healAccountQueueBeforeDispatch } from './local_cycle.mjs';

function optionsShouldWritePrimaryStatus(accountFilter, actionKindsFilter) {
  return (!accountFilter || accountFilter.length === 0) && (!actionKindsFilter || actionKindsFilter.length === 0);
}
export { optionsShouldWritePrimaryStatus };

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
  enableMetricsAutoSync = null,
  metricsSyncIntervalMs = 6 * 3600 * 1000,
  runCreatorMetricsFn = runCreatorCardMetrics,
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
  activeSession.lastMetricsSyncAtMs = activeSession.lastMetricsSyncAtMs || {};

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
  if (matrixProvider.client?.configured && !hubSnap) {
    return {
      ok: false,
      dry_run: Boolean(dryRun),
      dispatch_state: 'hub_snapshot_unavailable_fail_closed',
      error: 'hub_snapshot_unavailable_fail_closed',
      accounts: {},
      executions: [],
    };
  }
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

  const shouldAutoSyncMetrics = enableMetricsAutoSync != null
    ? Boolean(enableMetricsAutoSync)
    : (!dryRun && !skipOpencliHealthCheck);
  const cstHour = new Date(nowMs + CST_OFFSET_MS).getUTCHours();
  if (
    shouldAutoSyncMetrics
    && matrixProvider.client.configured
    && executionResults.length === 0
    && cstHour >= 8
    && cstHour <= 23
  ) {
    const idleStates = new Set(['queue_idle', 'warmup_or_daily_cap_edits_only_idle', 'cooldown_policy_held_idle']);
    for (const { aid, adoc } of eligibleAccounts) {
      if (!idleStates.has(accountsStatus[aid]?.dispatch_state)) continue;
      const lastSyncMs = Number(activeSession.lastMetricsSyncAtMs[aid] || 0);
      if (lastSyncMs > 0 && (nowMs - lastSyncMs) < metricsSyncIntervalMs) continue;
      try {
        const mRes = await runCreatorMetricsFn(controller, {
          account: adoc.alias || aid,
          hubAccountId: aid,
          limit: 300,
          minAgeSeconds: Math.max(300, Math.floor(metricsSyncIntervalMs / 1000) - 3600),
          window: 'background',
          matrixProvider,
          pushOnFreshSkip: true,
        });
        if (mRes?.ok) {
          activeSession.lastMetricsSyncAtMs[aid] = nowMs;
          accountsStatus[aid].last_metrics_sync_at = nowIso;
        }
      } catch {}
      break;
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


