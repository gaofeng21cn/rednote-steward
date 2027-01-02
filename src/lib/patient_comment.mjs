import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getBrokenCommaMap } from './compliance.mjs';
import { stateRoot } from './config.mjs';
import { resolveAccountIdentity } from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

const HEX24_RE = /^[0-9a-f]{24}$/i;
const EMOJI_TAG_RE = /\[[^[\]]{1,12}R?\]/g;
const AI_TWIN_RE = /AI\s*数字分身/i;
const ROBOTIC_RE = /[[【]\s*(?:系统)?自动回复\s*[\]】]/;
const TRUNCATED_RE = /(?:发出人类首份\d+题|第\d+题|发明出|催生出|写下了|提出了|发现了|揭示了|证明了)。/g;
const BANNED_FLIPPANT = ['抱抱你', '抱抱~', '抱抱！', '抱抱，', '先抱抱', '亲爱的', '宝子', '集美', '宝宝', '么么哒', '乖乖'];
const MED_SPAM = [/二度.{0,6}(?:脱锤|脱垂|膨出).{0,18}(?:在家|自己|保守|躺\d+分钟).{0,12}(?:提上去|上去|恢复|好了)/, /(?:0免赔|零免赔).{0,16}医疗险|等待期.{0,12}(?:手术|报销)/, /清理自身病毒三个月就好了/, /(?:发你名片|小窗私|私信你了|加薇|加v)/i, /非蠢即壞|果斷滑走/];
const TA_SPAM = [/伪史|虚构历史|连文物都拿不出来|谢里曼.{0,20}造假|1870年以前的照片|侮辱你的智商/, /已举报|ai假图|一眼ai|纯ai图|毫无意义|非常无聊/i, /小鹿足迹|足迹护照|看看我吧/, /(?:发你名片|小窗私|私信你了|加薇|加v)/i, /非蠢即壞|果斷滑走/];
const GRAT_EXACT = new Set(['谢谢', '谢谢您', '谢谢医生', '谢谢老师', '谢谢博主', '谢谢科普', '感谢科普', '感谢分享', '非常感谢', '太感谢了', '原来是这样感谢科普', '讲的很细', '讲的真详细', '讲得很细', '讲得真详细', '讲得真好', '讲得很清楚', '很有帮助', '受益匪浅']);
const GRAT_SUB = ['谢谢您', '谢谢科普', '感谢科普', '非常感谢', '太感谢', '救了我的大命'];
const SHORT_NOISE = new Set(['学习了', '收藏了', '已收藏', '赞', '马住', '蹲', '扎针', 'rf', '我喜欢', '巴特罗太夯了']);
const PROSODY_KW = ['断句', '停顿', '卡顿', '喘气', '断气', '断词', '劈词', '读音', '发音', '念错', '读错', '念成', '读成', '多音字', '错别字', '错字', '别字', '字幕错', '字幕断', '字幕有错', '字幕少', '漏字', '吞字', '跳字', '配音怪', '配音有问题', '（zhe）', '(zhe)', '黏着'];
const P1_MED = ['复发', '副作用', '突变', 'v600e', '16,000', '16000', '早搏', '刚确诊', '哭了', '直不起来腰', '剧痛', '黑便', '呕血', '呼吸困难', '间隔不够', '钙卫蛋白', '炎症性肠', '焦虑', '抑郁'];
const P2_MED = ['?', '？', '请问', '怎么', '怎么办', '多久', '要不要', '有必要', '可以吗', '能吃吗', '偏高', '偏低', '有关联吗', '有途径', '基因检测', '疫苗', '预防针', '忌口', '为什么医院', '但是'];
const TA_TECH = [...PROSODY_KW, 'app名字', '什么app', 'flighty', 'esim', 'euicc', '无线 adb', 'adb', '开源', '代码', '手搓', '数字分身'];
const TA_QA = ['?', '？', '请问', '好奇', '为什么', '怎么', '有什么建议', '宝钞', '免税', '没有广播', '赶不上飞机', '米拉之家', '巴特罗', '航程', '英文也改一下', '员工餐'];
const TA_COURTESY = ['万事顺意', '太牛逼', '好棒', '谢谢科普', '感谢科普', '感谢分享', '讲得真好'];
const PRO_P1 = ['指南', 'nccn', 'esmo', 'csco', '界值', '非劣效', '亚组', '停药', 'eudka', '误吸', '泄漏', 'tripod', '校准', '勘误', '文献', 'doi'];
const PRO_QA = ['?', '？', '请教', '请问', '同行', '查房', '科里', '样本量', '终点', '外部验证', '队列', '批次效应'];

