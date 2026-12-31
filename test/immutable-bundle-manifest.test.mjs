import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ACTIVE_POLICY_REV,
  ACTIVE_POLICY_SHA256,
  RULE195_VALIDATOR_VER,
  computeComplianceDigest,
} from '../src/lib/compliance.mjs';
import {
  ArtifactGatewayClient,
  deriveLeaseBundleRelDir,
  resolveLeaseManifestUri,
} from '../src/lib/outbox.mjs';

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeMockGatewayFetch(vaultRoot) {
  const requestedUris = [];
  const fetchImpl = async (urlStr) => {
    const parsed = new URL(urlStr);
    const prefix = '/v1/artifacts/';
    if (!parsed.pathname.startsWith(prefix)) {
      return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
    }
    const relUri = parsed.pathname
      .slice(prefix.length)
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
      .join('/');
    requestedUris.push(`${relUri}${parsed.search}`);
    const fullTarget = path.join(vaultRoot, relUri);

    if (parsed.searchParams.get('list') === '1') {
      const files = [];
      async function walk(curDir) {
        const entries = await fs.readdir(curDir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          if (ent.name.startsWith('.')) continue;
          const full = path.join(curDir, ent.name);
          if (ent.isDirectory()) {
            await walk(full);
          } else if (ent.isFile()) {
            const st = await fs.stat(full);
            const relSub = path.relative(fullTarget, full).split(path.sep).join('/');
            files.push({
              name: relSub,
              rel_uri: `${relUri}/${relSub}`,
              size_bytes: st.size,
            });
          }
        }
      }
      await walk(fullTarget);
      return new Response(JSON.stringify({ ok: true, dir_uri: relUri, files }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    try {
      const raw = await fs.readFile(fullTarget);
      return new Response(raw, { status: 200 });
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'missing' }), { status: 404 });
    }
  };
  return { fetchImpl, requestedUris };
}

test('WP-V3.2-4: deriveLeaseBundleRelDir strips revs/ subfolder & resolveLeaseManifestUri blocks traversal', () => {
  assert.equal(
    deriveLeaseBundleRelDir({
      manifest_uri: 'accounts/demo-creator/science/s01/01_ep/revs/r2_a1b2c3d4.bundle.json',
    }),
    'accounts/demo-creator/science/s01/01_ep',
  );
  assert.equal(
    deriveLeaseBundleRelDir({
      artifact_uri: 'revs/demo-creator/s01/01_ep/e987dfab6ed7/video.mp4',
      manifest_uri: 'accounts/demo-creator/science/s01/01_ep/revs/r4_a1b2c3d4.bundle.json',
      input_payload: {
        source_rel_dir: 'accounts/demo-creator/science/s01/01_ep',
        stages: {
          video: { artifact_uri: 'revs/demo-creator/s01/01_ep/e987dfab6ed7/video.mp4' },
          cover: { artifact_uri: 'revs/demo-creator/s01/01_ep/79e1c1d3b878/cover.jpg' },
        },
      },
    }),
    'accounts/demo-creator/science/s01/01_ep',
  );
  assert.equal(
    resolveLeaseManifestUri({
      input_payload: { manifest_uri: '/accounts/demo-creator/science/s01/01_ep/revs/r2_a1b2c3d4.bundle.json' },
    }),
    'accounts/demo-creator/science/s01/01_ep/revs/r2_a1b2c3d4.bundle.json',
  );
  assert.throws(
    () => resolveLeaseManifestUri({ manifest_uri: 'accounts/../../etc/passwd' }),
    /Invalid lease manifest_uri/,
  );
});

