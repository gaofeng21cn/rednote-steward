import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import {
  ACTIVE_POLICY_REV,
  ACTIVE_POLICY_SHA256,
  RULE195_VALIDATOR_VER,
  collectBundleEvaluatedFilesSha256,
  computeComplianceDigest,
} from '../src/lib/compliance.mjs';
import { addAccount } from '../src/lib/config.mjs';
import { Controller } from '../src/lib/controller.mjs';
import {
  evaluateDailyPublishQuota,
  executeClaimedMatrixLease,
  runPrimaryMatrixHttpCycle,
} from '../src/lib/daemon.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

async function createSyntheticOpencliBin(tmpDir) {
  const binPath = path.join(tmpDir, 'synthetic-opencli.mjs');
  const script = `#!/usr/bin/env node
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const cmd = args[1];
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : '');
const stateFile = process.env.SYNTH_STATE_FILE;
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const out = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

if (cmd === 'steward-account') {
  out([{ logged_in: true, userId: 'demo-uid-001', username: 'Demo Creator', identitySource: 'fixture' }]);
  process.exit(0);
}
if (cmd === 'steward-read-note') {
  const nid = args[2];
  out(state.notes.filter((n) => n.noteId === nid));
  process.exit(0);
}
if (cmd === 'edit-note') {
  const nid = args[2];
  const hasVideo = args.includes('--video');
  const hasCover = args.includes('--cover');
  const prev = state.notes.find((n) => n.noteId === nid);
  if (prev && process.env.XHS_OPS_PROGRESS === '1') {
    process.stderr.write('@@REDNOTE_PROGRESS@@' + JSON.stringify({ phase: 'selected', detail: { kind: 'edit', noteId: nid, baselineNote: prev } }) + '\\n');
  }
  const topics = opt('--topics').split(',').filter(Boolean).map((name, i) => ({ id: 't' + (i + 1), name }));

  if (!hasVideo && hasCover) {
    state.coverOnlyRepairCalls = (state.coverOnlyRepairCalls || 0) + 1;
    const nextCoverUrl = 'https://example.invalid/repaired-custom-cover-' + state.coverOnlyRepairCalls + '.jpg';
    const updated = {
      ...prev,
      title: opt('--title'),
      body: opt('--content'),
      topics,
      cover: { url: nextCoverUrl },
    };
    state.notes = [...state.notes.filter((n) => n.noteId !== nid), updated];
    save();
    out([{
      status: 'submitted',
      noteId: nid,
      cover: {
        preCoverSource: prev?.cover?.url,
        previousSource: prev?.cover?.url,
        source: nextCoverUrl,
        selectionVerified: true,
        confirmationClicked: true,
        identityVerifiedAfterSave: true,
      },
    }]);
    process.exit(0);
  }

  // Video edit (swap_video): rotate video.src (videoReplacement: true), keep cover URL unrotated (customCover: false unless SSIM verified)
  state.videoEditCalls = (state.videoEditCalls || 0) + 1;
  const updated = {
    ...prev,
    title: opt('--title'),
    body: opt('--content'),
    topics,
    mediaType: 'video',
    videoPresent: true,
    video: { src: 'https://example.invalid/video-replaced-' + state.videoEditCalls + '.mp4', duration: 60.0 },
    cover: prev.cover,
    verification: { title: true, body: true, nativeTopics: true, imageCount: true },
  };
  state.notes = [...state.notes.filter((n) => n.noteId !== nid), updated];
  save();

  if (state.mode === 'partial_video_ok_stderr_100024') {
    process.stderr.write('opencli error: note_edit_cap_100024: 修改次数已达上限，不可继续修改 (code=100024)\\n');
    out([{
      status: 'submitted',
      noteId: nid,
      observedNote: updated,
      cover: { selectionVerified: false, confirmationClicked: false },
    }]);
    process.exit(0);
  }

  out([{
    status: 'submitted',
    noteId: nid,
    observedNote: updated,
    cover: { selectionVerified: false, confirmationClicked: false },
  }]);
  process.exit(0);
}
process.stderr.write('unexpected command: ' + args.join(' ') + '\\n');
process.exit(1);
`;
  await fs.writeFile(binPath, script, { mode: 0o755 });
  return binPath;
}

