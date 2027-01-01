import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditTextCompliance, preflightPackageCompliance, sanitizeTextForProfile } from '../src/lib/compliance.mjs';
import { ensureBrowserProfiles, inspectProfileExtensionState } from '../src/lib/browser-profiles.mjs';
import { compareReadback } from '../src/lib/controller.mjs';
import { openDatabase } from '../src/lib/db.mjs';
import { editArgs, publishArgs } from '../src/lib/opencli.mjs';
import { inspectPackage } from '../src/lib/package.mjs';
import { runCli as command } from './fixtures/inproc-cli.mjs';

const fake = fileURLToPath(new URL('./fixtures/fake-opencli.mjs', import.meta.url));
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]);
const exampleOrigin = ['https', '://', 'example.invalid'].join('');

async function createFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-v050-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    XHS_OPS_HOME: path.join(root, 'private'),
    XHS_OPS_OWNER_HOME: path.join(root, 'owners'),
    XHS_OPS_OPENCLI_BIN: fake,
    FAKE_OPENCLI_STATE: path.join(root, 'platform.json'),
    FAKE_USER_ID_BY_PROFILE: '1',
  };
  await fs.writeFile(env.FAKE_OPENCLI_STATE, JSON.stringify({ notes: [], writes: 0, boards: [], mentions: [], commentTexts: {} }));
  const a1 = await command(['account', 'add', 'alpha', '--user-id', 'demo-user-001', '--profile', 'demo-profile', '--name', 'Alpha Creator'], env);
  assert.equal(a1.code, 0, a1.stderr);
  const a2 = await command(['account', 'add', 'beta', '--user-id', 'demo-user-002', '--profile', 'second-profile', '--name', 'Beta Creator'], env);
  assert.equal(a2.code, 0, a2.stderr);
  return { root, env };
}