test('WP-V3.2-4: stageLeaseBundle prioritizes immutable manifest_uri, falls back to bundle.json, and fails closed on SHA mismatch', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-v32p1-ocfl-'));
  try {
    const vaultRoot = path.join(tmpRoot, 'vault');
    const stageRoot = path.join(tmpRoot, 'stage');
    const relDir = 'accounts/demo-creator/science/s01/01_ep';
    const epDir = path.join(vaultRoot, relDir);
    await fs.mkdir(path.join(epDir, 'revs'), { recursive: true });

    const videoBuf = Buffer.from('00000018667479706d703432', 'hex');
    const coverBuf = Buffer.from('ffd8ffe000104a464946', 'hex');
    const copyBuf = Buffer.from('【标题】\n不可变清单第2版\n\n【正文】\n无损复用原视频与封面制品。\n', 'utf8');
    const srtBuf = Buffer.from('1\n00:00:00,000 --> 00:00:02,000\n健康科普字幕内容\n', 'utf8');

    await fs.writeFile(path.join(epDir, 'video.mp4'), videoBuf);
    await fs.writeFile(path.join(epDir, '封面.jpg'), coverBuf);
    await fs.writeFile(path.join(epDir, '小红书文案.txt'), copyBuf);
    await fs.writeFile(path.join(epDir, 'subtitles.srt'), srtBuf);

    const videoSha = sha256Buf(videoBuf);
    const coverSha = sha256Buf(coverBuf);
    const copySha = sha256Buf(copyBuf);
    const srtSha = sha256Buf(srtBuf);

    const evalFiles = {
      'subtitles.srt': srtSha,
      '小红书文案.txt': copySha,
    };

    const rev2Title = '不可变清单第2版完整标题';
    const rev2XhsTitle = '不可变清单第2版';
    const rev2Doc = {
      schema: 'opl.content_bundle.v1',
      bundle_id: 'demo-creator:s01:01_ep',
      account_id: 'demo-creator',
      media_kind: 'video',
      title: rev2Title,
      xhs_title: rev2XhsTitle,
      files: {
        'video.mp4': { size_bytes: videoBuf.length, sha256: videoSha },
        '封面.jpg': { size_bytes: coverBuf.length, sha256: coverSha },
        '小红书文案.txt': { size_bytes: copyBuf.length, sha256: copySha },
        'subtitles.srt': { size_bytes: srtBuf.length, sha256: srtSha },
      },
      compliance_receipt: {
        policy_rev: ACTIVE_POLICY_REV,
        policy_sha256: ACTIVE_POLICY_SHA256,
        validator_ver: RULE195_VALIDATOR_VER,
        evaluated_files_sha256: evalFiles,
        compliance_digest: computeComplianceDigest({
          policySha256: ACTIVE_POLICY_SHA256,
          validatorVer: RULE195_VALIDATOR_VER,
          title: rev2Title,
          xhsTitle: rev2XhsTitle,
          evaluatedFilesSha256: evalFiles,
        }),
        checked_at: '2026-12-24T15:00:00Z',
      },
    };
    const rev2Bytes = Buffer.from(`${JSON.stringify(rev2Doc, null, 2)}\n`, 'utf8');
    const rev2Sha = sha256Buf(rev2Bytes);
    const rev2Name = `r2_${rev2Sha.slice(0, 8)}.bundle.json`;
    const rev2RelUri = `${relDir}/revs/${rev2Name}`;
    await fs.writeFile(path.join(epDir, 'revs', rev2Name), rev2Bytes);

    // Top-level bundle.json intentionally holds older r1 title to prove manifest_uri takes precedence
    const legacyDoc = {
      ...rev2Doc,
      title: '顶层回退第1版标题',
      xhs_title: '顶层回退第1版',
      compliance_receipt: {
        ...rev2Doc.compliance_receipt,
        compliance_digest: computeComplianceDigest({
          policySha256: ACTIVE_POLICY_SHA256,
          validatorVer: RULE195_VALIDATOR_VER,
          title: '顶层回退第1版标题',
          xhsTitle: '顶层回退第1版',
          evaluatedFilesSha256: evalFiles,
        }),
      },
    };
    await fs.writeFile(path.join(epDir, 'bundle.json'), `${JSON.stringify(legacyDoc, null, 2)}\n`, 'utf8');

    const { fetchImpl, requestedUris } = makeMockGatewayFetch(vaultRoot);
    const client = new ArtifactGatewayClient({
      gatewayUrl: 'http://127.0.0.1:18999',
      stateApiUrl: 'http://127.0.0.1:18999',
      bearerToken: 'tok_v32p1',
      stageRoot,
      fetchImpl,
    });

    const baseStages = {
      video: { artifact_uri: `${relDir}/video.mp4`, artifact_sha256: videoSha },
      cover: { artifact_uri: `${relDir}/封面.jpg`, artifact_sha256: coverSha },
    };

    // Path A: lease carries manifest_uri -> pulls revs/r2_*.bundle.json, never pulls top-level bundle.json
    const ocflLease = {
      lease_id: 'lease_ocfl_r2',
      action_kind: 'publish_new',
      manifest_uri: rev2RelUri,
      manifest_epoch: 2,
      input_payload: {
        source_rel_dir: relDir,
        manifest_uri: rev2RelUri,
        manifest_epoch: 2,
        bundle_manifest_sha256: rev2Sha,
        stages: baseStages,
      },
    };
    const stagedOcfl = await client.stageLeaseBundle(ocflLease);
    assert.equal(stagedOcfl.manifestSource, 'immutable_revision');
    assert.equal(stagedOcfl.manifestUri, rev2RelUri);
    assert.equal(stagedOcfl.bundleDoc.xhs_title, '不可变清单第2版');
    assert.equal(stagedOcfl.videoSha256, videoSha);
    assert.equal(stagedOcfl.coverSha256, coverSha);
    assert.ok(requestedUris.includes(rev2RelUri));
    assert.ok(!requestedUris.includes(`${relDir}/bundle.json`));

    // Path B: legacy lease without manifest_uri -> 100% compatible fallback to top-level bundle.json
    const legacyLease = {
      lease_id: 'lease_legacy_fallback',
      action_kind: 'publish_new',
      input_payload: {
        source_rel_dir: relDir,
        stages: baseStages,
      },
    };
    assert.notEqual(
      client._prefetchSlotKey(ocflLease, true, false),
      client._prefetchSlotKey(legacyLease, true, false),
    );
    const stagedLegacy = await client.stageLeaseBundle(legacyLease);
    assert.equal(stagedLegacy.manifestSource, 'top_level_fallback');
    assert.equal(stagedLegacy.bundleDoc.xhs_title, '顶层回退第1版');

    // Path C: tampered manifest SHA-256 fails closed before publish
    const tamperedLease = {
      ...ocflLease,
      lease_id: 'lease_tampered_sha',
      input_payload: {
        ...ocflLease.input_payload,
        bundle_manifest_sha256: '0'.repeat(64),
      },
    };
    await assert.rejects(
      () => client.stageLeaseBundle(tamperedLease),
      /SM-R3 manifest SHA-256 mismatch/,
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