export const VALID_RECEIPT_STATES = new Set(['verified', 'already_replied', 'comment_not_found', 'security_block', 'comment_muted', 'deferred_hold', 'failed']);
export const TERMINAL_VERIFIED_STATES = new Set(['verified', 'already_replied']);
export const stripXhsEmotes = (t) => String(t || '').replace(EMOJI_TAG_RE, '').trim();
export const pickDefaultSnippet = (c) => [...(stripXhsEmotes(c).replaceAll('@点点', '').trim().split(/[，。！？!?…\n]+/).map((s) => s.trim()).find((s) => s.length >= 2) || stripXhsEmotes(c))].slice(0, 14).join('');

export function resolveCommentPersona(accountInput, explicit = '') {
  if (explicit) return explicit;
  const raw = String(accountInput || '').trim().toLowerCase();
  return (raw === 'ai-digital-twin-humanities' || raw === 'anthropologist' || raw.includes('anthropolog') || raw.includes('humanities')) ? 'ai-digital-twin-humanities'
    : ((raw === 'clinical-peer' || raw === 'clinician' || raw.includes('clinician')) ? 'clinical-peer' : 'medical-humanism');
}

export function isReplyHoldActive(policy = {}, nowMs = Date.now()) {
  const raw = String(policy?.comment_reply_hold_until || policy?.commentReplyHoldUntil || policy?.hold_until || policy?.platforms?.xiaohongshu?.comment_reply_hold_until || '').trim();
  const ms = raw ? Date.parse(raw.includes('T') ? raw : `${raw}T23:59:59+08:00`) : NaN;
  return { active: Number.isFinite(ms) && nowMs < ms, holdUntil: raw || null, reason: Number.isFinite(ms) ? String(policy?.comment_reply_hold_reason || policy?.hold_reason || policy?.platforms?.xiaohongshu?.comment_reply_hold_reason || 'comment_reply_hold_active') : '' };
}

export async function archiveDeferredComments(backlogPath, items = [], { accountId = '', holdUntil = null, reason = 'comment_reply_hold_active' } = {}) {
  const target = path.resolve(backlogPath);
  let doc = { schema: 'rednote.deferred_comment_replies.v1', account_id: accountId, hold_until: holdUntil, updated_at: '', items: [] };
  try { const p = JSON.parse(await fsp.readFile(target, 'utf8')); if (p && typeof p === 'object') doc = { ...doc, ...p, items: Array.isArray(p.items) ? p.items : [] }; } catch {}
  const keys = new Set(doc.items.map((x) => `${x.note_id || ''}:${x.comment_id || ''}`));
  let added = 0;
  for (const it of items) {
    const k = `${it.note_id || ''}:${it.comment_id || ''}`;
    if (!it.comment_id || keys.has(k)) continue;
    keys.add(k); doc.items.push({ ...it, deferred_status: 'deferred_hold', deferred_reason: reason, hold_until: holdUntil, archived_at: new Date().toISOString() }); added += 1;
  }
  doc.hold_until = holdUntil || doc.hold_until; doc.updated_at = new Date().toISOString();
  await atomicWriteJsonFile(target, doc);
  return { ok: true, backlogPath: target, added, totalDeferred: doc.items.length };
}

