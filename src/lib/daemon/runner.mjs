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

import { ensureOpencliBridgeHealthy } from './accounts.mjs';
import { runLocalQueueCycle } from './local_cycle.mjs';
import { optionsShouldWritePrimaryStatus, runPrimaryMatrixHttpCycle, runShadowReconcileCycle } from './matrix_cycle.mjs';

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

