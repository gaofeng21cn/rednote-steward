/**
 * RedNote Steward Multi-Account Publishing & Operations Daemon Facade (`src/lib/daemon.mjs`).
 *
 * Modularized into `src/lib/daemon/*`. Preserves all backwards-compatible named exports.
 */
export {
  buildGovernancePreset,
  evaluateDailyPublishQuota,
  evaluateEditQuotaBlock,
  evaluateGovernancePreflight,
  evaluatePublishDiversityGuard,
  evaluateTrafficAutoFreeze,
  evaluateWarmupPublishBlock,
  isActionHeldByCooldownPolicy,
  listGovernancePresets,
  resolveWarmupStagePolicy,
} from './governance.mjs';
export { buildQuarantineGuardDigest } from './soft-block-cooldown.mjs';
export { HARD_TERMINAL_PLATFORM_CODES } from './daemon/constants.mjs';
export { ensureOpencliBridgeHealthy, resolveManagedAccountsMetadata } from './daemon/accounts.mjs';
export {
  extractAndSanitizeStagedCopy,
  parseEpisodeNumber,
  sanitizeAsciiSeriesId,
  splitTieredTopics,
} from './daemon/copy_sanitizer.mjs';
export {
  archiveNoteCommentsBeforeEditCapDelete,
  evaluateEditCap100024Strategy,
  lookupMetricsForEditCap,
  resolveMetricsForEditCap,
} from './daemon/edit_cap_100024.mjs';
export { healAccountQueueBeforeDispatch, runLocalQueueCycle } from './daemon/local_cycle.mjs';
export { executeClaimedMatrixLease } from './daemon/lease_executor.mjs';
export { runPrimaryMatrixHttpCycle, runShadowReconcileCycle } from './daemon/matrix_cycle.mjs';
export { runDaemon } from './daemon/runner.mjs';
