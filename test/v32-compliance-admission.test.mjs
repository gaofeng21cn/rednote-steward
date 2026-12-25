import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  ACTIVE_POLICY_REV,
  ACTIVE_POLICY_SHA256,
  ComplianceError,
  RULE195_VALIDATOR_VER,
  collectBundleEvaluatedFilesSha256,
  computeComplianceDigest,
  verifyBundleComplianceAdmission,
} from '../src/lib/compliance.mjs';
import { ArtifactGatewayClient, buildPublishIdempotencyKey, resolveOutboxDbPath } from '../src/lib/outbox.mjs';
import { loadCompliancePack } from '../src/lib/compliance.mjs';

function makeTinyJpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
}

function makeTinyMp4() {
  return Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
}

async function buildFixtureBundle(tmpRoot, { copyText, srtText, policySha256 = ACTIVE_POLICY_SHA256 } = {}) {
  const dir = await fs.mkdtemp(path.join(tmpRoot, 'bundle-'));
  const coverBuf = makeTinyJpeg();
  const videoBuf = makeTinyMp4();
  const coverSha = createHash('sha256').update(coverBuf).digest('hex');
  const videoSha = createHash('sha256').update(videoBuf).digest('hex');

  await fs.writeFile(path.join(dir, '封面.jpg'), coverBuf);
  await fs.writeFile(path.join(dir, 'video.mp4'), videoBuf);
  await fs.writeFile(path.join(dir, '小红书文案.txt'), copyText, 'utf8');
  await fs.writeFile(path.join(dir, 'subtitles.srt'), srtText, 'utf8');

  const baseDoc = {
    schema: 'opl.content_bundle.v1',
    media_kind: 'video',
    title: '麻醉学史从乙醚穹顶讲起',
    xhs_title: '1846波士顿乙醚穹顶',
    files: {
      '封面.jpg': { sha256: coverSha },
      'video.mp4': { sha256: videoSha },
    },
  };
  await fs.writeFile(path.join(dir, 'bundle.json'), JSON.stringify(baseDoc, null, 2), 'utf8');

  const evaluatedFilesSha256 = await collectBundleEvaluatedFilesSha256(dir, baseDoc);
  const complianceDigest = computeComplianceDigest({
    policySha256,
    validatorVer: RULE195_VALIDATOR_VER,
    title: baseDoc.title,
    xhsTitle: baseDoc.xhs_title,
    evaluatedFilesSha256,
  });
  const bundleDoc = {
    ...baseDoc,
    compliance_receipt: {
      policy_rev: ACTIVE_POLICY_REV,
      policy_sha256: policySha256,
      validator_ver: RULE195_VALIDATOR_VER,
      evaluated_files_sha256: evaluatedFilesSha256,
      compliance_digest: complianceDigest,
      checked_at: '2026-12-24T12:00:00Z',
    },
  };
  await fs.writeFile(path.join(dir, 'bundle.json'), JSON.stringify(bundleDoc, null, 2), 'utf8');
  return { dir, bundleDoc, coverSha, videoSha };
}

