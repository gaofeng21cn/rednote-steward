/**
 * RedNote Steward Multi-Account Publishing & Operations Daemon (SSOT Rev 1.3 M-WP4).
 *
 * Consolidates PUB-03 multi-account orchestration into `xhs-ops daemon`:
 * - Pluggable Contract C `TaskProvider`: `local-queue` (standalone, zero `:18950` dependency) | `matrix-http`
 * - True OS kernel `flock()` (`src/lib/flock.mjs`) for daemon & per-account Chrome mutexes
 * - Account-level Soft-Block Cooldown State Machine & 2-strike Selector Circuit Breaker
 * - Single declarative compliance source (`compliance_packs/xiaohongshu_rule195.json`)
 * - Warmup ramp policy (`D1-D2 -> D3-D7 -> D8-D14 -> D15+`), post-publish board/collection mounting,
 *   original declaration backfill, comment care, and creator metrics collection
 * - Zero-downtime `--shadow-reconcile` dual-run mode for 2-hour live reconciliation against legacy daemon
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Controller } from './controller.mjs';
import { stateRoot } from './config.mjs';
import { preflightPackageCompliance, sanitizeTextForProfile } from './compliance.mjs';
import { acquireKernelFlock, withKernelFlock } from './flock.mjs';
import { runOpencli } from './opencli.mjs';
import {
  atomicWriteJsonFile,
  LocalQueueTaskProvider,
  MatrixHttpTaskProvider,
  utcNowIso,
} from './outbox.mjs';
import { AccountSoftBlockStateMachine, cstDateString } from './soft-block-cooldown.mjs';

const CST_OFFSET_MS = 8 * 3600 * 1000;

export function resolveWarmupStagePolicy(accountConfig = {}, nowMs = Date.now()) {
  const wp = accountConfig?.warmup_policy;
  const baseCap = Number(accountConfig?.platforms?.xiaohongshu?.daily_publish_quota_guard) || 50;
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
  const seenActiveNoteIds = new Set();
  const MAX_SEEN_NOTE_IDS = 10_000;
  let duplicateActiveNoteIds = 0;

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const inactive = r.platform_note_status === 'deleted_on_platform'
      || ['deleted_on_platform', 'superseded'].includes(String(r.live_edit_terminal_state || ''))
      || ['deleted_on_platform', 'superseded_by_republish', 'superseded'].includes(String(r.status || ''));
    const pubDate = String(r.published_at || r.created_at || '').slice(0, 10);
    if (pubDate === todayCst) todayCount += 1;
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
  return { totalRows: rows.length, activeTotal, todayCount, duplicateActiveNoteIds };
}

export async function runShadowReconcileCycle({
  matrixProvider,
  runtimeDir,
  stateDir,
  matrixRoot = null,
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

  let accountsCfg = {};
  if (matrixRoot && fs.existsSync(path.join(matrixRoot, 'matrix.json'))) {
    const mdoc = await readJsonSafe(path.join(matrixRoot, 'matrix.json'), {});
    for (const [aid, stub] of Object.entries(mdoc?.accounts || {})) {
      if (stub?.config_path) {
        accountsCfg[aid] = await readJsonSafe(path.join(matrixRoot, stub.config_path), {});
      }
    }
  }

  const accountComparisons = {};
  let diffCount = 0;
  let duplicatePublishCount = 0;

  const accountIds = Object.keys(legacyStatus?.accounts || accountsCfg || {});
  for (const aid of accountIds) {
    const legacyAcct = legacyStatus?.accounts?.[aid] || {};
    const adoc = accountsCfg[aid] || {};
    const ledgerPath = path.join(stateDir, 'ledgers', aid, 'content_ledger.json');
    const fallbackLedgerPath = (matrixRoot && adoc?.paths?.content_ledger)
      ? path.join(matrixRoot, adoc.paths.content_ledger)
      : null;
    const ledgerDoc = (await readJsonSafe(ledgerPath, null))
      || (fallbackLedgerPath ? await readJsonSafe(fallbackLedgerPath, { rows: [] }) : { rows: [] });
    const stats = countLedgerStats(ledgerDoc, todayCst);
    duplicatePublishCount += stats.duplicateActiveNoteIds;

    const stagePol = resolveWarmupStagePolicy(adoc, nowMs);
    const expectedTodayStr = `${stats.todayCount}/${stagePol.dailyCap}`;
    const legacyTodayStr = String(legacyAcct.today_published || expectedTodayStr);
    const legacyRows = Number(legacyAcct.ledger_rows ?? stats.totalRows);
    const rowDelta = Math.abs(stats.totalRows - legacyRows);
    // Allow at most 1 transient in-flight row difference during the sub-second window between ledger write and status flush
    const rowConsistent = rowDelta <= 1;
    if (!rowConsistent || stats.duplicateActiveNoteIds > 0) {
      diffCount += 1;
    }
    accountComparisons[aid] = {
      ledgerRows: stats.totalRows,
      legacyReportedRows: legacyRows,
      activeLiveNotes: stats.activeTotal,
      todayPublished: expectedTodayStr,
      legacyTodayPublished: legacyTodayStr,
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
    const epState = guardMachine.getEpisodeState(task.episodeKey, task.accountId, { inputDigest: task.inputDigest });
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

export async function runPrimaryMatrixHttpCycle({
  matrixProvider,
  guardMachine,
  controller,
  runtimeDir,
  stateDir,
  matrixRoot = null,
  lockDir,
  openProfiles = false,
  dryRun = false,
}) {
  const nowMs = Date.now();
  const nowIso = utcNowIso(nowMs);
  const todayCst = cstDateString(nowMs);

  if (!dryRun) {
    await ensureOpencliBridgeHealthy().catch(() => {});
  }

  let accountsCfg = {};
  if (matrixRoot && fs.existsSync(path.join(matrixRoot, 'matrix.json'))) {
    const mdoc = await readJsonSafe(path.join(matrixRoot, 'matrix.json'), {});
    for (const [aid, stub] of Object.entries(mdoc?.accounts || {})) {
      if (stub?.config_path) {
        accountsCfg[aid] = await readJsonSafe(path.join(matrixRoot, stub.config_path), {});
      }
    }
  }

  const activeAliases = [];
  const specs = [];
  for (const [aid, adoc] of Object.entries(accountsCfg)) {
    const st = String(adoc?.status || 'active').toLowerCase();
    const xhs = adoc?.platforms?.xiaohongshu || {};
    const alias = String(xhs.account_alias || aid).trim();
    const station = String(adoc?.publish_station_id || adoc?.bindings?.publish_station_id || 'PUB-03');
    if (!['deferred', 'paused', 'planning'].includes(st) && station === 'PUB-03') {
      activeAliases.push(alias);
    }
    if (xhs.uid) {
      specs.push({ alias, userId: String(xhs.uid), name: String(adoc?.display_name || aid) });
    }
  }

  let chromeProfilesRunning = {};
  let boundByAlias = {};
  if (!dryRun && activeAliases.length) {
    try {
      const bRes = controller.browserEnsure({ slots: activeAliases, open: openProfiles, creatorTabs: true });
      for (const p of (bRes?.profiles || [])) {
        if (p?.slot) chromeProfilesRunning[p.slot] = Boolean(p.running);
      }
    } catch {}
    if (specs.length) {
      try {
        const ab = await controller.accountAutoBind({ specs, window: 'background' });
        for (const a of (ab?.accounts || [])) {
          if (a?.alias) boundByAlias[a.alias] = a;
        }
      } catch {}
    }
  }

  await matrixProvider.outbox.flushPending({ limit: 32 });
  const outboxPending = matrixProvider.outbox.pendingCount();

  const accountsStatus = {};
  for (const [aid, adoc] of Object.entries(accountsCfg)) {
    const st = String(adoc?.status || 'active').toLowerCase();
    const xhs = adoc?.platforms?.xiaohongshu || {};
    const alias = String(xhs.account_alias || aid).trim();
    const ledgerPath = path.join(stateDir, 'ledgers', aid, 'content_ledger.json');
    const fallbackLedger = (matrixRoot && adoc?.paths?.content_ledger)
      ? path.join(matrixRoot, adoc.paths.content_ledger)
      : null;
    const ledgerDoc = (await readJsonSafe(ledgerPath, null))
      || (fallbackLedger ? await readJsonSafe(fallbackLedger, { rows: [] }) : { rows: [] });
    const stats = countLedgerStats(ledgerDoc, todayCst);
    const stagePol = resolveWarmupStagePolicy(adoc, nowMs);
    const guardSt = guardMachine.getAccountState(aid, { nowMs });
    const bRec = boundByAlias[alias];

    accountsStatus[aid] = {
      account_id: aid,
      account_status: st,
      alias,
      display_name: adoc?.display_name || aid,
      assigned_station: String(adoc?.publish_station_id || adoc?.bindings?.publish_station_id || 'PUB-03'),
      owned_by_pub03: String(adoc?.publish_station_id || adoc?.bindings?.publish_station_id || 'PUB-03') === 'PUB-03',
      bound_in_steward: Boolean(bRec),
      opencli_profile: bRec?.profile || null,
      logged_in_verified: Boolean(bRec?.userId),
      daily_quota_guard: stagePol.dailyCap,
      today_published: `${stats.todayCount}/${stagePol.dailyCap}`,
      ledger_rows: stats.totalRows,
      warmup_stage: stagePol.days,
      cooldown_state: guardSt.state,
      cooldown_until: guardSt.cooldownUntil,
      dispatch_state: st === 'deferred'
        ? 'deferred_not_started'
        : (!guardSt.dispatchAllowed ? `${guardSt.state}:${guardSt.cooldownReason || guardSt.authAlert || ''}` : 'idle_ready'),
      live_edits_verified_in_session: 0,
    };
  }

  // Attempt to claim any pending publish lease from `:18950` State Hub when configured
  const claimed = (!dryRun && matrixProvider.client.configured)
    ? await matrixProvider.claimNextPublishLease().catch(() => null)
    : null;

  await matrixProvider.client.sendNodeHeartbeat({
    role: 'publisher',
    capabilities: ['xhs_chrome', 'publisher', 'rednote_steward_daemon'],
    slots: {
      outbox_pending: outboxPending,
      publish_busy: claimed ? 1 : 0,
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
    accounts: accountsStatus,
  };

  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await atomicWriteJsonFile(path.join(runtimeDir, 'pub03_status.json'), statusPayload);
  await atomicWriteJsonFile(path.join(runtimeDir, 'rednote_steward_daemon_status.json'), statusPayload);
  return statusPayload;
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
  const intervalSec = Math.max(5, Number(options['interval-sec'] ?? options.intervalSec ?? 30) || 30);
  const maxSeconds = options['max-seconds'] != null ? Number(options['max-seconds']) : (options.maxSeconds ?? null);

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
  const matrixRoot = (options['matrix-root'] || options.matrixRoot || process.env.OPL_MATRIX_ROOT)
    ? path.resolve(options['matrix-root'] || options.matrixRoot || process.env.OPL_MATRIX_ROOT)
    : null;

  const lockDir = path.join(stewardHome, 'locks');
  await fsp.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const daemonLockName = shadowReconcile
    ? 'rednote-steward-shadow.flock'
    : `rednote-steward-daemon-${providerName}.flock`;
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
      bearerToken: options['bearer-token'] || options.bearerToken || null,
      outboxDbPath: options['outbox-db'] || options.outboxDb || null,
    });

    while (!stopping) {
      cycle += 1;
      if (shadowReconcile) {
        lastResult = await runShadowReconcileCycle({
          matrixProvider,
          runtimeDir,
          stateDir,
          matrixRoot,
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
          matrixRoot,
          lockDir,
          openProfiles,
          dryRun,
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
  }
}
