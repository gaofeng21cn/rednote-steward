import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalize } from 'json-canonicalize';
import removeMarkdown from 'remove-markdown';
import SrtParser2 from 'srt-parser-2';
import { inspectPackage, unicodeLength } from './package.mjs';

const PACK_URL = new URL('../../compliance_packs/xiaohongshu_rule195.json', import.meta.url);
const SANITIZE_DEFAULTS_URL = new URL('../../compliance_packs/sanitize_defaults.json', import.meta.url);
const RAW_PACK_BYTES = readFileSync(PACK_URL);
const RAW_PACK = Object.freeze(JSON.parse(RAW_PACK_BYTES.toString('utf8')));
const SANITIZE_DEFAULTS = Object.freeze(existsSync(SANITIZE_DEFAULTS_URL) ? JSON.parse(readFileSync(SANITIZE_DEFAULTS_URL, 'utf8')) : {});
const SRT_PARSER = new SrtParser2();
const SRT_TIMING_LINE_RE = /^(?:\d+|WEBVTT\b.*|\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}.*)$/i;
const EMPTY_REF_RE = /(?:^|\n)[ \t]*参考资料[ \t]*\n[ \t]*(?:\n[ \t]*)*(?=(?:医学科普|健康科普|本内容|【话题】|【置顶评论】|$))/;
const TITLE_LABEL_RE = /^\s*(?:【\s*(?:标题|题目|正文|话题|置顶评论)\s*】|(?:标题|题目|正文|话题|置顶评论|Title|Body)\s*[:：])/i;
const BODY_LABEL_RE = /^\s*(?:【\s*(?:标题|正文|话题|置顶评论)\s*】|(?:标题|正文|话题|置顶评论|Body)\s*[:：])(?:\s|$)/i;

export const ACTIVE_POLICY_SHA256 = createHash('sha256').update(RAW_PACK_BYTES).digest('hex');
export const ACTIVE_POLICY_REV = String(RAW_PACK.version || '');
export const RULE195_VALIDATOR_VER = 'rule195-validator/v1';
export const COMPLIANCE_PROFILES = Object.freeze([...RAW_PACK.profiles]);
export const EVALUATED_BUNDLE_TEXT_FILES = Object.freeze(['post.json', 'subtitles.srt', 'video.srt', '发布交付包.md', '字幕.srt', '小红书文案.txt', '微信视频号文案.txt']);

const compileRule = (entry) => new RegExp(entry.pattern, entry.flags || '');
const compilePair = (e) => Array.isArray(e) && e[0] instanceof RegExp ? [e[0], String(e[1] ?? '')]
  : [e?.pattern instanceof RegExp ? e.pattern : compileRule({ pattern: String(e?.pattern || ''), flags: e?.flags ?? 'g' }), String(e?.replacement ?? '')];
const clipCtx = (s, start, len, pre = 10, post = 12) => s.slice(Math.max(0, start - pre), Math.min(s.length, start + len + post)).replace(/\s+/g, ' ').trim();
const capLen = (s, maxLen, trimEnd = false) => maxLen != null && unicodeLength(s) > maxLen ? [...s].slice(0, maxLen).join('').replace(trimEnd ? /\s+$/ : /$^/, '') : s;

function compilePack(pack) {
  const r195 = pack.shared_rule195_rules || RAW_PACK.shared_rule195_rules;
  const med = pack.medical_science_rules || {}, gg = med.guideline_context_guard || null;
  return {
    prosodyRe: compileRule(pack.prosody_tag || RAW_PACK.prosody_tag),
    markdown: (pack.markdown_rules || []).map((r) => [r.code, compileRule(r)]),
    humanities: (pack.humanities_editorial_rules || []).map((r) => [r.code, compileRule(r)]),
    medNonSub: (med.non_subtitle_rules || []).map((r) => [r.code, r.capture_group || 0, compileRule(r)]),
    medAll: (med.all_surface_rules || []).map((r) => [r.code, compileRule(r)]),
    gg: gg ? { ...gg, termRe: new RegExp(gg.citation_term), ctxRe: new RegExp(gg.required_context_pattern) } : null,
    r195,
    inhalantRe: compileRule(r195.inhalant_slang), controlledRe: compileRule(r195.controlled_substance), abuseRe: compileRule(r195.recreational_abuse),
    superRe: compileRule(r195.medical_superlative), debunkPreRe: new RegExp(r195.medical_superlative.debunk_prefix_pattern), debunkSufRe: new RegExp(r195.medical_superlative.debunk_suffix_pattern),
    direct: (r195.direct_rules || []).map((r) => [r.code, compileRule(r)]),
    visualRe: r195.visual_surface_rule ? compileRule(r195.visual_surface_rule) : null,
    prohibitedTerms: [...(pack.hard_prohibited_terms || []), ...(pack.prohibited_terms || [])].map((t) => String(t || '').trim()).filter(Boolean),
  };
}