test('Pillar 1 & 2: tiered required/optional topics, board metadata, and dual-surface compliance preflight', async t => {
  const { root, env } = await createFixture(t);

  // 1) Tiered requiredTopics + optionalTopics + board in post.json
  const dir = path.join(root, 'pkg-tiered');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'slide.png'), png);
  await fs.writeFile(path.join(dir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'publish',
    title: '科学阅读笔记',
    body: '干净的纯文本正文，不含任何裸露语法标签。',
    requiredTopics: ['科普专栏'],
    optionalTopics: ['阅读方法', '知识体系'],
    board: '方法论精选',
    images: ['slide.png'],
  }));

  const inspected = await inspectPackage(dir);
  assert.deepEqual(inspected.requiredTopics, ['科普专栏']);
  assert.deepEqual(inspected.optionalTopics, ['阅读方法', '知识体系']);
  assert.deepEqual(inspected.topics, ['科普专栏', '阅读方法', '知识体系']);
  assert.equal(inspected.board, '方法论精选');

  const pArgs = publishArgs({
    body: inspected.body,
    title: inspected.title,
    topics: inspected.topics,
    required_topics: inspected.requiredTopics,
    images: inspected.images,
  });
  assert.equal(pArgs[pArgs.indexOf('--required-topics') + 1], '科普专栏');
  const eArgs = editArgs({
    source_note_id: '000000000000000000000001',
    body: inspected.body,
    title: inspected.title,
    topics: inspected.topics,
    required_topics: inspected.requiredTopics,
    images: [],
  });
  assert.equal(eArgs[eArgs.indexOf('--required-topics') + 1], '科普专栏');

  // Optional-only package (0 required topics) preserves empty requiredTopics across CLI kwargs & readback
  const optOnlyDir = path.join(root, 'pkg-opt-only');
  await fs.mkdir(optOnlyDir);
  await fs.writeFile(path.join(optOnlyDir, 'slide.png'), png);
  await fs.writeFile(path.join(optOnlyDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'publish',
    title: '纯可选话题笔记',
    body: '无强制下拉话题，仅附带自定义专栏标签。',
    optionalTopics: ['自定义专栏标签'],
    images: ['slide.png'],
  }));
  const optInspected = await inspectPackage(optOnlyDir);
  assert.deepEqual(optInspected.requiredTopics, []);
  assert.deepEqual(optInspected.optionalTopics, ['自定义专栏标签']);
  const optArgs = publishArgs({
    body: optInspected.body,
    title: optInspected.title,
    topics: optInspected.topics,
    required_topics: optInspected.requiredTopics,
    images: optInspected.images,
  });
  assert.equal(optArgs[optArgs.indexOf('--required-topics') + 1], '__none__');
  const rbCheck = compareReadback(
    {
      platform_note_id: '000000000000000000000099',
      title: optInspected.title,
      body: optInspected.body,
      topics: optInspected.topics,
      required_topics: optInspected.requiredTopics,
      images: optInspected.images,
    },
    {
      noteId: '000000000000000000000099',
      title: optInspected.title,
      body: optInspected.body,
      topics: [],
      mediaType: 'image',
      imageCount: 1,
      verification: { title: true, body: true, nativeTopics: true, imageCount: true },
    },
    null,
  );
  assert.equal(rbCheck.matched, true);

  // 2) Compliance preflight: catches Markdown leaks & medical-science dual-surface violations, permits negated debunking
  const mdHits = auditTextCompliance('包含 **未脱敏加粗** 与 `代码块` 以及 #测试[话题]#', { profile: 'general', surface: 'post.body' });
  assert.deepEqual(mdHits.map(v => v.code), ['raw_markdown_bold', 'raw_markdown_code', 'raw_platform_topic_token']);

  // Negated debunking is permitted under medical-science
  const debunkClean = auditTextCompliance('临床提醒：这并非包治百病，也别信所谓祖传秘方。', {
    profile: 'medical-science',
    surface: 'post.body',
  });
  assert.equal(debunkClean.length, 0);

  // Unnegated superlative + subtitle recreational substance violation caught across dual surfaces
  const badDir = path.join(root, 'pkg-bad-med');
  await fs.mkdir(badDir);
  await fs.writeFile(path.join(badDir, 'clip.mp4'), mp4);
  await fs.writeFile(path.join(badDir, 'subtitles.srt'), [
    '1',
    '00:00:00,000 --> 00:00:04,000',
    '十九世纪杂耍派对吸一袋一氧化二氮狂欢夜',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(badDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'publish',
    title: '科普测试',
    body: '这款产品堪称包治百病，还能排队输活血通血管针。',
    topics: ['医学科普'],
    video: 'clip.mp4',
    subtitle: 'subtitles.srt',
  }));

  const preflight = await preflightPackageCompliance(badDir, { profile: 'medical-science' });
  assert.equal(preflight.ok, false);
  const codes = new Set(preflight.violations.map(v => v.code));
  assert.ok(codes.has('unnegated_medical_superlative'));
  assert.ok(codes.has('unregulated_iv_or_cosmetic_injection'));
  assert.ok(codes.has('controlled_substance_recreational_framing'));

  // Ingest with --compliance medical-science rejects bad package before DB insertion
  const blockedIngest = await command(['ingest', badDir, '--compliance', 'medical-science'], env);
  assert.notEqual(blockedIngest.code, 0);
  assert.match(blockedIngest.stderr, /Pre-flight compliance check failed/);

  // Ensure board exists, ingest valid package with board target, and verify auto board assignment on publish!
  const ensBoard = await command(['boards', 'ensure', '--account', 'alpha', '--title', '方法论精选', '--desc', '核心笔记合集'], env);
  assert.equal(ensBoard.code, 0, ensBoard.stderr);

  const ingOk = await command(['ingest', dir, '--compliance', 'general'], env);
  assert.equal(ingOk.code, 0, ingOk.stderr);
  await command(['approve', ingOk.json.taskId, '--authorization', 'Publish and auto-assign board'], env);
  const pubOk = await command(['run', ingOk.json.taskId], env);
  assert.equal(pubOk.code, 0, pubOk.stderr);
  assert.equal(pubOk.json.state, 'verified');
  assert.equal(pubOk.json.boardAssignment.ok, true);
  assert.equal(pubOk.json.boardAssignment.boardTitle, '方法论精选');
});