test('V3.2 Publish Admission Gate verifies fresh receipt and blocks stale/tampered Rule #195 bundles', async () => {
  assert.equal(ACTIVE_POLICY_REV, '2026.12.24-rev2.0');
  const rawPackStr = JSON.stringify(loadCompliancePack());
  assert.equal(rawPackStr.includes('replacement_py'), false);
  assert.equal(ACTIVE_POLICY_SHA256.length, 64);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-v32-gate-'));
  try {
    // 1. Fresh receipt passes via fast receipt_verified path
    const clean = await buildFixtureBundle(tmpRoot, {
      copyText: '【标题】\n1846波士顿乙醚穹顶\n\n【正文】\n1846年麻省总医院公开演示开启现代外科麻醉纪元。\n',
      srtText: '1\n00:00:00,000 --> 00:00:03,000\n1846年麻省总医院公开演示开启现代外科麻醉纪元\n',
    });
    const resClean = await verifyBundleComplianceAdmission(clean.dir);
    assert.equal(resClean.ok, true);
    assert.equal(resClean.mode, 'receipt_verified');

    // 2. Stale policy_sha256 on clean bundle triggers live revalidation and passes cleanly
    const staleClean = await buildFixtureBundle(tmpRoot, {
      copyText: '【标题】\n现代麻醉监测演进\n\n【正文】\n脉搏血氧仪大幅提升了围术期安全性。\n',
      srtText: '1\n00:00:00,000 --> 00:00:03,000\n脉搏血氧仪大幅提升了围术期安全性\n',
      policySha256: '0'.repeat(64),
    });
    const resStaleClean = await verifyBundleComplianceAdmission(staleClean.dir);
    assert.equal(resStaleClean.ok, true);
    assert.equal(resStaleClean.mode, 'revalidated_on_mismatch');
    assert.equal(resStaleClean.mismatchReason, 'policy_sha256_mismatch');

    // 3. Stale policy_sha256 with Rule #195 violation is blocked fail-closed by outbox _verifyStagedDirectory
    const staleBad = await buildFixtureBundle(tmpRoot, {
      copyText: '【标题】\n笑气集市与早期麻醉\n\n【正文】\n历史回顾。\n',
      srtText: '1\n00:00:00,000 --> 00:00:03,000\n历史回顾\n',
      policySha256: 'f'.repeat(64),
    });
    const gw = new ArtifactGatewayClient({
      gatewayUrl: '127.0.0.1:18926',
      bearerToken: 'test-token',
      stageRoot: path.join(tmpRoot, 'stage'),
    });
    await assert.rejects(
      () => gw._verifyStagedDirectory(staleBad.dir, {
        input_payload: {
          stages: {
            cover: { artifact_sha256: staleBad.coverSha, artifact_uri: '封面.jpg' },
            video: { artifact_sha256: staleBad.videoSha, artifact_uri: 'video.mp4' },
          },
        },
      }),
      (err) => err instanceof ComplianceError && err.violations.some((v) => v.code === 'recreational_inhalant_slang'),
    );

    // 4. Tampered copy file after receipt signing is caught via file_sha256_mismatch and blocked fail-closed
    await fs.writeFile(
      path.join(clean.dir, '小红书文案.txt'),
      '【标题】\n祖传秘方包治百病\n\n【正文】\n一针见效永不复发。\n',
      'utf8',
    );
    await assert.rejects(
      () => verifyBundleComplianceAdmission(clean.dir),
      (err) => err instanceof ComplianceError && err.violations.some((v) => v.code === 'unnegated_medical_superlative'),
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Cross-language 7-field RFC 8785 Outbox idempotency key & default opl-publisher DB path parity', () => {
  const key = buildPublishIdempotencyKey({
    accountId: 'acct_demo',
    episodeKey: 'acct_demo:series_01:ep_02',
    actionKind: 'swap_video',
    leaseId: 'lease_abc123',
    noteId: '68542ecd000000001c032755',
    liveVideoSha256: '1111222233334444555566667777888899990000aaaabbbbccccdddd',
    liveCoverSha256: 'aaaabbbbccccddddeeeeffff00001111222233334444555566667777',
  });
  assert.equal(key, 'puback:acct_demo:swap_video:110b71f01984e5905f971adb');
  const keyDifferentLease = buildPublishIdempotencyKey({
    accountId: 'acct_demo',
    episodeKey: 'acct_demo:series_01:ep_02',
    actionKind: 'swap_video',
    leaseId: 'lease_xyz789',
    noteId: '68542ecd000000001c032755',
    liveVideoSha256: '1111222233334444555566667777888899990000aaaabbbbccccdddd',
    liveCoverSha256: 'aaaabbbbccccddddeeeeffff00001111222233334444555566667777',
  });
  assert.notEqual(key, keyDifferentLease);
  const prevA = process.env.OPL_OUTBOX_DB;
  const prevB = process.env.OPL_PUB_OUTBOX_DB;
  try {
    delete process.env.OPL_OUTBOX_DB;
    delete process.env.OPL_PUB_OUTBOX_DB;
    assert.ok(resolveOutboxDbPath().endsWith('/.local/share/opl-publisher/state_outbox.sqlite'));
  } finally {
    if (prevA !== undefined) process.env.OPL_OUTBOX_DB = prevA;
    if (prevB !== undefined) process.env.OPL_PUB_OUTBOX_DB = prevB;
  }
});
