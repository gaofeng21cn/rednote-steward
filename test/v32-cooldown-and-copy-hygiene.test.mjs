import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  ACTIVE_POLICY_REV,
  auditTextCompliance,
  sanitizeMedicalComplianceText,
} from '../src/lib/compliance.mjs';
import {
  evaluateEditQuotaBlock,
  evaluateTrafficAutoFreeze,
  isActionHeldByCooldownPolicy,
  runPrimaryMatrixHttpCycle,
} from '../src/lib/daemon.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';
import { isOriginalBackfillHeldByCooldown } from '../src/lib/original_backfill.mjs';

test('rule195 rev2.1 blocks pseudo-doctor, unlicensed-remedy and fear-mongering hooks on non-subtitle surfaces only', () => {
  assert.equal(ACTIVE_POLICY_REV, '2026.12.25-rev2.1');
  const bad = '医生开讲：祖传通络膏药，上班族救星，号称降糖神物，小心按瘫夺命，像要猝死！';
  const bodyHits = auditTextCompliance(bad, { profile: 'medical-science', surface: 'post.body' });
  const codes = new Set(bodyHits.map((v) => v.code));
  assert.ok(codes.has('uncertified_doctor_persona_claim'));
  assert.ok(codes.has('medical_fear_or_remedy_hook'));

  // Subtitle surfaces remain exempt from non-subtitle hooks
  const subHits = auditTextCompliance(bad, { profile: 'medical-science', surface: 'subtitle/subtitles.srt' });
  assert.equal(subHits.some((v) => v.code === 'medical_fear_or_remedy_hook'), false);
});

test('sanitizeMedicalComplianceText collapses duplicate repellent phrases and deduplicates disclaimers idempotently', () => {
  const raw = [
    '户外活动建议使用合规驱蚊成分或合规驱蚊成分驱避剂。',
    '备选合规驱蚊有效成分驱避剂。',
    '',
    '医学科普仅供参考，具体诊疗请以正规医院面诊为准。',
    '本内容仅作一般健康科普，不能替代个体化诊断和治疗建议。',
    '医学科普仅供参考，具体诊疗请以正规医院面诊为准。',
  ].join('\n');
  const once = sanitizeMedicalComplianceText(raw);
  const twice = sanitizeMedicalComplianceText(once);
  assert.equal(once, twice);
  assert.doesNotMatch(once, /合规驱蚊成分或合规驱蚊成分/);
  assert.doesNotMatch(once, /成分驱避剂/);
  assert.match(once, /合规驱蚊剂/);
  assert.doesNotMatch(once, /本内容仅作一般健康科普/);
  assert.equal((once.match(/医学科普仅供参考/g) || []).length, 1);
});

test('cooldown policy holds, edit quota effective_after gate, min interval, and traffic auto-freeze', () => {
  const pol = {
    enabled: true,
    reason: 'post_warning_cooldown',
    action_holds: {
      publish_new: '2027-01-01T23:59:59+08:00',
      swap_copy: '2027-01-01T23:59:59+08:00',
      original_backfill: '2027-01-01T23:59:59+08:00',
    },
    daily_edit_quota_guard: 2,
    min_edit_interval_sec: 1800,
    edit_quota_effective_after: '2026-12-26T02:00:00+08:00',
    auto_freeze_median_views_24h: 20,
    auto_freeze_exposure_wow_pct: -35,
  };

  const beforeEff = Date.parse('2026-12-25T23:30:00+08:00');
  const afterEff = Date.parse('2026-12-26T10:00:00+08:00');
  const afterCooldown = Date.parse('2027-01-02T10:00:00+08:00');

  assert.equal(isActionHeldByCooldownPolicy(pol, 'publish_new', beforeEff).held, true);
  assert.equal(isActionHeldByCooldownPolicy(pol, 'swap_video', beforeEff).held, false);
  assert.equal(isActionHeldByCooldownPolicy(pol, 'publish_new', afterCooldown).held, false);

  const busyLedger = {
    rows: [
      { note_id: 'a'.repeat(24), upgraded_at: '2026-12-26T08:00:00+08:00' },
      { note_id: 'b'.repeat(24), upgraded_at: '2026-12-26T09:00:00+08:00' },
    ],
  };
  // Before effective_after, swap_video drain is NOT blocked by daily_edit_quota_guard
  assert.equal(evaluateEditQuotaBlock(pol, { ledgerDoc: busyLedger, nowMs: beforeEff, actionKind: 'swap_video' }), null);
  // After effective_after, daily cap blocks edits
  assert.equal(
    evaluateEditQuotaBlock(pol, { ledgerDoc: busyLedger, nowMs: afterEff, actionKind: 'swap_video' }),
    'cooldown_daily_edit_quota_reached',
  );
  // Min interval blocks rapid follow-up edits even under daily cap
  assert.equal(
    evaluateEditQuotaBlock(pol, {
      ledgerDoc: { rows: [{ note_id: 'a'.repeat(24), upgraded_at: '2026-12-26T09:50:00+08:00' }] },
      nowMs: afterEff,
      actionKind: 'swap_copy',
    }),
    'cooldown_edit_interval_guard',
  );

  // Traffic auto-freeze: fail-open on missing snapshot, freeze on low median or steep WoW drop
  assert.equal(evaluateTrafficAutoFreeze(pol, { metricsDoc: null, nowMs: afterEff }).frozen, false);
  assert.equal(
    evaluateTrafficAutoFreeze(pol, { metricsDoc: { exposure_wow_pct: -49 }, nowMs: afterEff }).frozen,
    true,
  );
  const lowMedianDoc = {
    rows: [
      { published_at: '2026-12-25 12:00', views: 5 },
      { published_at: '2026-12-25 14:00', views: 10 },
      { published_at: '2026-12-25 16:00', views: 12 },
    ],
  };
  assert.equal(
    evaluateTrafficAutoFreeze(pol, { metricsDoc: lowMedianDoc, nowMs: afterEff }).frozen,
    true,
  );
  const healthyDoc = {
    exposure_wow_pct: 5,
    rows: [
      { published_at: '2026-12-25 12:00', views: 300 },
      { published_at: '2026-12-25 14:00', views: 500 },
      { published_at: '2026-12-25 16:00', views: 450 },
    ],
  };
  assert.equal(
    evaluateTrafficAutoFreeze(pol, { metricsDoc: healthyDoc, nowMs: afterEff }).frozen,
    false,
  );
});