test('Pillar 3: media_kind_mismatch fast-fail, dead-worker preflight heal, and quota absence heal', async t => {
  const { root, env } = await createFixture(t);

  // Seed an existing video note on platform, then attempt an image-carousel edit against it
  const earlyVideoId = '0000000000000000000000e1';
  await fs.writeFile(env.FAKE_OPENCLI_STATE, JSON.stringify({
    writes: 0,
    boards: [],
    notes: [{
      noteId: earlyVideoId,
      title: 'Early video',
      body: 'Video body',
      topics: [{ id: 't1', name: '科普' }],
      imageCount: 0,
      mediaType: 'video',
      videoPresent: true,
      video: { src: `${exampleOrigin}/v1.mp4`, duration: 40 },
      cover: { url: `${exampleOrigin}/c1.jpg` },
      verification: { title: true, body: true, nativeTopics: true, imageCount: true },
    }],
  }));

  const misDir = path.join(root, 'pkg-mismatch');
  await fs.mkdir(misDir);
  await fs.writeFile(path.join(misDir, 'slide.png'), png);
  await fs.writeFile(path.join(misDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'edit',
    sourceNoteId: earlyVideoId,
    title: 'Carousel upgrade',
    body: 'Trying carousel on early video',
    topics: ['科普'],
    images: ['slide.png'],
  }));
  const ingMis = await command(['ingest', misDir], env);
  await command(['approve', ingMis.json.taskId, '--authorization', 'Attempt upgrade'], env);
  const resMis = await command(['run', ingMis.json.taskId], { ...env, XHS_OPS_INLINE_EDIT_BASELINE: '1' });
  assert.equal(resMis.code, 1);
  assert.equal(resMis.json.state, 'failed');
  assert.equal(resMis.json.errorCode, 'media_kind_mismatch');

  // Account write lock is released immediately (0 blockers!)
  const cpAfterMis = await command(['checkpoint', '--account', 'alpha'], env);
  assert.equal(cpAfterMis.json.blockers.length, 0);

  // Dead preflight worker running orphan is healed automatically via `xhs-ops heal`
  const nextDir = path.join(root, 'pkg-after-heal');
  await fs.mkdir(nextDir);
  await fs.writeFile(path.join(nextDir, 'slide.png'), png);
  await fs.writeFile(path.join(nextDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'publish',
    title: 'Healthy post',
    body: 'Clean body',
    topics: ['科普'],
    images: ['slide.png'],
  }));
  const ingOrphan = await command(['ingest', nextDir], env);
  const db = openDatabase(path.join(env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='running', runner_pid=99999992, adapter_pid=NULL, write_started_at=NULL WHERE id=?").run(ingOrphan.json.taskId);
  db.close();

  const healed = await command(['heal', '--account', 'alpha'], env);
  assert.equal(healed.code, 0, healed.stderr);
  assert.equal(healed.json.healedCount, 1);
  assert.equal((await command(['show', ingOrphan.json.taskId], env)).json.task.state, 'failed');

  // Quota -14000 blocker reconciled cleanly when absent from platform inventory via `heal --reconcile-quota`
  await command(['approve', ingOrphan.json.taskId, '--authorization', 'Retry after heal'], env);
  const hitQuota = await command(['run', ingOrphan.json.taskId], { ...env, FAKE_MODE: 'daily-quota' });
  assert.equal(hitQuota.json.state, 'needs_review');
  const healedQuota = await command(['heal', '--account', 'alpha', '--reconcile-quota'], env);
  assert.equal(healedQuota.code, 0, healedQuota.stderr);
  assert.equal(healedQuota.json.healedCount, 1);
  assert.equal((await command(['show', ingOrphan.json.taskId], env)).json.task.state, 'failed');
  await command(['resume', '--account', 'alpha'], env);
  assert.equal((await command(['checkpoint', '--account', 'alpha'], env)).json.blockers.length, 0);
});