test('WP-V3.2-5 (5A): episode_guard_states bound_note_id epoch auto-unblocks deleted_on_platform when live_binding rotates to new note_id', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'v32b-guard-epoch-'));
  try {
    const gm = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'daemon-guard.sqlite') });
    const epKey = 'demo-creator:series_s01:02_episode';
    const oldNoteId = '111111111111111111111111';
    const newNoteId = '222222222222222222222222';

    const sealed = gm.sealEpisodeTerminal(epKey, 'demo-creator', 'deleted_on_platform', {
      boundNoteId: oldNoteId,
    });
    assert.equal(sealed.state, 'deleted_on_platform');
    assert.equal(sealed.boundNoteId, oldNoteId);

    // Same old deleted note_id remains blocked for swap_video, allowed only for republish_deleted
    const blockedSwapOld = gm.getEpisodeState(epKey, 'demo-creator', {
      actionKind: 'swap_video',
      boundNoteId: oldNoteId,
      inputDigest: 'dig-v2',
    });
    assert.equal(blockedSwapOld.state, 'deleted_on_platform');
    assert.equal(blockedSwapOld.eligible, false);

    const allowRepubOld = gm.getEpisodeState(epKey, 'demo-creator', {
      actionKind: 'republish_deleted',
      boundNoteId: oldNoteId,
      inputDigest: 'dig-v2',
    });
    assert.equal(allowRepubOld.eligible, true);

    // Once StateHub (:18950) binds a new live note_id, getEpisodeState advances epoch and restores eligible!
    const unblockedNew = gm.getEpisodeState(epKey, 'demo-creator', {
      actionKind: 'swap_video',
      boundNoteId: newNoteId,
      liveBindingState: 'published',
      inputDigest: 'dig-v2',
    });
    assert.equal(unblockedNew.state, 'eligible');
    assert.equal(unblockedNew.eligible, true);
    assert.equal(unblockedNew.boundNoteId, newNoteId);
    assert.equal(unblockedNew.epoch, sealed.epoch + 1);

    // Historical legacy row without bound_note_id also auto-advances epoch on live swap_video note_id
    const legacyEp = 'demo-creator:series_s01:03_legacy';
    gm.sealEpisodeTerminal(legacyEp, 'demo-creator', 'deleted_on_platform');
    const legacyUnblocked = gm.getEpisodeState(legacyEp, 'demo-creator', {
      actionKind: 'swap_video',
      boundNoteId: '333333333333333333333333',
      liveBindingState: 'published',
      inputDigest: 'dig-v3',
    });
    assert.equal(legacyUnblocked.state, 'eligible');
    assert.equal(legacyUnblocked.eligible, true);
    assert.equal(legacyUnblocked.boundNoteId, '333333333333333333333333');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('WP-V3.2-5 (5B & 5C): swap_video skips repairCover when cover unchanged & SSIM >= 0.92, and note_edit_cap_100024 settles terminally without reconcile swallow', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'v32b-ctrl-hard-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwner = process.env.XHS_OPS_OWNER_HOME;
  const prevBin = process.env.XHS_OPS_OPENCLI_BIN;
  const prevState = process.env.SYNTH_STATE_FILE;
  const prevInline = process.env.XHS_OPS_INLINE_EDIT_BASELINE;
  try {
    const homeDir = path.join(tmp, 'home');
    const ownerDir = path.join(tmp, 'owners');
    const stateFile = path.join(tmp, 'synth-state.json');
    const binPath = await createSyntheticOpencliBin(tmp);

    process.env.XHS_OPS_HOME = homeDir;
    process.env.XHS_OPS_OWNER_HOME = ownerDir;
    process.env.XHS_OPS_OPENCLI_BIN = binPath;
    process.env.SYNTH_STATE_FILE = stateFile;
    addAccount({ alias: 'demo', userId: 'demo-uid-001', profile: 'demo-profile', name: 'Demo Creator' });

    const noteIdA = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const noteIdB = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const initialNotes = [
      {
        noteId: noteIdA,
        title: '旧版标题A',
        body: '旧版正文A',
        topics: [{ id: 't1', name: '科普' }],
        mediaType: 'video',
        videoPresent: true,
        video: { src: 'https://example.invalid/video-orig-a.mp4', duration: 60.0 },
        cover: { url: 'https://example.invalid/spectrum/1040g0k0-preserved-cover.jpg' },
        verification: { title: true, body: true, nativeTopics: true, imageCount: true },
      },
      {
        noteId: noteIdB,
        title: '旧版标题B',
        body: '旧版正文B',
        topics: [{ id: 't1', name: '科普' }],
        mediaType: 'video',
        videoPresent: true,
        video: { src: 'https://example.invalid/video-orig-b.mp4', duration: 60.0 },
        cover: { url: 'https://example.invalid/spectrum/1040g0k0-unconfirmed-cover.jpg' },
        verification: { title: true, body: true, nativeTopics: true, imageCount: true },
      },
    ];
    await fs.writeFile(stateFile, JSON.stringify({ mode: 'normal', notes: initialNotes, coverOnlyRepairCalls: 0, videoEditCalls: 0 }));

    const controller = new Controller(homeDir);
    controller.init();

    // Case 1 (5B): swap_video with coverUnchanged=true and SSIM=0.962 (>= 0.92) skips repairCover (0 extra edit slot burned)
    const pkgA = path.join(tmp, 'pkgA');
    await fs.mkdir(pkgA);
    await fs.writeFile(path.join(pkgA, 'video.mp4'), TINY_MP4);
    await fs.writeFile(path.join(pkgA, 'cover.png'), TINY_PNG);
    await fs.writeFile(
      path.join(pkgA, 'post.json'),
      JSON.stringify({
        schemaVersion: 1,
        account: 'demo',
        kind: 'edit',
        sourceNoteId: noteIdA,
        title: '新版标题A',
        body: '新版正文A',
        topics: ['科普'],
        video: 'video.mp4',
        cover: 'cover.png',
      }),
    );
    const ingA = await controller.ingest(pkgA);
    controller.approve(ingA.taskId, { authorization: 'v32b-test-swap-ssim' });
    const execA = await controller.execute(ingA.taskId, {
      autoRepairCover: true,
      coverUnchanged: true,
      verifyCoverSsimFn: async () => ({ matched: true, score: 0.962 }),
    });
    assert.equal(execA.ok, true);
    assert.equal(execA.state, 'verified');
    const stAfterA = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(stAfterA.coverOnlyRepairCalls, 0, 'repairCover must be skipped when coverUnchanged && SSIM >= 0.92');

    // Case 2 (5C / Evidence #10): videoReplacement: true, customCover: false + stderr note_edit_cap_100024
    // settles directly to failed/note_edit_cap_100024 and controller.reconcile refuses to overwrite it!
    stAfterA.mode = 'partial_video_ok_stderr_100024';
    await fs.writeFile(stateFile, JSON.stringify(stAfterA));

    const pkgB = path.join(tmp, 'pkgB');
    await fs.mkdir(pkgB);
    await fs.writeFile(path.join(pkgB, 'video.mp4'), TINY_MP4);
    await fs.writeFile(path.join(pkgB, 'cover.png'), TINY_PNG);
    await fs.writeFile(
      path.join(pkgB, 'post.json'),
      JSON.stringify({
        schemaVersion: 1,
        account: 'demo',
        kind: 'edit',
        sourceNoteId: noteIdB,
        title: '新版标题B',
        body: '新版正文B',
        topics: ['科普'],
        video: 'video.mp4',
        cover: 'cover.png',
      }),
    );
    const ingB = await controller.ingest(pkgB);
    controller.approve(ingB.taskId, { authorization: 'v32b-test-100024-priority' });
    const execB = await controller.execute(ingB.taskId, {
      autoRepairCover: true,
      verifyCoverSsimFn: async () => ({ matched: false, score: 0.65 }),
    });
    assert.equal(execB.ok, false);
    assert.equal(execB.state, 'failed');
    assert.equal(execB.errorCode, 'note_edit_cap_100024');

    const shownB = controller.show(ingB.taskId).task;
    assert.equal(shownB.state, 'failed');
    assert.equal(shownB.last_error_code, 'note_edit_cap_100024');
    assert.equal(shownB.phase, 'note_edit_cap_100024');

    const recB = await controller.reconcile(ingB.taskId);
    assert.equal(recB.preservedHardTerminal, true);
    assert.equal(recB.state, 'failed');
    assert.equal(recB.errorCode, 'note_edit_cap_100024');
    const shownAfterRec = controller.show(ingB.taskId).task;
    assert.equal(shownAfterRec.state, 'failed');
    assert.equal(shownAfterRec.phase, 'note_edit_cap_100024');
    assert.notEqual(shownAfterRec.phase, 'readback_needs_review');
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwner === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwner;
    if (prevBin === undefined) delete process.env.XHS_OPS_OPENCLI_BIN; else process.env.XHS_OPS_OPENCLI_BIN = prevBin;
    if (prevState === undefined) delete process.env.SYNTH_STATE_FILE; else process.env.SYNTH_STATE_FILE = prevState;
    if (prevInline === undefined) delete process.env.XHS_OPS_INLINE_EDIT_BASELINE; else process.env.XHS_OPS_INLINE_EDIT_BASELINE = prevInline;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('WP-V3.2-5 (5C): executeClaimedMatrixLease explicitly calls releaseLease on readback_needs_review and adapter_failed (zero dangling leases)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'v32b-lease-release-'));
  try {
    const gm = new AccountSoftBlockStateMachine({
      dbPath: path.join(tmp, 'daemon-guard.sqlite'),
      maxContentFailures: 3,
    });
    const stageDir = path.join(tmp, 'staged-ep');
    await fs.mkdir(stageDir, { recursive: true });
    const coverSha = createHash('sha256').update(TINY_PNG).digest('hex');
    const videoSha = createHash('sha256').update(TINY_MP4).digest('hex');
    await fs.writeFile(path.join(stageDir, '封面.png'), TINY_PNG);
    await fs.writeFile(path.join(stageDir, 'video.mp4'), TINY_MP4);
    await fs.writeFile(path.join(stageDir, '小红书文案.txt'), '【标题】\n测试标题\n\n【正文】\n严谨科普正文。\n', 'utf8');
    const baseBundle = {
      schema: 'opl.content_bundle.v1',
      media_kind: 'video',
      title: '测试标题',
      xhs_title: '测试标题',
      files: { '封面.png': { sha256: coverSha }, 'video.mp4': { sha256: videoSha } },
    };
    await fs.writeFile(path.join(stageDir, 'bundle.json'), JSON.stringify(baseBundle), 'utf8');
    const evalFiles = await collectBundleEvaluatedFilesSha256(stageDir, baseBundle);
    const bundleDoc = {
      ...baseBundle,
      compliance_receipt: {
        policy_rev: ACTIVE_POLICY_REV,
        policy_sha256: ACTIVE_POLICY_SHA256,
        validator_ver: RULE195_VALIDATOR_VER,
        evaluated_files_sha256: evalFiles,
        compliance_digest: computeComplianceDigest({
          policySha256: ACTIVE_POLICY_SHA256,
          validatorVer: RULE195_VALIDATOR_VER,
          title: '测试标题',
          xhsTitle: '测试标题',
          evaluatedFilesSha256: evalFiles,
        }),
      },
    };
    await fs.writeFile(path.join(stageDir, 'bundle.json'), JSON.stringify(bundleDoc), 'utf8');

    const releases = [];
    const heartbeats = [];
    const makeProvider = () => ({
      artifacts: {
        stageRoot: tmp,
        async stageLeaseBundle() {
          const runDir = await fs.mkdtemp(path.join(tmp, 'run-stage-'));
          for (const fn of ['封面.png', 'video.mp4', '小红书文案.txt', 'bundle.json']) {
            await fs.copyFile(path.join(stageDir, fn), path.join(runDir, fn));
          }
          return {
            stageDir: runDir,
            bundleDoc,
            coverFileName: '封面.png',
            videoFileName: 'video.mp4',
            copyFileName: '小红书文案.txt',
            coverSha256: coverSha,
            videoSha256: videoSha,
            filesDownloaded: ['封面.png', 'video.mp4', '小红书文案.txt', 'bundle.json'],
            bytesDownloaded: 128,
          };
        },
        async cleanupStageDir(d) {
          await fs.rm(d, { recursive: true, force: true });
        },
      },
      async releaseLease(leaseId, claimToken, opts) {
        releases.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
      async heartbeatLease(leaseId, claimToken, opts) {
        heartbeats.push({ leaseId, claimToken, ...opts });
        return { ok: true };
      },
    });

    const runScenario = async (leaseId, epSuffix, simMode) => {
      const fakeController = {
        healAccountBlockersLive: async () => ({ ok: true, healed: [] }),
        healAccountBlockers: () => ({ ok: true, healed: [] }),
        checkpoint: () => ({ paused: false, blockers: [], counts: {} }),
        plan: () => ({ tasks: [] }),
        ingest: async () => ({ ok: true, taskId: `task_${leaseId}`, state: 'draft' }),
        approve: () => ({ ok: true, state: 'queued' }),
        execute: async () => (
          simMode === 'readback_needs_review'
            ? { ok: false, taskId: `task_${leaseId}`, state: 'needs_review', errorCode: 'readback_needs_review', error: 'Submission located; some requested fields still need review' }
            : { ok: false, taskId: `task_${leaseId}`, state: 'failed', errorCode: 'adapter_failed', error: 'Adapter exited 1' }
        ),
        show: () => ({
          task: {
            id: `task_${leaseId}`,
            state: simMode === 'readback_needs_review' ? 'needs_review' : 'failed',
            phase: simMode,
            last_error_code: simMode,
            write_started_at: '2026-12-24T12:00:00Z',
          },
        }),
        reconcile: async () => ({ ok: false, state: 'failed' }),
        cancel: async () => ({ ok: true }),
      };

      return executeClaimedMatrixLease({
        lease: {
          lease_id: leaseId,
          claim_token: `tok_${leaseId}`,
          episode_key: `demo-creator:s01:${epSuffix}`,
          action_kind: 'swap_video',
          input_payload: {
            series_id: 's01',
            item_id: epSuffix,
            live_binding: { note_id: 'cccccccccccccccccccccccc', live_state: 'published' },
            stages: { video: { artifact_sha256: videoSha }, cover: { artifact_sha256: coverSha } },
          },
        },
        accountMeta: {
          account_id: 'demo-creator',
          alias: 'demo',
          complianceProfile: 'general',
          defaultTopics: ['科普'],
          anchorTopic: '科普',
        },
        matrixProvider: makeProvider(),
        guardMachine: gm,
        controller: fakeController,
        stateDir: tmp,
        lockDir: tmp,
        sessionState: { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} },
      });
    };

    const outReview = await runScenario('lease_review_1', '01_review', 'readback_needs_review');
    const outAdapter = await runScenario('lease_adapter_2', '02_adapter', 'adapter_failed');

    assert.equal(outReview.ok, false);
    assert.equal(outAdapter.ok, false);
    assert.equal(releases.length, 2, 'Both readback_needs_review and adapter_failed must explicitly call releaseLease');
    assert.equal(releases[0].leaseId, 'lease_review_1');
    assert.equal(releases[1].leaseId, 'lease_adapter_2');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('WP-V3.2-5 (5D): unified daily quota Math.max(hub, local) and republish_daily_reserve=5 before vs after 22:00 CST', async () => {
  const before22Ms = Date.parse('2026-12-24T21:30:00+08:00');
  const after2205Ms = Date.parse('2026-12-24T22:05:00+08:00');

  // 1. Pure quota evaluator: dailyCap=50, default reserve=5, hubTodayCount=45 (local=39 drifted lower -> Math.max picks 45)
  const qBefore22 = evaluateDailyPublishQuota(
    { dailyQuotaGuard: 50 },
    { hubTodayCount: 45, localLedgerTodayCount: 39, dailyCap: 50, nowMs: before22Ms },
  );
  assert.equal(qBefore22.effectiveTodayCount, 45);
  assert.equal(qBefore22.baseReserve, 5);
  assert.equal(qBefore22.publishNewCap, 45);
  assert.equal(qBefore22.republishDeletedCap, 50);
  assert.equal(qBefore22.canPublishNew, false, 'Before 22:00 CST at 45/50, publish_new must pause to protect 5 reserve slots');
  assert.equal(qBefore22.canRepublishDeleted, true, 'Before 22:00 CST at 45/50, urgent republish_deleted must still be allowed');

  // At 22:05 CST, unused reserve releases automatically so publish_new reaches 50/50
  const qAfter2205 = evaluateDailyPublishQuota(
    { dailyQuotaGuard: 50 },
    { hubTodayCount: 45, localLedgerTodayCount: 39, dailyCap: 50, nowMs: after2205Ms },
  );
  assert.equal(qAfter2205.reserveReleasedAfter22Cst, true);
  assert.equal(qAfter2205.publishNewCap, 50);
  assert.equal(qAfter2205.canPublishNew, true, 'At 22:05 CST at 45/50, publish_new must automatically unlock up to 50/50');

  const qFull50 = evaluateDailyPublishQuota(
    { dailyQuotaGuard: 50 },
    { hubTodayCount: 50, localLedgerTodayCount: 50, dailyCap: 50, nowMs: after2205Ms },
  );
  assert.equal(qFull50.canPublishNew, false);
  assert.equal(qFull50.canRepublishDeleted, false);

  // Cold-start low-quota account (dailyCap=5) defaults reserve to 0
  const qColdStart = evaluateDailyPublishQuota(
    { dailyQuotaGuard: 5 },
    { hubTodayCount: 4, localLedgerTodayCount: 4, dailyCap: 5, nowMs: before22Ms },
  );
  assert.equal(qColdStart.baseReserve, 0);
  assert.equal(qColdStart.canPublishNew, true);

  // 2. End-to-end runPrimaryMatrixHttpCycle verification of actionKinds filtering at 21:30 CST vs 22:05 CST
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'v32b-cycle-quota-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwner = process.env.XHS_OPS_OWNER_HOME;
  try {
    const homeDir = path.join(tmp, 'home');
    process.env.XHS_OPS_HOME = homeDir;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    addAccount({ alias: 'demo', userId: 'demo-uid-001', profile: 'demo-profile', name: 'Demo Creator' });

    const cfgPath = path.join(tmp, 'accounts-cfg.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        accounts: {
          'demo-creator': {
            alias: 'demo',
            display_name: 'Demo Creator',
            status: 'active',
            publish_station_id: 'PUB-03',
            platforms: { xiaohongshu: { uid: 'demo-uid-001', daily_publish_quota_guard: 50, republish_daily_reserve: 5 } },
          },
        },
      }),
    );

    const claimedCalls = [];
    const provider = {
      client: {
        configured: true,
        sendNodeHeartbeat: async () => ({ ok: true }),
      },
      outbox: {
        flushPending: async () => ({ flushed: 0 }),
        pendingCount: () => 0,
      },
      fetchDashboardSnapshot: async () => ({
        invariants_ok: true,
        accounts: {
          'demo-creator': {
            display_name: 'Demo Creator',
            today_new_publish_count: 45,
          },
        },
      }),
      claimNextPublishLease: async (req) => {
        claimedCalls.push(req);
        return null;
      },
    };
    const gm = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const ctrl = new Controller(homeDir);
    ctrl.init();

    const snap2130 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: gm,
      controller: ctrl,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'state'),
      lockDir: path.join(tmp, 'locks'),
      accountsConfigPath: cfgPath,
      dryRun: true,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      minWriteIntervalMs: 0,
      nowMs: before22Ms,
    });
    assert.equal(snap2130.accounts['demo-creator'].today_published, '45/50');
    assert.equal(claimedCalls.length, 1);
    assert.equal(claimedCalls[0].actionKinds.includes('publish_new'), false);
    assert.equal(claimedCalls[0].actionKinds.includes('republish_deleted'), true);

    await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: gm,
      controller: ctrl,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'state'),
      lockDir: path.join(tmp, 'locks'),
      accountsConfigPath: cfgPath,
      dryRun: true,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      minWriteIntervalMs: 0,
      nowMs: after2205Ms,
    });
    assert.equal(claimedCalls.length, 2);
    assert.equal(claimedCalls[1].actionKinds.includes('publish_new'), true);
    assert.equal(claimedCalls[1].actionKinds.includes('republish_deleted'), true);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwner === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwner;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('WP-V3.2-fix: legacy quarantined 100024 auto-acks editCapLocked and converges to published_verified, transient_deferred clears local quarantine, and 55s timeouts never quarantine', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'v32-fix-100024-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwner = process.env.XHS_OPS_OWNER_HOME;
  try {
    const homeDir = path.join(tmp, 'home');
    process.env.XHS_OPS_HOME = homeDir;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    addAccount({ alias: 'demo', userId: 'demo-uid-001', profile: 'demo-profile', name: 'Demo Creator' });
    const ctrl = new Controller(homeDir);
    ctrl.init();

    const gm = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });

    // 1) 5 consecutive "publish confirmation timed out after 55s" errors never enter quarantined
    const timeoutEp = 'demo-creator:series_s01:03_timeout';
    for (let i = 0; i < 5; i += 1) {
      const out = gm.recordOutcome({
        accountId: 'demo-creator',
        episodeKey: timeoutEp,
        inputDigest: 'dig-timeout',
        actionName: 'publish_new',
        error: new Error('publish confirmation timed out after 55s'),
        nowMs: Date.now() + i * 1000,
      });
      assert.equal(out.episodeQuarantined, false);
      assert.notEqual(out.episodeState, 'quarantined');
    }
    assert.equal(gm.countQuarantinedEpisodes(), 0);

    // 2) Legacy locally quarantined edit_cap_100024 self-heals via real enqueueAndFlush() return shape (no .ok field)
    const capEpRejected = 'demo-creator:series_s01:06_cap_rejected';
    const noteIdRejected = '6a9d31b8000000002601e1ee';
    gm.quarantineEpisode(capEpRejected, 'demo-creator', {
      inputDigest: 'dig-cap-rej',
      reason: 'note_edit_cap_100024_preserve_high_engagement',
      boundNoteId: noteIdRejected,
    });
    const resCapRej = await executeClaimedMatrixLease({
      lease: {
        lease_id: 'lease-cap-rej',
        claim_token: 'ctok-cap-rej',
        episode_key: capEpRejected,
        action_kind: 'swap_video',
        input_payload: {
          owner_account_id: 'demo-creator',
          stages: { video: { artifact_sha256: 'dig-cap-rej' } },
          live_binding: { note_id: noteIdRejected, live_state: 'published' },
        },
      },
      matrixProvider: {
        acknowledgeTask: async () => ({
          idempotencyKey: `editcap100024:demo-creator:${capEpRejected}:${noteIdRejected}`,
          checked: 1,
          delivered: 0,
          deferred: 0,
          rejected: 1,
        }),
        heartbeatLease: async () => ({ ok: true }),
        reportPublishFailure: async () => ({ ok: false }),
      },
      guardMachine: gm,
      controller: ctrl,
      accountMeta: { alias: 'demo', profile: 'demo-profile', bound: { profile: 'demo-profile' } },
      accountId: 'demo-creator',
      alias: 'demo',
      stateDir: path.join(tmp, 'state'),
      lockDir: path.join(tmp, 'locks'),
      dryRun: true,
    });
    assert.equal(resCapRej.ok, false);
    assert.equal(
      gm.getEpisodeState(capEpRejected, 'demo-creator', {
        actionKind: 'swap_video',
        boundNoteId: noteIdRejected,
        inputDigest: 'dig-cap-rej',
      }).state,
      'quarantined',
    );
    // Clean rejected fixture row before verifying accepted row brings total quarantine count to 0
    gm.resetEpisodeToEligible(capEpRejected, 'demo-creator', { reason: 'cleanup_fixture' });

    const capEp = 'demo-creator:series_s01:06_cap';
    const noteId = '6a9d31b8000000002601e1ff';
    gm.quarantineEpisode(capEp, 'demo-creator', {
      inputDigest: 'dig-cap-v2',
      reason: 'note_edit_cap_100024_preserve_high_engagement',
      boundNoteId: noteId,
    });
    const ackedReceipts = [];
    const hbCalls = [];
    const resCap = await executeClaimedMatrixLease({
      lease: {
        lease_id: 'lease-cap-1',
        claim_token: 'ctok-cap-1',
        episode_key: capEp,
        action_kind: 'swap_video',
        input_payload: {
          owner_account_id: 'demo-creator',
          stages: { video: { artifact_sha256: 'dig-cap-v2' } },
          live_binding: { note_id: noteId, live_state: 'published' },
        },
      },
      matrixProvider: {
        acknowledgeTask: async (task, receipt) => {
          ackedReceipts.push({ task, receipt });
          return {
            idempotencyKey: receipt.idempotencyKey,
            checked: 1,
            delivered: 1,
            deferred: 0,
            rejected: 0,
          };
        },
        heartbeatLease: async (lid) => {
          hbCalls.push(lid);
          return { ok: true };
        },
        reportPublishFailure: async () => ({ ok: false }),
      },
      guardMachine: gm,
      controller: ctrl,
      accountMeta: { alias: 'demo', profile: 'demo-profile', bound: { profile: 'demo-profile' } },
      accountId: 'demo-creator',
      alias: 'demo',
      stateDir: path.join(tmp, 'state'),
      lockDir: path.join(tmp, 'locks'),
      dryRun: true,
    });
    assert.equal(resCap.ok, true);
    assert.equal(resCap.editCapLockedAcked, true);
    assert.equal(ackedReceipts.length, 1);
    assert.equal(ackedReceipts[0].receipt.editCapLocked, true);
    assert.equal(ackedReceipts[0].receipt.noteId, noteId);
    assert.equal(hbCalls.length, 0);
    const capAfter = gm.getEpisodeState(capEp, 'demo-creator', {
      actionKind: 'swap_video',
      boundNoteId: noteId,
      inputDigest: 'dig-cap-v2',
    });
    assert.equal(capAfter.state, 'published_verified');
    assert.equal(gm.countQuarantinedEpisodes(), 0);

    // 3) Legacy quarantined non-100024 clears when StateHub responds transient_deferred=true
    const legacyTO = 'demo-creator:series_s01:04_legacy_timeout';
    gm.quarantineEpisode(legacyTO, 'demo-creator', {
      inputDigest: 'dig-legacy-to',
      reason: 'publish confirmation timed out after 55s',
    });
    const resTO = await executeClaimedMatrixLease({
      lease: {
        lease_id: 'lease-to-1',
        claim_token: 'ctok-to-1',
        episode_key: legacyTO,
        action_kind: 'publish_new',
        input_payload: {
          owner_account_id: 'demo-creator',
          stages: { video: { artifact_sha256: 'dig-legacy-to' } },
          live_binding: { live_state: 'unpublished' },
        },
      },
      matrixProvider: {
        reportPublishFailure: async () => ({
          ok: true,
          status: 200,
          body: { ok: true, transient_deferred: true, quarantined: false },
        }),
        heartbeatLease: async () => ({ ok: true }),
      },
      guardMachine: gm,
      controller: ctrl,
      accountMeta: { alias: 'demo', profile: 'demo-profile', bound: { profile: 'demo-profile' } },
      accountId: 'demo-creator',
      alias: 'demo',
      stateDir: path.join(tmp, 'state'),
      lockDir: path.join(tmp, 'locks'),
      dryRun: true,
    });
    assert.equal(resTO.clearedLocalQuarantine, true);
    const toAfter = gm.getEpisodeState(legacyTO, 'demo-creator', {
      actionKind: 'publish_new',
      inputDigest: 'dig-legacy-to',
    });
    assert.equal(toAfter.state, 'eligible');
    assert.equal(toAfter.eligible, true);
    assert.equal(gm.countQuarantinedEpisodes(), 0);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwner === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwner;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