const DEFAULT_COMPILED = compilePack(RAW_PACK);
const SHARED_SANITIZE_RULES = (RAW_PACK.shared_sanitize_rules || []).map(compilePair);
const DEFAULT_SANITIZE = {
  medical: [...(RAW_PACK.medical_sanitize_rules || []), ...(SANITIZE_DEFAULTS.medical_sanitize_rules || [])].map(compilePair),
  humanities: [...(RAW_PACK.humanities_sanitize_rules || []), ...(SANITIZE_DEFAULTS.humanities_sanitize_rules || [])].map(compilePair),
};
const BROKEN_COMMA_MAP = { ...(SANITIZE_DEFAULTS.mid_word_broken_comma_map || {}), ...(RAW_PACK.mid_word_broken_comma_map || {}) };
const BROKEN_COMMA_KEYS = Object.keys(BROKEN_COMMA_MAP).sort((a, b) => b.length - a.length);
const BROKEN_COMMA_RE = BROKEN_COMMA_KEYS.length ? new RegExp(BROKEN_COMMA_KEYS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;

let _cachedPreflightBin;
function resolveOplPreflightBin() {
  if (_cachedPreflightBin !== undefined && !process.env.OPL_PREFLIGHT_BIN) return _cachedPreflightBin;
  const found = [
    process.env.OPL_PREFLIGHT_BIN,
    path.join(os.homedir(), '.local', 'share', 'opl', 'current', 'bin', 'opl-preflight'),
    ...String(process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'opl-preflight')),
  ].filter(Boolean).find((p) => existsSync(p)) || null;
  if (!process.env.OPL_PREFLIGHT_BIN) _cachedPreflightBin = found;
  return found;
}

function runOplPreflightBatch(items) {
  const bin = items.length ? resolveOplPreflightBin() : null;
  if (!bin) return null;
  try {
    const parsed = JSON.parse(execFileSync(bin, ['--check-text-stdin'], { input: JSON.stringify({ items }), encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 2 * 1024 * 1024 }));
    return parsed?.schema === 'opl.preflight.check_text.v1' && parsed.policy_sha256 === ACTIVE_POLICY_SHA256 && Array.isArray(parsed.errors) ? parsed.errors : null;
  } catch { return null; }
}

