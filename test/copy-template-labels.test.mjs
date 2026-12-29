import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { auditTextCompliance } from '../src/lib/compliance.mjs';
import {
  extractAndSanitizeStagedCopy,
  parseStructuredCopyText,
} from '../src/lib/daemon/copy_sanitizer.mjs';

test('parseStructuredCopyText strips colon labels without losing full title or body structure', () => {
  const sample = [
    '标题：语言学课01：为什么人类会发明双关语',
    '',
    '正文：',
    '欢迎来到语言田野笔记。',
    '',
    '两条小线索：',
    '- 第一条线索；',
    '- 第二条线索。',
    '',
    '#语言学 #科普剧场 #田野笔记',
  ].join('\n');

  const parsed = parseStructuredCopyText(sample);
  assert.equal(parsed.title, '语言学课01：为什么人类会发明双关语');
  assert.ok(parsed.body.startsWith('欢迎来到语言田野笔记。'));
  assert.ok(!parsed.body.includes('正文：'));
  assert.ok(parsed.body.includes('- 第一条线索；\n- 第二条线索。'));
  assert.ok(!parsed.body.includes('#语言学'));
  assert.deepEqual(parsed.rawTopics, ['语言学', '科普剧场', '田野笔记']);
});

test('parseStructuredCopyText supports multiline title, inline body, English labels, and bracketed format', () => {
  const multi = [
    '标题：',
    '下一行才是真正标题',
    '正文：同行正文开头。',
    '第二段。',
    '话题：#标签甲 #标签乙',
    '置顶评论：',
    '置顶内容不进正文',
  ].join('\n');
  const pMulti = parseStructuredCopyText(multi);
  assert.equal(pMulti.title, '下一行才是真正标题');
  assert.equal(pMulti.body, '同行正文开头。\n第二段。');
  assert.deepEqual(pMulti.rawTopics, ['标签甲', '标签乙']);

  const eng = 'Title: Night Sky Science\n\nBody:\nStars shimmer cleanly.\n\nTags: #astro #science';
  const pEng = parseStructuredCopyText(eng);
  assert.equal(pEng.title, 'Night Sky Science');
  assert.equal(pEng.body, 'Stars shimmer cleanly.');
  assert.deepEqual(pEng.rawTopics, ['astro', 'science']);

  const bracketed = '【标题】\n标准格式标题\n\n【正文】\n标准正文。\n\n【话题】\n#话题一 #话题二\n\n【置顶评论】\n忽略我';
  const pBracket = parseStructuredCopyText(bracketed);
  assert.equal(pBracket.title, '标准格式标题');
  assert.equal(pBracket.body, '标准正文。');
  assert.deepEqual(pBracket.rawTopics, ['话题一', '话题二']);
});

test('extractAndSanitizeStagedCopy strips labels before 20-char truncation and leaves 0 violations', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-copy-labels-'));
  try {
    const copyTxt = [
      '标题：科普第01集：为何夜空星光总会闪烁呢',
      '',
      '正文：',
      '大气湍流折射会让遥远恒星看起来像在眨眼。',
      '',
      '#天文科普 #夜空观测',
    ].join('\n');
    await fsp.writeFile(path.join(dir, '小红书文案.txt'), copyTxt, 'utf8');

    const res = await extractAndSanitizeStagedCopy({
      stageDir: dir,
      staged: { copyFileName: '小红书文案.txt', subtitleFileName: null, bundleDoc: {} },
      lease: { input_payload: {} },
      accountMeta: {
        account_id: 'demo-acct',
        complianceProfile: 'general',
        anchorTopic: '天文科普',
        defaultTopics: ['天文科普'],
      },
    });
    assert.equal(res.title, '科普第01集：为何夜空星光总会闪烁呢');
    assert.ok(!res.title.includes('标题：'));
    assert.ok(res.body.startsWith('大气湍流折射'));
    assert.ok(!res.body.includes('正文：'));
    assert.deepEqual(
      auditTextCompliance(res.title, { profile: 'general', surface: 'post.title' }),
      [],
    );
    assert.deepEqual(
      auditTextCompliance(res.body, { profile: 'general', surface: 'post.body' }),
      [],
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('auditTextCompliance flags internal_template_label_leak on post.title/post.body only', () => {
  const tHits = auditTextCompliance('标题：睡眠科普', { profile: 'general', surface: 'post.title' });
  assert.ok(tHits.some((v) => v.code === 'internal_template_label_leak'));

  const bHits = auditTextCompliance('正文：\n内容正文。', { profile: 'general', surface: 'post.body' });
  assert.ok(bHits.some((v) => v.code === 'internal_template_label_leak'));

  const rawHits = auditTextCompliance('标题：睡眠科普\n正文：\n内容正文。', { profile: 'general', surface: '小红书文案.txt' });
  assert.ok(!rawHits.some((v) => v.code === 'internal_template_label_leak'));

  // Inline phrase containing a colon after non-header word must not false-positive
  const normalBodyHits = auditTextCompliance('正文里提到的比例是 1:2。', { profile: 'general', surface: 'post.body' });
  assert.ok(!normalBodyHits.some((v) => v.code === 'internal_template_label_leak'));
});
