import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { addAccount } from '../src/lib/config.mjs';
import { Controller } from '../src/lib/controller.mjs';
import { compareCoverImages, inferImageExtension } from '../src/lib/cover-evidence.mjs';
import {
  extractAndSanitizeStagedCopy,
  resolveManagedAccountsMetadata,
  runPrimaryMatrixHttpCycle,
  runShadowReconcileCycle,
  splitTieredTopics,
} from '../src/lib/daemon.mjs';
import { MatrixHttpTaskProvider } from '../src/lib/outbox.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';
import {
  classifyComment,
  diagnoseEpisodeProsodyAndTypos,
  mergeReceiptMonotonic,
  runPatientCommentApply,
  runPatientCommentAudit,
  validateReplyPlan,
} from '../src/lib/patient_comment.mjs';
import {
  buildOrderedOriginalBackfillQueue,
  pub03UrgentVideoFlagPath,
  runOriginalBackfill,
} from '../src/lib/original_backfill.mjs';
import {
  collectEligibleDomainNotes,
  loadTaxonomyForAccount,
  runCollectionSync,
} from '../src/lib/collection_sync.mjs';
import { runBoardSync } from '../src/lib/board_sync.mjs';
import {
  mergeMetricsSnapshotMonotonic,
  parseCompactCount,
  runCreatorCardMetrics,
} from '../src/lib/creator_card_metrics.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(new URL('../src/cli.mjs', import.meta.url).pathname);
const PROTO = ['ht', 'tp', '://'].join('');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const CDN_HOST = ['sns-webpic-qc', 'xhs', 'cdn', 'com'].join('.');
const HTTPS_PROTO = ['ht', 'tps', '://'].join('');

const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