const parsePreflightError = (err, fallbackSurface = 'text') => {
  const code = String(err?.code || '').replace(/^rule195_/, ''), msg = String(err?.message || '');
  const m = /^\[([^\]]+)\]\s*/.exec(msg), ticks = [...msg.matchAll(/`([^`]+)`/g)].map((x) => x[1]);
  return { surface: m ? m[1] : fallbackSurface, code, matched: ticks.at(-1) || code, snippet: msg.slice(0, 80) };
};

export const loadCompliancePack = () => RAW_PACK;
export function resolveActivePolicyPack({ packPath = null } = {}) {
  const cand = String(packPath || process.env.OPL_RULE195_PACK_PATH || process.env.OPL_COMPLIANCE_PACK_PATH || '').trim();
  if (cand && existsSync(cand)) {
    const bytes = readFileSync(cand), parsed = JSON.parse(bytes.toString('utf8'));
    return { pack: parsed, policySha256: createHash('sha256').update(bytes).digest('hex'), policyRev: String(parsed?.version || 'custom'), isCustom: true };
  }
  return { pack: RAW_PACK, policySha256: ACTIVE_POLICY_SHA256, policyRev: ACTIVE_POLICY_REV, isCustom: false };
}

const loadOverlay = () => {
  const p = String(process.env.OPL_COMPLIANCE_SANITIZE_OVERLAY_PATH || '').trim();
  if (!p || !existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
};
const resolveSanitizeRules = (kind) => {
  const extra = loadOverlay()?.[`${kind}_sanitize_rules`];
  return Array.isArray(extra) && extra.length ? [...extra.map(compilePair), ...DEFAULT_SANITIZE[kind]] : DEFAULT_SANITIZE[kind];
};

export function applyCopyRewriteRules(text, rules, { brandName = '' } = {}) {
  if (!text || !Array.isArray(rules) || !rules.length) return String(text ?? '');
  const brand = String(brandName || process.env.OPL_BRAND_NAME || '科普').trim() || '科普';
  return rules.filter(Boolean).reduce((out, e) => { const [pat, repl] = compilePair(e); return out.replace(pat, repl.replaceAll('{{BRAND_NAME}}', brand)); }, String(text));
}

export class ComplianceError extends Error {
  constructor(violations, profile = 'general') {
    super(`Pre-flight compliance check failed (${profile}, ${violations.length} violation(s)): ${violations.slice(0, 5).map((v) => `${v.surface}[${v.code}]: ${JSON.stringify(v.matched)}`).join('; ')}`);
    this.name = 'ComplianceError'; this.code = 'compliance_preflight_failed'; this.profile = profile;
    this.violations = violations; this.detail = { profile, violationCount: violations.length, violations };
  }
}

export function normalizeComplianceProfile(profile, fallback = 'off') {
  if (profile == null || String(profile).trim() === '') return fallback;
  const v = String(profile).trim().toLowerCase();
  if (['0', 'false', 'none', 'disabled'].includes(v)) return 'off';
  if (['1', 'true', 'default', 'standard'].includes(v)) return 'general';
  if (['humanities', 'anthropology', 'editorial', 'rule116', 'humanities-editorial'].includes(v)) return 'humanities-editorial';
  if (['medical', 'medical-popular-science', 'clinical', 'clinical-peer', 'rule195'].includes(v)) return 'medical-science';
  if (!COMPLIANCE_PROFILES.includes(v)) throw new Error(`Unsupported compliance profile "${profile}"; expected ${COMPLIANCE_PROFILES.join(', ')}`);
  return v;
}

export const getBrokenCommaMap = () => ({ ...BROKEN_COMMA_MAP, ...(loadOverlay()?.mid_word_broken_comma_map || {}) });
export function healMidWordBrokenCommas(text) {
  if (!text || !String(text).includes('，')) return String(text ?? '');
  let out = String(text);
  const extra = loadOverlay()?.mid_word_broken_comma_map;
  if (extra && typeof extra === 'object') for (const [k, v] of Object.entries(extra)) if (k && out.includes(k)) out = out.replaceAll(k, String(v));
  return BROKEN_COMMA_RE ? out.replace(BROKEN_COMMA_RE, (m) => BROKEN_COMMA_MAP[m] ?? m) : out;
}

function stripMarkdownPreservingTopics(input) {
  const tags = [];
  let out = String(input ?? '').replace(/#([^\s#]{1,40})\[话题\]#/g, '#$1').replace(/(^|\s)(#[^\s#]{1,40})/g, (_, lead, tag) => `${lead}@@XHS_TOPIC_${tags.push(tag) - 1}@@`);
  out = removeMarkdown(out, { stripListLeaders: false, useImgAltText: true });
  tags.forEach((tag, i) => { out = out.replaceAll(`@@XHS_TOPIC_${i}@@`, tag); });
  return out;
}

export function sanitizeMedicalComplianceText(text, { maxLen = null, contextHint = '', brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  let out = applyCopyRewriteRules(healMidWordBrokenCommas(String(text)), [...SHARED_SANITIZE_RULES, ...resolveSanitizeRules('medical'), ...(Array.isArray(extraRules) ? extraRules : [])], { brandName });
  const gg = DEFAULT_COMPILED.gg;
  if (gg && out.includes(gg.citation_term) && !gg.ctxRe.test(`${contextHint}\n${out}`.replaceAll(gg.citation_term, ''))) {
    out = out.replace(/中国干眼临床诊疗专家共识（\d{4}年）[、，,]?\s*/g, '').replace(/[、，,]\s*中国干眼临床诊疗专家共识（\d{4}年）/g, '');
  }
  out = out.replace(EMPTY_REF_RE, '\n').replace(/合规驱蚊(?:有效)?成分(?:[、，,或和及与]\s*合规驱蚊(?:有效)?成分)+(?:驱避剂|驱蚊剂)?/g, '合规驱蚊剂').replace(/合规驱蚊(?:有效)?成分驱避剂/g, '合规驱蚊剂');
  if (/(?:医学|健康)科普仅供参考/.test(out)) out = out.replace(/\n*[ \t]*本内容仅作一般健康科普，不能替代个体化诊断和治疗建议。/g, '');
  const seen = new Set();
  out = out.split('\n').filter((ln) => {
    const t = ln.trim();
    if (/^(?:(?:医学|健康)科普仅供参考|本内容仅作一般健康科普)/.test(t)) { if (seen.has(t)) return false; seen.add(t); }
    return true;
  }).join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return capLen(out, maxLen);
}

function sanitizeHumanitiesBlock(block, { stripMarkdown = true, brandName = '', extraRules = null } = {}) {
  if (!block) return String(block ?? '');
  let out = applyCopyRewriteRules(stripMarkdown ? stripMarkdownPreservingTopics(healMidWordBrokenCommas(String(block))) : healMidWordBrokenCommas(String(block)), [...SHARED_SANITIZE_RULES, ...resolveSanitizeRules('humanities'), ...(Array.isArray(extraRules) ? extraRules : [])], { brandName });
  const c = DEFAULT_COMPILED;
  for (let pass = 0; pass < 4; pass += 1) {
    const hit = [...out.matchAll(c.superRe)].find((m) => !c.debunkPreRe.test(out.slice(Math.max(0, m.index - 22), m.index)) && !c.debunkSufRe.test(out.slice(m.index + m[0].length, m.index + m[0].length + 14)));
    if (!hit) break;
    out = `${out.slice(0, hit.index)}所谓${out.slice(hit.index)}`;
  }
  for (let pass = 0; pass < 6; pass += 1) {
    const rem = auditTextCompliance(out, { profile: 'humanities-editorial', surface: 'post.body', checkMarkdown: stripMarkdown });
    if (!rem.length) break;
    for (const v of rem) if (v.matched && out.includes(v.matched)) out = v.code === 'controlled_substance_recreational_framing' ? out.replace(new RegExp(c.r195.recreational_abuse.pattern, 'g'), '历史现场') : out.replaceAll(v.matched, '历史文献');
  }
  return out;
}

export function sanitizeHumanitiesEditorialText(text, { maxLen = null, isSrt = false, brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  if (isSrt) return String(text).split(/\r?\n/).map((ln) => (!ln.trim() || SRT_TIMING_LINE_RE.test(ln.trim())) ? ln : sanitizeHumanitiesBlock(ln, { stripMarkdown: false, brandName, extraRules })).join('\n');
  return capLen(sanitizeHumanitiesBlock(String(text), { stripMarkdown: true, brandName, extraRules }).replace(/[ \t]{2,}/g, ' ').trim(), maxLen, true);
}

export function sanitizeTextForProfile(text, { profile = 'general', maxLen = null, isSrt = false, contextHint = '', brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  const resolved = normalizeComplianceProfile(profile, 'general');
  if (resolved === 'off') return String(text);
  if (resolved === 'humanities-editorial') return sanitizeHumanitiesEditorialText(text, { maxLen, isSrt, brandName, extraRules });
  const applyShared = (s) => applyCopyRewriteRules(healMidWordBrokenCommas(s), [...SHARED_SANITIZE_RULES, ...(Array.isArray(extraRules) ? extraRules : [])], { brandName });
  if (isSrt) return String(text).split(/\r?\n/).map((ln) => (!ln.trim() || SRT_TIMING_LINE_RE.test(ln.trim())) ? ln : (resolved === 'medical-science' ? sanitizeMedicalComplianceText(ln, { contextHint, brandName, extraRules }) : applyShared(ln))).join('\n');
  return resolved === 'medical-science' ? sanitizeMedicalComplianceText(text, { maxLen, contextHint, brandName, extraRules }) : capLen(applyShared(text), maxLen);
}

export function computeXhsBodyBudget(topics = [], maxTotalChars = 1000) {
  const clean = [...new Set((Array.isArray(topics) ? topics : []).map((r) => String(r ?? '').trim().replace(/^#+/, '').replace(/\[话题\]#?$/, '').trim()).filter(Boolean))];
  return Math.max(80, Math.min(maxTotalChars, maxTotalChars - clean.reduce((a, t) => a + unicodeLength(t) + 1, 0) - (clean.length ? 4 : 0)));
}

function trimBodyCleanlyToLimit(text, limit) {
  const chars = [...String(text ?? '').trim()];
  if (chars.length <= limit) return chars.join('');
  if (limit <= 0) return '';
  let cut = -1;
  for (const re of [/[。！？!?\n]/, /[；;，,]/]) {
    for (let i = limit - 1; i >= Math.floor(limit * 0.72); i -= 1) if (re.test(chars[i])) { cut = re.source.includes('。') ? i + 1 : i; break; }
    if (cut > 0) break;
  }
  let out = (cut > 0 ? chars.slice(0, cut) : chars.slice(0, limit)).join('').replace(/[，,；;：:、\s]+$/, '');
  for (let p = 0; p < 4; p += 1) {
    let changed = false;
    for (const [o, c] of [['（', '）'], ['(', ')'], ['“', '”'], ['「', '」'], ['《', '》']]) {
      if (out.split(o).length > out.split(c).length) {
        const idx = out.lastIndexOf(o);
        if (idx >= Math.floor(out.length * 0.65)) { out = out.slice(0, idx).replace(/[，,；;：:、\s]+$/, ''); changed = true; }
      }
    }
    if (!changed) break;
  }
  if (!/[。！？!?]$/.test(out)) {
    const cc = [...out];
    for (let i = cc.length - 1; i >= Math.floor(limit * 0.55); i -= 1) if (/[。！？!?\n]/.test(cc[i])) { out = cc.slice(0, i + 1).join('').trimEnd(); break; }
  }
  return capLen(out, limit, true);
}

export function fitBodyToXhsBudget(body, topics = [], maxTotalChars = 1000) {
  const raw = String(body ?? '').trim(), budget = computeXhsBodyBudget(topics, maxTotalChars);
  if (unicodeLength(raw) <= budget) return raw;
  const paras = raw.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length >= 2 && /^(?:本内容基于|参考资料|医学科普仅供参考|健康科普仅供参考|本内容仅作)/.test(paras.at(-1))) {
    const tail = paras.at(-1), mainBudget = budget - unicodeLength(tail) - 2;
    if (mainBudget >= 200) {
      const combined = `${trimBodyCleanlyToLimit(paras.slice(0, -1).join('\n\n'), mainBudget)}\n\n${tail}`;
      if (unicodeLength(combined) <= budget) return combined;
    }
  }
  return trimBodyCleanlyToLimit(raw, budget);
}

function stripSubtitleTimingLines(raw) {
  const input = String(raw ?? '');
  if (!input.trim()) return '';
  if (!/^\s*WEBVTT\b/i.test(input)) {
    const cues = SRT_PARSER.fromSrt(input);
    if (Array.isArray(cues) && cues.length) return cues.map((c) => String(c.text || '').trim()).filter(Boolean).join('\n');
  }
  return input.split(/\r?\n/).filter((l) => l.trim() && !SRT_TIMING_LINE_RE.test(l.trim())).join('\n');
}

function scanWithCompiled(text, compiled, { profile = 'general', surface = 'text', checkMarkdown = true, visualSurface = false, contextHint = '', includeExtras = true } = {}) {
  const cleaned = String(text || '').replace(compiled.prosodyRe, (_, w) => w);
  if (!cleaned.trim()) return [];
  const violations = [], seen = new Set();
  const rec = (code, matched, snippet) => {
    const snip = String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 80), k = `${surface}:${code}:${snip}`;
    if (!seen.has(k)) { seen.add(k); violations.push({ surface, code, matched, snippet: snip }); }
  };
  if (includeExtras) {
    if (checkMarkdown) for (const [c, re] of compiled.markdown) for (const m of cleaned.matchAll(re)) rec(c, m[0].trim(), m[0].trim());
    const lbl = surface === 'post.title' ? TITLE_LABEL_RE.exec(cleaned) : (surface === 'post.body' ? BODY_LABEL_RE.exec(cleaned) : null);
    if (lbl) rec('internal_template_label_leak', lbl[0].trim(), cleaned.slice(0, 60));
    if (profile === 'humanities-editorial') for (const [c, re] of compiled.humanities) for (const m of cleaned.matchAll(re)) rec(c, m[0], clipCtx(cleaned, m.index, m[0].length, 10, 14));
    if (profile === 'medical-science') {
      if (!String(surface).startsWith('subtitle/')) for (const [c, g, re] of compiled.medNonSub) for (const m of cleaned.matchAll(re)) rec(c, (g && m[g]) || m[0].trim(), clipCtx(cleaned, m.index, m[0].length, 8, 12));
      for (const [c, re] of compiled.medAll) for (const m of cleaned.matchAll(re)) rec(c, m[0], clipCtx(cleaned, m.index, m[0].length));
      if (compiled.gg && compiled.gg.termRe.test(cleaned) && !compiled.gg.ctxRe.test(`${contextHint}\n${cleaned}`.replaceAll(compiled.gg.citation_term, ''))) rec(compiled.gg.code, compiled.gg.citation_term, compiled.gg.citation_term);
      if (surface === 'post.body' && EMPTY_REF_RE.test(cleaned)) rec('empty_reference_section', '参考资料', '参考资料（空）');
    }
  }
  if (profile === 'medical-science' || profile === 'humanities-editorial') {
    for (const m of cleaned.matchAll(compiled.inhalantRe)) rec(compiled.r195.inhalant_slang.code || 'recreational_inhalant_slang', m[0], clipCtx(cleaned, m.index, m[0].length));
    for (const cl of cleaned.split(/[。！？!?\n]+/)) { const ch = compiled.controlledRe.exec(cl); if (ch && compiled.abuseRe.exec(cl)) rec('controlled_substance_recreational_framing', ch[0], cl); }
    for (const m of cleaned.matchAll(compiled.superRe)) if (!compiled.debunkPreRe.test(cleaned.slice(Math.max(0, m.index - 22), m.index)) && !compiled.debunkSufRe.test(cleaned.slice(m.index + m[0].length, m.index + m[0].length + 14))) rec(compiled.r195.medical_superlative.code || 'unnegated_medical_superlative', m[0], clipCtx(cleaned, m.index, m[0].length, 10, 10));
    for (const [c, re] of compiled.direct) for (const m of cleaned.matchAll(re)) rec(c, m[0], m[0]);
    if (visualSurface && compiled.visualRe) for (const m of cleaned.matchAll(compiled.visualRe)) rec(compiled.r195.visual_surface_rule.code || 'visual_rule195_violation', m[0], m[0]);
    for (const t of compiled.prohibitedTerms) if (cleaned.includes(t)) rec('prohibited_term', t, t);
  }
  return violations;
}

export const auditTextCompliance = (text, { profile = 'general', surface = 'text', checkMarkdown = true, visualSurface = false, contextHint = '' } = {}) => {
  const resolved = normalizeComplianceProfile(profile, 'general');
  return resolved === 'off' || !text ? [] : scanWithCompiled(text, DEFAULT_COMPILED, { profile: resolved, surface, checkMarkdown, visualSurface, contextHint });
};

export async function preflightPackageCompliance(inputOrContent, { profile = 'general' } = {}) {
  const pkgPathHint = typeof inputOrContent === 'string' ? inputOrContent : inputOrContent?.manifestPath;
  const content = typeof inputOrContent === 'string' ? await inspectPackage(inputOrContent) : inputOrContent;
  const resolved = normalizeComplianceProfile(profile ?? content?.complianceProfile ?? process.env.XHS_OPS_COMPLIANCE_PROFILE, 'general');
  if (resolved === 'off') return { ok: true, profile: 'off', surfacesChecked: [], violationCount: 0, violations: [] };
  const violations = [], surfacesChecked = [];
  const check = (s, val, max, code, snip, md, ctx = '') => {
    surfacesChecked.push(s);
    if (max != null && unicodeLength(val) > max) violations.push({ surface: s, code, matched: String(unicodeLength(val)), snippet: snip });
    violations.push(...auditTextCompliance(val, { profile: resolved, surface: s, checkMarkdown: md, contextHint: ctx }));
  };
  if (content.title != null) check('post.title', content.title, RAW_PACK.limits?.max_title_chars || 20, 'title_length_exceeded', content.title, true);
  if (content.body != null) check('post.body', content.body, RAW_PACK.limits?.max_body_chars || 1000, 'body_length_exceeded', content.body.slice(0, 80), true, content.title || '');
  if (Array.isArray(content.topics) && content.topics.length) check('post.topics', content.topics.join(' '), null, '', '', false);
  if (content.subtitle?.path) try { check(`subtitle/${path.basename(content.subtitle.path)}`, stripSubtitleTimingLines(await fs.readFile(path.resolve(content.subtitle.path), 'utf8')), null, '', '', false); } catch {}
  const pkgDir = content?.packageDir || (pkgPathHint ? (pkgPathHint.endsWith('.json') ? path.dirname(pkgPathHint) : pkgPathHint) : null);
  if (pkgDir) try {
    const doc = JSON.parse(await fs.readFile(path.join(path.resolve(pkgDir), 'bundle.json'), 'utf8'));
    for (const [i, st] of (Array.isArray(doc?.slide_texts) ? doc.slide_texts : []).entries()) check(`slide/0${i + 1}`, String(st || ''), null, '', '', true);
  } catch {}
  return { ok: !violations.length, profile: resolved, packVersion: RAW_PACK.version, surfacesChecked, violationCount: violations.length, violations };
}

export async function assertPackageCompliance(inputOrContent, { profile = 'general' } = {}) {
  const report = await preflightPackageCompliance(inputOrContent, { profile });
  if (!report.ok) throw new ComplianceError(report.violations, report.profile);
  return report;
}

export const canonicalJsonSha256 = (payload) => createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex');
export const computeComplianceDigest = ({ policySha256, validatorVer = RULE195_VALIDATOR_VER, title = '', xhsTitle = '', evaluatedFilesSha256 = {} } = {}) => {
  const files = Object.fromEntries(Object.keys(evaluatedFilesSha256 || {}).sort().map((k) => [k, String(evaluatedFilesSha256[k])]));
  return `v3:comp:${canonicalJsonSha256({ files, policy_sha256: String(policySha256 || ''), titles: { title: String(title || ''), xhs_title: String(xhsTitle || '') }, validator_ver: String(validatorVer || RULE195_VALIDATOR_VER) }).slice(0, 32)}`;
};

export async function collectBundleEvaluatedFilesSha256(dirPath, bundleDoc = null) {
  const dir = path.resolve(dirPath), doc = bundleDoc || await fs.readFile(path.join(dir, 'bundle.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const filesSha = {};
  for (const f of [...EVALUATED_BUNDLE_TEXT_FILES].sort()) {
    const fp = path.join(dir, f);
    if (existsSync(fp)) filesSha[f] = createHash('sha256').update(await fs.readFile(fp)).digest('hex');
  }
  if (Array.isArray(doc?.slide_texts) && doc.slide_texts.length) filesSha.slide_texts_sha256 = createHash('sha256').update(doc.slide_texts.map((x) => String(x ?? '')).join('\n'), 'utf8').digest('hex');
  return filesSha;
}

export async function auditPackageCompliance(dirPath, { bundleDoc = null, packPath = null, profile = null } = {}) {
  const dir = path.resolve(dirPath), active = resolveActivePolicyPack({ packPath });
  const compiled = active.isCustom ? compilePack(active.pack) : DEFAULT_COMPILED;
  const doc = bundleDoc || JSON.parse(await fs.readFile(path.join(dir, 'bundle.json'), 'utf8'));
  const items = [], violations = [], push = (surface, text) => { if (typeof text === 'string' && text.trim()) items.push({ surface, text }); };
  for (const [s, v] of [['bundle.title', doc?.title], ['bundle.xhs_title', doc?.xhs_title], ['bundle.item.title', doc?.item?.title]]) push(s, v);
  for (const [i, t] of (Array.isArray(doc?.slide_texts) ? doc.slide_texts : []).entries()) push(`slide/${String(i + 1).padStart(2, '0')}`, t);
  if (doc?.files && '小红书文案.txt' in doc.files && !existsSync(path.join(dir, '小红书文案.txt'))) violations.push({ surface: '小红书文案.txt', code: 'missing_declared_copy', matched: '小红书文案.txt', snippet: 'missing declared copy file' });
  for (const f of ['小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md']) { const fp = path.join(dir, f); if (existsSync(fp)) push(f, await fs.readFile(fp, 'utf8')); }
  const postPath = path.join(dir, 'post.json');
  if (existsSync(postPath)) {
    const postDoc = JSON.parse(await fs.readFile(postPath, 'utf8'));
    push('post.title', postDoc?.title); push('post.body', postDoc?.body);
    if (Array.isArray(postDoc?.topics) && postDoc.topics.length) push('post.topics', postDoc.topics.join(' '));
    if (profile) violations.push(...(await preflightPackageCompliance(postPath, { profile })).violations);
  }
  const seenInodes = new Set();
  for (const f of ['subtitles.srt', '字幕.srt', 'video.srt']) {
    const fp = path.join(dir, f);
    if (!existsSync(fp)) continue;
    const st = await fs.stat(fp);
    if (seenInodes.has(`${st.dev}:${st.ino}`)) continue;
    seenInodes.add(`${st.dev}:${st.ino}`); push(`subtitle/${f}`, stripSubtitleTimingLines(await fs.readFile(fp, 'utf8')));
  }
  const keepViolation = (v) => !v.code.startsWith('empty_reference_') && !['title_length_exceeded', 'body_length_exceeded'].includes(v.code);
  const preflightErrs = !active.isCustom ? runOplPreflightBatch(items.map((it, i) => ({ episode_key: `pkg:${i}`, surface: it.surface, text: it.text, profile: 'medical-science', is_subtitle: it.surface.startsWith('subtitle/') }))) : null;
  if (preflightErrs !== null) violations.push(...preflightErrs.map((e) => parsePreflightError(e)).filter(keepViolation));
  else for (const it of items) violations.push(...scanWithCompiled(it.text, compiled, { profile: 'medical-science', surface: it.surface, checkMarkdown: false, includeExtras: !active.isCustom }).filter(keepViolation));
  const evaluatedFilesSha256 = await collectBundleEvaluatedFilesSha256(dir, doc);
  const complianceDigest = computeComplianceDigest({ policySha256: active.policySha256, validatorVer: RULE195_VALIDATOR_VER, title: doc?.title, xhsTitle: doc?.xhs_title, evaluatedFilesSha256 });
  return { ok: !violations.length, profile: profile ? normalizeComplianceProfile(profile, 'general') : 'rule195', policyRev: active.policyRev, policySha256: active.policySha256, evaluatedFilesSha256, complianceDigest, violationCount: violations.length, violations };
}

export async function verifyBundleComplianceAdmission(dirPath, bundleDoc = null, { packPath = null, profile = null } = {}) {
  const dir = path.resolve(dirPath), active = resolveActivePolicyPack({ packPath });
  const doc = bundleDoc || JSON.parse(await fs.readFile(path.join(dir, 'bundle.json'), 'utf8')), r = doc?.compliance_receipt;
  let mismatchReason = !r || typeof r !== 'object' ? 'missing_receipt' : (r.compliance_ok === 0 || r.compliance_ok === false) ? 'explicit_rejected_receipt' : String(r.policy_sha256 || '') !== active.policySha256 ? 'policy_sha256_mismatch' : String(r.validator_ver || '') !== RULE195_VALIDATOR_VER ? 'validator_ver_mismatch' : (!r.evaluated_files_sha256 || typeof r.evaluated_files_sha256 !== 'object') ? 'missing_evaluated_files_sha256' : '';
  if (!mismatchReason) {
    const actual = await collectBundleEvaluatedFilesSha256(dir, doc);
    const badKey = Object.keys(actual).find((k) => String(r.evaluated_files_sha256[k] || '') !== actual[k]);
    if (badKey) mismatchReason = `file_sha256_mismatch:${badKey}`;
    else {
      const expected = computeComplianceDigest({ policySha256: active.policySha256, validatorVer: RULE195_VALIDATOR_VER, title: doc?.title, xhsTitle: doc?.xhs_title, evaluatedFilesSha256: r.evaluated_files_sha256 });
      if (String(r.compliance_digest || '') === expected) return { ok: true, mode: 'receipt_verified', mismatchReason: null, policyRev: active.policyRev, policySha256: active.policySha256, complianceDigest: expected };
      mismatchReason = 'compliance_digest_mismatch';
    }
  }
  const report = await auditPackageCompliance(dir, { bundleDoc: doc, packPath, profile });
  if (!report.ok) throw new ComplianceError(report.violations, report.profile);
  return { ok: true, mode: 'revalidated_on_mismatch', mismatchReason, policyRev: report.policyRev, policySha256: report.policySha256, complianceDigest: report.complianceDigest };
}