export function classifyComment(content, targetComment = '', accountInput = 'medical-humanism') {
  const persona = resolveCommentPersona(accountInput), raw = String(content || '').trim(), clean = stripXhsEmotes(raw);
  const norm = clean.replace(/[。！!～~，,、.\s…]+/g, ''), low = clean.toLowerCase();
  const hasAny = (list) => list.some((k) => low.includes(k)), hasQ = raw.includes('?') || raw.includes('？');
  if (!clean) return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '纯表情符号或图片' };
  if (raw.includes('@点点') || raw === 'ai回复已生成' || String(targetComment || '').trim().endsWith('@点点')) return { category: 'ignore_ai_bot', priority: 'IGNORE', reason: '@点点 AI摘要指令或自动回复' };
  if (persona === 'ai-digital-twin-humanities') {
    if (TA_SPAM.some((p) => p.test(raw))) return { category: 'flag_low_quality_or_spam', priority: 'SPAM', reason: '伪史论引战、情绪杠精或竞品导流软广，静默忽略' };
    if (hasAny(PROSODY_KW)) return { category: 'P1_prosody_or_typo_bug', priority: 'P1', reason: '读者指出断句/停顿/读音/字幕或错别字问题，需主动诊断单集字幕与文案' };
    if (SHORT_NOISE.has(norm.toLowerCase()) || ([...norm].length <= 2 && !hasQ)) return { category: 'ignore_noise_or_short', priority: 'IGNORE', reason: '超短语气词或泛泛感叹' };
    if (targetComment && !hasAny(['app名字', 'flighty', 'esim'])) return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '读者楼中楼互动，无需打扰' };
    if (hasAny(TA_TECH)) return { category: 'P1_tech_or_bug_catch', priority: 'P1', reason: '发音/事实捉虫反馈或自研AI工具/硬件技术提问' };
    if (hasAny(TA_COURTESY) && [...norm].length <= 16 && !hasQ) return { category: 'C1_reader_blessing_or_praise', priority: 'C1', reason: '读者善意祝福或真诚肯定（AI数字分身简短致谢）' };
    if (hasAny(TA_QA)) return { category: 'P2_anthropology_or_field_qa', priority: 'P2', reason: '历史考据追问、跨文化空间观察或学术咨询' };
    return { category: 'ignore_casual_remark', priority: 'IGNORE', reason: '一般性随感吐槽' };
  }
  if (MED_SPAM.some((p) => p.test(raw))) return { category: 'flag_suspected_spam', priority: 'SPAM', reason: '疑似同质化医疗/保险引流软广或异常刷屏' };
  if (hasAny(PROSODY_KW)) return { category: 'P1_prosody_or_typo_bug', priority: 'P1', reason: '读者指出断句/停顿/读音/字幕或错别字问题，需主动诊断单集字幕与文案' };
  const isGrat = GRAT_EXACT.has(norm) || ([...norm].length <= 14 && GRAT_SUB.some((g) => clean.includes(g)));
  if (persona === 'clinical-peer') {
    if (targetComment && !hasAny(['博主', '医生', '老师', 'dr.咩', 'dr咩', '请教博主', '请问医生', '请问老师'])) return { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '读者楼中楼互动或追问病友，无需打扰' };
    if (isGrat) return { category: 'C1_peer_appreciation', priority: 'C1', reason: '临床或科研同行正向肯定' };
    if (SHORT_NOISE.has(norm.toLowerCase()) || [...norm].length <= 2) return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '超短语气词或纯收藏打卡' };
    if (hasAny(PRO_P1)) return { category: 'P1_guideline_or_methodology_discussion', priority: 'P1', reason: '同行围绕指南推荐、RCT统计设计或AI外部验证的学术探讨' };
    if (hasAny(PRO_QA) || hasAny(P2_MED)) return { category: 'P2_peer_clinical_or_patient_boundary_qa', priority: 'P2', reason: '临床实践追问或跨科方法学咨询' };
    return { category: 'P3_clinical_practice_note', priority: 'P3', reason: '同行临床查房或科研实践经验补充' };
  }
  if (isGrat) return { category: 'C1_patient_gratitude', priority: 'C1', reason: '患者或家属诚意致谢与正向肯定' };
  if (SHORT_NOISE.has(norm.toLowerCase()) || [...norm].length <= 2) return { category: 'ignore_courtesy_or_emoji', priority: 'IGNORE', reason: '超短语气词或纯收藏打卡' };
  if (hasAny(P1_MED)) return (targetComment && !hasAny(['?', '？', '请问', '怎么'])) ? { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼经历互助交流' } : { category: 'P1_high_clinical_priority', priority: 'P1', reason: '涉及疾病复发、高负荷指标、药物不良反应或新确诊重度困扰' };
  if (hasAny(P2_MED)) return (targetComment && [...clean].length < 20 && !hasAny(['基因检测', '疫苗', '请问'])) ? { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼简短追问' } : { category: 'P2_clinical_qa', priority: 'P2', reason: '明确医学咨询、检查解读或术后随访' };
  return targetComment ? { category: 'ignore_peer_chat', priority: 'IGNORE', reason: '病友楼中楼互动' } : { category: 'P3_experience_or_followup', priority: 'P3', reason: '患者真实就医经历分享或随访感受' };
}

export async function diagnoseEpisodeProsodyAndTypos({ account = 'medical-humanism', brandRules = null, noteId = '', noteTitle = '', bundleDir = '', srtPath = '', copyPath = '', narrationPath = '' } = {}) {
  const bcMap = getBrokenCommaMap(), bcKeys = Object.keys(bcMap), cleanWords = bcKeys.map((k) => bcMap[k]).filter((w) => w && w.length >= 2);
  let rules = brandRules;
  if (!rules || typeof rules !== 'object') try { rules = process.env.OPL_BRAND_RULES_JSON ? JSON.parse(process.env.OPL_BRAND_RULES_JSON) : {}; } catch { rules = {}; }
  const banned = Array.isArray(rules.forbidden_aliases) ? rules.forbidden_aliases.filter(Boolean) : [];
  const spacedRes = (Array.isArray(rules.spaced_brand_patterns) ? rules.spaced_brand_patterns : []).map((p) => { try { return new RegExp(p, 'i'); } catch { return null; } }).filter(Boolean);
  const srtCommas = [], crossSplits = [], vocative = [], copyIssues = [];
  let matched = false;
  if (narrationPath) try {
    const nd = JSON.parse(await fsp.readFile(path.resolve(narrationPath), 'utf8')); matched = true;
    for (const b of nd?.beats || []) {
      const txt = String(b?.text || ''), tts = String(b?.tts_text || txt), src = `narration:${b.id || 'beat'}`;
      for (const bad of bcKeys) if (txt.includes(bad)) srtCommas.push({ source: src, word: bcMap[bad], snippet: bad });
      for (const t of banned) if (txt.includes(t) || tts.includes(t)) vocative.push({ source: src, kind: 'banned_brand_alias', term: t, snippet: txt.slice(0, 36) });
      for (const re of spacedRes) if (re.test(tts)) vocative.push({ source: src, kind: 'spaced_brand_pause_risk', snippet: tts.slice(0, 40) });
    }
  } catch {}
  const rSrt = srtPath || (bundleDir ? path.join(bundleDir, 'subtitles.srt') : '');
  if (rSrt) try {
    const blocks = (await fsp.readFile(path.resolve(rSrt), 'utf8')).trim().split(/\r?\n\s*\r?\n/).map((raw, i) => {
      const ls = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), ti = ls.findIndex((l) => l.includes('-->'));
      return ti < 0 ? null : { cue: ti > 0 && /^\d+$/.test(ls[0]) ? Number(ls[0]) : i + 1, ts: ls[ti], text: ls.slice(ti + 1).join('\n').trim() };
    }).filter((b) => b?.text);
    matched = true;
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      for (const bad of bcKeys) if (b.text.includes(bad)) srtCommas.push({ cue: b.cue, timestamp: b.ts, word: bcMap[bad], snippet: b.text });
      for (const t of banned) if (b.text.includes(t)) vocative.push({ source: `subtitles.srt#${b.cue}`, kind: 'banned_brand_alias', term: t, snippet: b.text });
      if (i + 1 < blocks.length) {
        const nb = blocks[i + 1], bound = `${b.text.slice(-3)}${nb.text.slice(0, 3)}`;
        const w = cleanWords.find((x) => !b.text.includes(x) && !nb.text.includes(x) && bound.includes(x));
        if (w) crossSplits.push({ cues: [b.cue, nb.cue], word: w, snippet: `${b.text} / ${nb.text}` });
      }
    }
  } catch {}
  const rCopy = copyPath || (bundleDir ? path.join(bundleDir, '小红书文案.txt') : '');
  if (rCopy) try {
    const ct = await fsp.readFile(path.resolve(rCopy), 'utf8'); matched = true;
    for (const t of banned) if (ct.includes(t)) copyIssues.push({ kind: 'banned_brand_alias', term: t, snippet: `文案含禁用品牌别称“${t}”` });
    for (const m of ct.matchAll(TRUNCATED_RE)) copyIssues.push({ kind: 'truncated_sentence', snippet: m[0] });
  } catch {}
  return { ok: true, kind: 'patient_comment_diagnosis', matched, account: resolveCommentPersona(account), note_id: noteId, title: noteTitle, defect_count: srtCommas.length + crossSplits.length + vocative.length + copyIssues.length, needs_revoice_and_reseal: Boolean(srtCommas.length || crossSplits.length || vocative.length), srt_mid_word_commas: srtCommas, srt_cross_cue_splits: crossSplits, vocative_honorific_risks: vocative, copy_issues: copyIssues };
}

