/**
 * Multi-Persona Comment Triage, Prosody/Typo Episode Diagnosis & Guarded Reply Steward
 * (`patient_comment`, SSOT Rev 1.3 M-WP4).
 *
 * Ports `patient_comment_steward.py` natively into `rednote-steward` with zero reverse
 * dependency on `opl-ops-content-matrix`:
 * - Differentiated persona triage (`medical-humanism`, `ai-digital-twin-humanities`, `clinical-peer`)
 * - Proactive prosody/typo diagnosis (`diagnoseEpisodeProsodyAndTypos`) backed by `compliance_packs`
 * - Fail-closed 2-factor reply plan validation (`validateReplyPlan`)
 * - Monotonic terminal receipt sealing (`mergeReceiptMonotonic`, `SM-R1`) & OS `flock()` (`SM-R2`)
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getBrokenCommaMap } from './compliance.mjs';
import { stateRoot } from './config.mjs';
import { resolveAccountIdentity } from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

const HEX24_RE = /^[0-9a-f]{24}$/i;
const EMOJI_TAG_RE = /\[[^[\]]{1,12}R?\]/g;
const AI_TWIN_MARKER_RE = /AI\s*数字分身/i;
const ROBOTIC_PREFIX_RE = /[[【]\s*(?:系统)?自动回复\s*[\]】]/;
const TRUNCATED_COPY_RE = /(?:发出人类首份\d+题|第\d+题|发明出|催生出|写下了|提出了|发现了|揭示了|证明了)。/g;

const BANNED_FLIPPANT_PHRASES = Object.freeze([
  '抱抱你', '抱抱~', '抱抱！', '抱抱，', '先抱抱',
  '亲爱的', '宝子', '集美', '宝宝', '么么哒', '乖乖',
]);

const MEDICAL_SPAM_PATTERNS = [
  /二度.{0,6}(?:脱锤|脱垂|膨出).{0,18}(?:在家|自己|保守|躺\d+分钟).{0,12}(?:提上去|上去|恢复|好了)/,
  /(?:0免赔|零免赔).{0,16}医疗险|等待期.{0,12}(?:手术|报销)/,
  /清理自身病毒三个月就好了/,
  /(?:发你名片|小窗私|私信你了|加薇|加v)/i,
  /非蠢即壞|果斷滑走/,
];

const TA_LOW_QUALITY_PATTERNS = [
  /伪史|虚构历史|连文物都拿不出来|谢里曼.{0,20}造假|1870年以前的照片|侮辱你的智商/,
  /已举报|ai假图|一眼ai|纯ai图|毫无意义|非常无聊/i,
  /小鹿足迹|足迹护照|看看我吧/,
  /(?:发你名片|小窗私|私信你了|加薇|加v)/i,
  /非蠢即壞|果斷滑走/,
];

const GRATITUDE_EXACT = new Set([
  '谢谢', '谢谢您', '谢谢医生', '谢谢老师', '谢谢博主', '谢谢科普',
  '感谢科普', '感谢分享', '非常感谢', '太感谢了', '原来是这样感谢科普',
  '讲的很细', '讲的真详细', '讲得很细', '讲得真详细', '讲得真好',
  '讲得很清楚', '很有帮助', '受益匪浅',
]);

const GRATITUDE_SUBSTRINGS = ['谢谢您', '谢谢科普', '感谢科普', '非常感谢', '太感谢', '救了我的大命'];
const ULTRA_SHORT_NOISE_EXACT = new Set(['学习了', '收藏了', '已收藏', '赞', '马住', '蹲', '扎针', 'rf', '我喜欢', '巴特罗太夯了']);

const PROSODY_OR_TYPO_BUG_KEYWORDS = [
  '断句', '停顿', '卡顿', '喘气', '断气', '断词', '劈词', '读音', '发音',
  '念错', '读错', '念成', '读成', '多音字', '错别字', '错字', '别字',
  '字幕错', '字幕断', '字幕有错', '字幕少', '漏字', '吞字', '跳字',
  '配音怪', '配音有问题', '（zhe）', '(zhe)', '黏着',
];

const P1_CLINICAL_KEYWORDS = [
  '复发', '副作用', '突变', 'v600e', '16,000', '16000', '早搏', '刚确诊',
  '哭了', '直不起来腰', '剧痛', '黑便', '呕血', '呼吸困难', '间隔不够',
  '钙卫蛋白', '炎症性肠', '焦虑', '抑郁',
];

const P2_CLINICAL_QUESTION_MARKERS = [
  '?', '？', '请问', '怎么', '怎么办', '多久', '要不要', '有必要',
  '可以吗', '能吃吗', '偏高', '偏低', '有关联吗', '有途径', '基因检测',
  '疫苗', '预防针', '忌口', '为什么医院', '但是',
];

const TA_TECH_OR_BUG_KEYWORDS = [
  ...PROSODY_OR_TYPO_BUG_KEYWORDS,
  'app名字', '什么app', 'flighty', 'esim', 'euicc', '无线 adb', 'adb', '开源', '代码', '手搓', '数字分身',
];

const TA_ANTHROPOLOGY_QA_MARKERS = [
  '?', '？', '请问', '好奇', '为什么', '怎么', '有什么建议',
  '宝钞', '免税', '没有广播', '赶不上飞机', '米拉之家', '巴特罗', '航程', '英文也改一下', '员工餐',
];

const TA_COURTESY_KEYWORDS = ['万事顺意', '太牛逼', '好棒', '谢谢科普', '感谢科普', '感谢分享', '讲得真好'];
const PRO_PEER_P1_KEYWORDS = ['指南', 'nccn', 'esmo', 'csco', '界值', '非劣效', '亚组', '停药', 'eudka', '误吸', '泄漏', 'tripod', '校准', '勘误', '文献', 'doi'];
const PRO_PEER_QA_MARKERS = ['?', '？', '请教', '请问', '同行', '查房', '科里', '样本量', '终点', '外部验证', '队列', '批次效应'];

export const VALID_RECEIPT_STATES = new Set(['verified', 'already_replied', 'comment_not_found', 'security_block', 'comment_muted', 'deferred_hold', 'failed']);
export const TERMINAL_VERIFIED_STATES = new Set(['verified', 'already_replied']);

export function resolveCommentPersona(accountInput, explicitPersona = '') {
  if (explicitPersona) return explicitPersona;
  const raw = String(accountInput || '').trim().toLowerCase();
  if (raw === 'ai-digital-twin-humanities' || raw === 'anthropologist' || raw.includes('anthropolog') || raw.includes('humanities')) {
    return 'ai-digital-twin-humanities';
  }
  if (raw === 'clinical-peer' || raw === 'clinician' || raw.includes('clinician')) {
    return 'clinical-peer';
  }
  return 'medical-humanism';
}

export function isReplyHoldActive(accountPolicy = {}, nowMs = Date.now()) {
  const holdRaw = String(
    accountPolicy?.comment_reply_hold_until
    || accountPolicy?.commentReplyHoldUntil
    || accountPolicy?.hold_until
    || accountPolicy?.platforms?.xiaohongshu?.comment_reply_hold_until
    || '',
  ).trim();
  if (!holdRaw) return { active: false, holdUntil: null, reason: '' };
  const parsed = Date.parse(holdRaw.includes('T') ? holdRaw : `${holdRaw}T23:59:59+08:00`);
  if (!Number.isFinite(parsed)) return { active: false, holdUntil: holdRaw, reason: '' };
  return {
    active: nowMs < parsed,
    holdUntil: holdRaw,
    reason: String(
      accountPolicy?.comment_reply_hold_reason
      || accountPolicy?.hold_reason
      || accountPolicy?.platforms?.xiaohongshu?.comment_reply_hold_reason
      || 'comment_reply_hold_active',
    ),
  };
}

export async function archiveDeferredComments(backlogPath, items = [], { accountId = '', holdUntil = null, reason = 'comment_reply_hold_active' } = {}) {
  const targetPath = path.resolve(backlogPath);
  let doc = { schema: 'rednote.deferred_comment_replies.v1', account_id: accountId, hold_until: holdUntil, updated_at: '', items: [] };
  try {
    const prev = JSON.parse(await fsp.readFile(targetPath, 'utf8'));
    if (prev && typeof prev === 'object') doc = { ...doc, ...prev, items: Array.isArray(prev.items) ? prev.items : [] };
  } catch {}
  const existingKeys = new Set(doc.items.map((x) => `${x.note_id || ''}:${x.comment_id || ''}`));
  let added = 0;
  for (const it of items) {
    const key = `${it.note_id || ''}:${it.comment_id || ''}`;
    if (!it.comment_id || existingKeys.has(key)) continue;
    existingKeys.add(key);
    doc.items.push({ ...it, deferred_status: 'deferred_hold', deferred_reason: reason, hold_until: holdUntil, archived_at: new Date().toISOString() });
    added += 1;
  }
  doc.hold_until = holdUntil || doc.hold_until;
  doc.updated_at = new Date().toISOString();
  await atomicWriteJsonFile(targetPath, doc);
  return { ok: true, backlogPath: targetPath, added, totalDeferred: doc.items.length };
}

export function stripXhsEmotes(text) {
  return String(text || '').replace(EMOJI_TAG_RE, '').trim();
}

export function pickDefaultSnippet(commentContent) {
  const cleaned = stripXhsEmotes(commentContent).replaceAll('@点点', '').trim();
  const clauses = cleaned.split(/[，。！？!?…\n]+/).map((c) => c.trim()).filter((c) => c.length >= 2);
  const target = clauses[0] || cleaned;
  return [...target].slice(0, 14).join('');
}

export function classifyComment(content, targetComment = '', accountInput = 'medical-humanism') {
  const persona = resolveCommentPersona(accountInput);
  const raw = String(content || '').trim();
  const cleaned = stripXhsEmotes(raw);
  const normPunct = cleaned.replace(/[。！!～~，,、.\s…]+/g, '');

  if (!cleaned) {
    return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '纯表情符号或图片' };
  }
  if (raw.includes('@点点') || raw === 'ai回复已生成' || String(targetComment || '').trim().endsWith('@点点')) {
    return { category: 'ignore_ai_bot', priority: 'IGNORE', reason: '@点点 AI摘要指令或自动回复' };
  }

  const lowered = cleaned.toLowerCase();

  if (persona === 'ai-digital-twin-humanities') {
    if (TA_LOW_QUALITY_PATTERNS.some((p) => p.test(raw))) {
      return { category: 'flag_low_quality_or_spam', priority: 'SPAM', reason: '伪史论引战、情绪杠精或竞品导流软广，静默忽略' };
    }
    if (PROSODY_OR_TYPO_BUG_KEYWORDS.some((k) => lowered.includes(k))) {
      return { category: 'P1_prosody_or_typo_bug', priority: 'P1', reason: '读者指出断句/停顿/读音/字幕或错别字问题，需主动诊断单集字幕与文案' };
    }
    if (ULTRA_SHORT_NOISE_EXACT.has(normPunct.toLowerCase()) || ([...normPunct].length <= 2 && !raw.includes('?') && !raw.includes('？'))) {
      return { category: 'ignore_noise_or_short', priority: 'IGNORE', reason: '超短语气词或泛泛感叹' };
    }
    if (targetComment && !['app名字', 'flighty', 'esim'].some((k) => lowered.includes(k))) {
      return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '读者楼中楼互动，无需打扰' };
    }
    if (TA_TECH_OR_BUG_KEYWORDS.some((k) => lowered.includes(k))) {
      return { category: 'P1_tech_or_bug_catch', priority: 'P1', reason: '发音/事实捉虫反馈或自研AI工具/硬件技术提问' };
    }
    if (TA_COURTESY_KEYWORDS.some((k) => lowered.includes(k)) && [...normPunct].length <= 16 && !raw.includes('?') && !raw.includes('？')) {
      return { category: 'C1_reader_blessing_or_praise', priority: 'C1', reason: '读者善意祝福或真诚肯定（AI数字分身简短致谢）' };
    }
    if (TA_ANTHROPOLOGY_QA_MARKERS.some((m) => lowered.includes(m))) {
      return { category: 'P2_anthropology_or_field_qa', priority: 'P2', reason: '历史考据追问、跨文化空间观察或学术咨询' };
    }
    return { category: 'ignore_casual_remark', priority: 'IGNORE', reason: '一般性随感吐槽' };
  }

  if (MEDICAL_SPAM_PATTERNS.some((p) => p.test(raw))) {
    return { category: 'flag_suspected_spam', priority: 'SPAM', reason: '疑似同质化医疗/保险引流软广或异常刷屏' };
  }
  if (PROSODY_OR_TYPO_BUG_KEYWORDS.some((k) => lowered.includes(k))) {
    return { category: 'P1_prosody_or_typo_bug', priority: 'P1', reason: '读者指出断句/停顿/读音/字幕或错别字问题，需主动诊断单集字幕与文案' };
  }

  if (persona === 'clinical-peer') {
    if (targetComment && !['博主', '医生', '老师', 'dr.咩', 'dr咩', '请教博主', '请问医生', '请问老师'].some((k) => lowered.includes(k))) {
      return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '读者楼中楼互动或追问病友，无需打扰' };
    }
    if (GRATITUDE_EXACT.has(normPunct) || ([...normPunct].length <= 14 && GRATITUDE_SUBSTRINGS.some((g) => cleaned.includes(g)))) {
      return { category: 'C1_peer_appreciation', priority: 'C1', reason: '临床或科研同行正向肯定' };
    }
    if (ULTRA_SHORT_NOISE_EXACT.has(normPunct.toLowerCase()) || [...normPunct].length <= 2) {
      return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '超短语气词或纯收藏打卡' };
    }
    if (PRO_PEER_P1_KEYWORDS.some((k) => lowered.includes(k))) {
      return { category: 'P1_guideline_or_methodology_discussion', priority: 'P1', reason: '同行围绕指南推荐、RCT统计设计或AI外部验证的学术探讨' };
    }
    if (PRO_PEER_QA_MARKERS.some((m) => lowered.includes(m)) || P2_CLINICAL_QUESTION_MARKERS.some((m) => lowered.includes(m))) {
      return { category: 'P2_peer_clinical_or_patient_boundary_qa', priority: 'P2', reason: '临床实践追问或跨科方法学咨询' };
    }
    return { category: 'P3_clinical_practice_note', priority: 'P3', reason: '同行临床查房或科研实践经验补充' };
  }

  if (GRATITUDE_EXACT.has(normPunct) || ([...normPunct].length <= 14 && GRATITUDE_SUBSTRINGS.some((g) => cleaned.includes(g)))) {
    return { category: 'C1_patient_gratitude', priority: 'C1', reason: '患者或家属诚意致谢与正向肯定' };
  }
  if (ULTRA_SHORT_NOISE_EXACT.has(normPunct.toLowerCase()) || [...normPunct].length <= 2) {
    return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '超短语气词或纯收藏打卡' };
  }
  if (P1_CLINICAL_KEYWORDS.some((k) => lowered.includes(k))) {
    if (targetComment && !['?', '？', '请问', '怎么'].some((q) => lowered.includes(q))) {
      return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼经历互助交流' };
    }
    return { category: 'P1_high_clinical_priority', priority: 'P1', reason: '涉及疾病复发、高负荷指标、药物不良反应或新确诊重度困扰' };
  }
  if (P2_CLINICAL_QUESTION_MARKERS.some((m) => lowered.includes(m))) {
    if (targetComment && [...cleaned].length < 20 && !['基因检测', '疫苗', '请问'].some((k) => lowered.includes(k))) {
      return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼简短追问' };
    }
    return { category: 'P2_clinical_qa', priority: 'P2', reason: '明确医学咨询、检查解读或术后随访' };
  }
  if (targetComment) return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼互动' };
  return { category: 'P3_experience_or_followup', priority: 'P3', reason: '患者真实就医经历分享或随访感受' };
}

function parseSrtBlocks(srtText) {
  const blocks = [];
  for (const rawBlock of String(srtText || '').trim().split(/\r?\n\s*\r?\n/)) {
    const lines = rawBlock.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx < 0) continue;
    const cueNumber = tsIdx > 0 && /^\d+$/.test(lines[0]) ? Number(lines[0]) : blocks.length + 1;
    const text = lines.slice(tsIdx + 1).join('\n').trim();
    if (text) blocks.push({ cue_number: cueNumber, timestamp: lines[tsIdx], text });
  }
  return blocks;
}

export async function diagnoseEpisodeProsodyAndTypos({
  account = 'medical-humanism',
  brandRules = null,
  noteId = '',
  noteTitle = '',
  bundleDir = '',
  srtPath = '',
  copyPath = '',
  narrationPath = '',
} = {}) {
  const brokenCommaMap = getBrokenCommaMap();
  const brokenCommaKeys = Object.keys(brokenCommaMap);
  const cleanWords = brokenCommaKeys.map((k) => brokenCommaMap[k]).filter((w) => w && w.length >= 2);

  const envBrandRules = (() => {
    if (brandRules && typeof brandRules === 'object') return brandRules;
    try { return process.env.OPL_BRAND_RULES_JSON ? JSON.parse(process.env.OPL_BRAND_RULES_JSON) : {}; } catch { return {}; }
  })();
  const bannedBrandTerms = Array.isArray(envBrandRules.forbidden_aliases) ? envBrandRules.forbidden_aliases.filter(Boolean) : [];
  const spacedBrandPatterns = (Array.isArray(envBrandRules.spaced_brand_patterns) ? envBrandRules.spaced_brand_patterns : [])
    .map((p) => { try { return new RegExp(p, 'i'); } catch { return null; } }).filter(Boolean);
  const resolvedSrt = srtPath || (bundleDir ? path.join(bundleDir, 'subtitles.srt') : '');
  const resolvedCopy = copyPath || (bundleDir ? path.join(bundleDir, '小红书文案.txt') : '');
  const srtMidWordCommas = [];
  const srtCrossCueSplits = [];
  const vocativeRisks = [];
  const copyIssues = [];
  let inspectedAny = false;

  if (narrationPath) {
    try {
      const ndoc = JSON.parse(await fsp.readFile(path.resolve(narrationPath), 'utf8'));
      inspectedAny = true;
      for (const beat of (ndoc?.beats || [])) {
        const txt = String(beat?.text || '');
        const tts = String(beat?.tts_text || txt);
        for (const bad of brokenCommaKeys) {
          if (txt.includes(bad)) srtMidWordCommas.push({ source: `narration:${beat.id || 'beat'}`, word: brokenCommaMap[bad], snippet: bad });
        }
        for (const term of bannedBrandTerms) {
          if (txt.includes(term) || tts.includes(term)) {
            vocativeRisks.push({ source: `narration:${beat.id || 'beat'}`, kind: 'banned_brand_alias', term, snippet: txt.slice(0, 36) });
          }
        }
        for (const rePat of spacedBrandPatterns) {
          if (rePat.test(tts)) {
            vocativeRisks.push({ source: `narration:${beat.id || 'beat'}`, kind: 'spaced_brand_pause_risk', snippet: tts.slice(0, 40) });
          }
        }
      }
    } catch {}
  }

  if (resolvedSrt) {
    try {
      const srtRaw = await fsp.readFile(path.resolve(resolvedSrt), 'utf8');
      inspectedAny = true;
      const blocks = parseSrtBlocks(srtRaw);
      for (let i = 0; i < blocks.length; i += 1) {
        const blk = blocks[i];
        for (const bad of brokenCommaKeys) {
          if (blk.text.includes(bad)) {
            srtMidWordCommas.push({ cue: blk.cue_number, timestamp: blk.timestamp, word: brokenCommaMap[bad], snippet: blk.text });
          }
        }
        for (const term of bannedBrandTerms) {
          if (blk.text.includes(term)) {
            vocativeRisks.push({ source: `subtitles.srt#${blk.cue_number}`, kind: 'banned_brand_alias', term, snippet: blk.text });
          }
        }
        if (i + 1 < blocks.length) {
          const nextBlk = blocks[i + 1];
          const boundary = `${blk.text.slice(-3)}${nextBlk.text.slice(0, 3)}`;
          for (const w of cleanWords) {
            if (!blk.text.includes(w) && !nextBlk.text.includes(w) && boundary.includes(w)) {
              srtCrossCueSplits.push({
                cues: [blk.cue_number, nextBlk.cue_number],
                word: w,
                snippet: `${blk.text} / ${nextBlk.text}`,
              });
              break;
            }
          }
        }
      }
    } catch {}
  }

  if (resolvedCopy) {
    try {
      const copyTxt = await fsp.readFile(path.resolve(resolvedCopy), 'utf8');
      inspectedAny = true;
      for (const term of bannedBrandTerms) {
        if (copyTxt.includes(term)) {
          copyIssues.push({ kind: 'banned_brand_alias', term, snippet: `文案含禁用品牌别称“${term}”` });
        }
      }
      for (const m of copyTxt.matchAll(TRUNCATED_COPY_RE)) {
        copyIssues.push({ kind: 'truncated_sentence', snippet: m[0] });
      }
    } catch {}
  }

  const defectCount = srtMidWordCommas.length + srtCrossCueSplits.length + vocativeRisks.length + copyIssues.length;
  const needsRevoice = srtMidWordCommas.length > 0 || srtCrossCueSplits.length > 0 || vocativeRisks.length > 0;

  return {
    ok: true,
    kind: 'patient_comment_diagnosis',
    matched: inspectedAny,
    account: resolveCommentPersona(account),
    note_id: noteId,
    title: noteTitle,
    defect_count: defectCount,
    needs_revoice_and_reseal: needsRevoice,
    srt_mid_word_commas: srtMidWordCommas,
    srt_cross_cue_splits: srtCrossCueSplits,
    vocative_honorific_risks: vocativeRisks,
    copy_issues: copyIssues,
  };
}

export function validateReplyPlan(planDoc, { account = '' } = {}) {
  const inferred = account || (planDoc && typeof planDoc === 'object' && !Array.isArray(planDoc) ? planDoc.account_id || planDoc.account : '') || 'medical-humanism';
  const persona = resolveCommentPersona(inferred);
  const items = Array.isArray(planDoc) ? planDoc : planDoc?.items;
  const MAX_PLAN_ITEMS = 500;
  if (!Array.isArray(items) || !items.length || items.length > MAX_PLAN_ITEMS) {
    throw new Error(`Reply plan must contain 1..${MAX_PLAN_ITEMS} items`);
  }

  const seenLabels = new Set();
  const seenTargets = new Set();
  const validated = [];

  for (let idx = 0; idx < items.length; idx += 1) {
    const it = items[idx];
    if (!it || typeof it !== 'object') throw new Error(`Item #${idx + 1} must be an object`);
    const label = String(it.label || `ITEM-${String(idx + 1).padStart(2, '0')}`).trim();
    if (seenLabels.has(label)) throw new Error(`Duplicate label in reply plan: ${label}`);
    if (seenLabels.size >= MAX_PLAN_ITEMS) seenLabels.delete(seenLabels.values().next().value);
    seenLabels.add(label);

    const prio = String(it.priority || label.split('-')[0]).trim().toUpperCase();
    const noteId = String(it.note_id || it.noteId || '').trim().toLowerCase();
    const commentId = String(it.comment_id || it.commentId || '').trim().toLowerCase();
    const xsecToken = String(it.xsec_token || it.xsecToken || '').trim();
    const snippet = String(it.expected_snippet || it.expectedSnippet || '').trim();
    const replyText = String(it.reply_text || it.replyText || '').trim();

    if (!HEX24_RE.test(noteId)) throw new Error(`[${label}] Invalid 24-hex note_id: ${noteId}`);
    if (!HEX24_RE.test(commentId)) throw new Error(`[${label}] Invalid 24-hex comment_id: ${commentId}`);
    if (!xsecToken) throw new Error(`[${label}] Missing xsec_token required for signed note navigation`);
    if ([...snippet].length < 2) throw new Error(`[${label}] expected_snippet must be >= 2 chars`);

    const tKey = `${noteId}:${commentId}`;
    if (seenTargets.has(tKey)) throw new Error(`[${label}] Duplicate target (${tKey})`);
    if (seenTargets.size >= MAX_PLAN_ITEMS) seenTargets.delete(seenTargets.values().next().value);
    seenTargets.add(tKey);

    const minLen = prio === 'C1' ? 12 : 15;
    const rLen = [...replyText].length;
    if (rLen < minLen || rLen > 280) {
      throw new Error(`[${label}] reply_text length ${rLen} outside bounds [${minLen}, 280]`);
    }
    for (const banned of BANNED_FLIPPANT_PHRASES) {
      if (replyText.includes(banned)) {
        throw new Error(`[${label}] reply_text contains banned flippant phrase "${banned}"`);
      }
    }
    if (/(?:^|[，。！？\s])抱抱(?:[，。！？\s]|$)/.test(replyText)) {
      throw new Error(`[${label}] reply_text contains standalone '抱抱'`);
    }
    if (ROBOTIC_PREFIX_RE.test(replyText)) {
      throw new Error(`[${label}] reply_text uses robotic '[自动回复]' tag`);
    }
    if (persona === 'ai-digital-twin-humanities') {
      if (!AI_TWIN_MARKER_RE.test(replyText)) {
        throw new Error(`[${label}] ai-digital-twin-humanities replies must explicitly disclose 'AI数字分身' identity`);
      }
    } else if (AI_TWIN_MARKER_RE.test(replyText) || replyText.includes('数字分身')) {
      throw new Error(`[${label}] ${persona} clinical/humanism replies must NOT mention AI digital twin`);
    }

    validated.push({
      label,
      priority: prio,
      note_id: noteId,
      xsec_token: xsecToken,
      note_title: String(it.note_title || it.noteTitle || ''),
      comment_id: commentId,
      target_author: String(it.target_author || it.targetAuthor || ''),
      expected_snippet: snippet,
      reply_text: replyText,
    });
  }
  return validated;
}

export function mergeReceiptMonotonic(existingMap, incoming) {
  const label = String(incoming?.label || '').trim();
  const status = String(incoming?.status || '').trim();
  if (!label || !VALID_RECEIPT_STATES.has(status)) {
    throw new Error(`Invalid receipt label="${label}" or status="${status}"`);
  }
  const prev = existingMap.get(label);
  if (prev && TERMINAL_VERIFIED_STATES.has(prev.status)) {
    return false;
  }
  existingMap.set(label, incoming);
  return true;
}

export async function runPatientCommentAudit(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || '');
  const persona = resolveCommentPersona(ident.accountId);
  const pages = Math.min(15, Math.max(1, Number(options.pages) || 6));
  const sinceHours = Number(options.sinceHours || 0);
  const cutoffTs = sinceHours > 0 ? Math.floor(Date.now() / 1000 - sinceHours * 3600) : 0;

  const mentions = await controller.commentsMentions(ident.alias, {
    pages,
    window: options.window || 'background',
  });
  const items = Array.isArray(mentions?.items) ? mentions.items : [];
  const bucketCounts = {};
  const candidates = [];
  const spamFlagged = [];
  const MAX_SEEN_COMMENTS = 10_000;
  const seenCids = new Set();

  for (const it of items) {
    const cid = String(it?.comment_id || '').trim();
    if (!cid || seenCids.has(cid)) continue;
    if (seenCids.size >= MAX_SEEN_COMMENTS) seenCids.delete(seenCids.values().next().value);
    seenCids.add(cid);
    const ts = Number(it.timestamp || 0);
    if (cutoffTs > 0 && ts > 1_000_000_000 && ts < cutoffTs) continue;
    const cls = classifyComment(it.comment_content || '', it.target_comment || '', persona);
    bucketCounts[cls.category] = (bucketCounts[cls.category] || 0) + 1;
    const enriched = { ...it, ...cls };
    if (cls.priority === 'SPAM') spamFlagged.push(enriched);
    else if (['P1', 'P2', 'P3', 'C1'].includes(cls.priority) && it.note_xsec_token) candidates.push(enriched);
  }

  let actionable = candidates;
  let alreadyReplied = 0;
  let deletedOrMissing = 0;

  if (options.verifyLive !== false && candidates.length) {
    const byNote = new Map();
    for (const c of candidates) {
      if (!byNote.has(c.note_id)) {
        byNote.set(c.note_id, {
          note_id: c.note_id,
          xsec_token: c.note_xsec_token,
          note_title: c.note_title,
          comment_ids: [],
        });
      }
      byNote.get(c.note_id).comment_ids.push(c.comment_id);
    }
    const verifiedRes = await controller.commentsVerify(ident.alias, {
      targets: [...byNote.values()],
      window: options.window || 'background',
    });
    const liveMap = new Map();
    for (const vn of (verifiedRes?.notes || [])) {
      for (const [cid, cmeta] of Object.entries(vn?.comments || {})) {
        liveMap.set(cid, cmeta);
      }
    }
    actionable = [];
    for (const c of candidates) {
      const lmeta = liveMap.get(c.comment_id);
      if (!lmeta || !lmeta.live) { deletedOrMissing += 1; continue; }
      if (lmeta.creator_replied) { alreadyReplied += 1; continue; }
      c.target_author = lmeta.author || '';
      actionable.push(c);
    }
  }

  const prioRank = { P1: 0, P2: 1, C1: 2, P3: 3 };
  actionable.sort((a, b) => (prioRank[a.priority] ?? 9) - (prioRank[b.priority] ?? 9) || Number(b.timestamp || 0) - Number(a.timestamp || 0));

  const draftItems = actionable.map((c, idx) => ({
    label: `${c.priority}-${String(idx + 1).padStart(2, '0')}`,
    priority: c.priority,
    category: c.category,
    triage_reason: c.reason,
    note_id: c.note_id,
    xsec_token: c.note_xsec_token,
    note_title: c.note_title,
    comment_id: c.comment_id,
    target_author: c.target_author || '',
    comment_content: c.comment_content,
    expected_snippet: pickDefaultSnippet(c.comment_content),
    reply_text: '',
  }));

  const report = {
    ok: true,
    kind: 'patient_comment',
    schema: 'rednote.patient_comment_triage.v1',
    account_id: ident.accountId,
    alias: ident.alias,
    persona,
    audited_at: new Date().toISOString(),
    summary: {
      owned_note_notifications_scanned: seenCids.size,
      by_category: bucketCounts,
      candidates_before_live_check: candidates.length,
      already_replied_by_creator: alreadyReplied,
      deleted_or_filtered_by_platform: deletedOrMissing,
      unreplied_actionable_count: draftItems.length,
      suspected_spam_or_low_quality: spamFlagged.length,
    },
    items: draftItems,
  };

  if (options.outFile) {
    await atomicWriteJsonFile(path.resolve(options.outFile), report);
  }
  return report;
}

export async function runPatientCommentApply(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || '');
  const defaultDeferredPath = options.deferredBacklogPath
    ? path.resolve(options.deferredBacklogPath)
    : path.join(stateRoot(), 'deferred', `patient-comments-${ident.alias}-deferred.json`);
  let effectivePolicy = options.accountPolicy || null;
  if (!effectivePolicy && !options.dryRun) {
    try {
      effectivePolicy = JSON.parse(await fsp.readFile(defaultDeferredPath, 'utf8'));
    } catch {}
  }
  const holdCheck = isReplyHoldActive(effectivePolicy || {});
  if (holdCheck.active && !options.dryRun) {
    const planInput = options.plan;
    const planDoc = typeof planInput === 'string'
      ? JSON.parse(await fsp.readFile(path.resolve(planInput), 'utf8'))
      : planInput;
    const validatedHoldItems = validateReplyPlan(planDoc, { account: ident.accountId });
    const archived = await archiveDeferredComments(defaultDeferredPath, validatedHoldItems, {
      accountId: ident.accountId,
      holdUntil: holdCheck.holdUntil,
      reason: holdCheck.reason,
    });
    return {
      ok: true,
      kind: 'patient_comment',
      status: 'deferred_hold',
      account_id: ident.accountId,
      alias: ident.alias,
      hold_until: holdCheck.holdUntil,
      reason: holdCheck.reason,
      deferred_count: validatedHoldItems.length,
      archived,
    };
  }
  const planInput = options.plan;
  const planDoc = typeof planInput === 'string'
    ? JSON.parse(await fsp.readFile(path.resolve(planInput), 'utf8'))
    : planInput;
  const validated = validateReplyPlan(planDoc, { account: ident.accountId });

  if (options.dryRun) {
    return {
      ok: true,
      kind: 'patient_comment',
      dryRun: true,
      account_id: ident.accountId,
      alias: ident.alias,
      validated_count: validated.length,
    };
  }

  const receiptsPath = options.receiptsFile
    ? path.resolve(options.receiptsFile)
    : (typeof planInput === 'string'
      ? `${path.resolve(planInput)}.receipts.json`
      : path.join(stateRoot(), 'receipts', `patient-comments-${ident.alias}.receipts.json`));

  const lockPath = path.join(stateRoot(), 'locks', `comment-care-${ident.alias}.flock`);
  return withKernelFlock(lockPath, { nonBlocking: true, ownerTag: `comment-care:${ident.alias}` }, async () => {
    const existingMap = new Map();
    try {
      const prev = JSON.parse(await fsp.readFile(receiptsPath, 'utf8'));
      for (const r of (prev?.receipts || [])) mergeReceiptMonotonic(existingMap, r);
    } catch {}

    const pending = validated.filter((it) =>
      (!options.onlyLabel || it.label === options.onlyLabel)
      && !TERMINAL_VERIFIED_STATES.has(existingMap.get(it.label)?.status),
    );
    if (!pending.length) {
      return {
        ok: true,
        kind: 'patient_comment',
        status: 'all_already_verified',
        verified_total: existingMap.size,
        receipts: receiptsPath,
      };
    }

    const replyRes = await controller.commentsReply(ident.alias, {
      plan: pending,
      onlyLabel: options.onlyLabel || '',
      window: options.window || 'foreground',
    });
    for (const r of (replyRes?.receipts || [])) {
      if (r && typeof r === 'object') mergeReceiptMonotonic(existingMap, r);
    }
    await atomicWriteJsonFile(receiptsPath, {
      schema: 'rednote.patient_comment_reply_receipts.v1',
      account_id: ident.accountId,
      alias: ident.alias,
      updated_at: new Date().toISOString(),
      receipts: [...existingMap.values()],
    });

    const counts = {};
    for (const r of existingMap.values()) {
      counts[r.status] = (counts[r.status] || 0) + 1;
    }
    const mutedReceipt = [...existingMap.values()].find((r) => r.status === 'comment_muted');
    if (mutedReceipt) {
      const muteCode = mutedReceipt.detail?.apiCode ?? 10001;
      const muteMessage = String(mutedReceipt.detail?.apiMsg || mutedReceipt.detail?.toastText || '因违反社区规范被禁言').trim();
      const unverifiedItems = pending.filter((it) => !TERMINAL_VERIFIED_STATES.has(existingMap.get(it.label)?.status));
      const deferredTarget = options.deferredBacklogPath
        ? path.resolve(options.deferredBacklogPath)
        : path.join(stateRoot(), 'deferred', `patient-comments-${ident.alias}-deferred.json`);
      const archived = await archiveDeferredComments(deferredTarget, unverifiedItems, {
        accountId: ident.accountId,
        reason: `${muteMessage} (code=${muteCode})`,
      });
      return {
        ok: true,
        kind: 'patient_comment',
        status: 'deferred_muted',
        account_id: ident.accountId,
        alias: ident.alias,
        mute_code: muteCode,
        mute_message: muteMessage,
        deferred_count: unverifiedItems.length,
        archived,
        status_counts: counts,
        receipts: receiptsPath,
      };
    }
    const ok = !counts.failed && !counts.security_block;
    return {
      ok,
      kind: 'patient_comment',
      account_id: ident.accountId,
      alias: ident.alias,
      status_counts: counts,
      receipts: receiptsPath,
    };
  });
}