test('Pillar 4: browser-profiles ensure, account auto-bind, and multi-account run-parallel with circuit breaker', async t => {
  const { root, env } = await createFixture(t);

  // 1) Browser profile provisioning & extension 8192 toggle inspection
  const profRoot = path.join(root, 'chrome-profiles');
  const launchedCalls = [];
  const provisioned = ensureBrowserProfiles({
    slots: ['alpha', 'beta'],
    profilesRoot: profRoot,
    open: true,
    processProbe: () => false,
    launcher: (bin, args, meta) => launchedCalls.push({ bin, args, meta }),
  });
  assert.equal(provisioned.ok, true);
  assert.equal(provisioned.profiles.length, 2);
  assert.deepEqual(provisioned.profiles[0].viewport, { x: 30, y: 55, width: 730, height: 860 });
  assert.deepEqual(provisioned.profiles[1].viewport, { x: 775, y: 55, width: 730, height: 860 });
  assert.equal(launchedCalls.length, 2);

  // Simulate Chrome Secure Preferences with 8192 pending external toggle
  const defaultDir = path.join(profRoot, 'alpha', 'Default');
  await fs.mkdir(defaultDir, { recursive: true });
  await fs.writeFile(path.join(defaultDir, 'Secure Preferences'), JSON.stringify({
    extensions: { settings: { ildkmabpimmkaediidaifkhjpohdnifk: { disable_reasons: [8192] } } },
  }));
  const extCheck = inspectProfileExtensionState(path.join(profRoot, 'alpha'));
  assert.equal(extCheck.pendingExternalToggle, true);

  // 2) Account auto-bind CLI against connected OpenCLI profiles
  const freshEnv = {
    ...env,
    XHS_OPS_HOME: path.join(root, 'autobind-home'),
    XHS_OPS_OWNER_HOME: path.join(root, 'autobind-owners'),
  };
  const autoBound = await command([
    'account', 'auto-bind',
    '--specs', JSON.stringify([
      { alias: 'acct1', userId: 'demo-user-001', name: 'Creator One' },
      { alias: 'acct2', userId: 'demo-user-002', name: 'Creator Two' },
    ]),
  ], freshEnv);
  assert.equal(autoBound.code, 0, autoBound.stderr);
  assert.equal(autoBound.json.bound.length, 2);
  assert.deepEqual(autoBound.json.accounts.map(a => a.alias).sort(), ['acct1', 'acct2']);

  // 3) Parallel multi-account execution + per-note failure quarantine without head-of-line stall
  const badNoteId = '0000000000000000000000f9';
  await fs.writeFile(env.FAKE_OPENCLI_STATE, JSON.stringify({
    writes: 0,
    boards: [],
    notes: [{
      noteId: badNoteId,
      title: 'Early video mismatch',
      body: 'Old body',
      topics: [{ id: 't1', name: '科普' }],
      imageCount: 0,
      mediaType: 'video',
      videoPresent: true,
      video: { src: `${exampleOrigin}/v.mp4`, duration: 25 },
      cover: { url: `${exampleOrigin}/c.jpg` },
      verification: { title: true, body: true, nativeTopics: true, imageCount: true },
    }],
  }));

  const makePkg = async (name, payload) => {
    const d = path.join(root, name);
    await fs.mkdir(d);
    await fs.writeFile(path.join(d, 'img.png'), png);
    await fs.writeFile(path.join(d, 'post.json'), JSON.stringify({ images: ['img.png'], topics: ['科普'], ...payload }));
    const ing = await command(['ingest', d, '--batch', 'parallel_wave'], env);
    assert.equal(ing.code, 0, ing.stderr);
    await command(['approve', ing.json.taskId, '--authorization', 'Parallel wave'], env);
    return ing.json.taskId;
  };

  // Alpha has 1 mismatched edit (fast-fails & quarantines) followed by 1 healthy publish; Beta has 2 healthy publishes
  const tAlphaBad = await makePkg('alpha-bad', { account: 'alpha', kind: 'edit', sourceNoteId: badNoteId, title: 'Bad edit', body: 'Mismatch' });
  const tAlphaGood = await makePkg('alpha-good', { account: 'alpha', kind: 'publish', title: 'Alpha good', body: 'Alpha publish' });
  const tBeta1 = await makePkg('beta-1', { account: 'beta', kind: 'publish', title: 'Beta one', body: 'Beta publish 1' });
  const tBeta2 = await makePkg('beta-2', { account: 'beta', kind: 'publish', title: 'Beta two', body: 'Beta publish 2' });

  const par = await command([
    'run-parallel', '--accounts', 'alpha,beta', '--batch', 'parallel_wave', '--min-interval-sec', '0',
  ], { ...env, XHS_OPS_INLINE_EDIT_BASELINE: '1' });
  assert.equal(par.json.concurrencyMode, 'per_account_isolated_parallel');
  assert.equal(par.json.summary.accountsDispatched, 2);
  assert.equal(par.json.perAccount.alpha.quarantinedNotes.includes(badNoteId), true);
  assert.equal((await command(['show', tAlphaBad], env)).json.task.state, 'failed');
  assert.equal((await command(['show', tAlphaGood], env)).json.task.state, 'verified');
  assert.equal((await command(['show', tBeta1], env)).json.task.state, 'verified');
  assert.equal((await command(['show', tBeta2], env)).json.task.state, 'verified');
});

