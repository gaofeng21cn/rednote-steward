import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditTextCompliance, preflightPackageCompliance } from '../src/lib/compliance.mjs';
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
