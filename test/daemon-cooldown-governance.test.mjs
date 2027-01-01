import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  applyCopyRewriteRules,
  auditTextCompliance,
  healMidWordBrokenCommas,
  loadCompliancePack,
  normalizeComplianceProfile,
  sanitizeHumanitiesEditorialText,
  sanitizeMedicalComplianceText,
  sanitizeTextForProfile,
} from '../src/lib/compliance.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError } from '../src/lib/flock.mjs';
import { AccountSoftBlockStateMachine, classifyPublishFailure, summarizePublishError } from '../src/lib/soft-block-cooldown.mjs';
import { LocalQueueTaskProvider, TransactionalOutbox } from '../src/lib/outbox.mjs';
import {
  executeClaimedMatrixLease,
  extractAndSanitizeStagedCopy,
  lookupMetricsForEditCap,
  resolveManagedAccountsMetadata,
  resolveWarmupStagePolicy,
  runPrimaryMatrixHttpCycle,
} from '../src/lib/daemon.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(new URL('../src/cli.mjs', import.meta.url).pathname);

test('M-WP4: declarative compliance_packs/xiaohongshu_rule195.json single source parity', () => {
  const pack = loadCompliancePack();
  assert.equal(pack.schema, 'opl.compliance_pack.xiaohongshu.v1');
  assert.equal(pack.pack_id, 'xiaohongshu_rule195');

  assert.equal(healMidWordBrokenCommas('心，脏与阿，莫西林'), '心脏与阿莫西林');

  const medClean = sanitizeMedicalComplianceText('咩医生亲授：买阿司匹林当防静脉血栓神药吃，立竿见影！');
  assert.equal(auditTextCompliance(medClean, { profile: 'medical-science', surface: 'post.body' }).length, 0);

  const humClean = sanitizeHumanitiesEditorialText('**封神之作**！打开携程App领早鸟优惠，直达历史天花板');
  assert.equal(auditTextCompliance(humClean, { profile: 'humanities-editorial', surface: 'post.body' }).length, 0);
});