test('Pillar 5 & 6: native profile boards CRUD/reorder and guarded 2-factor comments audit/verify/reply', async t => {
  const { root, env } = await createFixture(t);
  const sampleNote = '000000000000000000000123';

  await fs.writeFile(env.FAKE_OPENCLI_STATE, JSON.stringify({
    writes: 0,
    notes: [],
    boards: [],
    mentions: [{
      notification_id: 'notif_1',
      action: '评论了你的笔记',
      timestamp: 1797800000,
      comment_id: 'cmt_101',
      comment_content: '请问肠镜前饮食需要注意什么？',
      note_id: sampleNote,
      note_title: '消化科检查指南',
      note_xsec_token: 'tok_abc',
    }],
    commentTexts: {
      cmt_101: '请问肠镜前饮食需要注意什么？',
      cmt_102: '完全不同的另一条读者评论',
    },
    repliedComments: [],
  }));

  // Boards batch ensure -> assign -> reorder -> list
  const ensured = await command([
    'boards', 'ensure', '--account', 'alpha',
    '--specs', JSON.stringify([
      { title: '专题一', desc: '第一专栏', order: 1 },
      { title: '专题二', desc: '第二专栏', order: 2 },
    ]),
  ], env);
  assert.equal(ensured.code, 0, ensured.stderr);
  assert.equal(ensured.json.ensured.length, 2);

  const assigned = await command([
    'boards', 'assign', '--account', 'alpha', '--board', '专题一', '--notes', sampleNote,
  ], env);
  assert.equal(assigned.code, 0, assigned.stderr);
  assert.deepEqual(assigned.json.assigned, [sampleNote]);

  const reordered = await command([
    'boards', 'reorder', '--account', 'alpha', '--order', '专题二,专题一',
  ], env);
  assert.equal(reordered.code, 0, reordered.stderr);
  assert.deepEqual(reordered.json.boards.map(b => b.name), ['专题二', '专题一']);

  // Comments mentions -> verify -> reply (2-factor quote check passes on cmt_101, rejects mismatch on cmt_102)
  const mentions = await command(['comments', 'mentions', '--account', 'alpha', '--pages', '3'], env);
  assert.equal(mentions.code, 0, mentions.stderr);
  assert.equal(mentions.json.owned_note_comments_count, 1);

  const verified = await command([
    'comments', 'verify', '--account', 'alpha',
    '--targets', JSON.stringify([{ note_id: sampleNote, xsec_token: 'tok_abc', comment_ids: ['cmt_101'] }]),
  ], env);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(verified.json.notes[0].comments.cmt_101.creator_replied, false);

  const receiptsPath = path.join(root, 'comment-receipts.jsonl');
  const replied = await command([
    'comments', 'reply', '--account', 'alpha', '--out', receiptsPath,
    '--plan', JSON.stringify([
      {
        label: 'ok_reply',
        note_id: sampleNote,
        comment_id: 'cmt_101',
        expected_snippet: '肠镜前饮食',
        reply_text: '检查前一天建议进食清流质饮食，具体请遵医嘱。',
      },
      {
        label: 'quote_mismatch_blocked',
        note_id: sampleNote,
        comment_id: 'cmt_102',
        expected_snippet: '不存在的引用文本',
        reply_text: '这条回复必须被双因子引用校验拦截。',
      },
    ]),
  ], env);
  assert.equal(replied.json.verified, 1);
  assert.equal(replied.json.failed, 1);
  assert.equal(replied.json.receipts[0].status, 'verified');
  assert.equal(replied.json.receipts[1].detail.reason, 'target_quote_mismatch');

  // Re-running the verified reply is idempotent (already_replied)
  const rerunReply = await command([
    'comments', 'reply', '--account', 'alpha', '--out', receiptsPath,
    '--plan', JSON.stringify([{
      label: 'ok_reply',
      note_id: sampleNote,
      comment_id: 'cmt_101',
      expected_snippet: '肠镜前饮食',
      reply_text: '检查前一天建议进食清流质饮食，具体请遵医嘱。',
    }]),
  ], env);
  assert.equal(rerunReply.json.alreadyReplied, 1);
});

