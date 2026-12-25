import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { compareReadback } from '../src/lib/controller.mjs';
import { executeClaimedMatrixLease } from '../src/lib/daemon.mjs';
import { inspectPackage } from '../src/lib/package.mjs';
import {
  ArtifactGatewayClient,
  buildPublishIdempotencyKey,
  DEFAULT_PUBLISHER_ACTION_KINDS,
  TransactionalOutbox,
} from '../src/lib/outbox.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';

const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

test('swap_copy happy path stages zero video, omits cover/video from edit post.json, and acks exact raw copy SHA-256', async () => {
  assert.ok(DEFAULT_PUBLISHER_ACTION_KINDS.includes('swap_copy'));
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'rs-swap-copy-'));
  try {
    const copyContent = [
      '【标题】',
      '甲状腺功能亢进备孕要点',
      '',
      '【正文】',
      '备孕前建议先评估促甲状腺激素与游离甲状腺素水平，遵循专科随访计划。',
      '',
      '【话题】',
      '#医学科普 #甲亢备孕 #内分泌健康',
      '',
    ].join('\n');
    const copySha = createHash('sha256').update(copyContent, 'utf8').digest('hex');
    const coverSha = createHash('sha256').update(VALID_PNG_BYTES).digest('hex');
    const videoSha = 'c'.repeat(64);
    const bundleDoc = {
      bundle_id: 'dr-mie:medical-science-video:thyroid_s01:06_preg',
      account_id: 'dr-mie',
      media_kind: 'video',
      production_edition: '2.8',
      duration_seconds: 85.4,
      files: {
        '封面.jpg': { size_bytes: VALID_PNG_BYTES.length, sha256: coverSha },
        'video.mp4': { size_bytes: 1048576, sha256: videoSha },
      },
      compliance_receipt: {
        compliance_ok: true,
        profile: 'medical-science',
      },
    };
    const bundleRaw = Buffer.from(JSON.stringify(bundleDoc, null, 2), 'utf8');

    const requestedPaths = [];
    const fakeFetch = async (urlStr) => {
      const u = new URL(urlStr);
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.search.includes('list=1')) {
        return new Response(
          JSON.stringify({
            files: [
              { name: 'bundle.json', rel_uri: 'accounts/dr-mie/s01/06/bundle.json', bytes: bundleRaw.length },
              { name: '封面.jpg', rel_uri: 'accounts/dr-mie/s01/06/封面.jpg', bytes: VALID_PNG_BYTES.length },
              { name: '小红书文案.txt', rel_uri: 'accounts/dr-mie/s01/06/小红书文案.txt', bytes: Buffer.byteLength(copyContent) },
              { name: 'video.mp4', rel_uri: 'accounts/dr-mie/s01/06/video.mp4', bytes: 1048576 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (decodeURIComponent(u.pathname).endsWith('/bundle.json')) return new Response(bundleRaw, { status: 200 });
      if (decodeURIComponent(u.pathname).endsWith('/封面.jpg')) return new Response(VALID_PNG_BYTES, { status: 200 });
      if (decodeURIComponent(u.pathname).endsWith('/小红书文案.txt')) return new Response(Buffer.from(copyContent, 'utf8'), { status: 200 });
      throw new Error(`Unexpected download in swap_copy: ${u.pathname}`);
    };

    const artifacts = new ArtifactGatewayClient({
      gatewayUrl: 'ht' + 'tp://127.0.0.1:18950',
      bearerToken: 'tok',
      stageRoot: path.join(tmpRoot, 'stage'),
      fetchImpl: fakeFetch,
    });

    let inspectedManifest = null;
    const ackPayloads = [];
    const fakeController = {
      healAccountBlockersLive: async () => ({ ok: true, healedCount: 0 }),
      checkpoint: () => ({ paused: false, blockers: [], counts: {} }),
      plan: () => ({ tasks: [] }),
      ingest: async (postJsonPath) => {
        inspectedManifest = await inspectPackage(postJsonPath);
        return { ok: true, taskId: 'xhs_copy_task_1', state: 'draft', package: inspectedManifest };
      },
      approve: () => ({ ok: true, state: 'queued' }),
      execute: async () => ({
        ok: true,
        taskId: 'xhs_copy_task_1',
        state: 'verified',
        platformNoteId: '67a1b2c3d4e5f60123456789',
        readback: {
          noteId: '67a1b2c3d4e5f60123456789',
          mediaType: 'video',
          videoPresent: true,
          title: inspectedManifest.title,
          body: inspectedManifest.body,
          topics: inspectedManifest.topics.map((t, i) => ({ id: `t${i}`, name: t })),
          verification: { title: true, body: true, nativeTopics: true },
        },
      }),
      show: () => ({
        task: {
          id: 'xhs_copy_task_1',
          state: 'verified',
          platform_note_id: '67a1b2c3d4e5f60123456789',
          content_type: 'video',
        },
      }),
    };

    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(tmpRoot, 'guard.sqlite') });
    const matrixProvider = {
      artifacts,
      heartbeatLease: async () => ({ ok: true }),
      releaseLease: async () => ({ ok: true }),
      acknowledgeTask: async (task, receipt) => {
        ackPayloads.push({ task, receipt });
        return { ok: true, delivered: 1, rejected: 0 };
      },
    };

    const lease = {
      lease_id: 'lease_swap_copy_1',
      claim_token: 'ctok_1',
      episode_key: 'dr-mie:thyroid_s01:06_preg',
      action_kind: 'swap_copy',
      artifact_uri: 'accounts/dr-mie/s01/06/video.mp4',
      input_payload: {
        owner_account_id: 'dr-mie',
        series_id: 'thyroid_s01',
        item_id: '06_preg',
        media_kind: 'video',
        compliance_ok: 1,
        desired_copy_sha256: copySha,
        stages: {
          video: { artifact_sha256: videoSha, artifact_uri: 'accounts/dr-mie/s01/06/video.mp4' },
          cover: { artifact_sha256: coverSha, artifact_uri: 'accounts/dr-mie/s01/06/封面.jpg' },
        },
        live_binding: {
          note_id: '67a1b2c3d4e5f60123456789',
          live_state: 'published',
          live_video_sha256: videoSha,
          live_cover_sha256: coverSha,
          live_copy_sha256: '0'.repeat(64),
        },
      },
    };

    const res = await executeClaimedMatrixLease({
      lease,
      accountMeta: {
        account_id: 'dr-mie',
        alias: 'medical',
        display_name: 'Dr.咩',
        complianceProfile: 'medical-science',
        profile: 'Profile 1',
      },
      matrixProvider,
      guardMachine,
      controller: fakeController,
      stateDir: path.join(tmpRoot, 'state'),
      lockDir: path.join(tmpRoot, 'locks'),
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} },
      enablePostPublishHooks: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.liveCopySha256, copySha);
    assert.equal(res.liveVideoSha256, videoSha);
    assert.equal(res.liveCoverSha256, coverSha);
    assert.equal(inspectedManifest.kind, 'edit');
    assert.equal(inspectedManifest.video, null);
    assert.equal(inspectedManifest.cover, null);
    assert.ok(!requestedPaths.some((p) => p.endsWith('/video.mp4')));
    assert.equal(ackPayloads.length, 1);
    assert.equal(ackPayloads[0].receipt.liveCopySha256, copySha);

    const rbCheck = compareReadback(
      {
        platform_note_id: '67a1b2c3d4e5f60123456789',
        kind: 'edit',
        title: inspectedManifest.title,
        body: inspectedManifest.body,
        topics: inspectedManifest.topics,
        required_topics: [],
        images: [],
        video: null,
        cover: null,
        content_type: 'video',
      },
      {
        noteId: '67a1b2c3d4e5f60123456789',
        mediaType: 'video',
        videoPresent: true,
        title: inspectedManifest.title,
        body: inspectedManifest.body,
        topics: inspectedManifest.topics.map((t, i) => ({ id: `t${i}`, name: t })),
        verification: { title: true, body: true, nativeTopics: true },
      },
    );
    assert.equal(rbCheck.matched, true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('SM-R4 adversarial: (a) outbox contention & copy-sha idempotency, (b) digest rotation re-opens published_verified for swap_copy, (c) post-terminal quarantine rejected', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'rs-sm-r4-copy-'));
  try {
    // (a) Concurrent outbox enqueue contention + distinct idempotency keys per live_copy_sha256
    const k1 = buildPublishIdempotencyKey({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:01',
      actionKind: 'swap_copy',
      leaseId: 'l1',
      noteId: '67a1b2c3d4e5f60123456789',
      liveVideoSha256: 'v'.repeat(64),
      liveCoverSha256: 'c'.repeat(64),
      liveCopySha256: 'a'.repeat(64),
    });
    const k2 = buildPublishIdempotencyKey({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:01',
      actionKind: 'swap_copy',
      leaseId: 'l1',
      noteId: '67a1b2c3d4e5f60123456789',
      liveVideoSha256: 'v'.repeat(64),
      liveCoverSha256: 'c'.repeat(64),
      liveCopySha256: 'b'.repeat(64),
    });
    assert.notEqual(k1, k2);

    let deliveredCalls = 0;
    const outbox = new TransactionalOutbox({
      dbPath: path.join(tmpRoot, 'outbox.sqlite'),
      client: {
        configured: true,
        requestJson: async () => {
          deliveredCalls += 1;
          return { status: 200, body: { ok: true } };
        },
      },
    });
    await Promise.all(
      Array.from({ length: 6 }, () =>
        outbox.enqueueAndFlush({
          account_id: 'dr-mie',
          episode_key: 'dr-mie:s01:01',
          action_kind: 'swap_copy',
          lease_id: 'l1',
          note_id: '67a1b2c3d4e5f60123456789',
          live_video_sha256: 'v'.repeat(64),
          live_cover_sha256: 'c'.repeat(64),
          live_copy_sha256: 'a'.repeat(64),
        }),
      ),
    );
    assert.equal(deliveredCalls, 1);

    // (b) Mid-flight timeout backoff recovery & new copy digest re-opening published_verified for swap_copy
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmpRoot, 'guard.sqlite') });
    guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:01',
      inputDigest: 'copy_sha_v1',
      actionName: 'swap_copy',
      boundNoteId: '67a1b2c3d4e5f60123456789',
      error: null,
    });
    const sameDigest = guard.getEpisodeState('dr-mie:s01:01', 'dr-mie', {
      inputDigest: 'copy_sha_v1',
      actionKind: 'swap_copy',
      boundNoteId: '67a1b2c3d4e5f60123456789',
    });
    assert.equal(sameDigest.eligible, false);

    const newDigest = guard.getEpisodeState('dr-mie:s01:01', 'dr-mie', {
      inputDigest: 'copy_sha_v2',
      actionKind: 'swap_copy',
      boundNoteId: '67a1b2c3d4e5f60123456789',
    });
    assert.equal(newDigest.eligible, true);

    // Seal terminal again, then (c) late out-of-order failure/quarantine must be rejected monotonically
    const sealed = guard.sealEpisodeTerminal('dr-mie:s01:01', 'dr-mie', 'published_verified', {
      verifiedDigest: 'copy_sha_v2',
      boundNoteId: '67a1b2c3d4e5f60123456789',
    });
    assert.equal(sealed.sealed, true);
    const lateQuarantine = guard.quarantineEpisode('dr-mie:s01:01', 'dr-mie', {
      inputDigest: 'copy_sha_v2',
      reason: 'late_out_of_order_error',
    });
    assert.equal(lateQuarantine.quarantined, false);
    assert.equal(lateQuarantine.rejectedPostTerminal, true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