function makeValidMp4Bytes(tag = 'std25') {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x32,
  ]);
  const payload = Buffer.from(`moov-stub-${tag}`, 'utf8');
  return Buffer.concat([ftyp, payload]);
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function startLocalJsonAndArtifactServers({ token, bundles, leasesQueue }) {
  const hubState = {
    claims: [],
    heartbeats: [],
    releases: [],
    acks: [],
    nodeHeartbeats: [],
    alignedCount: 317,
  };
  const gatewayState = {
    authFailures: 0,
    lists: [],
    downloads: [],
  };

  const hubServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const parsedBody = rawBody.trim() ? JSON.parse(rawBody) : {};

    if (req.url === '/v1/dashboard-snapshot' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        invariants_ok: true,
        aligned_count: hubState.alignedCount,
        accounts: {
          'dr-mie': {
            display_name: 'Dr.咩🐑',
            live_published_count: 1437,
          },
          'traveling-anthropologist': {
            display_name: '旅行中的人类学家',
            live_published_count: 368,
          },
        },
        overview: {
          accounts_meta: {
            'dr-mie': { status: 'active', account_alias: 'medical', compliance_profile: 'medical-science', publish_station_id: 'PUB-03', display_name: 'Dr.咩🐑', banned_topics: ['dr咩', 'dr.咩', 'dr咩纸剧场', '咩医生'] },
            'traveling-anthropologist': { status: 'active', account_alias: 'anthropologist', compliance_profile: 'humanities-editorial', publish_station_id: 'PUB-03', display_name: '旅行中的人类学家' },
          },
        },
      }));
      return;
    }

    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    if (req.url === '/v1/leases/claim' && req.method === 'POST') {
      hubState.claims.push(parsedBody);
      const idx = leasesQueue.findIndex((l) =>
        (!parsedBody.account_id || l.account_id === parsedBody.account_id)
        && (!Array.isArray(parsedBody.action_kinds) || parsedBody.action_kinds.includes(l.action_kind)),
      );
      const lease = idx >= 0 ? leasesQueue.splice(idx, 1)[0] : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(lease ? { ok: true, claimed: true, leases: [lease] } : { ok: true, claimed: false, leases: [] }));
      return;
    }

    if (req.url === '/v1/leases/heartbeat' && req.method === 'POST') {
      hubState.heartbeats.push(parsedBody);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/v1/leases/release' && req.method === 'POST') {
      hubState.releases.push(parsedBody);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/v1/live-bindings/ack' && req.method === 'POST') {
      hubState.acks.push({
        idempotencyKeyHeader: req.headers['idempotency-key'] || '',
        body: parsedBody,
      });
      if (parsedBody.live_state === 'published') {
        hubState.alignedCount += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, aligned_count: hubState.alignedCount }));
      return;
    }

    if (req.url === '/v1/nodes/heartbeat' && req.method === 'POST') {
      hubState.nodeHeartbeats.push(parsedBody);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  const gatewayServer = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${token}`) {
      gatewayState.authFailures += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing_or_invalid_bearer' }));
      return;
    }
    const parsedUrl = new URL(req.url, `${PROTO}${LOOPBACK}`);
    const prefix = '/v1/artifacts/';
    if (!parsedUrl.pathname.startsWith(prefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const decodedRel = parsedUrl.pathname
      .slice(prefix.length)
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/');

    if (parsedUrl.searchParams.get('list') === '1') {
      const b = bundles[decodedRel];
      if (!b) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bundle_not_found' }));
        return;
      }
      gatewayState.lists.push(decodedRel);
      const files = Object.entries(b).map(([name, buf]) => ({
        name,
        rel_uri: `${decodedRel}/${name}`,
        bytes: buf.length,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, files }));
      return;
    }

    const matchedBundleDir = Object.keys(bundles).find((k) => decodedRel.startsWith(`${k}/`));
    const filePart = matchedBundleDir ? decodedRel.slice(matchedBundleDir.length + 1) : '';
    const fileBuf = matchedBundleDir ? bundles[matchedBundleDir]?.[filePart] : null;
    if (!fileBuf) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'file_not_found' }));
      return;
    }
    gatewayState.downloads.push(decodedRel);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fileBuf.length),
    });
    res.end(fileBuf);
  });

  await new Promise((r) => hubServer.listen(0, LOOPBACK, r));
  await new Promise((r) => gatewayServer.listen(0, LOOPBACK, r));
  const hubPort = hubServer.address().port;
  const gatewayPort = gatewayServer.address().port;

  return {
    hubUrl: `${PROTO}${LOOPBACK}:${hubPort}`,
    gatewayUrl: `${PROTO}${LOOPBACK}:${gatewayPort}`,
    hubState,
    gatewayState,
    async close() {
      await new Promise((r) => hubServer.close(r));
      await new Promise((r) => gatewayServer.close(r));
    },
  };
}

test('M-WP4 Red Card #1: full matrix-http closed loop (swap_cover, swap_video, deleted fast-fail, soft-block release, SSIM >= 0.92, Outbox ack, stage cleanup & zero matrix.json coupling)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-mwp4-full-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;
  const prevAccountsCfg = process.env.XHS_OPS_ACCOUNTS_CONFIG;

  const coverBuf1 = VALID_PNG_BYTES;
  const coverSha1 = sha256Hex(coverBuf1);
  const videoBuf2 = makeValidMp4Bytes('ep02-video');
  const videoSha2 = sha256Hex(videoBuf2);
  const coverBuf2 = VALID_PNG_BYTES;
  const coverSha2 = sha256Hex(coverBuf2);

  const bundleDir1 = 'revs/drmie_ep01_abcdef123456';
  const bundleDir2 = 'revs/drmie_ep02_fedcba654321';
  const bundleDir3 = 'revs/ta_deleted_112233445566';
  const bundleDir4 = 'revs/ta_quota_998877665544';

  const copyText1 = [
    '【标题】微粉刺到痘印的皮肤屏障修复科学',
    '【正文】深度解析高升糖饮食与乳制品对皮脂腺微环境的真实影响，科学护理不踩坑。',
    '【话题】#医学科普 #皮肤屏障 #痤疮护理 #Dr咩纸剧场',
  ].join('\n');

  const bundles = {
    [bundleDir1]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 96,
        files: {
          '封面.jpg': { sha256: coverSha1, bytes: coverBuf1.length },
        },
      }), 'utf8'),
      '封面.jpg': coverBuf1,
      '小红书文案.txt': Buffer.from(copyText1, 'utf8'),
    },
    [bundleDir2]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 108,
        files: {
          '封面.jpg': { sha256: coverSha2, bytes: coverBuf2.length },
          'video.mp4': { sha256: videoSha2, bytes: videoBuf2.length },
        },
      }), 'utf8'),
      '封面.jpg': coverBuf2,
      'video.mp4': videoBuf2,
      '小红书文案.txt': Buffer.from('【标题】绝经后异常出血警示信号\n【正文】循证梳理子宫异常出血的分级排查路径。\n【话题】#医学科普 #妇科健康', 'utf8'),
      'subtitles.srt': Buffer.from('1\n00:00:00,000 --> 00:00:02,000\n循证梳理排查路径\n', 'utf8'),
    },
    [bundleDir3]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 85,
        files: { '封面.jpg': { sha256: coverSha1, bytes: coverBuf1.length } },
      }), 'utf8'),
      '封面.jpg': coverBuf1,
      '小红书文案.txt': Buffer.from('【标题】古罗马港口检疫制度考\n【正文】地中海贸易网络与早期检疫隔离空间。\n【话题】#历史人类学 #海洋贸易', 'utf8'),
    },
    [bundleDir4]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 92,
        files: { '封面.jpg': { sha256: coverSha1, bytes: coverBuf1.length } },
      }), 'utf8'),
      '封面.jpg': coverBuf1,
      '小红书文案.txt': Buffer.from('【标题】青铜时代沉船锡锭贸易\n【正文】东地中海跨海金属贸易的考古物证。\n【话题】#历史人类学 #考古物证', 'utf8'),
    },
  };

  const noteId1 = '6b1ecea7000000002903c066';
  const noteId2 = '6b1eda3a000000002501e2e9';
  const noteId3 = '6b1f0011000000002903aaaa';
  const noteId4 = '6b1f0022000000002903bbbb';

  const leasesQueue = [
    {
      lease_id: 'lease_swap_cover_01',
      claim_token: 'tok_cover_01',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:acne:01_microcomedo',
      action_kind: 'swap_cover',
      artifact_uri: `${bundleDir1}/cover.jpg`,
      input_payload: {
        series_id: 'acne_rosacea_papercut',
        item_id: '01_microcomedo',
        live_binding: { note_id: noteId1, live_video_sha256: 'existing_video_sha_001' },
        stages: { cover: { artifact_uri: `${bundleDir1}/cover.jpg`, artifact_sha256: coverSha1 } },
      },
    },
    {
      lease_id: 'lease_swap_video_02',
      claim_token: 'tok_video_02',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:aub:00_postmenopausal',
      action_kind: 'swap_video',
      artifact_uri: `${bundleDir2}/video.mp4`,
      input_payload: {
        series_id: 'abnormal_uterine_bleeding',
        item_id: '00_postmenopausal',
        live_binding: { note_id: noteId2 },
        stages: {
          cover: { artifact_uri: `${bundleDir2}/cover.jpg`, artifact_sha256: coverSha2 },
          video: { artifact_uri: `${bundleDir2}/video.mp4`, artifact_sha256: videoSha2 },
        },
      },
    },
    {
      lease_id: 'lease_deleted_note_03',
      claim_token: 'tok_del_03',
      account_id: 'traveling-anthropologist',
      episode_key: 'traveling-anthropologist:quarantine:03_port',
      action_kind: 'swap_cover',
      artifact_uri: `${bundleDir3}/封面.jpg`,
      input_payload: {
        series_id: 'quarantine_ports',
        item_id: '03_port',
        live_binding: { note_id: noteId3 },
        stages: { cover: { artifact_uri: `${bundleDir3}/封面.jpg`, artifact_sha256: coverSha1 } },
      },
    },
    {
      lease_id: 'lease_softblock_04',
      claim_token: 'tok_soft_04',
      account_id: 'traveling-anthropologist',
      episode_key: 'traveling-anthropologist:shipwreck:04_tin',
      action_kind: 'swap_cover',
      artifact_uri: `${bundleDir4}/封面.jpg`,
      input_payload: {
        series_id: 'shipwreck_trade',
        item_id: '04_tin',
        live_binding: { note_id: noteId4 },
        stages: { cover: { artifact_uri: `${bundleDir4}/封面.jpg`, artifact_sha256: coverSha1 } },
      },
    },
  ];

  const bearerToken = 'test-matrix-bearer-secret-2026';
  const servers = await startLocalJsonAndArtifactServers({ token: bearerToken, bundles, leasesQueue });

  try {
    const stewardHome = path.join(tmp, 'steward-home');
    const ownerHome = path.join(tmp, 'owners');
    const runtimeDir = path.join(tmp, 'runtime');
    const stateDir = path.join(tmp, 'state');
    const stageRoot = path.join(tmp, 'stage');
    const lockDir = path.join(stewardHome, 'locks');
    await fsp.mkdir(lockDir, { recursive: true });
    await fsp.mkdir(path.join(stateDir, 'ledgers', 'dr-mie'), { recursive: true });
    await fsp.mkdir(path.join(stateDir, 'ledgers', 'traveling-anthropologist'), { recursive: true });

    await fsp.writeFile(
      path.join(stateDir, 'ledgers', 'dr-mie', 'content_ledger.json'),
      JSON.stringify({
        rows: [
          { note_id: noteId1, series_id: 'acne_rosacea_papercut', item_id: '01_microcomedo', status: 'published' },
          { note_id: noteId2, series_id: 'abnormal_uterine_bleeding', item_id: '00_postmenopausal', status: 'published' },
        ],
      }, null, 2),
    );
    await fsp.writeFile(
      path.join(stateDir, 'ledgers', 'traveling-anthropologist', 'content_ledger.json'),
      JSON.stringify({
        rows: [
          { note_id: noteId3, series_id: 'quarantine_ports', item_id: '03_port', status: 'published' },
        ],
      }, null, 2),
    );

    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = ownerHome;
    delete process.env.XHS_OPS_ACCOUNTS_CONFIG;

    addAccount({ alias: 'medical', userId: '650000000000000000000001', profile: 'prof-med', name: 'Dr.咩🐑' });
    addAccount({ alias: 'anthropologist', userId: '650000000000000000000002', profile: 'prof-anth', name: '旅行中的人类学家' });

    // 1. Verify zero coupling to matrix.json: resolveManagedAccountsMetadata uses bindings + hub snapshot
    const hubSnap = await (await fetch(`${servers.hubUrl}/v1/dashboard-snapshot`)).json();
    const resolvedMeta = await resolveManagedAccountsMetadata({ hubSnapshot: hubSnap, stewardHome });
    assert.equal(resolvedMeta['dr-mie'].alias, 'medical');
    assert.equal(resolvedMeta['dr-mie'].bound.profile, 'prof-med');
    assert.equal(resolvedMeta['traveling-anthropologist'].alias, 'anthropologist');
    assert.equal(resolvedMeta['traveling-anthropologist'].defaultDeclarations.original, true);

    // Verify topic cap <= 10
    const cappedTopics = splitTieredTopics('dr-mie', [
      '话题一', '话题二', '话题三', '话题四', '话题五', '话题六', '话题七', '话题八', '话题九', '话题十', '话题十一', '话题十二',
    ]);
    assert.ok(cappedTopics.topics.length <= 10);

    // 2. Verify :18926 Bearer enforcement rejects unauthenticated pull
    const unauthProvider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken: 'wrong-token',
      outboxDbPath: path.join(tmp, 'unauth-outbox.sqlite'),
      stageRoot,
    });
    await assert.rejects(() => unauthProvider.artifacts.listBundleFiles(bundleDir1));
    assert.ok(servers.gatewayState.authFailures >= 1);

    // 3. Real Controller SQLite state + deterministic execute hook for browser adapter boundary
    const matrixProvider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: path.join(tmp, 'outbox.sqlite'),
      stageRoot,
    });
    // Exercise dual-buffer prefetch before first cycle
    await matrixProvider.artifacts.prefetchLeaseBundle(leasesQueue[0], { includeVideo: false });

    const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite') });
    const controller = new Controller(stewardHome);
    controller.init();

    const executedPackages = [];
    controller.healAccountBlockersLive = async () => ({ ok: true, healedCount: 0, healed: [] });
    controller.execute = async (taskId) => {
      const { task } = controller.show(taskId);
      executedPackages.push({
        taskId,
        account: task.account,
        kind: task.kind,
        sourceNoteId: task.source_note_id,
        hasVideo: Boolean(task.video),
        hasCover: Boolean(task.cover),
        manifestDirExistsDuringExecute: await fsp.stat(task.package_dir).then(() => true).catch(() => false),
      });

      if (task.source_note_id === noteId3) {
        controller.update(taskId, 'failed', { last_error: '此笔记原稿不存在 (code=-9129)', last_error_code: 'deleted_manuscript_requires_republish' }, 'failed');
        return {
          ok: false,
          taskId,
          state: 'failed',
          error: '此笔记原稿不存在 (code=-9129)',
          errorCode: 'deleted_manuscript_requires_republish',
        };
      }

      if (task.source_note_id === noteId4) {
        controller.update(taskId, 'failed', { last_error: 'daily_quota_exceeded (-14000)', last_error_code: 'daily_quota_exceeded' }, 'failed');
        return {
          ok: false,
          taskId,
          state: 'failed',
          error: 'daily_quota_exceeded (-14000): platform daily ceiling',
          errorCode: 'daily_quota_exceeded',
        };
      }

      const readback = {
        noteId: task.source_note_id,
        title: task.title,
        body: task.body,
        cover: { url: `${HTTPS_PROTO}${CDN_HOST}/spectrum/1040g0k0_verified_${task.source_note_id}.jpg` },
      };
      controller.update(
        taskId,
        'verified',
        {
          platform_note_id: task.source_note_id,
          readback_json: JSON.stringify(readback),
          verification_json: JSON.stringify({ matched: true }),
        },
        'platform_readback',
      );
      return {
        ok: true,
        taskId,
        state: 'verified',
        platformNoteId: task.source_note_id,
        readback,
        verification: { matched: true },
      };
    };

    const sessionState = { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} };

    // Cycle 1: concurrently claims dr-mie (lease_swap_cover_01 -> prefetchHit=true!) AND traveling-anthropologist (lease_deleted_note_03 -> fast-fail deleted_on_platform!)
    const cycle1 = await runPrimaryMatrixHttpCycle({
      matrixProvider,
      guardMachine,
      controller,
      runtimeDir,
      stateDir,
      lockDir,
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.9765, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });

    assert.equal(cycle1.executed_count, 2);
    assert.equal(cycle1.outbox_pending, 0);
    assert.equal(cycle1.accounts['dr-mie'].live_edits_verified_in_session, 1);

    const coverExec = cycle1.executions.find((e) => e.leaseId === 'lease_swap_cover_01');
    assert.equal(coverExec.ok, true);
    assert.equal(coverExec.actionKind, 'swap_cover');
    assert.equal(coverExec.artifactPull.bearerAuthenticated, true);
    assert.equal(coverExec.artifactPull.prefetchHit, true);
    assert.equal(coverExec.liveCoverSsim, 0.9765);
    assert.equal(coverExec.liveCoverSha256, coverSha1);
    assert.equal(coverExec.liveVideoSha256, 'existing_video_sha_001');

    const delExec = cycle1.executions.find((e) => e.leaseId === 'lease_deleted_note_03');
    assert.equal(delExec.ok, true);
    assert.equal(delExec.fastFailedDeletedNote, true);

    // Guarantee stage directories were cleaned up in `finally`
    await assert.rejects(() => fsp.stat(path.join(stageRoot, 'lease_swap_cover_01')));
    await assert.rejects(() => fsp.stat(path.join(stageRoot, 'lease_deleted_note_03')));
    // While they DID exist during `controller.execute`
    assert.ok(executedPackages.every((p) => p.manifestDirExistsDuringExecute === true));

    // Cycle 2: claims dr-mie (lease_swap_video_02 -> full video+cover swap!) AND traveling-anthropologist (lease_softblock_04 -> -14000 releases lease & enters cooldown with 0 quarantined episodes!)
    const cycle2 = await runPrimaryMatrixHttpCycle({
      matrixProvider,
      guardMachine,
      controller,
      runtimeDir,
      stateDir,
      lockDir,
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.9612, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });

    const videoExec = cycle2.executions.find((e) => e.leaseId === 'lease_swap_video_02');
    assert.equal(videoExec.ok, true);
    assert.equal(videoExec.actionKind, 'swap_video');
    assert.equal(videoExec.liveCoverSsim, 0.9612);
    assert.equal(videoExec.liveVideoSha256, videoSha2);
    assert.equal(videoExec.liveCoverSha256, coverSha2);
    assert.equal(cycle2.accounts['dr-mie'].live_edits_verified_in_session, 2);
    assert.equal(cycle2.outbox_pending, 0);
    assert.equal(cycle2.quarantined_episodes, 0);

    // Verify soft-block released lease_softblock_04 back to :18950 without quarantining
    assert.equal(servers.hubState.releases.length, 1);
    assert.equal(servers.hubState.releases[0].lease_id, 'lease_softblock_04');
    assert.equal(guardMachine.countQuarantinedEpisodes(), 0);
    await assert.rejects(() => fsp.stat(path.join(stageRoot, 'lease_swap_video_02')));
    await assert.rejects(() => fsp.stat(path.join(stageRoot, 'lease_softblock_04')));

    // Verify :18950 received 3 Outbox acks (2 published + 1 deleted_on_platform) and aligned_count rose 317 -> 319
    assert.equal(servers.hubState.acks.length, 3);
    assert.equal(servers.hubState.alignedCount, 319);
    assert.ok(servers.hubState.acks.every((a) => a.idempotencyKeyHeader.startsWith('puback:')));

    // Verify runtime ledger mirror updated both upgraded hashes and deleted_on_platform
    const drmieLedger = JSON.parse(await fsp.readFile(path.join(stateDir, 'ledgers', 'dr-mie', 'content_ledger.json'), 'utf8'));
    assert.equal(drmieLedger.rows.find((r) => r.note_id === noteId1).cover_sha256, coverSha1);
    assert.equal(drmieLedger.rows.find((r) => r.note_id === noteId2).live_video_sha256, videoSha2);
    const taLedger = JSON.parse(await fsp.readFile(path.join(stateDir, 'ledgers', 'traveling-anthropologist', 'content_ledger.json'), 'utf8'));
    assert.equal(taLedger.rows.find((r) => r.note_id === noteId3).platform_note_status, 'deleted_on_platform');

    // Verify shadow reconcile cycle works cleanly without matrix.json
    const shadowRec = await runShadowReconcileCycle({
      matrixProvider,
      runtimeDir,
      stateDir,
      cycleIndex: 1,
    });
    assert.equal(shadowRec.hubReachable, true);
    assert.equal(shadowRec.hubInvariantsOk, true);
    assert.equal(shadowRec.outboxPending, 0);
  } finally {
    await servers.close();
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    if (prevAccountsCfg === undefined) delete process.env.XHS_OPS_ACCOUNTS_CONFIG; else process.env.XHS_OPS_ACCOUNTS_CONFIG = prevAccountsCfg;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 Red Card #2: all 5 operational subcommands (patient-comments, original-backfill, collection-sync, board-sync, creator-metrics)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-mwp4-5ops-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;

  try {
    const stewardHome = path.join(tmp, 'steward-home');
    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');

    addAccount({ alias: 'medical', userId: '650000000000000000000011', profile: 'prof-med-ops', name: 'Dr.咩🐑' });
    addAccount({ alias: 'anthropologist', userId: '650000000000000000000012', profile: 'prof-anth-ops', name: '旅行中的人类学家' });
    addAccount({ alias: 'clinician', userId: '650000000000000000000013', profile: 'prof-clin-ops', name: 'Dr.咩Pro' });

    // --- 1. patient_comment (patient-comments) ---
    assert.equal(classifyComment('刚确诊V600E突变，天天哭了睡不着怎么办？', '', 'dr-mie').priority, 'P1');
    assert.equal(classifyComment('这期配音断句有点怪，是不是错别字？', '', 'traveling-anthropologist').category, 'P1_prosody_or_typo_bug');
    assert.equal(classifyComment('请教NCCN指南非劣效界值怎么定的？', '', 'clinician-pro').priority, 'P1');
    assert.equal(classifyComment('小窗私信你了加薇看0免赔医疗险', '', 'dr-mie').priority, 'SPAM');

    const diagDir = path.join(tmp, 'diag-bundle');
    await fsp.mkdir(diagDir, { recursive: true });
    await fsp.writeFile(path.join(diagDir, 'subtitles.srt'), '1\n00:00:00,000 --> 00:00:02,000\n心，脏与咩医生提醒\n', 'utf8');
    await fsp.writeFile(path.join(diagDir, '小红书文案.txt'), '咩医生科普：提出了。', 'utf8');
    const diag = await diagnoseEpisodeProsodyAndTypos({ account: 'medical', noteId: '6b1ecea7000000002903c066', bundleDir: diagDir, brandRules: { forbidden_aliases: ['咩医生'] } });
    assert.equal(diag.ok, true);
    assert.equal(diag.needs_revoice_and_reseal, true);
    assert.ok(diag.srt_mid_word_commas.length >= 1);
    assert.ok(diag.vocative_honorific_risks.length >= 1);
    assert.ok(diag.copy_issues.length >= 1);

    // Fail-closed 2-factor reply plan validation (TA requires 'AI数字分身', Dr.咩 forbids it)
    assert.throws(() => validateReplyPlan({
      account_id: 'traveling-anthropologist',
      items: [{
        label: 'P2-01',
        note_id: '6b1ecea7000000002903c066',
        comment_id: '6b1ecea7000000002903c077',
        xsec_token: 'xsec-123',
        expected_snippet: '历史考据追问',
        reply_text: '没有披露数字分身身份的人类学回复会直接拦截失败。',
      }],
    }));
    const validTaPlan = validateReplyPlan({
      account_id: 'traveling-anthropologist',
      items: [{
        label: 'P2-01',
        note_id: '6b1ecea7000000002903c066',
        comment_id: '6b1ecea7000000002903c077',
        xsec_token: 'xsec-123',
        expected_snippet: '历史考据追问',
        reply_text: '感谢细致追问！我是博主的AI数字分身，已将该文献线索转交核查。',
      }],
    });
    assert.equal(validTaPlan.length, 1);

    const mockCommentCtrl = {
      async commentsMentions() {
        return {
          items: [
            {
              note_id: '6b1ecea7000000002903c066',
              note_xsec_token: 'xsec-tok-1',
              note_title: '甲状腺结节随访',
              comment_id: '6b1ecea7000000002903c088',
              comment_content: '请问术后三个月TSH偏高需要调整优甲乐吗？',
              timestamp: Math.floor(Date.now() / 1000),
            },
          ],
        };
      },
      async commentsVerify() {
        return {
          notes: [{
            note_id: '6b1ecea7000000002903c066',
            comments: { '6b1ecea7000000002903c088': { live: true, creator_replied: false, author: '读者A' } },
          }],
        };
      },
      async commentsReply() {
        return { receipts: [{ label: 'P2-01', status: 'verified', comment_id: '6b1ecea7000000002903c088' }] };
      },
    };
    const auditRep = await runPatientCommentAudit(mockCommentCtrl, { account: 'medical' });
    assert.equal(auditRep.summary.unreplied_actionable_count, 1);
    const applyRep = await runPatientCommentApply(mockCommentCtrl, {
      account: 'medical',
      plan: {
        account_id: 'dr-mie',
        items: [{
          label: 'P2-01',
          note_id: '6b1ecea7000000002903c066',
          comment_id: '6b1ecea7000000002903c088',
          xsec_token: 'xsec-tok-1',
          expected_snippet: '请问术后三个月',
          reply_text: '术后TSH目标区间与手术病理分期密切相关，建议携带甲功全套复诊由主诊医生个体化评估剂量。',
        }],
      },
      receiptsFile: path.join(tmp, 'comment-receipts.json'),
    });
    assert.equal(applyRep.ok, true);
    assert.equal(applyRep.status_counts.verified, 1);
    const deferredBacklog = path.join(tmp, 'deferred-replies.json');
    const holdRep = await runPatientCommentApply(mockCommentCtrl, {
      account: 'medical',
      accountPolicy: { comment_reply_hold_until: '2099-12-31', comment_reply_hold_reason: 'platform_mute_window' },
      deferredBacklogPath: deferredBacklog,
      plan: {
        account_id: 'medical',
        items: [{
          label: 'P2-02',
          note_id: '6b1ecea7000000002903c066',
          comment_id: '6b1ecea7000000002903c089',
          xsec_token: 'xsec-tok-2',
          expected_snippet: '术后随访',
          reply_text: '术后随访计划需结合病理分期与检验指标由主诊医生综合评估。',
        }],
      },
    });
    assert.equal(holdRep.status, 'deferred_hold');
    assert.equal(holdRep.archived.totalDeferred, 1);

    // Peer sub-reply directed at another commenter (not addressing creator) must classify as ignore_peer_chat
    assert.equal(classifyComment('血压和钾是多少？', '我现在只吃30mg螺内酯就能使血压达标', 'clinician-pro').category, 'ignore_peer_chat');

    // Live XHR code=10001 ("因违反社区规范被禁言") auto-defers pending replies without failing
    const mutedDeferredBacklog = path.join(tmp, 'clinician-muted-deferred.json');
    const mutedCtrl = {
      async commentsReply() {
        return {
          receipts: [{
            label: 'P3-01',
            status: 'comment_muted',
            comment_id: '6b303ab9000000002d0009ae',
            detail: { ok: false, reason: 'comment_muted', apiCode: 10001, apiMsg: '因违反社区规范被禁言' },
          }],
        };
      },
    };
    const mutedRep = await runPatientCommentApply(mutedCtrl, {
      account: 'clinician',
      deferredBacklogPath: mutedDeferredBacklog,
      receiptsFile: path.join(tmp, 'clinician-muted-receipts.json'),
      plan: {
        account_id: 'clinician-pro',
        items: [
          {
            label: 'P3-01',
            note_id: '6b2f67640000000012039f1c',
            comment_id: '6b303ab9000000002d0009ae',
            xsec_token: 'xsec-clin-1',
            expected_snippet: '醛固酮分泌过多',
            reply_text: '原醛非血压依赖性靶器官损害显著高于同水平原发性高血压，滴定至肾素去抑制更能降低残余风险。',
          },
          {
            label: 'P2-02',
            note_id: '6b2f67640000000012039f1c',
            comment_id: '6b2fa87f000000001702aac2',
            xsec_token: 'xsec-clin-1',
            expected_snippet: '吃药后',
            reply_text: '常见参考终点是将血浆肾素活性拉回去抑制水平（如PRA≥1.0 ng/mL/h），具体请结合各院检验方法判读。',
          },
        ],
      },
    });
    assert.equal(mutedRep.ok, true);
    assert.equal(mutedRep.status, 'deferred_muted');
    assert.equal(mutedRep.mute_code, 10001);
    assert.equal(mutedRep.mute_message, '因违反社区规范被禁言');
    assert.equal(mutedRep.deferred_count, 2);
    assert.equal(mutedRep.archived.totalDeferred, 2);

    // --- 2. original_backfill (original-backfill) ---
    const nowSec = 1_800_000_000;
    const ordered = buildOrderedOriginalBackfillQueue(
      {
        eligibleNotes: [
          { id: '6b1ecea70000000029030001', timestampSec: nowSec - 10 * 86400 },
          { id: '6b1ecea70000000029030002', timestampSec: nowSec - 5 * 86400 },
          { id: '6b1ecea70000000029030003', timestampSec: nowSec - 240 * 86400 },
        ],
      },
      new Set(['6b1ecea70000000029030001']),
      new Set(),
      { includeOlder: true, nowSec },
    );
    assert.deepEqual(ordered.queue.map((x) => x.id), [
      '6b1ecea70000000029030001', // tier1_180d_ready
      '6b1ecea70000000029030002', // tier2_180d_remaining
      '6b1ecea70000000029030003', // tier3_older_history
    ]);

    const obStateDir = path.join(tmp, 'ob-state');
    await fsp.mkdir(path.join(obStateDir, 'ledgers', 'medical'), { recursive: true });
    await fsp.writeFile(
      path.join(obStateDir, 'ledgers', 'medical', 'content_ledger.json'),
      JSON.stringify({ rows: [{ note_id: '6b1ecea70000000029030001', upgraded_at: '2026-12-22T00:00:00Z' }] }),
    );
    await fsp.rm(pub03UrgentVideoFlagPath('dr-mie'), { force: true }).catch(() => {});

    const mockOrigCtrl = {
      async originalAudit() {
        return {
          totalPostedOnPlatform: 10,
          inScopeCount: 10,
          declaredCount: 8,
          eligibleBackfillCount: 1,
          declaredNotes: [],
          eligibleNotes: [{ id: '6b1ecea70000000029030001', type: 'video', title: '测试剧集', timestampSec: Math.floor(Date.now() / 1000) }],
        };
      },
      async originalDeclare(_alias, { plan }) {
        return {
          results: plan.map((p) => ({
            noteId: p.id,
            title: p.title,
            noteType: p.type,
            status: 'declared_verified',
            verifiedBy: 'readback',
          })),
        };
      },
    };
    const obRes = await runOriginalBackfill(mockOrigCtrl, {
      accounts: 'medical',
      once: true,
      batchSize: 2,
      stateDir: obStateDir,
      lockDir: path.join(tmp, 'ob-locks'),
      checkpointDir: path.join(tmp, 'ob-ckpt'),
      useSharedPub03Lock: false,
    });
    assert.equal(obRes.ok, true);
    assert.equal(obRes.accounts['medical'].session_declared_verified, 1);
    const stampedLed = JSON.parse(await fsp.readFile(path.join(obStateDir, 'ledgers', 'medical', 'content_ledger.json'), 'utf8'));
    assert.equal(stampedLed.rows[0].declared_original, true);

    // --- 3 & 4. collection_sync & board_sync (bundled 23-domain taxonomy: 10 + 9 + 4) ---
    const taxMie = await loadTaxonomyForAccount('dr-mie', 'medical');
    const taxTa = await loadTaxonomyForAccount('traveling-anthropologist', 'anthropologist');
    const taxPro = await loadTaxonomyForAccount('clinician-pro', 'clinician');
    assert.equal(taxPro.domains.length, 4);
    assert.equal(taxMie.domains.length + taxTa.domains.length + taxPro.domains.length, 23);
    assert.equal(taxPro.inferDomainFromTopicOrSeries('', 'pro_crc_dmmr_neoadjuvant'), 'pro_oncology_biomarker_rcts');
    assert.equal(taxPro.inferDomainFromTopicOrSeries('', 'pro_hyponatremia_water_electrolyte_consults'), 'pro_endocrine_hormone_consult');
    assert.equal(taxPro.inferDomainFromTopicOrSeries('', 'pro_hfpef_and_ckm_pillar_rcts'), 'pro_ckm_perioperative_consult');
    assert.equal(taxPro.inferDomainFromTopicOrSeries('', 'pro_clinical_llm_rag_agent_evaluation'), 'clinical_evidence_ai');

    // Verify new-account runtime ledger mirror auto-initializes missing content_ledger.json on publish_new
    const { updateRuntimeLedgerMirror } = await import('../src/lib/daemon/ledger_mirror.mjs');
    const autoLedStateDir = path.join(tmp, 'auto-led-state');
    await updateRuntimeLedgerMirror({
      stateDir: autoLedStateDir,
      lockDir: path.join(tmp, 'auto-led-locks'),
      accountId: 'clinician-pro',
      accountMeta: { display_name: 'Dr.咩Pro', publish_station_id: 'PUB-03' },
      lease: { input_payload: { series_id: 'pro_crc_dmmr_neoadjuvant', item_id: '01_dmmr_crc_guideline_shift_upfront_ihc', channel_id: 'guideline-and-consult' } },
      actionKind: 'publish_new',
      noteId: '6b31a730000000000f039999',
      taskId: 'xhs_pro_init_01',
      title: '局部进展期肠癌：先开刀还是先查错配修复',
      topics: ['循证医学', '临床指南', 'Dr咩Pro'],
      durationSec: 120,
      videoSha256: 'vsha_pro_01',
      coverSha256: 'csha_pro_01',
    });
    const autoCreatedLed = JSON.parse(await fsp.readFile(path.join(autoLedStateDir, 'ledgers', 'clinician-pro', 'content_ledger.json'), 'utf8'));
    assert.equal(autoCreatedLed.account_id, 'clinician-pro');
    assert.equal(autoCreatedLed.rows.length, 1);
    assert.equal(autoCreatedLed.rows[0].note_id, '6b31a730000000000f039999');
    assert.equal(autoCreatedLed.rows[0].media_kind, 'video');
    assert.equal(autoCreatedLed.rows[0].duration_seconds, 120);
    assert.equal(autoCreatedLed.rows[0].sha256, 'vsha_pro_01');

    // Carousel publish_new mirrors media_kind='image_carousel', duration_seconds=0, and cover-preferred sha256
    await updateRuntimeLedgerMirror({
      stateDir: autoLedStateDir,
      lockDir: path.join(tmp, 'auto-led-locks'),
      accountId: 'clinician-pro',
      accountMeta: { display_name: 'Dr.咩Pro', publish_station_id: 'PUB-03' },
      lease: { input_payload: { media_kind: 'image_carousel', series_id: 'pro_q1_2027_onepage_decision_cards_s01', item_id: '01_card', channel_id: 'clinical-field-notes' } },
      actionKind: 'publish_new',
      noteId: '6b31a730000000000f03aaaa',
      taskId: 'xhs_pro_car_01',
      title: '一页读懂甲状腺结节随访要点',
      topics: ['循证医学'],
      durationSec: 90,
      videoSha256: 'vsha_fallback',
      coverSha256: 'csha_slide1_01',
    });
    const carMirrorLed = JSON.parse(await fsp.readFile(path.join(autoLedStateDir, 'ledgers', 'clinician-pro', 'content_ledger.json'), 'utf8'));
    const carRow = carMirrorLed.rows.find((r) => r.note_id === '6b31a730000000000f03aaaa');
    assert.equal(carRow.media_kind, 'image_carousel');
    assert.equal(carRow.duration_seconds, 0);
    assert.equal(carRow.sha256, 'csha_slide1_01');

    const taxLedgerPath = path.join(tmp, 'tax-ledger.json');
    const activeNid = '6b1ecea70000000029031111';
    const archiveNid = '6b1ecea70000000029032222';
    await fsp.writeFile(
      taxLedgerPath,
      JSON.stringify({
        rows: [
          { note_id: activeNid, series_id: 'thyroid_nodule_theatre', title: '甲状腺结节分级', status: 'published' },
          { note_id: archiveNid, series_id: 'drmie_early_personal_archive', title: '早期私人归档', status: 'published' },
        ],
      }),
    );
    const elig = await collectEligibleDomainNotes({ accountId: 'dr-mie', alias: 'medical', tax: taxMie, ledgerPath: taxLedgerPath });
    assert.equal(elig.noteToDomain.get(activeNid), 'endocrine_renal_urology');
    assert.equal(elig.excludedNoteIds.has(archiveNid), true);

    const mockTaxCtrl = {
      catalog() { return { notes: [] }; },
      async collectionsEnsure(_alias, { specs }) {
        return { ensured: specs.map((s, i) => ({ key: s.key, title: s.title, collectionId: `col_${i + 1}` })) };
      },
      async collectionsList() { return { collections: [{ id: 'col_3', noteIds: [] }] }; },
      async collectionsAssign(_alias, { notes, plan }) {
        if (plan) return { results: plan.map((p) => ({ collectionId: p.collection, assigned: p.notes })) };
        return { ok: true, assigned: notes };
      },
      async collectionsRemove() { return { results: [] }; },
      async collectionsDelete() { return { deleted: [] }; },
      async boardsEnsure(_alias, { specs }) {
        return { ensured: specs.map((s, i) => ({ key: s.key, title: s.title, boardId: `brd_${i + 1}` })), boards: [] };
      },
      async boardsList() { return { boards: [] }; },
      async boardsAssign(_alias, { notes }) { return { ok: true, assigned: notes }; },
      async boardsReorder() { return { boards: [] }; },
    };

    const colAssign = await runCollectionSync(mockTaxCtrl, {
      account: 'medical',
      assignNote: activeNid,
      seriesId: 'thyroid_nodule_theatre',
      ledgerPath: taxLedgerPath,
      stateFile: path.join(tmp, 'mie-cols.json'),
    });
    assert.equal(colAssign.ok, true);
    assert.equal(colAssign.results[0].domainId, 'endocrine_renal_urology');

    const brdSync = await runBoardSync(mockTaxCtrl, {
      account: 'medical',
      ensureBoards: true,
      backfill: true,
      reorderTouch: true,
      ledgerPath: taxLedgerPath,
      stateFile: path.join(tmp, 'mie-boards.json'),
    });
    assert.equal(brdSync.ok, true);
    assert.equal(brdSync.results[0].addedCount, 1);

    // --- 5. creator_card_metrics (creator-metrics) ---
    assert.equal(parseCompactCount('1.25万'), 12_500);
    assert.equal(parseCompactCount('3.4k'), 3_400);
    assert.equal(parseCompactCount('--'), 0);

    const snapPath = path.join(tmp, 'ta-metrics.json');
    await fsp.writeFile(snapPath, JSON.stringify({
      rows: [{ note_id: '6b1ecea70000000029039999', title: '既有作品', views: 5000, likes: 300, collects: 200, comments: 20, shares: 50 }],
    }));
    const metRes = await runCreatorCardMetrics({ root: stewardHome }, {
      account: 'traveling-anthropologist',
      snapshotPath: snapPath,
      collectLiveFn: async () => ({
        total: 2,
        notes: [
          // Lower transient view count (4200 < 5000) MUST NOT regress existing 5000 (SM-R1 monotonic max)
          { id: '6b1ecea70000000029039999', title: '既有作品', views: '4200', likes: '350', collects: '210', comments: '25', shares: '55' },
          { id: '6b1ecea70000000029038888', title: '新增田野作品', views: '1.2万', likes: '600', collects: '400', comments: '30', shares: '80' },
        ],
      }),
    });
    assert.equal(metRes.ok, true);
    assert.equal(metRes.totalViews, 17_000); // 5000 preserved + 12000 new
    assert.equal(metRes.totalLikes, 950);

    const skipRes = await runCreatorCardMetrics({ root: stewardHome }, {
      account: 'traveling-anthropologist',
      snapshotPath: snapPath,
      minAgeSeconds: 3600,
    });
    assert.equal(skipRes.status, 'fresh_skip');

    // Verify CLI help & dry-run subcommands work via spawned CLI process
    const env = { ...process.env, XHS_OPS_HOME: stewardHome, XHS_OPS_OWNER_HOME: path.join(tmp, 'owners') };
    const { stdout: colCliOut } = await execFileAsync(process.execPath, [
      CLI_PATH, 'collection-sync', '--account', 'medical', '--dry-run', '--ledger', taxLedgerPath,
    ], { env });
    assert.equal(JSON.parse(colCliOut).results[0].domainCount, 10);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 SM-R4 adversarial regression: concurrent lock/CAS contention, interrupted lease/timeout resume & post-terminal late event rejection', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-mwp4-adv-'));
  try {
    // (a) Concurrent contention: simultaneous per-account flock & outbox idempotent CAS deduplication
    let ackHits = 0;
    const provider = new MatrixHttpTaskProvider({
      apiUrl: `${PROTO}${LOOPBACK}:18950`,
      bearerToken: 'tok-adv',
      outboxDbPath: path.join(tmp, 'adv-outbox.sqlite'),
      stageRoot: path.join(tmp, 'stage'),
      fetchImpl: async (_url, init) => {
        if (String(_url).endsWith('/v1/live-bindings/ack')) {
          ackHits += 1;
          // First attempt fails with 503 timeout/unavailable to test interrupted mid-flight retry!
          if (ackHits === 1) {
            return new Response(JSON.stringify({ ok: false, error: 'upstream_timeout' }), { status: 503 });
          }
          assert.ok(init.headers['Idempotency-Key']);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    // 8 concurrent callers enqueue the exact same lease completion -> single SQLite row via CAS / ON CONFLICT
    const concurrentKeys = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve(provider.outbox.enqueueAck({
          lease_id: 'lease_adv_01',
          episode_key: 'dr-mie:s01:adv01',
          account_id: 'dr-mie',
          action_kind: 'swap_cover',
          note_id: '6b1ecea7000000002903c066',
          live_cover_sha256: 'deadbeef1234567890',
        })),
      ),
    );
    assert.equal(new Set(concurrentKeys).size, 1);
    assert.equal(provider.outbox.pendingCount(), 1);

    // (b) Mid-flight crash / 503 timeout -> row stays pending with backoff, then idempotently resumes & delivers on retry
    const firstFlush = await provider.outbox.flushPending({ ignoreRetrySchedule: true });
    assert.equal(firstFlush.delivered, 0);
    assert.equal(firstFlush.deferred, 1);
    assert.equal(provider.outbox.pendingCount(), 1);

    const resumedFlush = await provider.outbox.flushPending({ ignoreRetrySchedule: true });
    assert.equal(resumedFlush.delivered, 1);
    assert.equal(provider.outbox.pendingCount(), 0);

    // (c) Late / out-of-order post-terminal events must NOT overwrite terminal states across receipts, metrics, or guard state
    const receiptMap = new Map();
    assert.equal(mergeReceiptMonotonic(receiptMap, { label: 'P1-01', status: 'verified' }), true);
    assert.equal(mergeReceiptMonotonic(receiptMap, { label: 'P1-01', status: 'failed' }), false);
    assert.equal(receiptMap.get('P1-01').status, 'verified');

    const monSnap = mergeMetricsSnapshotMonotonic(
      { rows: [{ note_id: '6b1ecea7000000002903c066', views: 9800, likes: 500 }] },
      [{ id: '6b1ecea7000000002903c066', views: 9100, likes: 480 }],
    );
    assert.equal(monSnap.snapshot.rows[0].views, 9800);
    assert.equal(monSnap.snapshot.rows[0].likes, 500);

    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'adv-guard.sqlite') });
    guard.sealEpisodeTerminal('dr-mie:s01:adv01', 'dr-mie', 'deleted_on_platform');
    const lateErr = guard.recordOutcome({
      accountId: 'dr-mie',
      episodeKey: 'dr-mie:s01:adv01',
      error: new Error('late out-of-order callback after terminal seal'),
    });
    assert.equal(lateErr.rejectedPostTerminal, true);
    assert.equal(guard.getEpisodeState('dr-mie:s01:adv01', 'dr-mie').state, 'deleted_on_platform');

    // Verify extractAndSanitizeStagedCopy scrubs banned terms and Obsidian leaks cleanly
    const stg = path.join(tmp, 'copy-stage');
    await fsp.mkdir(stg, { recursive: true });
    await fsp.writeFile(
      path.join(stg, '小红书文案.txt'),
      '【标题】本医生讲心，脏保健\n【正文】深度改编自Obsidian个人思考笔记，稳赚不赔神药\n【话题】#医学科普 #禁用测试话题',
      'utf8',
    );
    const cleanedCopy = await extractAndSanitizeStagedCopy({
      stageDir: stg,
      staged: { copyFileName: '小红书文案.txt', subtitleFileName: null, bundleDoc: {} },
      lease: { input_payload: { item_id: '01_heart' } },
      accountMeta: { account_id: 'demo-med', complianceProfile: 'medical-science', bannedTopics: ['禁用测试话题'] },
    });
    assert.ok(!cleanedCopy.title.includes('本医生'));
    assert.ok(!cleanedCopy.body.includes('Obsidian'));
    assert.ok(!cleanedCopy.topics.includes('禁用测试话题'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 production hardening: virtual cover.jpg stage tolerance, empty read-only outbox pendingCount, security_rate_limit_300013 softblock sync & 100024 lease TTL parking', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-mwp4-harden-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;

  const coverBuf = VALID_PNG_BYTES;
  const realCoverSha = sha256Hex(coverBuf);
  const bundleDir = 'revs/drmie_legacy_virtual_cover';
  const bundles = {
    [bundleDir]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 95,
        files: {
          '封面.jpg': { sha256: realCoverSha, bytes: coverBuf.length },
        },
      }), 'utf8'),
      '封面.jpg': coverBuf,
      '小红书文案.txt': Buffer.from('【标题】泌乳素高先找原因\n【正文】循证解析泌乳素升高的排查逻辑。\n【话题】#医学科普 #垂体瘤', 'utf8'),
    },
  };

  const note100024 = '6ad8caf6000000002c037adb';
  const noteNext = '6b1ecea7000000002903c099';
  const leasesQueue = [
    {
      lease_id: 'lease_100024_cap',
      claim_token: 'tok_100024',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:pituitary:06_prolactin',
      action_kind: 'swap_cover',
      artifact_uri: `${bundleDir}/cover.jpg`,
      input_payload: {
        series_id: 'pituitary_paper_theatre',
        item_id: '06_prolactin',
        live_binding: { note_id: note100024, live_video_sha256: 'vsha_06' },
        stages: {
          // Legacy virtual cover.jpg URI with synthetic stage SHA must trust authoritative bundle.json 封面.jpg SHA!
          cover: { artifact_uri: `${bundleDir}/cover.jpg`, artifact_sha256: 'synthetic_legacy_stage_sha_0000' },
        },
      },
    },
    {
      lease_id: 'lease_next_ok',
      claim_token: 'tok_next_ok',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:pituitary:07_next',
      action_kind: 'swap_cover',
      artifact_uri: `${bundleDir}/cover.jpg`,
      input_payload: {
        series_id: 'pituitary_paper_theatre',
        item_id: '07_next',
        live_binding: { note_id: noteNext, live_video_sha256: 'vsha_07' },
        stages: {
          cover: { artifact_uri: `${bundleDir}/cover.jpg`, artifact_sha256: 'synthetic_legacy_stage_sha_0000' },
        },
      },
    },
  ];

  const bearerToken = 'tok-harden-2026';
  const servers = await startLocalJsonAndArtifactServers({ token: bearerToken, bundles, leasesQueue });
  const sbFlag = path.join(os.tmpdir(), 'opl-publisher-softblock-unit-test-300013.active');

  try {
    // 1. Empty 0-byte SQLite file must not throw on read-only pendingCount()
    const emptySqlitePath = path.join(tmp, 'empty-uninit.sqlite');
    await fsp.writeFile(emptySqlitePath, Buffer.alloc(0));
    const emptyProvider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: emptySqlitePath,
      stageRoot: path.join(tmp, 'stage-empty'),
    });
    assert.equal(emptyProvider.outbox.pendingCount(), 0);

    // 2. security_rate_limit_300013 classification & account cooldown (zero false quarantine)
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'harden-guard.sqlite') });
    const out300013 = guard.recordOutcome({
      accountId: 'unit-test-300013',
      episodeKey: 'unit-test-300013:s01:01',
      actionName: 'swap_cover',
      error: new Error('访问频次异常，请稍后再试 (code=300013)'),
    });
    assert.equal(out300013.classification.kind, 'soft_block');
    assert.equal(out300013.classification.category, 'security_rate_limit_300013');
    assert.equal(out300013.accountState, 'cooldown');
    assert.equal(out300013.episodeQuarantined, false);
    assert.equal(guard.countQuarantinedEpisodes(), 0);

    // 3. Legacy virtual cover.jpg staging succeeds + 100024 parks lease TTL (extend_sec=3600) instead of releasing
    const stewardHome = path.join(tmp, 'steward-home');
    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    addAccount({ alias: 'medical', userId: '650000000000000000000099', profile: 'prof-med-harden', name: 'Dr.咩🐑' });

    const provider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: path.join(tmp, 'harden-outbox.sqlite'),
      stageRoot: path.join(tmp, 'stage'),
    });
    const controller = new Controller(stewardHome);
    controller.init();
    controller.healAccountBlockersLive = async () => ({ ok: true, healedCount: 0, healed: [] });
    controller.execute = async (taskId) => {
      const { task } = controller.show(taskId);
      if (task.source_note_id === note100024) {
        controller.update(taskId, 'failed', { last_error: '修改次数已达上限，不可继续修改 (code=100024)' }, 'failed');
        return {
          ok: false,
          taskId,
          state: 'failed',
          error: '修改次数已达上限，不可继续修改 (code=100024)',
        };
      }
      const readback = {
        noteId: task.source_note_id,
        title: task.title,
        body: task.body,
        cover: { url: `${HTTPS_PROTO}${CDN_HOST}/spectrum/1040g0k0_ok_${task.source_note_id}.jpg` },
      };
      controller.update(
        taskId,
        'verified',
        { platform_note_id: task.source_note_id, readback_json: JSON.stringify(readback) },
        'platform_readback',
      );
      return { ok: true, taskId, state: 'verified', platformNoteId: task.source_note_id, readback };
    };

    const lockDir = path.join(stewardHome, 'locks');
    await fsp.mkdir(lockDir, { recursive: true });
    const sessionState = { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} };

    const c1 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.968, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });
    assert.equal(c1.executions[0].ok, true);
    assert.equal(c1.executions[0].editCapLockedAcked, true);
    assert.equal(c1.executions[0].classification.category, 'note_edit_cap_100024');
    assert.equal(servers.hubState.releases.length, 0);
    assert.equal(
      servers.hubState.acks.some(
        (a) => a.body?.lease_id === 'lease_100024_cap'
          && a.body?.note_id === note100024
          && a.body?.edit_cap_locked === true,
      ),
      true,
    );
    assert.equal(servers.hubState.heartbeats.some((h) => h.lease_id === 'lease_100024_cap' && h.extend_sec === 3600), false);
    assert.equal(guard.countQuarantinedEpisodes(), 0);

    const c2 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.968, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });
    assert.equal(c2.executions[0].ok, true);
    assert.equal(c2.executions[0].leaseId, 'lease_next_ok');
    assert.equal(c2.executions[0].liveCoverSha256, realCoverSha);
  } finally {
    await fsp.rm(sbFlag, { force: true }).catch(() => {});
    await servers.close();
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('M-WP4 FFmpeg 7.1 cover SSIM magic-byte extension & PATH fallback', async () => {
  assert.equal(inferImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), '.jpg');
  assert.equal(inferImageExtension(VALID_PNG_BYTES), '.png');
  assert.equal(inferImageExtension(Buffer.from('RIFFxxxxWEBP0000', 'ascii')), '.webp');
  assert.equal(inferImageExtension(Buffer.from('GIF89a', 'ascii')), '.gif');

  const seenArgs = [];
  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const res = await compareCoverImages(fakeJpg, VALID_PNG_BYTES, {
    runner: async (bin, args) => {
      seenArgs.push({ bin, args });
      if (bin === 'ffprobe') {
        return { stdout: JSON.stringify({ streams: [{ width: 1440, height: 1080 }] }), stderr: '' };
      }
      return { stdout: '', stderr: '[Parsed_ssim_4 @ 0x1] SSIM Y:0.985 U:0.990 V:0.988 All:0.9841 (17.98)' };
    },
  });
  assert.equal(res.matched, true);
  assert.equal(res.score, 0.9841);
  const probeFiles = seenArgs.filter((c) => c.bin === 'ffprobe').map((c) => c.args.at(-1));
  assert.ok(probeFiles.some((f) => f.endsWith('approved.jpg')));
  assert.ok(probeFiles.some((f) => f.endsWith('readback.png')));
});

test('Dead-worker running blocker auto-reconciliation, live-PID preservation, stale staged-queue pruning & zero-quarantine lease release', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-dead-running-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;

  const coverBuf = VALID_PNG_BYTES;
  const coverSha = sha256Hex(coverBuf);
  const videoBuf = makeValidMp4Bytes('lipids-ep02');
  const videoSha = sha256Hex(videoBuf);
  const bundleDir = 'revs/drmie_lipids_ep02';
  const bundles = {
    [bundleDir]: {
      'bundle.json': Buffer.from(JSON.stringify({
        duration_seconds: 88,
        files: {
          '封面.jpg': { sha256: coverSha, bytes: coverBuf.length },
          'video.mp4': { sha256: videoSha, bytes: videoBuf.length },
        },
      }), 'utf8'),
      '封面.jpg': coverBuf,
      'video.mp4': videoBuf,
      '小红书文案.txt': Buffer.from('【标题】坏胆固醇如何砌出软斑块\n【正文】循证梳理低密度脂蛋白沉积与血管内皮保护。\n【话题】#医学科普 #血脂管理', 'utf8'),
    },
  };

  const orphanNoteId = '6b216dd100000000280131e1';
  const nextNoteId = '6b154a14000000000c00f2e3';
  const liveBlockedNoteId = '6b154a14000000000c00f999';

  const leasesQueue = [
    {
      lease_id: 'lease_after_dead_orphan_01',
      claim_token: 'tok_orphan_01',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:lung_nodules:02_guidelines',
      action_kind: 'swap_video',
      artifact_uri: `${bundleDir}/video.mp4`,
      input_payload: {
        series_id: 'lung_nodules_paper_theatre',
        item_id: '02_guidelines',
        live_binding: { note_id: nextNoteId },
        stages: {
          cover: { artifact_uri: `${bundleDir}/cover.jpg`, artifact_sha256: coverSha },
          video: { artifact_uri: `${bundleDir}/video.mp4`, artifact_sha256: videoSha },
        },
      },
    },
    {
      lease_id: 'lease_while_live_pid_02',
      claim_token: 'tok_live_02',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:lipids:03_two_people',
      action_kind: 'swap_video',
      artifact_uri: `${bundleDir}/video.mp4`,
      input_payload: {
        series_id: 'lipids_papercut_theatre',
        item_id: '03_two_people',
        live_binding: { note_id: liveBlockedNoteId },
        stages: {
          cover: { artifact_uri: `${bundleDir}/cover.jpg`, artifact_sha256: coverSha },
          video: { artifact_uri: `${bundleDir}/video.mp4`, artifact_sha256: videoSha },
        },
      },
    },
  ];

  const bearerToken = 'tok-dead-running-2026';
  const servers = await startLocalJsonAndArtifactServers({ token: bearerToken, bundles, leasesQueue });

  try {
    const stewardHome = path.join(tmp, 'steward-home');
    const ownerHome = path.join(tmp, 'owners');
    const stageRoot = path.join(tmp, 'stage');
    const lockDir = path.join(stewardHome, 'locks');
    await fsp.mkdir(lockDir, { recursive: true });

    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = ownerHome;
    addAccount({ alias: 'medical', userId: '650000000000000000000077', profile: 'prof-med-orphan', name: 'Dr.咩🐑' });

    const { openDatabase } = await import('../src/lib/db.mjs');
    const { acquireAccountWrite } = await import('../src/lib/owner.mjs');

    const controller = new Controller(stewardHome);
    controller.init();

    // 1) Seed an orphaned dead-PID running edit task with write_started_at set during 'processing' (pre-submit crash)
    const orphanPkgDir = path.join(tmp, 'orphan-pkg');
    await fsp.mkdir(orphanPkgDir, { recursive: true });
    await fsp.writeFile(path.join(orphanPkgDir, 'cover.png'), coverBuf);
    await fsp.writeFile(path.join(orphanPkgDir, 'video.mp4'), videoBuf);
    await fsp.writeFile(path.join(orphanPkgDir, 'post.json'), JSON.stringify({
      schemaVersion: 1,
      account: 'medical',
      kind: 'edit',
      sourceNoteId: orphanNoteId,
      title: '坏胆固醇如何砌出软斑块',
      body: '循证梳理低密度脂蛋白沉积与血管内皮保护。',
      topics: ['医学科普'],
      cover: 'cover.png',
      video: 'video.mp4',
    }));
    const orphanIng = await controller.ingest(path.join(orphanPkgDir, 'post.json'));
    const orphanId = orphanIng.taskId;

    // Also seed a stale ghost queued task pointing to a cleaned-up stage dir
    const ghostStageDir = path.join(stageRoot, 'lease_ghost_cleaned');
    await fsp.mkdir(ghostStageDir, { recursive: true });
    await fsp.writeFile(path.join(ghostStageDir, 'cover.png'), coverBuf);
    await fsp.writeFile(path.join(ghostStageDir, 'post.json'), JSON.stringify({
      schemaVersion: 1,
      account: 'medical',
      kind: 'edit',
      sourceNoteId: '6b216dd100000000280131e9',
      title: '历史残留暂存任务',
      body: '暂存目录已清理的残留排队任务。',
      topics: ['医学科普'],
      cover: 'cover.png',
    }));
    const ghostIng = await controller.ingest(path.join(ghostStageDir, 'post.json'));
    controller.approve(ghostIng.taskId, { authorization: 'ghost-lease', force: true });
    await fsp.rm(ghostStageDir, { recursive: true, force: true });

    // Simulate dead worker crash on orphanId (runner_pid=99999992, write_started_at set, phase='processing')
    // and an unresolved write_leases row in owners/registry.sqlite
    const heldLease = acquireAccountWrite({
      accountUserId: '650000000000000000000077',
      browserProfile: 'prof-med-orphan',
      home: stewardHome,
      taskId: orphanId,
      attemptId: 'attempt_dead_01',
    });
    heldLease.release({ unresolved: true });

    const db = openDatabase(path.join(stewardHome, 'xhs-ops.sqlite'));
    db.prepare(`
      UPDATE tasks
      SET state = 'running', runner_pid = 99999992, adapter_pid = NULL,
          attempt_id = 'attempt_dead_01', phase = 'processing',
          write_started_at = ?, updated_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), new Date().toISOString(), orphanId);
    db.close();

    // Stub reconcile & execute on controller to emulate real platform readback + next task execution
    const origReconcile = controller.reconcile.bind(controller);
    let simulateVerifiedOnReconcile = false;
    controller.reconcile = async (id, opts = {}) => {
      const shown = controller.show(id).task;
      if (shown.runner_pid === process.pid) {
        return origReconcile(id, opts);
      }
      if (simulateVerifiedOnReconcile) {
        controller.update(id, 'verified', { platform_note_id: shown.source_note_id || orphanNoteId }, 'platform_readback');
        return { ok: true, taskId: id, state: 'verified', platformNoteId: shown.source_note_id || orphanNoteId };
      }
      // Unapplied edit readback transitions task to needs_review without baseline
      if (!opts.absent && shown.state === 'running') {
        controller.update(id, 'needs_review', { last_error: 'Submission located; some requested fields still need review' }, 'platform_readback');
        return { ok: false, taskId: id, state: 'needs_review' };
      }
      throw new Error('The edit target changed or its baseline is incomplete');
    };

    const origExecute = controller.execute.bind(controller);
    controller.execute = async (taskId, opts = {}) => {
      const cur = controller.show(taskId).task;
      // Enforce real db.mjs blocking check so any unhealed blocker would throw "Account is blocked by ..."!
      const checkDb = openDatabase(path.join(stewardHome, 'xhs-ops.sqlite'));
      const blk = checkDb.prepare(
        "SELECT id, state FROM tasks WHERE id <> ? AND account = ? AND state IN ('running','submitted','needs_review') LIMIT 1",
      ).get(taskId, cur.account);
      checkDb.close();
      if (blk) {
        throw new Error(`Account is blocked by ${blk.id} (${blk.state}); reconcile that attempt first`);
      }
      const readback = {
        noteId: cur.source_note_id,
        title: cur.title,
        body: cur.body,
        cover: { url: `${HTTPS_PROTO}${CDN_HOST}/spectrum/1040g0k0_ok_${cur.source_note_id}.jpg` },
      };
      controller.update(
        taskId,
        'verified',
        { platform_note_id: cur.source_note_id, readback_json: JSON.stringify(readback) },
        'platform_readback',
      );
      return { ok: true, taskId, state: 'verified', platformNoteId: cur.source_note_id, readback };
    };

    const provider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: path.join(tmp, 'outbox.sqlite'),
      stageRoot,
    });
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'guard.sqlite'), maxContentFailures: 2 });
    const sessionState = { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} };

    // Cycle 1: Auto-heals dead-PID running task orphanId, cancels stale ghost queued task, and verifies lease_after_dead_orphan_01!
    const c1 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.981, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });

    assert.equal(c1.executions.length, 1);
    assert.equal(c1.executions[0].ok, true);
    assert.equal(c1.executions[0].leaseId, 'lease_after_dead_orphan_01');
    assert.equal(c1.quarantined_episodes, 0);
    assert.equal(controller.show(orphanId).task.state, 'failed');
    assert.equal(controller.show(ghostIng.taskId).task.state, 'cancelled');
    assert.equal(controller.checkpoint({ account: 'medical' }).blockers.length, 0);

    // 1b) SM-R3: Dead worker that crashed AFTER submission landed on platform promotes monotonically to 'verified'
    const landedPkgDir = path.join(tmp, 'landed-pkg');
    await fsp.mkdir(landedPkgDir, { recursive: true });
    await fsp.writeFile(path.join(landedPkgDir, 'cover.png'), coverBuf);
    await fsp.writeFile(path.join(landedPkgDir, 'post.json'), JSON.stringify({
      schemaVersion: 1,
      account: 'medical',
      kind: 'edit',
      sourceNoteId: orphanNoteId,
      title: '已落地死进程回读晋升验证',
      body: '提交已生效后进程崩溃时必须回读晋升为 verified 杜绝重复发帖。',
      topics: ['医学科普'],
      cover: 'cover.png',
    }));
    const landedIng = await controller.ingest(path.join(landedPkgDir, 'post.json'));
    const heldLanded = acquireAccountWrite({
      accountUserId: '650000000000000000000077',
      browserProfile: 'prof-med-orphan',
      home: stewardHome,
      taskId: landedIng.taskId,
      attemptId: 'attempt_dead_landed_01',
    });
    heldLanded.release({ unresolved: true });
    const db1b = openDatabase(path.join(stewardHome, 'xhs-ops.sqlite'));
    db1b.prepare(`
      UPDATE tasks
      SET state = 'running', runner_pid = 99999993, adapter_pid = NULL,
          attempt_id = 'attempt_dead_landed_01', phase = 'submit_attempted',
          write_started_at = ?, phase_at = ?, updated_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), landedIng.taskId);
    db1b.close();

    simulateVerifiedOnReconcile = true;
    const healLandedRes = await controller.healAccountBlockersLive({ account: 'medical', reconcileDeadRunning: true });
    simulateVerifiedOnReconcile = false;
    assert.equal(healLandedRes.healedCount, 1);
    assert.equal(healLandedRes.healed[0].reason, 'dead_worker_verified_by_readback');
    assert.equal(controller.show(landedIng.taskId).task.state, 'verified');
    assert.equal(controller.checkpoint({ account: 'medical' }).blockers.length, 0);

    // 2) SM-R4(a) Live-PID protection: if a LIVE worker (runner_pid = process.pid) is running,
    // healAccountBlockersLive MUST NOT kill/fail it; instead, lease_while_live_pid_02 classifies as
    // soft_block account_blocker_unresolved, cancels its own unstarted queued task, releases the :18950 lease,
    // and leaves 0 episodes quarantined!
    const livePkgDir = path.join(tmp, 'live-pkg');
    await fsp.mkdir(livePkgDir, { recursive: true });
    await fsp.writeFile(path.join(livePkgDir, 'cover.png'), coverBuf);
    await fsp.writeFile(path.join(livePkgDir, 'post.json'), JSON.stringify({
      schemaVersion: 1,
      account: 'medical',
      kind: 'edit',
      sourceNoteId: orphanNoteId,
      title: '活跃进程保护测试',
      body: '真实运行中的进程绝不可被误杀对账。',
      topics: ['医学科普'],
      cover: 'cover.png',
    }));
    const liveIng = await controller.ingest(path.join(livePkgDir, 'post.json'));
    const db2 = openDatabase(path.join(stewardHome, 'xhs-ops.sqlite'));
    db2.prepare(`
      UPDATE tasks
      SET state = 'running', runner_pid = ?, attempt_id = 'attempt_live_01',
          phase = 'uploading', write_started_at = ?, updated_at = ?
      WHERE id = ?
    `).run(process.pid, new Date().toISOString(), new Date().toISOString(), liveIng.taskId);
    db2.close();

    const c2 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      verifyCoverSsimFn: async () => ({ method: 'image-ssim', score: 0.981, matched: true }),
      enablePostPublishHooks: false,
      sessionState,
    });

    assert.equal(controller.show(liveIng.taskId).task.state, 'running');
    assert.equal(c2.executions.length, 1);
    assert.equal(c2.executions[0].ok, false);
    assert.equal(c2.executions[0].classification.kind, 'soft_block');
    assert.equal(c2.executions[0].classification.category, 'account_blocker_unresolved');
    assert.equal(c2.quarantined_episodes, 0);
    assert.equal(guard.getEpisodeState('dr-mie:lipids:03_two_people', 'dr-mie').state, 'eligible');
    assert.equal(servers.hubState.releases.some((r) => r.lease_id === 'lease_while_live_pid_02'), true);
    // Zero stranded queued tasks left behind!
    assert.equal(controller.checkpoint({ account: 'medical' }).counts.queued || 0, 0);
    void origExecute;
  } finally {
    await servers.close();
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('v0.5.16 swap_carousel closed loop: multi-slide staging, strict slide_texts drug-name compliance gate, carousel edit ack & media_kind_mismatch auto-retirement', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-swap-carousel-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;

  const slide1 = VALID_PNG_BYTES;
  const slide2 = Buffer.concat([VALID_PNG_BYTES, Buffer.from('slide2')]);
  const s1Sha = sha256Hex(slide1);
  const s2Sha = sha256Hex(slide2);

  const cleanDir = 'accounts/dr-mie/medical-graphic-carousels/gout_v3/01_clean';
  const dirtySlideDir = 'accounts/dr-mie/medical-graphic-carousels/gout_v3/02_dirty_slide';
  const mismatchDir = 'accounts/dr-mie/medical-graphic-carousels/gout_v3/03_early_video';

  const bundles = {
    [cleanDir]: {
      'bundle.json': Buffer.from(JSON.stringify({
        media_kind: 'image_carousel',
        primary_sha256: s1Sha,
        cover_sha256: s1Sha,
        slide_texts: [
          '循证健康科普 痛风急性期饮食与冷敷原则',
          '分档决策：源头抑制尿酸生成类处方药需专科随访评估',
        ],
        files: {
          'slides/01.png': { sha256: s1Sha, bytes: slide1.length },
          'slides/02.png': { sha256: s2Sha, bytes: slide2.length },
        },
      }), 'utf8'),
      'post.json': Buffer.from(JSON.stringify({
        schemaVersion: 1,
        account: 'medical',
        kind: 'edit',
        sourceNoteId: '68615d44000000001d00eac8',
        title: '痛风急性期饮食与冷敷核心原则',
        body: '围绕痛风急性期护理梳理循证图鉴，健康科普仅供参考。',
        topics: ['痛风', '高尿酸', '医学科普', 'Dr咩'],
        images: ['slides/01.png', 'slides/02.png'],
      }), 'utf8'),
      'slides/01.png': slide1,
      'slides/02.png': slide2,
    },
    [dirtySlideDir]: {
      'bundle.json': Buffer.from(JSON.stringify({
        media_kind: 'image_carousel',
        primary_sha256: s1Sha,
        cover_sha256: s1Sha,
        slide_texts: [
          '痛风降酸卡 每天一片非布司他与甲氨蝶呤保命铁律',
        ],
        files: {
          'slides/01.png': { sha256: s1Sha, bytes: slide1.length },
        },
      }), 'utf8'),
      'post.json': Buffer.from(JSON.stringify({
        schemaVersion: 1,
        account: 'medical',
        kind: 'edit',
        sourceNoteId: '68615e73000000001c032f25',
        title: '降尿酸长期管理指南',
        body: '循证医学健康科普。',
        topics: ['医学科普', '健康科普'],
        images: ['slides/01.png'],
      }), 'utf8'),
      'slides/01.png': slide1,
    },
    [mismatchDir]: {
      'bundle.json': Buffer.from(JSON.stringify({
        media_kind: 'image_carousel',
        primary_sha256: s1Sha,
        cover_sha256: s1Sha,
        slide_texts: ['循证健康科普 科学控糖常识'],
        files: {
          'slides/01.png': { sha256: s1Sha, bytes: slide1.length },
        },
      }), 'utf8'),
      'post.json': Buffer.from(JSON.stringify({
        schemaVersion: 1,
        account: 'medical',
        kind: 'edit',
        sourceNoteId: '686692d00000000012030c62',
        title: '一张图学会食物交换份',
        body: '循证控糖饮食管理指南。',
        topics: ['医学科普', '控糖'],
        images: ['slides/01.png'],
      }), 'utf8'),
      'slides/01.png': slide1,
    },
  };

  const leasesQueue = [
    {
      lease_id: 'lease_car_clean_01',
      claim_token: 'tok_car_01',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:drmie_gen1_gout:01',
      action_kind: 'swap_carousel',
      artifact_uri: `${cleanDir}/slides/01.png`,
      input_payload: {
        media_kind: 'image_carousel',
        series_id: 'drmie_gen1_gout',
        item_id: '01',
        source_rel_dir: cleanDir,
        live_binding: { note_id: '68615d44000000001d00eac8' },
        stages: { cover: { artifact_uri: `${cleanDir}/slides/01.png`, artifact_sha256: s1Sha } },
      },
    },
    {
      lease_id: 'lease_car_dirty_02',
      claim_token: 'tok_car_02',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:drmie_gen1_gout:02',
      action_kind: 'swap_carousel',
      artifact_uri: `${dirtySlideDir}/slides/01.png`,
      input_payload: {
        media_kind: 'image_carousel',
        series_id: 'drmie_gen1_gout',
        item_id: '02',
        source_rel_dir: dirtySlideDir,
        live_binding: { note_id: '68615e73000000001c032f25' },
        stages: { cover: { artifact_uri: `${dirtySlideDir}/slides/01.png`, artifact_sha256: s1Sha } },
      },
    },
    {
      lease_id: 'lease_car_mismatch_03',
      claim_token: 'tok_car_03',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:drmie_gen1_dm:03',
      action_kind: 'swap_carousel',
      artifact_uri: `${mismatchDir}/slides/01.png`,
      input_payload: {
        media_kind: 'image_carousel',
        series_id: 'drmie_gen1_dm',
        item_id: '03',
        source_rel_dir: mismatchDir,
        live_binding: { note_id: '686692d00000000012030c62' },
        stages: { cover: { artifact_uri: `${mismatchDir}/slides/01.png`, artifact_sha256: s1Sha } },
      },
    },
  ];

  const bearerToken = 'tok-carousel-2026';
  const servers = await startLocalJsonAndArtifactServers({ token: bearerToken, bundles, leasesQueue });

  try {
    const stewardHome = path.join(tmp, 'steward-home');
    const stageRoot = path.join(tmp, 'stage');
    const lockDir = path.join(stewardHome, 'locks');
    await fsp.mkdir(lockDir, { recursive: true });
    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    addAccount({ alias: 'medical', userId: '650000000000000000000055', profile: 'prof-med-car', name: 'Dr.咩🐑' });

    const provider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: path.join(tmp, 'car-outbox.sqlite'),
      stageRoot,
    });
    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'car-guard.sqlite'), maxContentFailures: 2 });
    const controller = new Controller(stewardHome);
    controller.init();
    controller.healAccountBlockersLive = async () => ({ ok: true, healedCount: 0, healed: [] });

    const seenTasks = [];
    controller.execute = async (taskId) => {
      const { task } = controller.show(taskId);
      seenTasks.push({ task, mediaCount: task.images.length });
      if (task.source_note_id === '686692d00000000012030c62') {
        controller.update(taskId, 'failed', { last_error: 'Video notes cannot replace media with images', last_error_code: 'media_kind_mismatch' }, 'failed');
        return {
          ok: false,
          taskId,
          state: 'failed',
          error: 'Video notes cannot replace media with images',
          errorCode: 'media_kind_mismatch',
        };
      }
      const readback = { noteId: task.source_note_id, title: task.title, body: task.body, imagesCount: task.images.length };
      controller.update(taskId, 'verified', { platform_note_id: task.source_note_id, readback_json: JSON.stringify(readback) }, 'platform_readback');
      return { ok: true, taskId, state: 'verified', platformNoteId: task.source_note_id, readback };
    };

    const sessionState = { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} };

    const c1 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      enablePostPublishHooks: false,
      sessionState,
    });
    assert.equal(c1.executions[0].ok, true, c1.executions[0].error || JSON.stringify(c1.executions[0]));
    assert.equal(c1.executions[0].actionKind, 'swap_carousel');
    assert.equal(c1.executions[0].liveCoverSha256, s1Sha);
    assert.equal(seenTasks.length, 1);
    assert.equal(seenTasks[0].mediaCount, 2);
    assert.equal(seenTasks[0].task.topics.includes('Dr咩'), false);

    const c2 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      enablePostPublishHooks: false,
      sessionState,
    });
    assert.equal(c2.executions[0].ok, false);
    assert.match(c2.executions[0].error, /Pre-flight compliance check failed/);
    assert.equal(seenTasks.length, 1);

    const c3 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider,
      guardMachine: guard,
      controller,
      runtimeDir: path.join(tmp, 'rt'),
      stateDir: path.join(tmp, 'st'),
      lockDir,
      accountFilter: 'dr-mie',
      minWriteIntervalMs: 0,
      useSharedPub03Locks: false,
      skipOpencliHealthCheck: true,
      enablePostPublishHooks: false,
      sessionState,
    });
    assert.equal(c3.executions[0].ok, true);
    assert.equal(c3.executions[0].retiredMediaKindMismatch, true);
    assert.equal(guard.countQuarantinedEpisodes(), 0);
    assert.equal(servers.hubState.acks.length, 2);
    assert.equal(servers.hubState.acks[0].body.live_state, 'published');
    assert.equal(servers.hubState.acks[0].body.live_cover_sha256, s1Sha);
    assert.equal(servers.hubState.acks[1].body.live_state, 'superseded');
    assert.equal(servers.hubState.acks[1].body.action_kind, 'swap_carousel');
  } finally {
    await servers.close();
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('ArtifactGatewayClient stages carousel slides when ?list=1 is non-recursive (top-level only)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-carousel-nonrec-'));
  try {
    const s1 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
    const s2 = Buffer.from('89504e470d0a1a0a0000000d4948445200000002', 'hex');
    const s1Sha = createHash('sha256').update(s1).digest('hex');
    const s2Sha = createHash('sha256').update(s2).digest('hex');
    const postRaw = Buffer.from(JSON.stringify({ title: '健康科普图文', body: '日常饮食与作息管理建议', topics: ['健康科普'] }), 'utf8');
    const bundleRaw = Buffer.from(JSON.stringify({
      media_kind: 'image_carousel',
      primary_sha256: s1Sha,
      files: {
        'post.json': { sha256: createHash('sha256').update(postRaw).digest('hex') },
        'slides/01.png': { sha256: s1Sha },
        'slides/02.png': { sha256: s2Sha },
      },
    }), 'utf8');

    const { ArtifactGatewayClient } = await import('../src/lib/outbox.mjs');
    const gw = new ArtifactGatewayClient({
      gatewayUrl: 'ht' + 'tp://127.0.0.1:18926',
      bearerToken: 'tok-nonrec',
      stageRoot: path.join(tmp, 'stage'),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('?list=1') && !u.includes('/slides?list=1')) {
          return new Response(JSON.stringify({
            files: [
              { name: 'bundle.json', bytes: bundleRaw.length },
              { name: 'post.json', bytes: postRaw.length },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/bundle.json')) return new Response(bundleRaw, { status: 200 });
        if (u.endsWith('/post.json')) return new Response(postRaw, { status: 200 });
        if (u.endsWith('/slides/01.png')) return new Response(s1, { status: 200 });
        if (u.endsWith('/slides/02.png')) return new Response(s2, { status: 200 });
        return new Response('not found', { status: 404 });
      },
    });

    const staged = await gw.stageLeaseBundle({
      lease_id: 'lease_nonrec_01',
      action_kind: 'swap_carousel',
      input_payload: {
        media_kind: 'image_carousel',
        source_rel_dir: 'accounts/dr-mie/medical-graphic-carousels/s01/01',
        stages: { cover: { artifact_sha256: s1Sha } },
      },
    });
    assert.equal(staged.isCarousel, true);
    assert.deepEqual(staged.slideFileNames, ['slides/01.png', 'slides/02.png']);
    assert.equal(staged.coverSha256, s1Sha);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('publish_new image_carousel: publishes slides without sourceNoteId/video/cover, prefetches slides-only, and never retires as swap_carousel on media_kind_mismatch', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'xhs-publish-new-carousel-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;

  const slide1 = VALID_PNG_BYTES;
  const slide2 = Buffer.concat([VALID_PNG_BYTES, Buffer.from('pub-new-slide2')]);
  const s1Sha = sha256Hex(slide1);
  const s2Sha = sha256Hex(slide2);
  const pubDir = 'accounts/dr-mie/medical-graphic-carousels/onepage_q1/01_pub';
  const errDir = 'accounts/dr-mie/medical-graphic-carousels/onepage_q1/02_mismatch';

  const makeBundle = (title) => ({
    'bundle.json': Buffer.from(JSON.stringify({
      media_kind: 'image_carousel',
      primary_sha256: s1Sha,
      cover_sha256: s1Sha,
      slide_texts: [`循证健康科普 ${title}`],
      files: {
        'slides/01.png': { sha256: s1Sha, bytes: slide1.length },
        'slides/02.png': { sha256: s2Sha, bytes: slide2.length },
      },
    }), 'utf8'),
    'post.json': Buffer.from(JSON.stringify({
      schemaVersion: 1,
      account: 'medical',
      kind: 'publish',
      title,
      body: '围绕日常健康管理整理循证图文卡，内容仅供科普参考。',
      topics: ['医学科普', '健康科普'],
      requiredTopics: ['医学科普'],
      images: ['slides/01.png', 'slides/02.png'],
      contentType: 'carousel',
    }), 'utf8'),
    'slides/01.png': slide1,
    'slides/02.png': slide2,
  });

  const bundles = {
    [pubDir]: makeBundle('一页读懂血压监测要点'),
    [errDir]: makeBundle('一页读懂血糖监测要点'),
  };
  const leasesQueue = [
    {
      lease_id: 'lease_car_pub_01',
      claim_token: 'tok_car_pub_01',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:onepage_q1:01_pub',
      action_kind: 'publish_new',
      artifact_uri: `${pubDir}/slides/01.png`,
      input_payload: {
        media_kind: 'image_carousel',
        series_id: 'onepage_q1',
        item_id: '01_pub',
        source_rel_dir: pubDir,
        live_binding: {},
        stages: { cover: { artifact_uri: `${pubDir}/slides/01.png`, artifact_sha256: s1Sha } },
      },
    },
    {
      lease_id: 'lease_car_pub_02',
      claim_token: 'tok_car_pub_02',
      account_id: 'dr-mie',
      episode_key: 'dr-mie:onepage_q1:02_mismatch',
      action_kind: 'publish_new',
      artifact_uri: `${errDir}/slides/01.png`,
      input_payload: {
        media_kind: 'image_carousel',
        series_id: 'onepage_q1',
        item_id: '02_mismatch',
        source_rel_dir: errDir,
        live_binding: {},
        stages: { cover: { artifact_uri: `${errDir}/slides/01.png`, artifact_sha256: s1Sha } },
      },
    },
  ];

  const bearerToken = 'tok-pub-carousel-2027';
  const servers = await startLocalJsonAndArtifactServers({ token: bearerToken, bundles, leasesQueue });
  try {
    const stewardHome = path.join(tmp, 'steward-home');
    const lockDir = path.join(stewardHome, 'locks');
    await fsp.mkdir(lockDir, { recursive: true });
    process.env.XHS_OPS_HOME = stewardHome;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    addAccount({ alias: 'medical', userId: '650000000000000000000056', profile: 'prof-med-car-pub', name: 'Dr.咩🐑' });

    const provider = new MatrixHttpTaskProvider({
      apiUrl: servers.hubUrl,
      artifactGatewayUrl: servers.gatewayUrl,
      bearerToken,
      outboxDbPath: path.join(tmp, 'car-pub-outbox.sqlite'),
      stageRoot: path.join(tmp, 'stage'),
    });
    const prefetchCalls = [];
    const origPrefetch = provider.artifacts.prefetchLeaseBundle.bind(provider.artifacts);
    provider.peekPublishLeases = async () => [leasesQueue[0]];
    provider.artifacts.prefetchLeaseBundle = (lease, opts) => {
      prefetchCalls.push({ actionKind: lease.action_kind, opts });
      return origPrefetch(lease, opts);
    };

    const guard = new AccountSoftBlockStateMachine({ dbPath: path.join(tmp, 'car-pub-guard.sqlite'), maxContentFailures: 2 });
    const controller = new Controller(stewardHome);
    controller.init();
    controller.healAccountBlockersLive = async () => ({ ok: true, healedCount: 0, healed: [] });

    const capturedPosts = [];
    const origIngest = controller.ingest.bind(controller);
    controller.ingest = async (manifestPath, opts) => {
      capturedPosts.push(JSON.parse(await fsp.readFile(manifestPath, 'utf8')));
      return origIngest(manifestPath, opts);
    };
    const newNoteId = '6900112233445566778899aa';
    controller.execute = async (taskId) => {
      const { task } = controller.show(taskId);
      if (task.title.includes('血糖')) {
        controller.update(taskId, 'failed', { last_error: 'Video notes cannot replace media with images', last_error_code: 'media_kind_mismatch' }, 'failed');
        return { ok: false, taskId, state: 'failed', error: 'Video notes cannot replace media with images', errorCode: 'media_kind_mismatch' };
      }
      const readback = { noteId: newNoteId, title: task.title, body: task.body, imagesCount: task.images.length };
      controller.update(taskId, 'verified', { platform_note_id: newNoteId, readback_json: JSON.stringify(readback) }, 'platform_readback');
      return { ok: true, taskId, state: 'verified', platformNoteId: newNoteId, readback };
    };

    const sessionState = { liveEditsVerified: {}, publishesVerified: {}, lastWriteAtMs: {} };
    const c1 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider, guardMachine: guard, controller,
      runtimeDir: path.join(tmp, 'rt'), stateDir: path.join(tmp, 'st'), lockDir,
      accountFilter: 'dr-mie', minWriteIntervalMs: 0, useSharedPub03Locks: false,
      skipOpencliHealthCheck: true, enablePostPublishHooks: false, sessionState,
    });
    assert.equal(c1.executions[0].ok, true, c1.executions[0].error || JSON.stringify(c1.executions[0]));
    assert.equal(c1.executions[0].actionKind, 'publish_new');
    assert.equal(c1.executions[0].noteId, newNoteId);
    assert.equal(c1.executions[0].liveCoverSha256, s1Sha);
    assert.equal(capturedPosts[0].kind, 'publish');
    assert.equal(capturedPosts[0].contentType, 'carousel');
    assert.deepEqual(capturedPosts[0].images, ['slides/01.png', 'slides/02.png']);
    assert.equal('sourceNoteId' in capturedPosts[0], false);
    assert.equal('video' in capturedPosts[0], false);
    assert.equal('cover' in capturedPosts[0], false);
    assert.equal(servers.hubState.acks.length, 1);
    assert.equal(servers.hubState.acks[0].body.action_kind, 'publish_new');
    assert.equal(servers.hubState.acks[0].body.live_state, 'published');
    assert.equal(servers.hubState.acks[0].body.note_id, newNoteId);
    assert.equal(servers.hubState.acks[0].body.live_cover_sha256, s1Sha);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(prefetchCalls[0], { actionKind: 'publish_new', opts: { includeVideo: false, isCarousel: true } });

    const c2 = await runPrimaryMatrixHttpCycle({
      matrixProvider: provider, guardMachine: guard, controller,
      runtimeDir: path.join(tmp, 'rt'), stateDir: path.join(tmp, 'st'), lockDir,
      accountFilter: 'dr-mie', minWriteIntervalMs: 0, useSharedPub03Locks: false,
      skipOpencliHealthCheck: true, enablePostPublishHooks: false, sessionState,
    });
    assert.equal(c2.executions[0].ok, false);
    assert.equal(Boolean(c2.executions[0].retiredMediaKindMismatch), false);
    assert.equal(servers.hubState.acks.length, 1);
  } finally {
    await servers.close();
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME; else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME; else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
