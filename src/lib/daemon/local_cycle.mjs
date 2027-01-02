import * as fs from 'node:fs';
import * as path from 'node:path';
import { fitBodyToXhsBudget, preflightPackageCompliance, sanitizeTextForProfile } from '../compliance.mjs';
import { withKernelFlock } from '../flock.mjs';
import { atomicWriteJsonFile } from '../outbox.mjs';
import { ensureOpencliBridgeHealthy, readJsonSafe } from './accounts.mjs';
import { HARD_TERMINAL_PLATFORM_CODES } from './constants.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

export async function healAccountQueueBeforeDispatch(controller, alias, { stageRoot = '/tmp/opl-publish-stage' } = {}) {
  try { await controller.healAccountBlockersLive({ account: alias, reconcileQuotaBlockers: true, reconcileDeadRunning: true, window: 'background' }); }
  catch { try { controller.healAccountBlockers({ account: alias }); } catch {} }
  try {
    for (const blk of controller.checkpoint({ account: alias })?.blockers || []) {
      if (!blk?.id || !['running', 'needs_review', 'submitted'].includes(blk.state)) continue;
      if ((await controller.reconcile(blk.id, { window: 'background' }).catch(() => null))?.state === 'verified') continue;
      await controller.reconcile(blk.id, { absent: true, reason: 'Auto-reconciled stale pre-dispatch blocker after live readback check', window: 'background' })
        .catch(() => controller.cancel(blk.id, { reason: 'Auto-cancelled pre-dispatch unsubmitted blocker' }).catch(() => {}));
    }
    const prefix = `${path.resolve(stageRoot)}${path.sep}`;
    for (const t of (typeof controller.plan === 'function' ? controller.plan({ account: alias })?.tasks : []) || []) {
      if (!['draft', 'queued'].includes(t?.state) || t?.write_started_at) continue;
      const mp = String(t.manifest_path || '');
      if (mp && (mp.startsWith(prefix) || mp.startsWith('/tmp/opl-publish-stage/')) && !fs.existsSync(mp)) {
        try { controller.cancel(t.id, { reason: 'Auto-cancelled stale staged lease task after stage directory cleanup' }); } catch {}
      }
    }
    const chk = controller.checkpoint({ account: alias });
    if (chk?.paused && Number(chk?.counts?.running || 0) === 0) controller.resume({ account: alias });
  } catch {}
}

export async function runLocalQueueCycle({ localProvider, guardMachine, controller, lockDir, dryRun = false, autoSanitize = true, simulatePlatformFn = null }) {
  const results = [];
  for (const task of await localProvider.pollEligibleTasks()) {
    const acct = guardMachine.getAccountState(task.accountId);
    if (!acct.dispatchAllowed) { results.push({ episodeKey: task.episodeKey, accountId: task.accountId, skipped: true, reason: `account_${acct.state}`, cooldownUntil: acct.cooldownUntil }); continue; }
    const ep = guardMachine.getEpisodeState(task.episodeKey, task.accountId, { inputDigest: task.inputDigest, actionKind: task.actionKind });
    if (!ep.eligible) { results.push({ episodeKey: task.episodeKey, accountId: task.accountId, skipped: true, reason: `episode_${ep.state}` }); continue; }
    const br = guardMachine.isActionCircuitOpen(task.actionKind);
    if (br.open) { results.push({ episodeKey: task.episodeKey, accountId: task.accountId, skipped: true, reason: `selector_circuit_open:${br.selectorKey}` }); continue; }
    const lockPath = path.join(lockDir, `acct-${task.accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
    results.push(await withKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 15_000, ownerTag: `acct:${task.accountId}` }, async () => {
      try {
        let report = null;
        if (task.packagePath) {
          if (autoSanitize) {
            const pPath = task.packagePath.endsWith('.json') ? task.packagePath : path.join(task.packagePath, 'post.json');
            const pdoc = await readJsonSafe(pPath, null);
            if (pdoc) {
              const title = sanitizeTextForProfile(pdoc.title || '', { profile: task.complianceProfile, maxLen: 20 });
              const body = fitBodyToXhsBudget(sanitizeTextForProfile(pdoc.body || '', { profile: task.complianceProfile, maxLen: 1000, contextHint: title }), Array.isArray(pdoc.topics) ? pdoc.topics : [], 1000);
              if (title !== pdoc.title || body !== pdoc.body) await atomicWriteJsonFile(pPath, { ...pdoc, title, body });
            }
          }
          report = await preflightPackageCompliance(task.packagePath, { profile: task.complianceProfile });
          if (!report.ok) throw Object.assign(new Error(`Compliance preflight blocked (${report.violationCount} violation(s))`), { code: 'compliance_preflight_failed' });
        }
        if (simulatePlatformFn) await simulatePlatformFn(task, { acctState: acct, dryRun });
        else if (task.packagePath) {
          const ing = await controller.ingest(task.packagePath, { dryRun, compliance: task.complianceProfile });
          const tid = !dryRun ? (ing.taskId || ing.task?.id) : null;
          if (tid) { controller.approve(tid, { at: new Date().toISOString(), authorization: 'daemon-local-queue', force: true }); await controller.execute(tid, { dryRun: false, window: 'foreground', autoRepairCover: true }); }
        }
        const outcome = guardMachine.recordOutcome({ accountId: task.accountId, episodeKey: task.episodeKey, inputDigest: task.inputDigest, actionName: task.actionKind, error: null });
        await localProvider.acknowledgeTask(task, { status: 'completed', dryRun, complianceProfile: task.complianceProfile, packVersion: report?.packVersion || null });
        return { episodeKey: task.episodeKey, accountId: task.accountId, ok: true, dryRun, ...outcome };
      } catch (err) {
        const outcome = guardMachine.recordOutcome({ accountId: task.accountId, episodeKey: task.episodeKey, inputDigest: task.inputDigest, actionName: task.actionKind, error: err });
        if (outcome.triggerOpencliHeal) await ensureOpencliBridgeHealthy().catch(() => {});
        return { episodeKey: task.episodeKey, accountId: task.accountId, ok: false, error: err?.message ?? String(err), ...outcome };
      }
    }));
  }
  return { ok: true, provider: 'local-queue', dryRun, processed: results.length, quarantinedEpisodes: guardMachine.countQuarantinedEpisodes(), results };
}