test('Pillar 7: creator note collections in-place legacy upgrade, plan migration, safe empty prune, and post.json auto-assign', async t => {
  const { root, env } = await createFixture(t);
  const n1 = '000000000000000000000201';
  const n2 = '000000000000000000000202';
  const n3 = '000000000000000000000203';
  const legacyWinnerId = '6856d56c01a9000000000001';
  const legacyRedundantId = '6853c9c201ad000000000001';
  const legacyEmptyId = '686b257901b5000000000001';

  await fs.writeFile(env.FAKE_OPENCLI_STATE, JSON.stringify({
    writes: 0,
    notes: [],
    boards: [],
    collections: [
      { id: legacyWinnerId, name: '旧航空专栏', desc: '旧简介', type: 0, paid: 0, notes: [n1, n2] },
      { id: legacyRedundantId, name: '旧铁路专栏', desc: '', type: 0, paid: 0, notes: [n3] },
      { id: legacyEmptyId, name: '测试空合集', desc: '', type: 0, paid: 0, notes: [] },
    ],
  }));

  // 1) Batch ensure upgrades legacyWinnerId in place, creates a new taxonomy collection, and deletes only the empty unlisted collection
  const ensured = await command([
    'collections', 'ensure', '--account', 'alpha', '--delete-empty-unlisted',
    '--specs', JSON.stringify([
      {
        domainId: 'mobility_aviation_systems',
        legacyCollectionId: legacyWinnerId,
        title: '民航商业与机场交通',
        desc: '民航工程、航权常旅客与全球交通网络专栏。',
        order: 1,
      },
      {
        domainId: 'urban_history_fieldwork',
        title: '城市历史与旅行现场',
        desc: '城市演化史、人文地理肌理与第一手旅行现场。',
        order: 2,
      },
    ]),
  ], env);
  assert.equal(ensured.code, 0, ensured.stderr);
  const upgraded = ensured.json.ensured.find(e => e.key === 'mobility_aviation_systems');
  assert.equal(upgraded.collectionId, legacyWinnerId);
  assert.equal(upgraded.upgradedFromLegacy, true);
  assert.equal(upgraded.previousTitle, '旧航空专栏');
  const createdUrban = ensured.json.ensured.find(e => e.key === 'urban_history_fieldwork');
  assert.equal(createdUrban.created, true);
  assert.deepEqual(ensured.json.unlistedActions.map(a => a.id), [legacyEmptyId]);

  // 2) Safe delete refuses non-empty legacyRedundantId before migration
  const refusedDel = await command(['collections', 'delete', '--account', 'alpha', '--collection', legacyRedundantId], env);
  assert.equal(refusedDel.code, 1);
  assert.equal(refusedDel.json.refusedNonEmpty.length, 1);

  // 3) Plan-based remove + assign migrates misplaced n2 to urban_history_fieldwork and n3 from legacyRedundantId into mobility_aviation_systems
  const rem = await command([
    'collections', 'remove', '--account', 'alpha',
    '--plan', JSON.stringify([
      { collection: legacyWinnerId, notes: [n2] },
      { collection: legacyRedundantId, notes: [n3] },
    ]),
  ], env);
  assert.equal(rem.code, 0, rem.stderr);

  const asg = await command([
    'collections', 'assign', '--account', 'alpha',
    '--plan', JSON.stringify([
      { collection: createdUrban.collectionId, notes: [n2] },
      { collection: legacyWinnerId, notes: [n3] },
    ]),
  ], env);
  assert.equal(asg.code, 0, asg.stderr);

  // 4) Sort notes inside upgraded collection & safely delete emptied legacyRedundantId
  const sorted = await command([
    'collections', 'sort', '--account', 'alpha', '--collection', legacyWinnerId, '--notes', `${n3},${n1}`,
  ], env);
  assert.equal(sorted.code, 0, sorted.stderr);

  const cleanDel = await command(['collections', 'delete', '--account', 'alpha', '--collection', legacyRedundantId], env);
  assert.equal(cleanDel.code, 0, cleanDel.stderr);
  assert.equal(cleanDel.json.deleted.length, 1);

  const listed = await command(['collections', 'list', '--account', 'alpha', '--with-notes'], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.json.totalCollections, 2);
  const liveAviation = listed.json.collections.find(c => c.id === legacyWinnerId);
  assert.deepEqual(liveAviation.noteIds, [n3, n1]);

  // 5) Publishing a package with post.json `collection` auto-assigns the newly published note post-verification
  const pkgDir = path.join(root, 'pkg-with-collection');
  await fs.mkdir(pkgDir);
  await fs.writeFile(path.join(pkgDir, 'slide.png'), png);
  await fs.writeFile(path.join(pkgDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'publish',
    title: '樟宜机场转机空间观察',
    body: '从交通动线看国际航空枢纽设计。',
    topics: ['民航科普'],
    collection: '民航商业与机场交通',
    images: ['slide.png'],
  }));
  const ing = await command(['ingest', pkgDir], env);
  assert.equal(ing.code, 0, ing.stderr);
  await command(['approve', ing.json.taskId, '--authorization', 'Publish and auto-assign collection'], env);
  const pub = await command(['run', ing.json.taskId], env);
  assert.equal(pub.code, 0, pub.stderr);
  assert.equal(pub.json.state, 'verified');
  assert.equal(pub.json.collectionAssignment.ok, true);
  assert.equal(pub.json.collectionAssignment.collectionId, legacyWinnerId);
});