export function validateReplyPlan(planDoc, { account = '' } = {}) {
  const persona = resolveCommentPersona(account || (!Array.isArray(planDoc) ? (planDoc?.account_id || planDoc?.account) : '') || 'medical-humanism');
  const items = Array.isArray(planDoc) ? planDoc : planDoc?.items;
  if (!Array.isArray(items) || !items.length || items.length > 500) throw new Error('Reply plan must contain 1..500 items');
  const seenL = new Set(), seenT = new Set();
  return items.map((it, idx) => {
    if (!it || typeof it !== 'object') throw new Error(`Item #${idx + 1} must be an object`);
    const label = String(it.label || `ITEM-${String(idx + 1).padStart(2, '0')}`).trim();
    if (seenL.has(label)) throw new Error(`Duplicate label in reply plan: ${label}`); seenL.add(label);
    const prio = String(it.priority || label.split('-')[0]).trim().toUpperCase();
    const note_id = String(it.note_id || it.noteId || '').trim().toLowerCase(), comment_id = String(it.comment_id || it.commentId || '').trim().toLowerCase();
    const xsec_token = String(it.xsec_token || it.xsecToken || '').trim(), expected_snippet = String(it.expected_snippet || it.expectedSnippet || '').trim();
    const reply_text = String(it.reply_text || it.replyText || '').trim(), minLen = prio === 'C1' ? 12 : 15, rLen = [...reply_text].length;
    if (!HEX24_RE.test(note_id)) throw new Error(`[${label}] Invalid 24-hex note_id: ${note_id}`);
    if (!HEX24_RE.test(comment_id)) throw new Error(`[${label}] Invalid 24-hex comment_id: ${comment_id}`);
    if (!xsec_token) throw new Error(`[${label}] Missing xsec_token required for signed note navigation`);
    if ([...expected_snippet].length < 2) throw new Error(`[${label}] expected_snippet must be >= 2 chars`);
    if (seenT.has(`${note_id}:${comment_id}`)) throw new Error(`[${label}] Duplicate target (${note_id}:${comment_id})`); seenT.add(`${note_id}:${comment_id}`);
    if (rLen < minLen || rLen > 280) throw new Error(`[${label}] reply_text length ${rLen} outside bounds [${minLen}, 280]`);
    const bad = BANNED_FLIPPANT.find((b) => reply_text.includes(b));
    if (bad) throw new Error(`[${label}] reply_text contains banned flippant phrase "${bad}"`);
    if (/(?:^|[，。！？\s])抱抱(?:[，。！？\s]|$)/.test(reply_text)) throw new Error(`[${label}] reply_text contains standalone '抱抱'`);
    if (ROBOTIC_RE.test(reply_text)) throw new Error(`[${label}] reply_text uses robotic '[自动回复]' tag`);
    if (persona === 'ai-digital-twin-humanities' && !AI_TWIN_RE.test(reply_text)) throw new Error(`[${label}] ai-digital-twin-humanities replies must explicitly disclose 'AI数字分身' identity`);
    if (persona !== 'ai-digital-twin-humanities' && (AI_TWIN_RE.test(reply_text) || reply_text.includes('数字分身'))) throw new Error(`[${label}] ${persona} clinical/humanism replies must NOT mention AI digital twin`);
    return { label, priority: prio, note_id, xsec_token, note_title: String(it.note_title || it.noteTitle || ''), comment_id, target_author: String(it.target_author || it.targetAuthor || ''), expected_snippet, reply_text };
  });
}

