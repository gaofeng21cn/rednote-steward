import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditTextCompliance } from '../src/lib/compliance.mjs';
import { executeClaimedMatrixLease } from '../src/lib/daemon/lease_executor.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';
import { MatrixHttpTaskProvider } from '../src/lib/outbox.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-td-'));
  const stageDir = path.join(dir, 'stage');
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'video.mp4'), 'new-video-bytes');
  fs.writeFileSync(path.join(stageDir, 'cover.jpg'), 'same-cover-bytes');
  fs.writeFileSync(path.join(stageDir, 'post.txt'), '标题：测试\n\n正文内容');
  return { dir, stageDir };
}

test('rev2.2 blocks injectable Rx on subtitle surface and glp1_pen on visual surface', () => {
  const subHits = auditTextCompliance('一问病史正在打司美格鲁肽或替尔泊肽', {
    profile: 'medical-science',
    surface: 'subtitle/subtitles.srt',
  });
  assert.ok(subHits.some((h) => h.code === 'rule30_high_risk_injectable_rx_all_surface'));

  const weightHits = auditTextCompliance('打减重针之前要注意胃排空', {
    profile: 'medical-science',
    surface: 'subtitle/subtitles.srt',
  });
  assert.ok(weightHits.some((h) => h.code === 'rule30_high_risk_injectable_rx_all_surface'));

  const visHits = auditTextCompliance('glp1_pen_delayed_gastric_retention_symbol_papercut_v1', {
    profile: 'medical-science',
    surface: 'src/shots.ts',
    visualSurface: true,
  });
  assert.ok(visHits.length > 0);
});

test('HttpMatrixProvider.acknowledgeTask forwards delete_origin and takedown_reason', async () => {
  let capturedBody = null;
  const prov = new MatrixHttpTaskProvider({ apiUrl: 'http://127.0.0.1:1', bearerToken: 'tok' });
  prov.outbox.enqueueAndFlush = async (payload) => {
    capturedBody = payload;
    return { ok: true };
  };
  await prov.acknowledgeTask(
    { leaseId: 'lease_1', claimToken: 'ctok_1', episodeKey: 'a:s:1', accountId: 'clinician-pro', actionKind: 'republish_deleted' },
    {
      liveState: 'deleted_on_platform',
      noteId: '1'.repeat(24),
      deleteOrigin: 'platform_takedown',
      takedownReason: 'deleted_manuscript_requires_republish',
    },
  );
  assert.equal(capturedBody.delete_origin, 'platform_takedown');
  assert.equal(capturedBody.takedown_reason, 'deleted_manuscript_requires_republish');
});

test('lease_executor reports platform_takedown on deleted manuscript and blocks unchanged republish', async () => {
  const { dir, stageDir } = makeTempEnv();
  try {
    const acks = [];
    const matrixProvider = {
      artifacts: {
        stageRoot: dir,
        async stageLeaseBundle() {
          return {
            stageDir,
            copyFileName: null,
            stagedPostFileName: null,
            videoFileName: 'video.mp4',
            coverFileName: 'cover.jpg',
            subtitleFileName: null,
            videoSha256: 'v_sha_old',
            coverSha256: 'c_sha_old',
            copyFileSha256: 'y_sha_old',
            filesDownloaded: ['video.mp4', 'cover.jpg'],
            bytesDownloaded: 100,
            bundleDoc: { duration_seconds: 120, platforms: { xiaohongshu: { title: '测试标题', body: '合规测试正文内容', topics: ['循证医学'] } } },
          };
        },
        async unstageLeaseBundle() {},
        async cleanupStageDir() {},
      },
      async heartbeatLease() {},
      async releaseLease() {},
      async acknowledgeTask(task, receipt) {
        acks.push({ task, receipt });
        return { ok: true };
      },
    };
    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(dir, 'guard.sqlite') });
    const controller = {
      async note() { return null; },
      async ingest() { return { taskId: 't_1', state: 'draft' }; },
      approve() {},
      show() { return { task: { id: 't_1', state: 'failed', last_error_code: 'deleted_manuscript_requires_republish' } }; },
      async execute() {
        return { ok: false, state: 'failed', errorCode: 'deleted_manuscript_requires_republish', error: '此草稿原笔记不可用，请重新创建' };
      },
      async cancel() {},
      async reconcile() { return null; },
      list() { return []; },
    };

    const res = await executeClaimedMatrixLease({
      lease: {
        lease_id: 'lease_del_1',
        claim_token: 'ctok_1',
        episode_key: 'clinician-pro:s:01',
        action_kind: 'swap_video',
        input_payload: {
          owner_account_id: 'clinician-pro',
          series_id: 's',
          item_id: '01',
          live_binding: {
            note_id: 'a'.repeat(24),
            live_state: 'published',
            live_video_sha256: 'v_sha_old',
            live_cover_sha256: 'c_sha_old',
            live_copy_sha256: 'y_sha_old',
          },
        },
      },
      accountMeta: {
        account_id: 'clinician-pro',
        alias: 'clinician',
        complianceProfile: 'medical-science',
        defaultDeclarations: {},
      },
      controller,
      matrixProvider,
      guardMachine,
      stateDir: dir,
      lockDir: dir,
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {}, lastEditAtMs: {} },
    });
    assert.equal(res.fastFailedDeletedNote, true);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].receipt.deleteOrigin, 'platform_takedown');
    assert.equal(acks[0].receipt.liveVideoSha256, 'v_sha_old');

    // Now simulate a mechanical republish_deleted attempt with review_required=1 -> MUST return ok:false with guard error
    const blockedRes = await executeClaimedMatrixLease({
      lease: {
        lease_id: 'lease_rep_blocked',
        claim_token: 'ctok_2',
        episode_key: 'clinician-pro:s:01',
        action_kind: 'republish_deleted',
        input_payload: {
          owner_account_id: 'clinician-pro',
          series_id: 's',
          item_id: '01',
          live_binding: {
            note_id: 'a'.repeat(24),
            live_state: 'deleted_on_platform',
            takedown_review_required: 1,
            takedown_origin: 'platform_takedown',
            takedown_deleted_video_sha256: 'v_sha_old',
            takedown_deleted_cover_sha256: 'c_sha_old',
            takedown_deleted_copy_sha256: 'y_sha_old',
          },
        },
      },
      accountMeta: {
        account_id: 'clinician-pro',
        alias: 'clinician',
        complianceProfile: 'medical-science',
        defaultDeclarations: {},
      },
      controller,
      matrixProvider,
      guardMachine,
      stateDir: dir,
      lockDir: dir,
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {}, lastEditAtMs: {} },
    });
    assert.equal(blockedRes.ok, false);
    assert.match(String(blockedRes.error || ''), /takedown_republish_guard_blocked/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