test('Pillar 8: humanities-editorial Rule #116 slide_texts guard & medical-science uncertified-doctor / wrong-guideline guard', async t => {
  const { root } = await createFixture(t);

  // 1) humanities-editorial catches Rule #116 platform promo inside bundle.json slide_texts
  const humDir = path.join(root, 'pkg-hum-slide');
  await fs.mkdir(humDir);
  await fs.writeFile(path.join(humDir, 'slide.png'), png);
  await fs.writeFile(path.join(humDir, 'post.json'), JSON.stringify({
    account: 'alpha',
    kind: 'edit',
    sourceNoteId: '68542ecd000000001c032755',
    title: '温泉旅馆预订机制考据',
    body: '从制度人类学看日本传统汤宿配额体系。',
    topics: ['历史人类学'],
    images: ['slide.png'],
  }));
  await fs.writeFile(path.join(humDir, 'bundle.json'), JSON.stringify({
    slide_texts: ['第一页干净封面', '第六页：打开一休平台勾选积分当场立减'],
  }));
  const humRep = await preflightPackageCompliance(humDir, { profile: 'humanities-editorial' });
  assert.equal(humRep.ok, false);
  const humCodes = new Set(humRep.violations.map(v => `${v.surface}:${v.code}`));
  assert.ok(humCodes.has('slide/02:rule116_third_party_platform_promo'));
  assert.ok(humCodes.has('slide/02:rule116_commercial_promo_hook'));

  // 2) medical-science permits Dr.咩 / #Dr咩 brand signature while blocking 咩医生 / 医生级, 三品一械 specific Rx/device names, 立竿见影 / 神药 / 偏方, and mismatched dry-eye consensus
  const medBad = await preflightPackageCompliance({
    title: '白癜风千万别涂偏方！医生级指南',
    body: '耳石症复位往往立竿见影，咩医生劝别买神药或乱服特拉唑嗪。参考：中国干眼临床诊疗专家共识（2024年）。',
    topics: ['医学科普', 'Dr咩'],
  }, { profile: 'medical-science' });
  assert.equal(medBad.ok, false);
  const medCodes = new Set(medBad.violations.map(v => v.code));
  assert.ok(medCodes.has('uncertified_doctor_persona_claim'));
  assert.ok(medCodes.has('rule30_specific_rx_or_device_name'));
  assert.ok(medCodes.has('medical_efficacy_or_drug_absolute'));
  assert.ok(medCodes.has('mismatched_clinical_guideline_citation'));
  assert.equal(medBad.violations.some(v => v.surface === 'post.topics'), false);

  // 3) Certified Dr.咩 brand signature & actual dry-eye note citing dry-eye consensus pass cleanly, while 1040g0k0 fallback raw-frame cover is rejected
  const eyeOk = await preflightPackageCompliance({
    title: '干眼症人工泪液怎么选',
    body: 'Dr.咩循证科普：睑板腺功能障碍需配合热敷与无防腐剂人工泪液。参考：中国干眼临床诊疗专家共识（2024年）。',
    topics: ['医学科普', 'Dr咩', '眼科健康'],
  }, { profile: 'medical-science' });
  assert.equal(eyeOk.ok, true, JSON.stringify(eyeOk.violations));

  const fallbackCoverCheck = compareReadback(
    {
      kind: 'publish',
      platform_note_id: '0000000000000000000000c9',
      title: '测试封面回退检测',
      body: '正文',
      topics: ['科普'],
      video: { path: '/tmp/v.mp4' },
      cover: { path: '/tmp/c.jpg' },
    },
    {
      noteId: '0000000000000000000000c9',
      title: '测试封面回退检测',
      body: '正文',
      topics: [{ id: 't1', name: '科普' }],
      mediaType: 'video',
      videoPresent: true,
      video: { src: `${exampleOrigin}/v.mp4`, duration: 40 },
      cover: { url: `${exampleOrigin}/spectrum/1040g0k03292hog7lju1` },
      verification: { title: true, body: true, nativeTopics: true },
    },
    { cover: { confirmationClicked: true } },
  );
  assert.equal(fallbackCoverCheck.checks.customCover, false);
  assert.equal(fallbackCoverCheck.matched, false);

  const edit1080CoverCheck = compareReadback(
    {
      kind: 'edit',
      source_note_id: '0000000000000000000000c9',
      platform_note_id: '0000000000000000000000c9',
      title: '1440x1080自定义封面原位更新',
      body: '正文',
      topics: ['科普'],
      cover: { path: '/tmp/c.jpg' },
      baseline_note: {
        video: { src: `${exampleOrigin}/v.mp4` },
        cover: { url: `${exampleOrigin}/spectrum/1040g0k03292jfrmc3u0` },
      },
    },
    {
      noteId: '0000000000000000000000c9',
      title: '1440x1080自定义封面原位更新',
      body: '正文',
      topics: [{ id: 't1', name: '科普' }],
      mediaType: 'video',
      videoPresent: true,
      video: { src: `${exampleOrigin}/v.mp4`, duration: 40 },
      cover: { url: `${exampleOrigin}/spectrum/1040g0k03292jjop0440` },
      verification: { title: true, body: true, nativeTopics: true },
    },
    {
      cover: {
        selectionVerified: true,
        confirmationClicked: true,
        saveVerified: true,
        preCoverSource: `${exampleOrigin}/spectrum/1040g0k03292jfrmc3u0`,
        source: `${exampleOrigin}/spectrum/1040g0k03292jjop0440`,
      },
    },
  );
  assert.equal(edit1080CoverCheck.checks.customCover, true);
  assert.equal(edit1080CoverCheck.matched, true);

  const publish1080CoverCheck = compareReadback(
    {
      kind: 'publish',
      platform_note_id: '0000000000000000000000ca',
      title: '1440x1080自定义封面新发',
      body: '正文',
      topics: ['科普'],
      video: { path: '/tmp/v.mp4' },
      cover: { path: '/tmp/c.jpg' },
    },
    {
      noteId: '0000000000000000000000ca',
      title: '1440x1080自定义封面新发',
      body: '正文',
      topics: [{ id: 't1', name: '科普' }],
      mediaType: 'video',
      videoPresent: true,
      video: { src: `${exampleOrigin}/v.mp4`, duration: 40 },
      cover: { url: `${exampleOrigin}/spectrum/1040g0k03292j5met400` },
      verification: { title: true, body: true, nativeTopics: true },
    },
    {
      cover: {
        selectionVerified: true,
        confirmationClicked: true,
        previousSource: `${exampleOrigin}/spectrum/1040g0k03292autoframe`,
        source: `blob:${exampleOrigin}/custom-cover`,
      },
    },
  );
  assert.equal(publish1080CoverCheck.checks.customCover, true);
  assert.equal(publish1080CoverCheck.matched, true);
});