export function mergeReceiptMonotonic(existingMap, incoming) {
  const label = String(incoming?.label || '').trim(), status = String(incoming?.status || '').trim();
  if (!label || !VALID_RECEIPT_STATES.has(status)) throw new Error(`Invalid receipt label="${label}" or status="${status}"`);
  if (TERMINAL_VERIFIED_STATES.has(existingMap.get(label)?.status)) return false;
  existingMap.set(label, incoming); return true;
}

export async function runPatientCommentAudit(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || ''), persona = resolveCommentPersona(ident.accountId);
  const cutoffTs = Number(options.sinceHours || 0) > 0 ? Math.floor(Date.now() / 1000 - Number(options.sinceHours) * 3600) : 0;
  const mentions = await controller.commentsMentions(ident.alias, { pages: Math.min(15, Math.max(1, Number(options.pages) || 6)), window: options.window || 'background' });
  const bucketCounts = {}, candidates = [], spam = [], seen = new Set();
  for (const it of Array.isArray(mentions?.items) ? mentions.items : []) {
    const cid = String(it?.comment_id || '').trim();
    if (!cid || seen.has(cid)) continue;
    if (seen.size >= 10_000) seen.delete(seen.values().next().value); seen.add(cid);
    if (cutoffTs > 0 && Number(it.timestamp || 0) > 1_000_000_000 && Number(it.timestamp) < cutoffTs) continue;
    const cls = classifyComment(it.comment_content || '', it.target_comment || '', persona);
    bucketCounts[cls.category] = (bucketCounts[cls.category] || 0) + 1;
    if (cls.priority === 'SPAM') spam.push({ ...it, ...cls });
    else if (['P1', 'P2', 'P3', 'C1'].includes(cls.priority) && it.note_xsec_token) candidates.push({ ...it, ...cls });
  }
  let actionable = candidates, alreadyReplied = 0, deleted = 0;
  if (options.verifyLive !== false && candidates.length) {
    const byNote = new Map();
    for (const c of candidates) { if (!byNote.has(c.note_id)) byNote.set(c.note_id, { note_id: c.note_id, xsec_token: c.note_xsec_token, note_title: c.note_title, comment_ids: [] }); byNote.get(c.note_id).comment_ids.push(c.comment_id); }
    const vRes = await controller.commentsVerify(ident.alias, { targets: [...byNote.values()], window: options.window || 'background' });
    const live = new Map((vRes?.notes || []).flatMap((n) => Object.entries(n?.comments || {})));
    actionable = candidates.filter((c) => { const m = live.get(c.comment_id); if (!m?.live) { deleted += 1; return false; } if (m.creator_replied) { alreadyReplied += 1; return false; } c.target_author = m.author || ''; return true; });
  }
  const rank = { P1: 0, P2: 1, C1: 2, P3: 3 };
  actionable.sort((a, b) => (rank[a.priority] ?? 9) - (rank[b.priority] ?? 9) || Number(b.timestamp || 0) - Number(a.timestamp || 0));
  const report = {
    ok: true, kind: 'patient_comment', schema: 'rednote.patient_comment_triage.v1', account_id: ident.accountId, alias: ident.alias, persona, audited_at: new Date().toISOString(),
    summary: { owned_note_notifications_scanned: seen.size, by_category: bucketCounts, candidates_before_live_check: candidates.length, already_replied_by_creator: alreadyReplied, deleted_or_filtered_by_platform: deleted, unreplied_actionable_count: actionable.length, suspected_spam_or_low_quality: spam.length },
    items: actionable.map((c, i) => ({ label: `${c.priority}-${String(i + 1).padStart(2, '0')}`, priority: c.priority, category: c.category, triage_reason: c.reason, note_id: c.note_id, xsec_token: c.note_xsec_token, note_title: c.note_title, comment_id: c.comment_id, target_author: c.target_author || '', comment_content: c.comment_content, expected_snippet: pickDefaultSnippet(c.comment_content), reply_text: '' })),
  };
  if (options.outFile) await atomicWriteJsonFile(path.resolve(options.outFile), report);
  return report;
}

