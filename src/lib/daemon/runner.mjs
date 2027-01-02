import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stateRoot } from '../config.mjs';
import { Controller } from '../controller.mjs';
import { acquireKernelFlock } from '../flock.mjs';
import { shutdownWarmOpencliPool } from '../opencli.mjs';
import { LocalQueueTaskProvider, MatrixHttpTaskProvider } from '../outbox.mjs';
import { AccountSoftBlockStateMachine } from '../soft-block-cooldown.mjs';
import { HARD_TERMINAL_PLATFORM_CODES } from './constants.mjs';
import { runLocalQueueCycle } from './local_cycle.mjs';
import { runPrimaryMatrixHttpCycle, runShadowReconcileCycle } from './matrix_cycle.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

export async function runDaemon(options = {}) {
  const providerName = String(options.provider || 'local-queue').trim().toLowerCase();
  if (!['local-queue', 'matrix-http'].includes(providerName)) throw new Error(`Unsupported --provider "${providerName}"; expected local-queue or matrix-http`);
  const shadowReconcile = Boolean(options['shadow-reconcile'] || options.shadowReconcile);
  const once = Boolean(options.once), dryRun = Boolean(options['dry-run'] || options.dryRun), openProfiles = Boolean(options['open-profiles'] || options.openProfiles);
  const intervalSec = Math.max(5, Number(options['interval-sec'] ?? options.intervalSec ?? 12) || 12);
  const maxSeconds = options['max-seconds'] != null ? Number(options['max-seconds']) : (options.maxSeconds ?? null);
  const accountFilter = options.account ? String(options.account).trim() : null;
  const rawKinds = options['action-kinds'] || options.actionKinds;
  const actionKindsFilter = rawKinds ? String(rawKinds).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const accountsConfigPath = options['accounts-config'] || options.accountsConfig || null;
  const stewardHome = stateRoot();
  const runtimeDir = path.resolve(options['runtime-dir'] || options.runtimeDir || process.env.OPL_PUB03_RUNTIME_ROOT || path.join(os.homedir(), 'xhs-ops-runtime'));
  const stateDir = path.resolve(options['state-dir'] || options.stateDir || process.env.OPL_STATE_DIR || path.join(os.homedir(), '.opl', 'autocast-state'));
  const stageRoot = path.resolve(options['stage-root'] || options.stageRoot || process.env.OPL_PUBLISH_STAGE_ROOT || '/tmp/opl-publish-stage');
  const lockDir = path.join(stewardHome, 'locks');
  await fsp.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const daemonLockName = shadowReconcile ? 'rednote-steward-shadow.flock' : (once && (accountFilter || actionKindsFilter) ? `rednote-steward-once-${process.pid}.flock` : `rednote-steward-daemon-${providerName}.flock`);
  const daemonLock = await acquireKernelFlock(path.join(lockDir, daemonLockName), { nonBlocking: true, timeoutMs: 5000, ownerTag: `daemon:${providerName}${shadowReconcile ? ':shadow' : ''}` });
  const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(stewardHome, 'daemon-guard.sqlite') });
  const controller = new Controller(); controller.init();
  const startedAtMs = Date.now(), sessionState = { liveEditsVerified: {}, publishesVerified: {}, browserRecycles: {}, execsAtLastBrowserRecycle: {}, lastBrowserRecycleAtMs: {}, lastWriteAtMs: {}, lastEditAtMs: {} };
  let cycle = 0, lastResult = null, stopping = false, wakeSleep = null, matrixProvider = null;
  const sleepInt = (ms) => new Promise((resolve) => {
    if (stopping) return resolve();
    const t = setTimeout(() => { wakeSleep = null; resolve(); }, ms);
    wakeSleep = () => { clearTimeout(t); wakeSleep = null; resolve(); };
  });
  const onSig = () => { stopping = true; wakeSleep?.(); };
  process.once('SIGTERM', onSig); process.once('SIGINT', onSig);
  try {
    const localProvider = providerName === 'local-queue' ? new LocalQueueTaskProvider({ queueFile: options['queue-file'] || options.queueFile || path.join(stewardHome, 'local-queue.json'), receiptsFile: options['receipts-file'] || options.receiptsFile || null }) : null;
    if (!localProvider) matrixProvider = new MatrixHttpTaskProvider({ apiUrl: options['state-api-url'] || options.stateApiUrl || null, artifactGatewayUrl: options['artifact-gateway-url'] || options.artifactGatewayUrl || null, bearerToken: options['bearer-token'] || options.bearerToken || null, outboxDbPath: options['outbox-db'] || options.outboxDb || null, stageRoot });
    while (!stopping) {
      cycle += 1;
      lastResult = localProvider
        ? await runLocalQueueCycle({ localProvider, guardMachine, controller, lockDir, dryRun })
        : (shadowReconcile
          ? await runShadowReconcileCycle({ matrixProvider, runtimeDir, stateDir, accountsConfigPath, startedAtMs, cycleIndex: cycle })
          : await runPrimaryMatrixHttpCycle({ matrixProvider, guardMachine, controller, runtimeDir, stateDir, lockDir, accountsConfigPath, accountFilter, actionKindsFilter, openProfiles, dryRun, windowMode: options.window || 'foreground', minWriteIntervalMs: once ? 0 : (options['min-interval-sec'] != null ? Number(options['min-interval-sec']) * 1000 : null), enablePostPublishHooks: !options['skip-post-hooks'], sessionState, shouldStop: () => stopping }));
      if (once || stopping || (maxSeconds != null && (Date.now() - startedAtMs) >= maxSeconds * 1000)) return lastResult;
      await sleepInt(intervalSec * 1000);
    }
    return lastResult;
  } finally {
    process.removeListener('SIGTERM', onSig); process.removeListener('SIGINT', onSig);
    if (matrixProvider?.outbox && !dryRun) await matrixProvider.outbox.flushPending({ limit: 64, ignoreRetrySchedule: true }).catch(() => {});
    await shutdownWarmOpencliPool().catch(() => {});
    await daemonLock.release();
    if (once && daemonLockName.includes(`once-${process.pid}`)) await fsp.rm(path.join(lockDir, daemonLockName), { force: true }).catch(() => {});
  }
}