test('v0.5.15 compliance rev1.5: psych Rx, dosing, persona, absolutes, empty ref, and SRT sanitize', () => {
  // 1) New detections on post.body
  const bodySample = [
    '首选本院参考区间，勿信所谓大夫我。',
    '开了草酸艾司西酞普兰、舍曲林，或帕罗西汀，巩固维持六到十二个月，从一片减到四分之三，每两周减四分之一片。',
    '零成瘾绝不伤智商，绝对安全，吃三天神效，良性身份百分百板上钉钉，九成人一辈子没事，这是临床铁律。',
    '参考资料',
    '',
    '医学科普仅供参考。',
  ].join('\n');
  const bodyHits = auditTextCompliance(bodySample, { profile: 'medical-science', surface: 'post.body' });
  const hitCodes = new Set(bodyHits.map(v => v.code));
  assert.ok(hitCodes.has('uncertified_doctor_persona_claim'));
  assert.ok(hitCodes.has('improper_medical_psych_rx_coaching'));
  assert.ok(hitCodes.has('medical_efficacy_or_drug_absolute'));
  assert.ok(hitCodes.has('empty_reference_section'));

  // 2) Sanitizing leaves 0 violations while preserving valid references and debunk/stat phrasing
  const cleanedBody = sanitizeTextForProfile(bodySample, { profile: 'medical-science' });
  assert.equal(auditTextCompliance(cleanedBody, { profile: 'medical-science', surface: 'post.body' }).length, 0, cleanedBody);

  const validRefSample = [
    '六龄齿一辈子不换，不能保证长回新软骨，100%入组的是腺癌，住院检查需遵医嘱。',
    '参考资料',
    'ESC/EAS Guidelines for the Management of Dyslipidaemias (2019)',
  ].join('\n');
  assert.equal(auditTextCompliance(validRefSample, { profile: 'medical-science', surface: 'post.body' }).length, 0);
  const cleanedValidRef = sanitizeTextForProfile(validRefSample, { profile: 'medical-science' });
  assert.ok(cleanedValidRef.includes('ESC/EAS Guidelines'));
  assert.ok(cleanedValidRef.includes('六龄齿一辈子不换'));
  assert.ok(cleanedValidRef.includes('住院检查'));

  // 3) SRT sanitize clears 神药 / 偏方 / 立竿见影 on medical subtitles
  const srtRaw = '1\n00:00:00,000 --> 00:00:03,000\n别买散结神药和偏方，停药不会立竿见影\n';
  const srtClean = sanitizeTextForProfile(srtRaw, { profile: 'medical-science', isSrt: true });
  assert.equal(auditTextCompliance(srtClean, { profile: 'medical-science', surface: 'subtitle/subtitles.srt' }).length, 0, srtClean);
});

test('anthropologist S48-S88 taxonomy coverage and AI word-boundary guard against airspace/rail/code collisions', async () => {
  const { inferDomainFromChineseHint, loadTaxonomyForAccount } = await import('../src/lib/collection_sync.mjs');
  const tax = await loadTaxonomyForAccount('traveling-anthropologist', 'anthropologist');
  assert.equal(tax.domains.length, 9);

  // S48-S88 declarative series map deterministically to their canonical domains
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'sub_saharan_african_myth_history_s01'), 'mythology_civilization_history');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'cinema_acoustics_and_dream_machines_s01'), 'gastronomy_hospitality_culture');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'aviation_strategy_and_airspace_anthropology_s01'), 'mobility_aviation_systems');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'rail_transit_and_city_building_anthropology_s01'), 'mobility_aviation_systems');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'polyglot_harbor_and_caravan_slang_storyteller_s02'), 'language_writing_and_knowledge');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'rebellion_of_tools_and_agent_lineage_storyteller_s01'), 'ai_tech_engineering');
  assert.equal(tax.inferDomainFromTopicOrSeries('', 'ancient_modern_expedition_survival_duet_s02'), 'cultural_and_medical_anthropology');

  // Word-bounded AI fallback must not hijack airspace/rail substrings or airport IATA code series names
  assert.equal(inferDomainFromChineseHint('anthropologist', '航班号奇偶与配对：方向惯例与例外边界', '航班代码与登机逻辑'), 'mobility_aviation_systems');
  assert.equal(inferDomainFromChineseHint('anthropologist', '天空账本01：飞越领空为何要买路钱', 'airspace_and_rail_transit'), 'mobility_aviation_systems');
  assert.equal(inferDomainFromChineseHint('anthropologist', '一人实验室多智能体协同与AI工程', ''), 'ai_tech_engineering');
});