export async function runPatientCommentApply(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || '');
  const defPath = options.deferredBacklogPath ? path.resolve(options.deferredBacklogPath) : path.join(stateRoot(), 'deferred', `patient-comments-${ident.alias}-deferred.json`);
  const planDoc = typeof options.plan === 'string' ? JSON.parse(await fsp.readFile(path.resolve(options.plan), 'utf8')) : options.plan;
  const validated = validateReplyPlan(planDoc, { account: ident.accountId });
  if (options.dryRun) return { ok: true, kind: 'patient_comment', dryRun: true, account_id: ident.accountId, alias: ident.alias, validated_count: validated.length };
  let policy = options.accountPolicy || null;
  if (!policy) try { policy = JSON.parse(await fsp.readFile(defPath, 'utf8')); } catch {}
  const hold = isReplyHoldActive(policy || {});
  if (hold.active) {
    const archived = await archiveDeferredComments(defPath, validated, { accountId: ident.accountId, holdUntil: hold.holdUntil, reason: hold.reason });
    return { ok: true, kind: 'patient_comment', status: 'deferred_hold', account_id: ident.accountId, alias: ident.alias, hold_until: hold.holdUntil, reason: hold.reason, deferred_count: validated.length, archived };
  }
  const receiptsPath = options.receiptsFile ? path.resolve(options.receiptsFile) : (typeof options.plan === 'string' ? `${path.resolve(options.plan)}.receipts.json` : path.join(stateRoot(), 'receipts', `patient-comments-${ident.alias}.receipts.json`));
  return withKernelFlock(path.join(stateRoot(), 'locks', `comment-care-${ident.alias}.flock`), { nonBlocking: true, ownerTag: `comment-care:${ident.alias}` }, async () => {
    const map = new Map();
    try { for (const r of JSON.parse(await fsp.readFile(receiptsPath, 'utf8'))?.receipts || []) mergeReceiptMonotonic(map, r); } catch {}
    const pending = validated.filter((it) => (!options.onlyLabel || it.label === options.onlyLabel) && !TERMINAL_VERIFIED_STATES.has(map.get(it.label)?.status));
    if (!pending.length) return { ok: true, kind: 'patient_comment', status: 'all_already_verified', verified_total: map.size, receipts: receiptsPath };
    const replyRes = await controller.commentsReply(ident.alias, { plan: pending, onlyLabel: options.onlyLabel || '', window: options.window || 'foreground' });
    for (const r of replyRes?.receipts || []) if (r && typeof r === 'object') mergeReceiptMonotonic(map, r);
    await atomicWriteJsonFile(receiptsPath, { schema: 'rednote.patient_comment_reply_receipts.v1', account_id: ident.accountId, alias: ident.alias, updated_at: new Date().toISOString(), receipts: [...map.values()] });
    const counts = {}; for (const r of map.values()) counts[r.status] = (counts[r.status] || 0) + 1;
    const muted = [...map.values()].find((r) => r.status === 'comment_muted');
    if (muted) {
      const code = muted.detail?.apiCode ?? 10001, msg = String(muted.detail?.apiMsg || muted.detail?.toastText || '因违反社区规范被禁言').trim();
      const unv = pending.filter((it) => !TERMINAL_VERIFIED_STATES.has(map.get(it.label)?.status));
      return { ok: true, kind: 'patient_comment', status: 'deferred_muted', account_id: ident.accountId, alias: ident.alias, mute_code: code, mute_message: msg, deferred_count: unv.length, archived: await archiveDeferredComments(defPath, unv, { accountId: ident.accountId, reason: `${msg} (code=${code})` }), status_counts: counts, receipts: receiptsPath };
    }
    return { ok: !counts.failed && !counts.security_block, kind: 'patient_comment', account_id: ident.accountId, alias: ident.alias, status_counts: counts, receipts: receiptsPath };
  });
}