test('M-WP4: OS kernel flock() prevents concurrent contention and releases cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-flock-'));
  try {
    const lockPath = path.join(tmp, 'acct.flock');
    const first = await acquireKernelFlock(lockPath, { nonBlocking: true, ownerTag: 'test-1' });
    await assert.rejects(
      () => acquireKernelFlock(lockPath, { nonBlocking: true, ownerTag: 'test-2' }),
      (err) => err instanceof FlockBusyError && err.code === 'flock_busy',
    );
    await first.release();

    const multi = await acquireCanonicalMultiFlock([
      path.join(tmp, 'b.flock'),
      path.join(tmp, 'a.flock'),
    ]);
    assert.equal(multi.locks.length, 2);
    await multi.release();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 Chaos Scenario 4: account soft-block cooldown never quarantines innocent episodes & 2-strike selector breaker trips', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-guard-'));
  try {
    const guard = new AccountSoftBlockStateMachine({
      dbPath: path.join(tmp, 'guard.sqlite'),
      maxContentFailures: 3,
      originalCapPolicy: 'downgrade',
    });
    const baseMs = Date.UTC(2026, 11, 22, 10, 30, 0); // 18:30 CST

    // 1. Daily quota exceeded (-14000) -> account enters cooldown_until next day 00:05 CST, 0 episodes quarantined
    const qOut = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:ep01',
      error: new Error('daily_quota_exceeded (-14000): platform daily ceiling'),
      nowMs: baseMs,
    });
    assert.equal(qOut.accountState, 'cooldown');
    assert.equal(qOut.episodeQuarantined, false);
    assert.equal(qOut.quarantinedCount, 0);
    assert.equal(guard.getEpisodeState('dr-mie:s01:ep01', 'dr-mie').state, 'eligible');
    assert.equal(guard.getAccountState('dr-mie', { nowMs: baseMs + 60_000 }).dispatchAllowed, false);
    // Automatically unfreezes after next day 00:05 CST
    const nextMorningMs = Date.parse(qOut.cooldownUntil) + 1000;
    assert.equal(guard.getAccountState('dr-mie', { nowMs: nextMorningMs }).dispatchAllowed, true);

    // 1b. Security rate-limit (300013) -> account enters 90m cooldown, 0 episodes quarantined
    const secOut = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s07:ep01',
      error: Object.assign(new Error('security_rate_limit_300013: website-login/error?error_code=300013'), { code: 'SECURITY_RATE_LIMIT_300013' }),
      nowMs: baseMs,
    });
    assert.equal(secOut.accountState, 'cooldown');
    assert.equal(secOut.accountAction, 'cooldown_90m_security_300013');
    assert.equal(secOut.episodeQuarantined, false);
    assert.equal(guard.getEpisodeState('ta:s07:ep01', 'traveling-anthropologist').state, 'eligible');
    assert.equal(Date.parse(secOut.cooldownUntil) - baseMs, 90 * 60 * 1000);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs + 91 * 60 * 1000 }).dispatchAllowed, true);

    // 2. Original declaration cap -> auto-downgrades original for today, 0 episodes quarantined
    const origOut = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s07:ep02',
      error: new Error('original declaration control is unsupported; remains unsubmitted'),
      nowMs: baseMs,
    });
    assert.equal(origOut.episodeQuarantined, false);
    assert.equal(origOut.quarantinedCount, 0);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs }).originalDowngradedToday, true);

    // 3. auth_required pauses ONLY that single account while sibling accounts remain ready, 0 episodes quarantined
    const authOut = guard.recordOutcome({
      accountId: 'clinician-pro',
      episodeKey: 'clin:s01:ep01',
      error: new Error('Xiaohongshu login required'),
      nowMs: baseMs,
    });
    assert.equal(authOut.accountState, 'paused_auth_required');
    assert.equal(authOut.episodeQuarantined, false);
    assert.equal(guard.getAccountState('clinician-pro', { nowMs: baseMs }).dispatchAllowed, false);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs }).dispatchAllowed, true);
    assert.equal(guard.countQuarantinedEpisodes(), 0);

    // 4. 2-strike selector failure circuit breaker
    const s1 = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s07:ep03',
      actionName: 'steward-publish',
      error: new Error('Waiting for selector: xhs-publish-btn timed out'),
      nowMs: baseMs,
    });
    assert.equal(s1.selectorBreaker.state, 'closed');
    assert.equal(guard.isActionCircuitOpen('steward-publish').open, false);

    const s2 = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s07:ep03',
      actionName: 'steward-publish',
      error: new Error('Waiting for selector: xhs-publish-btn timed out'),
      nowMs: baseMs + 5000,
    });
    assert.equal(s2.selectorBreaker.state, 'open');
    assert.equal(s2.selectorBreaker.tripped, true);
    assert.equal(guard.isActionCircuitOpen('steward-publish').open, true);
    assert.equal(guard.countQuarantinedEpisodes(), 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 SM-R4 adversarial suite: concurrent CAS contention, interrupted resume/unquarantine & post-terminal rejection', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-smr4-'));
  try {
    // SM-R4(a): Concurrent contention & idempotency deduplication on TransactionalOutbox
    const deliveredPayloads = [];
    const mockClient = {
      configured: true,
      async requestJson(_method, _path, payload) {
        deliveredPayloads.push(payload);
        return { status: 200, body: { ok: true } };
      },
    };
    const outbox = new TransactionalOutbox({ dbPath: path.join(tmp, 'outbox.sqlite'), client: mockClient });
    const sampleAck = {
      account_id: 'dr-mie',
      episode_key: 'dr-mie:s01:ep01',
      action_kind: 'publish_new',
      note_id: '6b296693000000002903faa1',
      live_video_sha256: 'aaaa1111bbbb2222cccc3333dddd4444',
    };
    const keys = await Promise.all(Array.from({ length: 6 }, () => Promise.resolve(outbox.enqueueAck(sampleAck))));
    assert.equal(new Set(keys).size, 1);
    assert.equal(outbox.pendingCount(), 1);
    const flushRes = await outbox.flushPending({ ignoreRetrySchedule: true });
    assert.equal(flushRes.delivered, 1);
    assert.equal(outbox.pendingCount(), 0);

    // SM-R4(b): Mid-flight content defect quarantine auto-resumes when input_digest changes
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite'), maxContentFailures: 2 });
    guard.recordOutcome({ accountId: 'dr-mie', episodeKey: 'dr-mie:s01:bad', inputDigest: 'dig-v1', error: new Error('corrupt_mp4_moov') });
    const q2 = guard.recordOutcome({ accountId: 'dr-mie', episodeKey: 'dr-mie:s01:bad', inputDigest: 'dig-v1', error: new Error('corrupt_mp4_moov') });
    assert.equal(q2.episodeQuarantined, true);
    assert.equal(guard.getEpisodeState('dr-mie:s01:bad', 'dr-mie', { inputDigest: 'dig-v1' }).eligible, false);
    const healed = guard.getEpisodeState('dr-mie:s01:bad', 'dr-mie', { inputDigest: 'dig-v2-fixed' });
    assert.equal(healed.eligible, true);
    assert.equal(healed.failCount, 0);

    // SM-R4(c): Post-terminal late out-of-order failure event leaves terminal published_verified intact
    guard.sealEpisodeTerminal('dr-mie:s01:done', 'dr-mie', 'published_verified');
    const late = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:done',
      inputDigest: 'dig-v1',
      error: new Error('late_callback_timeout_after_verify'),
    });
    assert.equal(late.rejectedPostTerminal, true);
    assert.equal(guard.getEpisodeState('dr-mie:s01:done', 'dr-mie').state, 'published_verified');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 Evidence 6.4: standalone xhs-ops daemon --provider local-queue dry-run without :18950', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-ev64-'));
  try {
    const homeDir = path.join(tmp, 'steward-home');
    const pkgDir = path.join(tmp, 'pkg');
    await fs.mkdir(pkgDir, { recursive: true });
    // Tiny valid 1x1 PNG for standalone package inspection
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    await fs.writeFile(path.join(pkgDir, 'slide1.png'), png1x1);
    await fs.writeFile(path.join(pkgDir, 'cover.png'), png1x1);
    await fs.writeFile(
      path.join(pkgDir, 'post.json'),
      JSON.stringify({
        schemaVersion: 1,
        account: 'standalone_demo',
        kind: 'publish',
        title: '独立本地队列冒烟测试',
        body: '完全脱离 18950 状态中枢与矩阵仓的独立干跑验证。',
        topics: ['历史人类学'],
        images: ['slide1.png'],
      }, null, 2),
    );
    const queueFile = path.join(tmp, 'queue.json');
    await fs.writeFile(
      queueFile,
      JSON.stringify({
        items: [
          {
            episodeKey: 'standalone:demo:ep01',
            accountId: 'standalone_demo',
            alias: 'standalone_demo',
            kind: 'publish_new',
            complianceProfile: 'humanities-editorial',
            packagePath: path.join(pkgDir, 'post.json'),
            inputDigest: 'sha256-demo-001',
          },
        ],
      }, null, 2),
    );

    const env = {
      ...process.env,
      XHS_OPS_HOME: homeDir,
      XHS_OPS_OWNER_HOME: path.join(tmp, 'owners'),
      OPL_STATE_API_URL: '',
    };
    await execFileAsync(process.execPath, [
      CLI_PATH, 'account', 'add', 'standalone_demo', '--user-id', '5571d1e20bf90c2087ff3365', '--profile', 'demo-prof',
    ], { env });

    const { stdout } = await execFileAsync(process.execPath, [
      CLI_PATH, 'daemon', '--provider', 'local-queue', '--queue-file', queueFile, '--dry-run', '--once',
    ], { env });
    const res = JSON.parse(stdout);
    assert.equal(res.ok, true);
    assert.equal(res.provider, 'local-queue');
    assert.equal(res.dryRun, true);
    assert.equal(res.processed, 1);
    assert.equal(res.quarantinedEpisodes, 0);
    assert.equal(res.results[0].ok, true);

    const provider = new LocalQueueTaskProvider({ queueFile });
    const remaining = await provider.pollEligibleTasks();
    assert.equal(remaining.length, 0);

    const pol = resolveWarmupStagePolicy({
      warmup_policy: {
        enabled: true,
        started_at: '2026-12-20',
        ramp_stages: [{ days: 'D1-D2', daily_cap: 0 }, { days: 'D3-D7', daily_cap: 5 }],
      },
    }, Date.UTC(2026, 11, 22, 4, 0, 0));
    assert.equal(pol.days, 'D3-D7');
    assert.equal(pol.dailyCap, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('classifyPublishFailure routes inventory DOM load errors to selector_drift without quarantining episodes', () => {
  const res1 = classifyPublishFailure('No creator note cards loaded');
  assert.equal(res1.kind, 'selector_drift');
  assert.equal(res1.category, 'selector_failure');
  assert.equal(res1.selectorKey, 'creator_note_manager_inventory');
  assert.equal(res1.quarantineEpisode, false);
  assert.equal(res1.pauseAccountOnly, false);

  const res2 = classifyPublishFailure(new Error('Creator note manager returned an unexpected card list'));
  assert.equal(res2.kind, 'selector_drift');
  assert.equal(res2.selectorKey, 'creator_note_manager_inventory');
  assert.equal(res2.quarantineEpisode, false);
});

test('classifyPublishFailure routes custom cover unavailable errors to selector_drift without quarantining episodes', () => {
  const res1 = classifyPublishFailure('The custom cover control is unavailable; the cover stage remains unsubmitted ({"count":1,"visible":[false]})');
  assert.deepEqual(res1, {
    kind: 'selector_drift',
    category: 'selector_failure',
    selectorKey: 'creator_cover_edit_entry',
    quarantineEpisode: false,
    pauseAccountOnly: false,
  });

  const res2 = classifyPublishFailure(new Error('The custom cover preview is unavailable; the cover stage remains unsubmitted'));
  assert.deepEqual(res2, {
    kind: 'selector_drift',
    category: 'selector_failure',
    selectorKey: 'creator_cover_edit_entry',
    quarantineEpisode: false,
    pauseAccountOnly: false,
  });
});

test('classifyPublishFailure routes transient publish/browser timeouts to soft_block without quarantining while preserving explicit content defects', () => {
  for (const sample of [
    'publish confirmation timed out after 55s',
    new Error('page.goto: net::ERR_TIMED_OUT'),
    Object.assign(new Error('readback review pending'), { code: 'readback_needs_review' }),
    new Error('Target closed during navigation'),
  ]) {
    const cls = classifyPublishFailure(sample);
    assert.deepEqual(cls, {
      kind: 'soft_block',
      category: 'transient_browser_timeout',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    });
  }

  for (const realDefect of [
    'SM-R3 video SHA-256 mismatch',
    'Pre-submit body mismatch',
    'rule195 compliance violation',
  ]) {
    const cls = classifyPublishFailure(realDefect);
    assert.equal(cls.kind, 'content_defect');
    assert.equal(cls.quarantineEpisode, true);
  }
});

test('transient_browser_timeout triggers bounded episode retry_backoff without entering paused_auth_required', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-timeout-backoff-'));
  try {
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const baseMs = Date.parse('2026-12-26T00:02:43+08:00');
    const out1 = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s01:03_timeout',
      error: new Error('publish confirmation timed out after 55s'),
      nowMs: baseMs,
    });
    assert.equal(out1.accountAction, 'episode_short_retry_backoff');
    assert.equal(out1.accountState, 'ready');
    assert.equal(out1.backoffMinutes, 2);
    assert.equal(out1.episodeQuarantined, false);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs }).dispatchAllowed, true);
    assert.equal(guard.getEpisodeState('ta:s01:03_timeout', 'traveling-anthropologist', { nowMs: baseMs + 60_000 }).eligible, false);
    assert.equal(guard.getEpisodeState('ta:s01:03_timeout', 'traveling-anthropologist', { nowMs: baseMs + 121_000 }).eligible, true);

    const out2 = guard.recordOutcome({
      accountId: 'traveling-anthropologist',
      episodeKey: 'ta:s01:03_timeout',
      error: new Error('publish confirmation timed out after 55s'),
      nowMs: baseMs + 125_000,
    });
    assert.equal(out2.backoffMinutes, 4);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs + 125_000 }).state, 'ready');

    // Explicit auth failure still pauses only that account
    const authOut = guard.recordOutcome({
      accountId: 'clinician-pro',
      episodeKey: 'cp:s01:01_auth',
      error: new Error('Xiaohongshu login required'),
      nowMs: baseMs + 130_000,
    });
    assert.equal(authOut.accountState, 'paused_auth_required');
    assert.equal(guard.getAccountState('clinician-pro', { nowMs: baseMs + 130_000 }).dispatchAllowed, false);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs + 130_000 }).dispatchAllowed, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('deleted_on_platform allows only republish_deleted and promotes solely with allowRepublishPromotion', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-repub-'));
  try {
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const key = 'dr-mie:s01:ep04';
    guard.sealEpisodeTerminal(key, 'dr-mie', 'deleted_on_platform');

    // Non-republish actions stay blocked
    assert.equal(guard.getEpisodeState(key, 'dr-mie').eligible, false);
    assert.equal(guard.getEpisodeState(key, 'dr-mie', { actionKind: 'swap_video' }).eligible, false);
    assert.equal(guard.getEpisodeState(key, 'dr-mie', { actionKind: 'publish_new' }).eligible, false);
    // Explicit republish_deleted is allowed through
    assert.equal(guard.getEpisodeState(key, 'dr-mie', { actionKind: 'republish_deleted' }).eligible, true);

    // Without allowRepublishPromotion, deleted_on_platform stays immutable
    const blocked = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: key,
      actionName: 'swap_video',
      error: null,
    });
    assert.equal(blocked.unchanged, true);
    assert.equal(guard.getEpisodeState(key, 'dr-mie').state, 'deleted_on_platform');

    // With allowRepublishPromotion, promotes cleanly to published_verified and locks permanently
    const promoted = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: key,
      actionName: 'republish_deleted',
      allowRepublishPromotion: true,
      error: null,
    });
    assert.equal(promoted.promotedFromDeleted, true);
    assert.equal(promoted.state, 'published_verified');
    assert.equal(guard.getEpisodeState(key, 'dr-mie', { actionKind: 'republish_deleted' }).eligible, false);
    const lateErr = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: key,
      actionName: 'republish_deleted',
      error: new Error('late_post_terminal_error'),
    });
    assert.equal(lateErr.rejectedPostTerminal, true);
    assert.equal(guard.getEpisodeState(key, 'dr-mie').state, 'published_verified');

    // quarantineEpisode preserves terminal states and isolates live high-engagement 100024 notes
    const termQ = guard.quarantineEpisode(key, 'dr-mie', { inputDigest: 'd1', reason: 'note_edit_cap_100024_preserve_high_engagement' });
    assert.equal(termQ.rejectedPostTerminal, true);
    const liveKey = 'dr-mie:s02:ep01';
    const liveQ = guard.quarantineEpisode(liveKey, 'dr-mie', { inputDigest: 'd1', reason: 'note_edit_cap_100024_preserve_high_engagement' });
    assert.equal(liveQ.quarantined, true);
    assert.equal(guard.getEpisodeState(liveKey, 'dr-mie', { inputDigest: 'd1' }).eligible, false);
    assert.equal(guard.getEpisodeState(liveKey, 'dr-mie', { inputDigest: 'd2' }).eligible, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('lookupMetricsForEditCap reads stateDir metrics snapshot rows and fails closed when missing', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-met-'));
  try {
    const metricsDir = path.join(tmp, 'ledgers', 'dr-mie', 'metrics');
    await fs.mkdir(metricsDir, { recursive: true });
    await fs.writeFile(path.join(metricsDir, 'xhs_metrics_snapshot.json'), JSON.stringify({
      rows: [
        { note_id: 'a'.repeat(24), views: 120, likes: 4, collects: 1, comments: 0 },
        { note_id: 'b'.repeat(24), views: 980, likes: 45, collects: 32, comments: 3 },
      ],
    }));
    const low = await lookupMetricsForEditCap({ stateDir: tmp, accountId: 'dr-mie', noteId: 'a'.repeat(24) });
    assert.deepEqual(low, { views: 120, likes: 4, collects: 1, comments: 0 });
    const high = await lookupMetricsForEditCap({ stateDir: tmp, accountId: 'dr-mie', noteId: 'b'.repeat(24) });
    assert.deepEqual(high, { views: 980, likes: 45, collects: 32, comments: 3 });
    assert.equal(await lookupMetricsForEditCap({ stateDir: tmp, accountId: 'dr-mie', noteId: 'c'.repeat(24) }), null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('note_delete_pending_review classifies cleanly and applies progressive 5m->10m->20m short backoff', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-rev-backoff-'));
  try {
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const baseMs = Date.parse('2026-12-23T06:50:00.000Z');
    const err1 = new Error('note_in_review_retry_later: Note 6af900d60000000025013038 is in 审核中 tab');
    err1.code = 'note_in_review_retry_later';
    const out1 = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:lupus:03',
      actionName: 'swap_video',
      error: err1,
      nowMs: baseMs,
    });
    assert.equal(out1.classification.category, 'note_delete_pending_review');
    assert.equal(out1.accountAction, 'defer_delete_until_review_clears');
    assert.equal(out1.backoffMinutes, 5);
    assert.equal(out1.episodeQuarantined, false);
    assert.equal(Date.parse(out1.cooldownUntil) - baseMs, 5 * 60 * 1000);

    const err2 = new Error('note_delete_pending_review auto-delete unconfirmed: exit=66 status=unknown');
    err2.code = 'note_delete_pending_review';
    const out2 = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:lupus:03',
      actionName: 'swap_video',
      error: err2,
      nowMs: baseMs + 6 * 60 * 1000,
    });
    assert.equal(out2.classification.category, 'note_delete_pending_review');
    assert.equal(out2.backoffMinutes, 10);
    assert.equal(Date.parse(out2.cooldownUntil) - (baseMs + 6 * 60 * 1000), 10 * 60 * 1000);

    const err3 = new Error('note_delete_pending_review auto-delete unconfirmed: exit=66 status=unknown');
    err3.code = 'note_delete_pending_review';
    const out3 = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:lupus:03',
      actionName: 'swap_video',
      error: err3,
      nowMs: baseMs + 20 * 60 * 1000,
    });
    assert.equal(out3.backoffMinutes, 20);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('TransactionalOutbox.flushPending serializes concurrent flushes and survives errors without poisoning queue', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-sf-'));
  try {
    const seenKeys = [];
    let failFirst = true;
    const mockClient = {
      configured: true,
      async requestJson(_method, _path, payload, { idempotencyKey }) {
        await new Promise((r) => setTimeout(r, 35));
        if (failFirst) {
          failFirst = false;
          throw new Error('transient_network_blip');
        }
        seenKeys.push(idempotencyKey || payload.idempotency_key);
        return { status: 200, body: { ok: true } };
      },
    };
    const outbox = new TransactionalOutbox({ dbPath: path.join(tmp, 'outbox.sqlite'), client: mockClient });
    const makeAck = (idx) => ({
      account_id: idx % 2 === 0 ? 'dr-mie' : 'traveling-anthropologist',
      episode_key: `ep:sf:${idx}`,
      action_kind: 'swap_video',
      note_id: `${String(idx).padStart(24, '0')}`,
      live_video_sha256: `sha_${idx}`,
    });
    const [r1, r2, r3] = await Promise.all([
      outbox.enqueueAndFlush(makeAck(1)),
      outbox.enqueueAndFlush(makeAck(2)),
      outbox.enqueueAndFlush(makeAck(3)),
    ]);
    assert.ok(r1.deferred >= 1 || r2.delivered >= 1 || r3.delivered >= 1);
    await outbox.flushPending({ ignoreRetrySchedule: true });
    assert.equal(seenKeys.length, 3);
    assert.equal(new Set(seenKeys).size, 3);
    assert.equal(outbox.pendingCount(), 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('summarizePublishError strips noisy media telemetry JSON and surfaces real OpenCLI failure message', () => {
  const noisyLines = Array.from({ length: 12 }, (_, i) =>
    `Replacement media: {"videoPresent":true,"changed":false,"errors":[],"netActive":true,"netCompleted":${i},"pending":true}`
  );
  const fullErr = [
    ...noisyLines,
    'ok: false',
    'error:',
    '  code: COMMAND_EXEC',
    '  message: >-',
    '    Pre-submit body mismatch (expected 296 chars, got 323;',
    '    actual="...#长途飞行必看#踝泵运动#特邀旅行中的人类学家#纸剧场")',
    '  exitCode: 1',
  ].join('\n');
  const summary = summarizePublishError(fullErr, 360);
  assert.match(summary, /Pre-submit body mismatch/);
  assert.doesNotMatch(summary, /Replacement media:/);
});

test('tag_id 79559549 improper medical compliance guard blocks and sanitizes both real incident samples', () => {
  const psychTitle = '抗抑郁药起效时间窗与规范用药常识';
  const psychBody = [
    '鼓起勇气吃上抗抑郁药才三五天，心情没好转，胃里反倒有点泛恶心。',
    '其实这不是开错药，轻微反胃随餐吃几天大多能适应，通常要连续吃两到四周才显效。',
  ].join('\n\n');
  assert.ok(auditTextCompliance(psychTitle, { profile: 'medical-science', surface: 'post.title' }).some(v => v.code === 'improper_medical_psych_rx_coaching'));
  assert.ok(auditTextCompliance(psychBody, { profile: 'medical-science', surface: 'post.body' }).some(v => v.code === 'improper_medical_psych_rx_coaching'));
  const cleanPsychTitle = sanitizeMedicalComplianceText(psychTitle);
  const cleanPsychBody = sanitizeMedicalComplianceText(psychBody, { contextHint: cleanPsychTitle });
  assert.equal(auditTextCompliance(cleanPsychTitle, { profile: 'medical-science', surface: 'post.title' }).length, 0);
  assert.equal(auditTextCompliance(cleanPsychBody, { profile: 'medical-science', surface: 'post.body' }).length, 0);

  const hemBody = [
    '老有人问：大夫我把痔疮割了，是不是一辈子永不复发？三年保证催出新痔疮！',
    '只要超过五分钟，重力加腹压就会，让痔静脉丛像扎紧橡，皮筋一样急剧充血拉断悬韧带！',
    '防复发头号免钱神方：早晚，做提肛运动，停，三秒、呼气彻底放松，活血防下垂。',
    '用纯水湿厕纸温柔，按干，肛门一辈子清清爽爽。',
    '',
    '参考资料',
    '',
    '',
    '医学科普仅供参考，具体诊疗请以正规医院面诊为准。',
  ].join('\n');
  const hemHits = auditTextCompliance(hemBody, { profile: 'medical-science', surface: 'post.body' });
  assert.ok(hemHits.some(v => v.code === 'uncertified_doctor_persona_claim'));
  assert.ok(hemHits.some(v => v.code === 'medical_efficacy_or_drug_absolute'));
  assert.ok(hemHits.some(v => v.code === 'empty_reference_section'));

  const cleanHem = sanitizeMedicalComplianceText(hemBody);
  assert.equal(auditTextCompliance(cleanHem, { profile: 'medical-science', surface: 'post.body' }).length, 0);
  assert.doesNotMatch(cleanHem, /就会，让|橡，皮筋|早晚，做|停，三秒|温柔，按干/);
  assert.doesNotMatch(cleanHem, /参考资料/);
});

test('account-level blocker errors classify as soft_block account_blocker_unresolved and never increment fail_count or quarantine episodes', async () => {
  const blockerSamples = [
    new Error('Account is blocked by xhs_c6b7db076b304db9bcdb (running); reconcile that attempt first'),
    Object.assign(
      new Error('Account is blocked by xhs_0d76db131db547b6a637 in /tmp/steward; reconcile that attempt before another write'),
      { code: 'account_write_unresolved' },
    ),
    new Error('Task is running; reconcile an unresolved attempt before authorizing a retry'),
    new Error('Task is needs_review after a platform write started; reconcile the attempt or pass force to retry'),
    new Error('Task queue is paused: manual operator maintenance'),
    Object.assign(new Error('This account or browser profile belongs to another state owner'), { code: 'state_owner_conflict' }),
    new Error('Cover edit task xhs_11223344556677889900 is still running; wait before retrying'),
  ];

  for (const sample of blockerSamples) {
    const cls = classifyPublishFailure(sample);
    assert.deepEqual(cls, {
      kind: 'soft_block',
      category: 'account_blocker_unresolved',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    });
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-acct-blocker-'));
  try {
    const guard = new AccountSoftBlockStateMachine({
      dbPath: path.join(tmp, 'guard.sqlite'),
      maxContentFailures: 2,
    });
    const baseMs = Date.UTC(2026, 11, 23, 5, 0, 0);

    // Even 6 repeated hits on the exact same episode MUST NEVER increment failCount or quarantine any episode
    for (let i = 0; i < 6; i += 1) {
      const out = guard.recordOutcome({
        accountId: 'dr-mie',
        episodeKey: 'dr-mie:lipids:03_one_number_two_people',
        inputDigest: 'dig-std26',
        actionName: 'swap_video',
        error: new Error('Account is blocked by xhs_c6b7db076b304db9bcdb (running); reconcile that attempt first'),
        nowMs: baseMs + i * 1000,
      });
      assert.equal(out.ok, false);
      assert.equal(out.classification.kind, 'soft_block');
      assert.equal(out.classification.category, 'account_blocker_unresolved');
      assert.equal(out.accountState, 'cooldown');
      assert.equal(out.triggerBlockerHeal, true);
      assert.equal(out.episodeQuarantined, false);
      assert.equal(out.quarantinedCount, 0);
    }

    const epSt = guard.getEpisodeState('dr-mie:lipids:03_one_number_two_people', 'dr-mie', { inputDigest: 'dig-std26' });
    assert.equal(epSt.state, 'eligible');
    assert.equal(epSt.eligible, true);
    assert.equal(epSt.failCount, 0);
    assert.equal(guard.countQuarantinedEpisodes(), 0);

    // Sibling account stays ready while dr-mie cools down for 30s and then auto-resumes
    assert.equal(guard.getAccountState('dr-mie', { nowMs: baseMs + 10_000 }).dispatchAllowed, false);
    assert.equal(guard.getAccountState('traveling-anthropologist', { nowMs: baseMs + 10_000 }).dispatchAllowed, true);
    assert.equal(guard.getAccountState('dr-mie', { nowMs: baseMs + 40_000 }).dispatchAllowed, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('SM-R1/SM-R4: published_verified unlocks ONLY for in-place swaps with a newer bundle digest while blocking publish_new and duplicate digests', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-mwp4-digest-unlock-'));
  try {
    const dbPath = path.join(tmp, 'guard.sqlite');

    // Simulate a legacy DB created before verified_digest column existed
    const { DatabaseSync } = await import('node:sqlite');
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE episode_guard_states (
        episode_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'eligible',
        epoch INTEGER NOT NULL DEFAULT 1,
        fail_count INTEGER NOT NULL DEFAULT 0,
        quarantined_digest TEXT,
        cooldown_until TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO episode_guard_states (episode_key, account_id, state, epoch, fail_count, updated_at)
      VALUES ('dr-mie:hypertension:07_keep_the_medicine', 'dr-mie', 'published_verified', 1, 0, '2026-12-23T00:00:00.000Z');
    `);
    legacyDb.close();

    const guard = new AccountSoftBlockStateMachine({ dbPath });
    const epKey = 'dr-mie:hypertension:07_keep_the_medicine';

    // 1. publish_new MUST remain permanently blocked even on legacy NULL verified_digest or new digest
    const pubAttempt = guard.getEpisodeState(epKey, 'dr-mie', {
      inputDigest: 'sha-std27-v1',
      actionKind: 'publish_new',
    });
    assert.equal(pubAttempt.state, 'published_verified');
    assert.equal(pubAttempt.eligible, false);

    // 2. swap_video with upgraded Std 2.7 digest unlocks cleanly and advances epoch
    const swapUnlock = guard.getEpisodeState(epKey, 'dr-mie', {
      inputDigest: 'sha-std27-v1',
      actionKind: 'swap_video',
    });
    assert.equal(swapUnlock.state, 'eligible');
    assert.equal(swapUnlock.eligible, true);
    assert.equal(swapUnlock.epoch, 2);

    // 3. Completing swap_video seals verified_digest = 'sha-std27-v1'
    const sealed = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: epKey,
      inputDigest: 'sha-std27-v1',
      actionName: 'swap_video',
      expectedEpisodeEpoch: 2,
      error: null,
    });
    assert.equal(sealed.ok, true);
    assert.equal(sealed.state, 'published_verified');
    assert.equal(sealed.epoch, 3);

    // 4. Duplicate swap_video with the SAME 'sha-std27-v1' digest stays blocked
    const dupSwap = guard.getEpisodeState(epKey, 'dr-mie', {
      inputDigest: 'sha-std27-v1',
      actionKind: 'swap_video',
    });
    assert.equal(dupSwap.state, 'published_verified');
    assert.equal(dupSwap.eligible, false);

    // 5. Future Std 2.8 swap_video with a newer digest unlocks again
    const nextSwap = guard.getEpisodeState(epKey, 'dr-mie', {
      inputDigest: 'sha-std28-v2',
      actionKind: 'swap_video',
    });
    assert.equal(nextSwap.state, 'eligible');
    assert.equal(nextSwap.eligible, true);
    assert.equal(nextSwap.epoch, 4);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('declarative multi-layer copy rewrites unify shared_sanitize_rules, clinical-peer profile, and per-account copy_rewrites', async () => {
  const pack = loadCompliancePack();
  assert.equal(pack.version, '2026.12.30-rev2.2');
  assert.ok(Array.isArray(pack.shared_sanitize_rules) && pack.shared_sanitize_rules.length >= 4);
  assert.equal(normalizeComplianceProfile('clinical-peer'), 'medical-science');

  for (const prof of ['general', 'medical-science', 'clinical-peer', 'humanities-editorial']) {
    const out = sanitizeTextForProfile(
      '本集深度融合Obsidian个人思考笔记与Obsidian长文，改编自Obsidian《临床田野札记》。',
      { profile: prof },
    );
    assert.doesNotMatch(out, /Obsidian/i);
    assert.match(out, /田野思考笔记/);
    assert.match(out, /田野长文/);
    assert.match(out, /改编自《临床田野札记》/);
  }

  const srtOut = sanitizeTextForProfile(
    '1\n00:00:01,000 --> 00:00:04,500\n整理自Obsidian手记与内部代号ALPHA\n',
    {
      profile: 'general',
      isSrt: true,
      brandName: '循证实验室',
      extraRules: [{ pattern: '内部代号ALPHA', flags: 'g', replacement: '{{BRAND_NAME}}专栏' }],
    },
  );
  assert.match(srtOut, /00:00:01,000 --> 00:00:04,500/);
  assert.match(srtOut, /整理自田野手记与循证实验室专栏/);
  assert.equal(
    applyCopyRewriteRules('测试稿件', [{ pattern: '测试', flags: 'g', replacement: '{{BRAND_NAME}}' }], { brandName: '专栏' }),
    '专栏稿件',
  );

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-copy-rewrites-'));
  try {
    const cfgPath = path.join(tmp, 'accounts.json');
    await fs.writeFile(cfgPath, JSON.stringify({
      accounts: {
        'clinician-pro': {
          alias: 'clinician',
          display_name: '循证专栏',
          compliance_profile: 'clinical-peer',
          copy_rewrites: [
            { pattern: '内部工作底稿', flags: 'g', replacement: '{{BRAND_NAME}}文献札记' },
          ],
        },
      },
    }));
    const accountsMeta = await resolveManagedAccountsMetadata({
      accountsConfigPath: cfgPath,
      stewardHome: tmp,
      boundAccounts: [{ alias: 'clinician', accountId: 'clinician-pro', userId: '5571d1e20bf90c2087ff3365', profile: 'clin' }],
    });
    assert.equal(accountsMeta['clinician-pro'].copyRewrites.length, 1);

    const stageDir = path.join(tmp, 'stage');
    await fs.mkdir(stageDir, { recursive: true });
    await fs.writeFile(
      path.join(stageDir, 'copy.txt'),
      '【标题】阿司匹林与Obsidian手记\n【正文】本篇改编自Obsidian个人思考笔记与内部工作底稿，买阿司匹林当防静脉血栓神药吃。\n【话题】#循证医学\n',
      'utf8',
    );
    const sanitized = await extractAndSanitizeStagedCopy({
      stageDir,
      staged: { copyFileName: 'copy.txt' },
      lease: { input_payload: { item_id: '01_demo' } },
      accountMeta: accountsMeta['clinician-pro'],
    });
    assert.doesNotMatch(sanitized.title, /Obsidian|阿司匹林/i);
    assert.doesNotMatch(sanitized.body, /Obsidian|内部工作底稿|阿司匹林|神药/i);
    assert.match(sanitized.body, /田野思考笔记/);
    assert.match(sanitized.body, /循证专栏文献札记/);
    assert.equal(auditTextCompliance(sanitized.body, { profile: 'clinical-peer', surface: 'post.body' }).length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('executeClaimedMatrixLease reports publish-side quarantines to State Hub (/v1/publish/fail) instead of silent 1h parking', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-pub-fail-report-'));
  try {
    const guardDb = path.join(tmp, 'daemon-guard.sqlite');
    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: guardDb, maxContentFailures: 3 });
    const reported = [];
    const heartbeats = [];
    const releases = [];
    const provider = {
      artifacts: {
        stageRoot: tmp,
        async stageLeaseBundle() {
          throw new Error('SM-R3 video SHA-256 mismatch vs lease stage (abc !== def)');
        },
        async cleanupStageDir() {},
      },
      async heartbeatLease(leaseId, claimToken, opts) {
        heartbeats.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
      async releaseLease(leaseId, claimToken, opts) {
        releases.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
      async reportPublishFailure(leaseId, claimToken, opts) {
        reported.push({ leaseId, claimToken, ...opts });
        return { ok: true, status: 200, body: { ok: true, state: 'quarantined', quarantined: true } };
      },
    };
    const baseArgs = {
      accountMeta: { account_id: 'dr-mie', alias: 'medical' },
      matrixProvider: provider,
      guardMachine,
      controller: {},
      stateDir: tmp,
      lockDir: tmp,
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, prefetchHits: {} },
    };
    const makeLease = (id) => ({
      lease_id: id,
      claim_token: `tok_${id}`,
      episode_key: 'dr-mie:series_a:ep_01',
      action_kind: 'publish_new',
      input_payload: { stages: { video: { artifact_sha256: 'def000' } } },
    });

    // Advance clock past retry_backoff between strikes 1 -> 2 -> 3
    let fakeNow = Date.now();
    t.mock.method(Date, 'now', () => fakeNow);

    // Strikes 1 and 2: backoff + immediate releaseLease (no silent abandonment)
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l1') });
    fakeNow += 60_000;
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l2') });
    assert.equal(releases.length, 2);
    assert.equal(reported.length, 0);

    // Strike 3: quarantined -> reports to /v1/publish/fail with SM-R3 code, then drops local shadow quarantine once Hub acks
    fakeNow += 120_000;
    const res3 = await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l3') });
    assert.equal(res3.episodeState, 'quarantined');
    assert.equal(reported.length, 1);
    assert.equal(reported[0].errorCode, 'publish_sm_r3_digest_mismatch');
    assert.equal(reported[0].quarantine, true);
    assert.equal(heartbeats.length, 0);
    assert.equal(
      guardMachine.getEpisodeState('dr-mie:series_a:ep_01', 'dr-mie', {
        inputDigest: 'def000',
        actionKind: 'publish_new',
      }).state,
      'eligible',
    );

    // Offline fallback: if Hub fails to ack strike 3, local guard retains quarantine and forwards on the next claim
    let hubOnline = false;
    const offlineProvider = {
      ...provider,
      async reportPublishFailure(leaseId, claimToken, opts) {
        if (!hubOnline) return { ok: false, status: 503 };
        reported.push({ leaseId, claimToken, ...opts });
        return { ok: true, status: 200, body: { ok: true, state: 'quarantined', quarantined: true } };
      },
    };
    const offlineArgs = { ...baseArgs, matrixProvider: offlineProvider };
    const makeOfflineLease = (id) => ({
      lease_id: id,
      claim_token: `tok_${id}`,
      episode_key: 'dr-mie:series_a:ep_offline',
      action_kind: 'publish_new',
      input_payload: { stages: { video: { artifact_sha256: 'off000' } } },
    });
    await executeClaimedMatrixLease({ ...offlineArgs, lease: makeOfflineLease('o1') });
    fakeNow += 60_000;
    await executeClaimedMatrixLease({ ...offlineArgs, lease: makeOfflineLease('o2') });
    fakeNow += 120_000;
    const resOff3 = await executeClaimedMatrixLease({ ...offlineArgs, lease: makeOfflineLease('o3') });
    assert.equal(resOff3.episodeState, 'quarantined');
    assert.equal(
      guardMachine.getEpisodeState('dr-mie:series_a:ep_offline', 'dr-mie', {
        inputDigest: 'off000',
        actionKind: 'publish_new',
      }).state,
      'quarantined',
    );
    hubOnline = true;
    const res4 = await executeClaimedMatrixLease({ ...offlineArgs, lease: makeOfflineLease('o4') });
    assert.equal(res4.reportedToHub, true);
    assert.equal(reported.length, 2);
    assert.equal(heartbeats.length, 0);

    // Intentional 100024 edit-cap preservation stays parked locally and does NOT enter quarantine repair
    guardMachine.quarantineEpisode('dr-mie:graves:06', 'dr-mie', {
      inputDigest: 'cap123',
      reason: 'note_edit_cap_100024_preserve_high_engagement',
    });
    const resCap = await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        lease_id: 'l_cap',
        claim_token: 'tok_cap',
        episode_key: 'dr-mie:graves:06',
        action_kind: 'swap_video',
        input_payload: { stages: { video: { artifact_sha256: 'cap123' } } },
      },
    });
    assert.equal(resCap.reason, 'episode_quarantined_locally');
    assert.equal(reported.length, 2);
    assert.equal(heartbeats.length, 1);
    assert.equal(heartbeats[0].extendSec, 3600);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('local quarantine digest includes manifest revision while preserving 100024 edit-cap parking', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-manifest-qdigest-'));
  try {
    const dbPath = path.join(tmp, 'daemon-guard.sqlite');
    const guardMachine = new AccountSoftBlockStateMachine({ dbPath, maxContentFailures: 3 });
    const reported = [];
    const heartbeats = [];
    const releases = [];
    let stageCalls = 0;
    const provider = {
      artifacts: {
        stageRoot: tmp,
        async stageLeaseBundle(lease) {
          stageCalls += 1;
          const mUri = String(lease?.manifest_uri || '');
          if (mUri.includes('r2_old')) {
            throw new Error('SM-R3 video SHA-256 mismatch vs bundle.json (vvv !== old)');
          }
          // Stop after confirming r3 entered stageLeaseBundle() instead of bouncing stale r2 error
          const err = new Error('temporary network unreachable after entering r3 stage');
          err.code = 'ECONNRESET';
          throw err;
        },
        async cleanupStageDir() {},
      },
      async heartbeatLease(leaseId, claimToken, opts) {
        heartbeats.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
      async releaseLease(leaseId, claimToken, opts) {
        releases.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
      async reportPublishFailure(leaseId, claimToken, opts) {
        reported.push({ leaseId, claimToken, ...opts });
        return { ok: true, status: 200, body: { ok: true, state: 'quarantined', quarantined: true } };
      },
    };
    const baseArgs = {
      accountMeta: { account_id: 'clinician-pro', alias: 'clinician' },
      matrixProvider: provider,
      guardMachine,
      controller: {},
      stateDir: tmp,
      lockDir: tmp,
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, prefetchHits: {} },
    };
    const makeLease = (id, epKey, mUri, mSha, vSha = 'v_same_sha_64') => ({
      lease_id: id,
      claim_token: `tok_${id}`,
      episode_key: epKey,
      action_kind: 'swap_video',
      manifest_uri: mUri,
      input_payload: {
        manifest_uri: mUri,
        bundle_manifest_sha256: mSha,
        stages: { video: { artifact_sha256: vSha } },
        live_binding: { note_id: '6b2c9a5b0000000028011a38', live_state: 'published' },
      },
    });

    let fakeNow = Date.now();
    t.mock.method(Date, 'now', () => fakeNow);

    // 1. Three strikes on r2 report quarantine to Hub -> Hub confirms -> local shadow quarantine cleared immediately (single source of truth)!
    const ep = 'clinician-pro:s01:04_ep';
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l1', ep, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    fakeNow += 60_000;
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l2', ep, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    fakeNow += 120_000;
    const res3 = await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l3', ep, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    assert.equal(res3.episodeState, 'quarantined');
    assert.equal(stageCalls, 3);
    assert.equal(reported.length, 1);

    const rowAfterDelegation = guardMachine.getEpisodeState(ep, 'clinician-pro', {
      inputDigest: 'v_same_sha_64',
      quarantineDigest: 'v_same_sha_64|m:accounts/a/revs/r2_old.bundle.json@m_r2_sha',
    });
    assert.equal(rowAfterDelegation.state, 'eligible');
    assert.equal(rowAfterDelegation.eligible, true);

    // 2. Offline fallback: if Hub report fails (`ok:false`), local guard keeps episode parked until manifest revision advances
    const origReport = provider.reportPublishFailure;
    provider.reportPublishFailure = async (leaseId, claimToken, opts) => {
      reported.push({ leaseId, claimToken, ...opts });
      return { ok: false, status: 503 };
    };
    const offEp = 'clinician-pro:s01:offline_ep';
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('o1', offEp, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    fakeNow += 60_000;
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('o2', offEp, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    fakeNow += 120_000;
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('o3', offEp, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    assert.equal(stageCalls, 6);
    const resStillR2 = await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('o4', offEp, 'accounts/a/revs/r2_old.bundle.json', 'm_r2_sha') });
    assert.equal(resStillR2.reason, 'episode_quarantined_locally');
    assert.equal(stageCalls, 6);
    provider.reportPublishFailure = origReport;

    // 3. Same video SHA but advanced manifest r3 auto-unquarantines and enters stageLeaseBundle()
    const resR3 = await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l5', offEp, 'accounts/a/revs/r3_new.bundle.json', 'm_r3_sha') });
    assert.equal(stageCalls, 7);
    assert.notEqual(resR3.reason, 'episode_quarantined_reported_to_hub');

    // 4a. Legacy row quarantined with raw video SHA (no |m:) auto-unquarantines on r3 manifest
    const legacyEp = 'clinician-pro:s01:legacy_ep';
    guardMachine.quarantineEpisode(legacyEp, 'clinician-pro', {
      inputDigest: 'v_same_sha_64',
      reason: 'SM-R3 video SHA-256 mismatch vs bundle.json (v_same_sha_64 !== old_r2)',
    });
    await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l6', legacyEp, 'accounts/a/revs/r3_new.bundle.json', 'm_r3_sha') });
    assert.equal(stageCalls, 8);

    // 4b. 100024 edit-cap preservation row with raw video SHA stays parked despite manifest-only change
    const capEp = 'clinician-pro:s01:cap_ep';
    guardMachine.quarantineEpisode(capEp, 'clinician-pro', {
      inputDigest: 'v_same_sha_64',
      reason: 'note_edit_cap_100024_preserve_high_engagement',
    });
    const resCapR3 = await executeClaimedMatrixLease({ ...baseArgs, lease: makeLease('l7', capEp, 'accounts/a/revs/r3_new.bundle.json', 'm_r3_sha') });
    assert.equal(resCapR3.reason, 'episode_quarantined_locally');
    assert.equal(stageCalls, 8);
    assert.equal(heartbeats.length, 2);

    // 5. Same video SHA & same manifest_uri, Hub bumps manifest_epoch 2 -> 3 via retry_quarantined -> auto-unquarantine!
    const epEpoch = 'clinician-pro:s01:epoch_ep';
    const makeEpochLease = (id, epoch) => ({
      lease_id: id,
      claim_token: `tok_${id}`,
      episode_key: epEpoch,
      action_kind: 'swap_video',
      manifest_uri: 'accounts/a/revs/r2_same.bundle.json',
      manifest_epoch: epoch,
      input_payload: {
        manifest_uri: 'accounts/a/revs/r2_same.bundle.json',
        bundle_manifest_sha256: 'm_same_sha',
        manifest_epoch: epoch,
        stages: { video: { artifact_sha256: 'v_same_sha_64' } },
        live_binding: { note_id: '6b2c9a5b0000000028011a39', live_state: 'published' },
      },
    });
    await executeClaimedMatrixLease({ ...baseArgs, lease: { ...makeEpochLease('e1', 2), manifest_uri: 'accounts/a/revs/r2_old.bundle.json', input_payload: { ...makeEpochLease('e1', 2).input_payload, manifest_uri: 'accounts/a/revs/r2_old.bundle.json' } } });
    fakeNow += 60_000;
    await executeClaimedMatrixLease({ ...baseArgs, lease: { ...makeEpochLease('e2', 2), manifest_uri: 'accounts/a/revs/r2_old.bundle.json', input_payload: { ...makeEpochLease('e2', 2).input_payload, manifest_uri: 'accounts/a/revs/r2_old.bundle.json' } } });
    fakeNow += 120_000;
    const epRes3 = await executeClaimedMatrixLease({ ...baseArgs, lease: { ...makeEpochLease('e3', 2), manifest_uri: 'accounts/a/revs/r2_old.bundle.json', input_payload: { ...makeEpochLease('e3', 2).input_payload, manifest_uri: 'accounts/a/revs/r2_old.bundle.json' } } });
    assert.equal(epRes3.episodeState, 'quarantined');
    assert.equal(stageCalls, 11);
    const epRowDelegated = guardMachine.getEpisodeState(epEpoch, 'clinician-pro', { inputDigest: 'v_same_sha_64' });
    assert.equal(epRowDelegated.state, 'eligible');
    // Epoch bump 2 -> 3 with identical manifest_uri/sha and video sha enters cleanly
    const epResBumped = await executeClaimedMatrixLease({ ...baseArgs, lease: { ...makeEpochLease('e4', 3), manifest_uri: 'accounts/a/revs/r2_old.bundle.json', input_payload: { ...makeEpochLease('e4', 3).input_payload, manifest_uri: 'accounts/a/revs/r2_old.bundle.json' } } });
    assert.equal(stageCalls, 12);
    assert.notEqual(epResBumped.reason, 'episode_quarantined_reported_to_hub');

    // 6. 100024 edit-cap preservation stays parked even when manifest_epoch increments
    const capEpochEp = 'clinician-pro:s01:cap_epoch_ep';
    guardMachine.quarantineEpisode(capEpochEp, 'clinician-pro', {
      inputDigest: 'v_same_sha_64',
      reason: 'note_edit_cap_100024_preserve_high_engagement',
    });
    const resCapEpoch = await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        ...makeEpochLease('e_cap', 5),
        episode_key: capEpochEp,
      },
    });
    assert.equal(resCapEpoch.reason, 'episode_quarantined_locally');
    assert.equal(stageCalls, 12);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Hub SSOT precedence overrides stale local daemon-accounts.json and fails closed when hub snapshot is unavailable', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-hub-ssot-'));
  try {
    const staleCfgPath = path.join(tmp, 'daemon-accounts.json');
    await fs.writeFile(staleCfgPath, JSON.stringify({
      accounts: {
        'acct-demo': {
          account_id: 'acct-demo',
          alias: 'demo',
          status: 'active',
          publish_station_id: 'PUB-03',
          daily_quota_guard: 50,
          warmup_policy: {
            enabled: true,
            started_at: '2026-12-20',
            ramp_stages: [{ days: 'D1+', day_offset_start: 0, daily_cap: 5 }],
          },
          cooldown_policy: { enabled: true, daily_edit_quota_guard: 20 },
        },
      },
    }));
    const hubSnap = {
      accounts: { 'acct-demo': { warmup_daily_cap: 1, live_published_count: 3 } },
      overview: {
        accounts_meta: {
          'acct-demo': {
            account_id: 'acct-demo',
            alias: 'demo',
            status: 'active',
            publish_station_id: 'PUB-03',
            daily_publish_quota_guard: 1,
            warmup_policy: {
              enabled: true,
              started_at: '2026-12-30',
              ramp_stages: [{ days: 'D1-D7', day_offset_start: 0, day_offset_end: 6, daily_cap: 1 }],
            },
            cooldown_policy: { enabled: true, daily_edit_quota_guard: 6 },
          },
        },
      },
    };
    const resolved = await resolveManagedAccountsMetadata({
      accountsConfigPath: staleCfgPath,
      hubSnapshot: hubSnap,
      boundAccounts: [{ alias: 'demo', userId: 'u1', profile: 'p1', name: 'Demo' }],
    });
    assert.equal(resolved['acct-demo'].warmup_policy.started_at, '2026-12-30');
    assert.equal(resolved['acct-demo'].warmup_policy.ramp_stages[0].daily_cap, 1);
    assert.equal(resolved['acct-demo'].cooldown_policy.daily_edit_quota_guard, 6);
    assert.equal(resolved['acct-demo'].dailyQuotaGuard, 1);

    let claimed = false;
    const mockProvider = {
      client: { configured: true },
      outbox: { flushPending: async () => ({ delivered: 0 }) },
      fetchDashboardSnapshot: async () => { throw new Error('hub_down'); },
      claimNextPublishLease: async () => { claimed = true; return null; },
    };
    const cycleRes = await runPrimaryMatrixHttpCycle({
      matrixProvider: mockProvider,
      accountsConfigPath: staleCfgPath,
      runtimeDir: tmp,
      stateDir: tmp,
      lockDir: path.join(tmp, 'locks'),
      skipOpencliHealthCheck: true,
      dryRun: true,
    });
    assert.equal(cycleRes.ok, false);
    assert.equal(cycleRes.dispatch_state, 'hub_snapshot_unavailable_fail_closed');
    assert.equal(claimed, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