test('runPrimaryMatrixHttpCycle filters held kinds while allowing unheld swap_video, and original_backfill skips held accounts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-cool-'));
  const prevHome = process.env.XHS_OPS_HOME;
  try {
    process.env.XHS_OPS_HOME = tmp;
    await fs.writeFile(path.join(tmp, 'accounts.json'), JSON.stringify({
      schemaVersion: 1,
      accounts: [
        { alias: 'demo-med', userId: 'u1', profile: 'p1', name: 'Demo Med' },
      ],
    }));
    const runtimeDir = path.join(tmp, 'runtime');
    const stateDir = path.join(tmp, 'state');
    const lockDir = path.join(tmp, 'locks');
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(lockDir, { recursive: true });

    const claimedKinds = [];
    const pol = {
      enabled: true,
      reason: 'warning_cooldown',
      action_holds: {
        publish_new: '2027-01-01T23:59:59+08:00',
        swap_copy: '2027-01-01T23:59:59+08:00',
        original_backfill: '2027-01-01T23:59:59+08:00',
      },
      edit_quota_effective_after: '2026-12-26T02:00:00+08:00',
      daily_edit_quota_guard: 5,
      min_edit_interval_sec: 1800,
    };
    const matrixProvider = {
      client: { configured: true, sendNodeHeartbeat: async () => ({}) },
      outbox: { flushPending: async () => ({}), pendingCount: () => 0 },
      fetchDashboardSnapshot: async () => ({
        accounts: { 'demo-acct': { display_name: 'Demo Med', today_new_publish_count: 0 } },
        overview: {
          accounts_meta: {
            'demo-acct': {
              account_alias: 'demo-med',
              publish_station_id: 'PUB-03',
              compliance_profile: 'medical-science',
              daily_publish_quota_guard: 2,
              cooldown_policy: pol,
            },
          },
        },
      }),
      claimNextPublishLease: async ({ actionKinds }) => {
        claimedKinds.push(actionKinds);
        return null;
      },
    };
    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const status = await runPrimaryMatrixHttpCycle({
      matrixProvider,
      guardMachine,
      controller: {},
      runtimeDir,
      stateDir,
      lockDir,
      skipOpencliHealthCheck: true,
      useSharedPub03Locks: false,
      nowMs: Date.parse('2026-12-25T23:40:00+08:00'),
    });
    assert.equal(claimedKinds.length, 1);
    assert.ok(claimedKinds[0].includes('swap_video'));
    assert.equal(claimedKinds[0].includes('publish_new'), false);
    assert.equal(claimedKinds[0].includes('swap_copy'), false);
    assert.equal(status.accounts['demo-acct'].cooldown_policy_active, true);

    const hold = await isOriginalBackfillHeldByCooldown('demo-acct', {
      cooldownPolicies: { 'demo-acct': pol },
      nowMs: Date.parse('2026-12-25T23:40:00+08:00'),
    });
    assert.equal(hold.held, true);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('cooldown_policy republish_deleted_daily_cap permits daytime error-queue republish while keeping other writes frozen', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-repub-cap-'));
  const prevHome = process.env.XHS_OPS_HOME;
  try {
    const homeDir = path.join(tmp, 'home');
    process.env.XHS_OPS_HOME = homeDir;
    await fs.mkdir(homeDir, { recursive: true });
    await fs.writeFile(path.join(homeDir, 'accounts.json'), JSON.stringify({
      schemaVersion: 1,
      accounts: [
        { alias: 'demo-med', userId: 'uid-med-repub', profile: 'prof-med', name: 'Demo Med' },
      ],
    }));
    const runtimeDir = path.join(tmp, 'runtime');
    const stateDir = path.join(tmp, 'state');
    const lockDir = path.join(tmp, 'locks');
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(lockDir, { recursive: true });

    const warmupPol = {
      enabled: true,
      started_at: '2026-12-26',
      allowed_hours_cst: [8, 22],
      ramp_stages: [
        { days: 'D1-D7', day_offset_start: 0, day_offset_end: 6, daily_cap: 0, min_publish_interval_sec: 28800 },
      ],
    };
    const cooldownPol = {
      enabled: true,
      reason: 'warning_cooldown',
      republish_deleted_daily_cap: 1,
      action_holds: {
        publish_new: '2027-01-01T23:59:59+08:00',
        swap_copy: '2027-01-01T23:59:59+08:00',
        swap_cover: '2027-01-01T23:59:59+08:00',
        swap_carousel: '2027-01-01T23:59:59+08:00',
        original_backfill: '2027-01-01T23:59:59+08:00',
      },
    };
    const makeProvider = (todayCount, claimed) => ({
      client: { configured: true, sendNodeHeartbeat: async () => ({}) },
      outbox: { flushPending: async () => ({}), pendingCount: () => 0 },
      fetchDashboardSnapshot: async () => ({
        accounts: { 'demo-acct': { display_name: 'Demo Med', today_new_publish_count: todayCount } },
        overview: {
          accounts_meta: {
            'demo-acct': {
              account_alias: 'demo-med',
              publish_station_id: 'PUB-03',
              compliance_profile: 'medical-science',
              daily_publish_quota_guard: 0,
              warmup_policy: warmupPol,
              cooldown_policy: cooldownPol,
            },
          },
        },
      }),
      claimNextPublishLease: async ({ actionKinds }) => {
        claimed.push(actionKinds);
        return null;
      },
    });
    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });

    // Daytime 09:00 CST with 0 published today: ONLY republish_deleted is allowed
    const claimedDay = [];
    await runPrimaryMatrixHttpCycle({
      matrixProvider: makeProvider(0, claimedDay),
      guardMachine,
      controller: {},
      runtimeDir,
      stateDir,
      lockDir,
      skipOpencliHealthCheck: true,
      useSharedPub03Locks: false,
      nowMs: Date.parse('2026-12-26T09:00:00+08:00'),
    });
    assert.equal(claimedDay.length, 1);
    assert.ok(claimedDay[0].includes('republish_deleted'));
    assert.equal(claimedDay[0].includes('publish_new'), false);
    assert.equal(claimedDay[0].includes('swap_copy'), false);
    assert.equal(claimedDay[0].includes('swap_cover'), false);

    // Nighttime 02:00 CST: republish_deleted blocked by allowed_hours_cst quiet window (swap_video unaffected)
    const claimedNight = [];
    await runPrimaryMatrixHttpCycle({
      matrixProvider: makeProvider(0, claimedNight),
      guardMachine,
      controller: {},
      runtimeDir,
      stateDir,
      lockDir,
      skipOpencliHealthCheck: true,
      useSharedPub03Locks: false,
      nowMs: Date.parse('2026-12-26T02:00:00+08:00'),
    });
    assert.equal(claimedNight.length === 0 || !claimedNight[0].includes('republish_deleted'), true);
    assert.equal(claimedNight.length === 0 || !claimedNight[0].includes('publish_new'), true);

    // Daytime after cap (1/1) reached: republish_deleted blocked
    const claimedCap = [];
    await runPrimaryMatrixHttpCycle({
      matrixProvider: makeProvider(1, claimedCap),
      guardMachine,
      controller: {},
      runtimeDir,
      stateDir,
      lockDir,
      skipOpencliHealthCheck: true,
      useSharedPub03Locks: false,
      nowMs: Date.parse('2026-12-26T10:00:00+08:00'),
    });
    assert.equal(claimedCap.length === 0 || !claimedCap[0].includes('republish_deleted'), true);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
