import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { canonicalize } from 'json-canonicalize';
import removeMarkdown from 'remove-markdown';
import SrtParser2 from 'srt-parser-2';
import { inspectPackage, unicodeLength } from './package.mjs';

const PACK_URL = new URL('../../compliance_packs/xiaohongshu_rule195.json', import.meta.url);
const SANITIZE_DEFAULTS_URL = new URL('../../compliance_packs/sanitize_defaults.json', import.meta.url);
const RAW_PACK_BYTES = readFileSync(PACK_URL);
const RAW_PACK = Object.freeze(JSON.parse(RAW_PACK_BYTES.toString('utf8')));
const SANITIZE_DEFAULTS = Object.freeze(
  existsSync(SANITIZE_DEFAULTS_URL)
    ? JSON.parse(readFileSync(SANITIZE_DEFAULTS_URL, 'utf8'))
    : {},
);
const SRT_PARSER = new SrtParser2();

export const ACTIVE_POLICY_SHA256 = createHash('sha256').update(RAW_PACK_BYTES).digest('hex');
export const ACTIVE_POLICY_REV = String(RAW_PACK.version || '');
export const RULE195_VALIDATOR_VER = 'rule195-validator/v1';
export const EVALUATED_BUNDLE_TEXT_FILES = Object.freeze([
  'post.json',
  'subtitles.srt',
  'video.srt',
  '发布交付包.md',
  '字幕.srt',
  '小红书文案.txt',
  '微信视频号文案.txt',
]);

export function loadCompliancePack() {
  return RAW_PACK;
}

export function resolveActivePolicyPack({ packPath = null } = {}) {
  const candidate = String(
    packPath
    || process.env.OPL_RULE195_PACK_PATH
    || process.env.OPL_COMPLIANCE_PACK_PATH
    || '',
  ).trim();
  if (candidate && existsSync(candidate)) {
    const rawBytes = readFileSync(candidate);
    const parsed = JSON.parse(rawBytes.toString('utf8'));
    return {
      pack: parsed,
      policySha256: createHash('sha256').update(rawBytes).digest('hex'),
      policyRev: String(parsed?.version || 'custom'),
      isCustom: true,
    };
  }
  return {
    pack: RAW_PACK,
    policySha256: ACTIVE_POLICY_SHA256,
    policyRev: ACTIVE_POLICY_REV,
    isCustom: false,
  };
}

export const COMPLIANCE_PROFILES = Object.freeze([...RAW_PACK.profiles]);

const compileRule = (entry) => new RegExp(entry.pattern, entry.flags || '');

const PROSODY_TAG_RE = compileRule(RAW_PACK.prosody_tag);
const MARKDOWN_RULES = RAW_PACK.markdown_rules.map((r) => [r.code, compileRule(r)]);
const HUMANITIES_RULES = RAW_PACK.humanities_editorial_rules.map((r) => [r.code, compileRule(r)]);
const MED_NON_SUBTITLE_RULES = RAW_PACK.medical_science_rules.non_subtitle_rules.map((r) => ({
  code: r.code,
  captureGroup: r.capture_group || 0,
  regex: compileRule(r),
}));
const MED_ALL_SURFACE_RULES = RAW_PACK.medical_science_rules.all_surface_rules.map((r) => [r.code, compileRule(r)]);
const GUIDELINE_GUARD = RAW_PACK.medical_science_rules.guideline_context_guard;
const DRY_EYE_CONSENSUS_RE = new RegExp(GUIDELINE_GUARD.citation_term);
const EYE_TOPIC_CONTEXT_RE = new RegExp(GUIDELINE_GUARD.required_context_pattern);

const R195 = RAW_PACK.shared_rule195_rules;
const INHALANT_SLANG_RE = compileRule(R195.inhalant_slang);
const CONTROLLED_SUBSTANCE_RE = compileRule(R195.controlled_substance);
const RECREATIONAL_ABUSE_RE = compileRule(R195.recreational_abuse);
const MED_SUPERLATIVE_RE = compileRule(R195.medical_superlative);
const DEBUNK_PREFIX_RE = new RegExp(R195.medical_superlative.debunk_prefix_pattern);
const DEBUNK_SUFFIX_RE = new RegExp(R195.medical_superlative.debunk_suffix_pattern);
const R195_DIRECT_RULES = R195.direct_rules.map((r) => [r.code, compileRule(r)]);
const STAGE_INJECTION_VISUAL_RE = compileRule(R195.visual_surface_rule);

function loadOptionalSanitizeOverlay() {
  const overlayPath = String(process.env.OPL_COMPLIANCE_SANITIZE_OVERLAY_PATH || '').trim();
  if (!overlayPath || !existsSync(overlayPath)) return null;
  try {
    return JSON.parse(readFileSync(overlayPath, 'utf8'));
  } catch {
    return null;
  }
}

const compileSanitizeRulePair = (entry) => {
  if (Array.isArray(entry) && entry[0] instanceof RegExp) {
    return [entry[0], String(entry[1] ?? '')];
  }
  const pat = entry?.pattern instanceof RegExp
    ? entry.pattern
    : compileRule({ pattern: String(entry?.pattern || ''), flags: entry?.flags ?? 'g' });
  return [pat, String(entry?.replacement ?? '')];
};

const SHARED_SANITIZE_RULES = (RAW_PACK.shared_sanitize_rules || []).map(compileSanitizeRulePair);
const DEFAULT_MED_SANITIZE_RULES = [
  ...(RAW_PACK.medical_sanitize_rules || []),
  ...(SANITIZE_DEFAULTS.medical_sanitize_rules || []),
].map(compileSanitizeRulePair);
const DEFAULT_HUM_SANITIZE_RULES = [
  ...(RAW_PACK.humanities_sanitize_rules || []),
  ...(SANITIZE_DEFAULTS.humanities_sanitize_rules || []),
].map(compileSanitizeRulePair);

const BROKEN_COMMA_MAP = {
  ...(SANITIZE_DEFAULTS.mid_word_broken_comma_map || {}),
  ...(RAW_PACK.mid_word_broken_comma_map || {}),
};
const BROKEN_COMMA_KEYS = Object.keys(BROKEN_COMMA_MAP).sort((a, b) => b.length - a.length);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BROKEN_COMMA_RE = BROKEN_COMMA_KEYS.length
  ? new RegExp(BROKEN_COMMA_KEYS.map(escapeRegex).join('|'), 'g')
  : null;

function resolveProfileSanitizeRules(kind) {
  const overlay = loadOptionalSanitizeOverlay();
  if (kind === 'medical') {
    const extra = Array.isArray(overlay?.medical_sanitize_rules)
      ? overlay.medical_sanitize_rules.map(compileSanitizeRulePair)
      : [];
    return extra.length ? [...extra, ...DEFAULT_MED_SANITIZE_RULES] : DEFAULT_MED_SANITIZE_RULES;
  }
  const extra = Array.isArray(overlay?.humanities_sanitize_rules)
    ? overlay.humanities_sanitize_rules.map(compileSanitizeRulePair)
    : [];
  return extra.length ? [...extra, ...DEFAULT_HUM_SANITIZE_RULES] : DEFAULT_HUM_SANITIZE_RULES;
}

function resolveBrandTemplate(str, brandName) {
  const resolved = String(brandName || process.env.OPL_BRAND_NAME || '科普').trim() || '科普';
  return String(str ?? '').replaceAll('{{BRAND_NAME}}', resolved);
}

export function applyCopyRewriteRules(text, rules, { brandName = '' } = {}) {
  if (!text || !Array.isArray(rules) || rules.length === 0) return String(text ?? '');
  let out = String(text);
  for (const entry of rules) {
    if (!entry) continue;
    const [pat, repl] = compileSanitizeRulePair(entry);
    out = out.replace(pat, resolveBrandTemplate(repl, brandName));
  }
  return out;
}

const SRT_TIMING_LINE_RE = /^(?:\d+|WEBVTT\b.*|\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}.*)$/i;

export class ComplianceError extends Error {
  constructor(violations, profile = 'general') {
    const preview = violations.slice(0, 5).map(v => `${v.surface}[${v.code}]: ${JSON.stringify(v.matched)}`).join('; ');
    super(`Pre-flight compliance check failed (${profile}, ${violations.length} violation(s)): ${preview}`);
    this.name = 'ComplianceError';
    this.code = 'compliance_preflight_failed';
    this.profile = profile;
    this.violations = violations;
    this.detail = { profile, violationCount: violations.length, violations };
  }
}

export function normalizeComplianceProfile(profile, fallback = 'off') {
  if (profile == null || String(profile).trim() === '') return fallback;
  const value = String(profile).trim().toLowerCase();
  if (['0', 'false', 'none', 'disabled'].includes(value)) return 'off';
  if (['1', 'true', 'default', 'standard'].includes(value)) return 'general';
  if (['humanities', 'anthropology', 'editorial', 'rule116', 'humanities-editorial'].includes(value)) {
    return 'humanities-editorial';
  }
  if (['medical', 'medical-popular-science', 'clinical', 'clinical-peer', 'rule195'].includes(value)) {
    return 'medical-science';
  }
  if (!COMPLIANCE_PROFILES.includes(value)) {
    throw new Error(`Unsupported compliance profile "${profile}"; expected ${COMPLIANCE_PROFILES.join(', ')}`);
  }
  return value;
}

export function getBrokenCommaMap() {
  const overlay = loadOptionalSanitizeOverlay();
  return {
    ...BROKEN_COMMA_MAP,
    ...(overlay?.mid_word_broken_comma_map && typeof overlay.mid_word_broken_comma_map === 'object'
      ? overlay.mid_word_broken_comma_map
      : {}),
  };
}

export function healMidWordBrokenCommas(text) {
  if (!text || !String(text).includes('，')) return String(text ?? '');
  let out = String(text);
  const overlay = loadOptionalSanitizeOverlay();
  if (overlay?.mid_word_broken_comma_map && typeof overlay.mid_word_broken_comma_map === 'object') {
    for (const [k, v] of Object.entries(overlay.mid_word_broken_comma_map)) {
      if (k && out.includes(k)) out = out.replaceAll(k, String(v));
    }
  }
  if (BROKEN_COMMA_RE) {
    out = out.replace(BROKEN_COMMA_RE, (m) => BROKEN_COMMA_MAP[m] ?? m);
  }
  return out;
}

export function sanitizeMedicalComplianceText(text, { maxLen = null, contextHint = '', brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  let out = healMidWordBrokenCommas(String(text));
  out = applyCopyRewriteRules(out, SHARED_SANITIZE_RULES, { brandName });
  out = applyCopyRewriteRules(out, resolveProfileSanitizeRules('medical'), { brandName });
  if (Array.isArray(extraRules) && extraRules.length) {
    out = applyCopyRewriteRules(out, extraRules, { brandName });
  }
  const fullEyeCtx = `${contextHint}\n${out}`.replaceAll(GUIDELINE_GUARD.citation_term, '');
  if (out.includes(GUIDELINE_GUARD.citation_term) && !EYE_TOPIC_CONTEXT_RE.test(fullEyeCtx)) {
    out = out.replace(/中国干眼临床诊疗专家共识（\d{4}年）[、，,]?\s*/g, '');
    out = out.replace(/[、，,]\s*中国干眼临床诊疗专家共识（\d{4}年）/g, '');
  }
  out = out.replace(/(?:^|\n)[ \t]*参考资料[ \t]*\n[ \t]*(?:\n[ \t]*)*(?=(?:医学科普|健康科普|本内容|【话题】|【置顶评论】|$))/g, '\n');
  // Collapse duplicate/compound mosquito-repellent substitutions introduced by single-ingredient rewrites
  out = out.replace(/合规驱蚊(?:有效)?成分(?:[、，,或和及与]\s*合规驱蚊(?:有效)?成分)+(?:驱避剂|驱蚊剂)?/g, '合规驱蚊剂');
  out = out.replace(/合规驱蚊(?:有效)?成分驱避剂/g, '合规驱蚊剂');
  // Deduplicate repeated or dual medical disclaimers
  if (/(?:医学|健康)科普仅供参考/.test(out)) {
    out = out.replace(/\n*[ \t]*本内容仅作一般健康科普，不能替代个体化诊断和治疗建议。/g, '');
  }
  const seenDisclaimerLines = new Set();
  out = out.split('\n').filter((line) => {
    const trimmed = line.trim();
    if (/^(?:(?:医学|健康)科普仅供参考|本内容仅作一般健康科普)/.test(trimmed)) {
      if (seenDisclaimerLines.has(trimmed)) return false;
      seenDisclaimerLines.add(trimmed);
    }
    return true;
  }).join('\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  if (maxLen != null && unicodeLength(out) > maxLen) {
    out = [...out].slice(0, maxLen).join('');
  }
  return out;
}

function stripMarkdownPreservingTopics(input) {
  let out = String(input ?? '').replace(/#([^\s#]{1,40})\[话题\]#/g, '#$1');
  const protectedTopics = [];
  out = out.replace(/(^|\s)(#[^\s#]{1,40})/g, (_, lead, tag) => {
    const token = `@@XHS_TOPIC_${protectedTopics.length}@@`;
    protectedTopics.push(tag);
    return `${lead}${token}`;
  });
  out = removeMarkdown(out, { stripListLeaders: false, useImgAltText: true });
  protectedTopics.forEach((tag, idx) => {
    out = out.replaceAll(`@@XHS_TOPIC_${idx}@@`, tag);
  });
  return out;
}

function sanitizeHumanitiesBlock(block, { stripMarkdown = true, brandName = '', extraRules = null } = {}) {
  if (!block) return String(block ?? '');
  let out = healMidWordBrokenCommas(String(block));
  if (stripMarkdown) {
    out = stripMarkdownPreservingTopics(out);
  }
  out = applyCopyRewriteRules(out, SHARED_SANITIZE_RULES, { brandName });
  out = applyCopyRewriteRules(out, resolveProfileSanitizeRules('humanities'), { brandName });
  if (Array.isArray(extraRules) && extraRules.length) {
    out = applyCopyRewriteRules(out, extraRules, { brandName });
  }
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const match of out.matchAll(MED_SUPERLATIVE_RE)) {
      const prefix = out.slice(Math.max(0, match.index - 22), match.index);
      const suffix = out.slice(match.index + match[0].length, Math.min(out.length, match.index + match[0].length + 14));
      if (!DEBUNK_PREFIX_RE.test(prefix) && !DEBUNK_SUFFIX_RE.test(suffix)) {
        out = `${out.slice(0, match.index)}所谓${out.slice(match.index)}`;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  for (let pass = 0; pass < 6; pass++) {
    const rem = auditTextCompliance(out, { profile: 'humanities-editorial', surface: 'post.body', checkMarkdown: stripMarkdown });
    if (!rem.length) break;
    for (const v of rem) {
      const tok = String(v.matched || '').trim();
      if (tok && out.includes(tok)) {
        if (v.code === 'controlled_substance_recreational_framing') {
          out = out.replace(new RegExp(R195.recreational_abuse.pattern, 'g'), '历史现场');
        } else {
          out = out.replaceAll(tok, '历史文献');
        }
      }
    }
  }
  return out;
}

export function computeXhsBodyBudget(topics = [], maxTotalChars = 1000) {
  const seen = new Set();
  const cleanTopics = [];
  for (const raw of (Array.isArray(topics) ? topics : [])) {
    const t = String(raw ?? '').trim().replace(/^#+/, '').replace(/\[话题\]#?$/, '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    cleanTopics.push(t);
  }
  const topicCost = cleanTopics.reduce((acc, t) => acc + unicodeLength(t) + 1, 0);
  const margin = cleanTopics.length > 0 ? 4 : 0;
  return Math.max(80, Math.min(maxTotalChars, maxTotalChars - topicCost - margin));
}

function stripUnclosedTrailingOpeners(text) {
  let out = String(text ?? '').trimEnd();
  const pairs = [
    ['（', '）'],
    ['(', ')'],
    ['“', '”'],
    ['「', '」'],
    ['《', '》'],
  ];
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const [open, close] of pairs) {
      const openCount = (out.split(open).length - 1);
      const closeCount = (out.split(close).length - 1);
      if (openCount > closeCount) {
        const idx = out.lastIndexOf(open);
        if (idx >= 0 && idx >= Math.floor(out.length * 0.65)) {
          out = out.slice(0, idx).replace(/[，,；;：:、\s]+$/, '').trimEnd();
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return out;
}

function trimBodyCleanlyToLimit(text, limit) {
  const chars = [...String(text ?? '').trim()];
  if (chars.length <= limit) return chars.join('');
  if (limit <= 0) return '';
  const window = chars.slice(0, limit).join('');
  const minPos = Math.floor(limit * 0.72);
  let cutIdx = -1;
  for (let i = limit - 1; i >= minPos; i -= 1) {
    if (/[。！？!?\n]/.test(chars[i])) {
      cutIdx = i + 1;
      break;
    }
  }
  if (cutIdx < 0) {
    for (let i = limit - 1; i >= minPos; i -= 1) {
      if (/[；;，,]/.test(chars[i])) {
        cutIdx = i;
        break;
      }
    }
  }
  let candidate = (cutIdx > 0 ? chars.slice(0, cutIdx).join('') : window).trimEnd();
  candidate = candidate.replace(/[，,；;：:、]+$/, '').trimEnd();
  const stripped = stripUnclosedTrailingOpeners(candidate);
  if (stripped !== candidate) {
    candidate = stripped;
    if (!/[。！？!?]$/.test(candidate)) {
      const cChars = [...candidate];
      const fallbackMin = Math.floor(limit * 0.55);
      for (let i = cChars.length - 1; i >= fallbackMin; i -= 1) {
        if (/[。！？!?\n]/.test(cChars[i])) {
          candidate = cChars.slice(0, i + 1).join('').trimEnd();
          break;
        }
      }
    }
  }
  if (unicodeLength(candidate) > limit) {
    candidate = [...candidate].slice(0, limit).join('').trimEnd();
  }
  return candidate;
}

export function fitBodyToXhsBudget(body, topics = [], maxTotalChars = 1000) {
  const raw = String(body ?? '').trim();
  const budget = computeXhsBodyBudget(topics, maxTotalChars);
  if (unicodeLength(raw) <= budget) return raw;
  const paragraphs = raw.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length >= 2) {
    const tail = paragraphs[paragraphs.length - 1];
    const isFooter = /^(?:本内容基于|参考资料|医学科普仅供参考|健康科普仅供参考|本内容仅作)/.test(tail);
    if (isFooter) {
      const tailLen = unicodeLength(tail);
      const mainBudget = budget - tailLen - 2;
      if (mainBudget >= 200) {
        const mainText = paragraphs.slice(0, -1).join('\n\n');
        const trimmedMain = trimBodyCleanlyToLimit(mainText, mainBudget);
        if (trimmedMain) {
          const combined = `${trimmedMain}\n\n${tail}`;
          if (unicodeLength(combined) <= budget) return combined;
        }
      }
    }
  }
  return trimBodyCleanlyToLimit(raw, budget);
}

export function sanitizeHumanitiesEditorialText(text, { maxLen = null, isSrt = false, brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  const raw = String(text);
  if (isSrt) {
    const linesOut = raw.split(/\r?\n/).map((ln) => {
      if (!ln.trim() || SRT_TIMING_LINE_RE.test(ln.trim())) return ln;
      return sanitizeHumanitiesBlock(ln, { stripMarkdown: false, brandName, extraRules });
    });
    return linesOut.join('\n');
  }
  let out = sanitizeHumanitiesBlock(raw, { stripMarkdown: true, brandName, extraRules }).replace(/[ \t]{2,}/g, ' ').trim();
  if (maxLen != null && unicodeLength(out) > maxLen) {
    out = [...out].slice(0, maxLen).join('').trimEnd();
  }
  return out;
}

export function sanitizeTextForProfile(
  text,
  { profile = 'general', maxLen = null, isSrt = false, contextHint = '', brandName = '', extraRules = null } = {},
) {
  if (!text) return String(text ?? '');
  const resolved = normalizeComplianceProfile(profile, 'general');
  if (resolved === 'off') {
    return String(text);
  }
  if (isSrt && resolved !== 'humanities-editorial') {
    const raw = String(text);
    const linesOut = raw.split(/\r?\n/).map((ln) => {
      if (!ln.trim() || SRT_TIMING_LINE_RE.test(ln.trim())) return ln;
      if (resolved === 'medical-science') {
        return sanitizeMedicalComplianceText(ln, { contextHint, brandName, extraRules });
      }
      let cleaned = healMidWordBrokenCommas(ln);
      cleaned = applyCopyRewriteRules(cleaned, SHARED_SANITIZE_RULES, { brandName });
      if (Array.isArray(extraRules) && extraRules.length) {
        cleaned = applyCopyRewriteRules(cleaned, extraRules, { brandName });
      }
      return cleaned;
    });
    return linesOut.join('\n');
  }
  if (resolved === 'medical-science') {
    return sanitizeMedicalComplianceText(text, { maxLen, contextHint, brandName, extraRules });
  }
  if (resolved === 'humanities-editorial') {
    return sanitizeHumanitiesEditorialText(text, { maxLen, isSrt, brandName, extraRules });
  }
  let out = healMidWordBrokenCommas(text);
  out = applyCopyRewriteRules(out, SHARED_SANITIZE_RULES, { brandName });
  if (Array.isArray(extraRules) && extraRules.length) {
    out = applyCopyRewriteRules(out, extraRules, { brandName });
  }
  if (maxLen != null && unicodeLength(out) > maxLen) {
    out = [...out].slice(0, maxLen).join('').trimEnd();
  }
  return out;
}

function stripSubtitleTimingLines(raw) {
  const input = String(raw ?? '');
  if (!input.trim()) return '';
  if (!/^\s*WEBVTT\b/i.test(input)) {
    const cues = SRT_PARSER.fromSrt(input);
    if (Array.isArray(cues) && cues.length > 0) {
      return cues.map((c) => String(c.text || '').trim()).filter(Boolean).join('\n');
    }
  }
  return input
    .split(/\r?\n/)
    .filter(line => {
      const t = line.trim();
      if (!t || /^\d+$/.test(t) || /^WEBVTT\b/i.test(t)) return false;
      if (/^\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{2,3}/.test(t)) return false;
      return true;
    })
    .join('\n');
}

export function auditTextCompliance(text, {
  profile = 'general',
  surface = 'text',
  checkMarkdown = true,
  visualSurface = false,
  contextHint = '',
} = {}) {
  const resolvedProfile = normalizeComplianceProfile(profile, 'general');
  if (resolvedProfile === 'off' || !text) return [];
  const cleaned = String(text).replace(PROSODY_TAG_RE, (_, word) => word);
  const violations = [];
  const seen = new Set();

  const record = (code, matched, snippet) => {
    const key = `${surface}:${code}:${snippet}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ surface, code, matched, snippet });
  };

  if (checkMarkdown) {
    for (const [code, regex] of MARKDOWN_RULES) {
      for (const match of cleaned.matchAll(regex)) {
        const hit = match[0].trim();
        record(code, hit, hit.slice(0, 80));
      }
    }
  }

  if (surface === 'post.title') {
    const labelHit = /^\s*(?:【\s*(?:标题|题目|正文|话题|置顶评论)\s*】|(?:标题|题目|正文|话题|置顶评论|Title|Body)\s*[:：])/i.exec(cleaned);
    if (labelHit) {
      record('internal_template_label_leak', labelHit[0].trim(), cleaned.slice(0, 60));
    }
  } else if (surface === 'post.body') {
    const labelHit = /^\s*(?:【\s*(?:标题|正文|话题|置顶评论)\s*】|(?:标题|正文|话题|置顶评论|Body)\s*[:：])(?:\s|$)/i.exec(cleaned);
    if (labelHit) {
      record('internal_template_label_leak', labelHit[0].trim(), cleaned.slice(0, 60));
    }
  }

  if (resolvedProfile === 'humanities-editorial') {
    for (const [code, regex] of HUMANITIES_RULES) {
      for (const match of cleaned.matchAll(regex)) {
        const start = Math.max(0, match.index - 10);
        const end = Math.min(cleaned.length, match.index + match[0].length + 14);
        record(code, match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
      }
    }
  }

  if (resolvedProfile === 'medical-science') {
    if (!String(surface || '').startsWith('subtitle/')) {
      for (const item of MED_NON_SUBTITLE_RULES) {
        for (const match of cleaned.matchAll(item.regex)) {
          const hit = (item.captureGroup && match[item.captureGroup]) ? match[item.captureGroup] : match[0].trim();
          const start = Math.max(0, match.index - 8);
          const end = Math.min(cleaned.length, match.index + match[0].length + 12);
          record(item.code, hit, cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
        }
      }
    }
    for (const [code, regex] of MED_ALL_SURFACE_RULES) {
      for (const match of cleaned.matchAll(regex)) {
        const start = Math.max(0, match.index - 10);
        const end = Math.min(cleaned.length, match.index + match[0].length + 12);
        record(code, match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
      }
    }
    const fullEyeCtx = `${contextHint || ''}\n${cleaned}`;
    if (DRY_EYE_CONSENSUS_RE.test(cleaned) && !EYE_TOPIC_CONTEXT_RE.test(fullEyeCtx.replaceAll(GUIDELINE_GUARD.citation_term, ''))) {
      record(GUIDELINE_GUARD.code, GUIDELINE_GUARD.citation_term, GUIDELINE_GUARD.citation_term);
    }
    if (surface === 'post.body' && /(?:^|\n)[ \t]*参考资料[ \t]*\n[ \t]*(?:\n[ \t]*)*(?=(?:医学科普|健康科普|本内容|【话题】|【置顶评论】|$))/.test(cleaned)) {
      record('empty_reference_section', '参考资料', '参考资料（空）');
    }
  }

  if (resolvedProfile === 'medical-science' || resolvedProfile === 'humanities-editorial') {
    for (const match of cleaned.matchAll(INHALANT_SLANG_RE)) {
      const start = Math.max(0, match.index - 10);
      const end = Math.min(cleaned.length, match.index + match[0].length + 12);
      record(R195.inhalant_slang.code, match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
    }

    for (const clause of cleaned.split(/[。！？!?\n]+/)) {
      const chem = CONTROLLED_SUBSTANCE_RE.exec(clause);
      const party = RECREATIONAL_ABUSE_RE.exec(clause);
      if (chem && party) {
        record('controlled_substance_recreational_framing', chem[0], clause.trim().slice(0, 80));
      }
    }

    for (const match of cleaned.matchAll(MED_SUPERLATIVE_RE)) {
      const prefix = cleaned.slice(Math.max(0, match.index - 22), match.index);
      const suffix = cleaned.slice(match.index + match[0].length, Math.min(cleaned.length, match.index + match[0].length + 14));
      if (!DEBUNK_PREFIX_RE.test(prefix) && !DEBUNK_SUFFIX_RE.test(suffix)) {
        const ctx = cleaned.slice(Math.max(0, match.index - 10), Math.min(cleaned.length, match.index + match[0].length + 10)).replace(/\s+/g, ' ').trim();
        record(R195.medical_superlative.code, match[0], ctx);
      }
    }

    for (const [code, regex] of R195_DIRECT_RULES) {
      for (const match of cleaned.matchAll(regex)) {
        record(code, match[0], match[0]);
      }
    }

    if (visualSurface) {
      for (const match of cleaned.matchAll(STAGE_INJECTION_VISUAL_RE)) {
        record(R195.visual_surface_rule.code, match[0], match[0]);
      }
    }
  }

  return violations;
}

export async function preflightPackageCompliance(inputOrContent, { profile = 'general' } = {}) {
  const pkgPathHint = typeof inputOrContent === 'string' ? inputOrContent : inputOrContent?.manifestPath;
  const content = typeof inputOrContent === 'string'
    ? await inspectPackage(inputOrContent)
    : inputOrContent;
  const resolvedProfile = normalizeComplianceProfile(
    profile ?? content?.complianceProfile ?? process.env.XHS_OPS_COMPLIANCE_PROFILE,
    'general',
  );
  if (resolvedProfile === 'off') {
    return { ok: true, profile: 'off', surfacesChecked: [], violationCount: 0, violations: [] };
  }

  const violations = [];
  const surfacesChecked = [];
  const maxTitle = RAW_PACK.limits?.max_title_chars || 20;
  const maxBody = RAW_PACK.limits?.max_body_chars || 1000;

  if (content.title != null) {
    surfacesChecked.push('post.title');
    if (unicodeLength(content.title) > maxTitle) {
      violations.push({ surface: 'post.title', code: 'title_length_exceeded', matched: String(unicodeLength(content.title)), snippet: content.title });
    }
    violations.push(...auditTextCompliance(content.title, { profile: resolvedProfile, surface: 'post.title', checkMarkdown: true }));
  }

  if (content.body != null) {
    surfacesChecked.push('post.body');
    if (unicodeLength(content.body) > maxBody) {
      violations.push({ surface: 'post.body', code: 'body_length_exceeded', matched: String(unicodeLength(content.body)), snippet: content.body.slice(0, 80) });
    }
    violations.push(...auditTextCompliance(content.body, { profile: resolvedProfile, surface: 'post.body', checkMarkdown: true, contextHint: content.title || '' }));
  }

  if (Array.isArray(content.topics) && content.topics.length) {
    surfacesChecked.push('post.topics');
    violations.push(...auditTextCompliance(content.topics.join(' '), {
      profile: resolvedProfile,
      surface: 'post.topics',
      checkMarkdown: false,
    }));
  }

  if (content.subtitle?.path) {
    try {
      const rawSub = await fs.readFile(path.resolve(content.subtitle.path), 'utf8');
      const subSurface = `subtitle/${path.basename(content.subtitle.path)}`;
      surfacesChecked.push(subSurface);
      violations.push(...auditTextCompliance(stripSubtitleTimingLines(rawSub), {
        profile: resolvedProfile,
        surface: subSurface,
        checkMarkdown: false,
        visualSurface: false,
      }));
    } catch {
      // Missing or unreadable subtitle file is already checked by inspectPackage.
    }
  }

  const pkgDir = content?.packageDir || (pkgPathHint ? (pkgPathHint.endsWith('.json') ? path.dirname(pkgPathHint) : pkgPathHint) : null);
  if (pkgDir) {
    try {
      const rawBundle = await fs.readFile(path.join(path.resolve(pkgDir), 'bundle.json'), 'utf8');
      const bundleDoc = JSON.parse(rawBundle);
      if (Array.isArray(bundleDoc?.slide_texts)) {
        bundleDoc.slide_texts.forEach((stxt, idx) => {
          const sSurf = `slide/0${idx + 1}`;
          surfacesChecked.push(sSurf);
          violations.push(...auditTextCompliance(String(stxt || ''), {
            profile: resolvedProfile,
            surface: sSurf,
            checkMarkdown: true,
            visualSurface: false,
          }));
        });
      }
    } catch {
      // Optional bundle.json metadata
    }
  }

  return {
    ok: violations.length === 0,
    profile: resolvedProfile,
    packVersion: RAW_PACK.version,
    surfacesChecked,
    violationCount: violations.length,
    violations,
  };
}

export async function assertPackageCompliance(inputOrContent, { profile = 'general' } = {}) {
  const report = await preflightPackageCompliance(inputOrContent, { profile });
  if (!report.ok) {
    throw new ComplianceError(report.violations, report.profile);
  }
  return report;
}

export function canonicalJsonSha256(payload) {
  const encoded = canonicalize(payload);
  return createHash('sha256').update(encoded, 'utf8').digest('hex');
}

export function computeComplianceDigest({
  policySha256,
  validatorVer = RULE195_VALIDATOR_VER,
  title = '',
  xhsTitle = '',
  evaluatedFilesSha256 = {},
} = {}) {
  const filesSorted = {};
  for (const k of Object.keys(evaluatedFilesSha256 || {}).sort()) {
    filesSorted[String(k)] = String(evaluatedFilesSha256[k]);
  }
  const digestHex = canonicalJsonSha256({
    files: filesSorted,
    policy_sha256: String(policySha256 || ''),
    titles: {
      title: String(title || ''),
      xhs_title: String(xhsTitle || ''),
    },
    validator_ver: String(validatorVer || RULE195_VALIDATOR_VER),
  });
  return `v3:comp:${digestHex.slice(0, 32)}`;
}

async function sha256FileLocal(filePath) {
  const raw = await fs.readFile(filePath);
  return createHash('sha256').update(raw).digest('hex');
}

export async function collectBundleEvaluatedFilesSha256(dirPath, bundleDoc = null) {
  const resolvedDir = path.resolve(dirPath);
  let doc = bundleDoc;
  if (!doc) {
    try {
      doc = JSON.parse(await fs.readFile(path.join(resolvedDir, 'bundle.json'), 'utf8'));
    } catch {
      doc = {};
    }
  }
  const filesSha = {};
  for (const fname of [...EVALUATED_BUNDLE_TEXT_FILES].sort()) {
    const fp = path.join(resolvedDir, fname);
    if (existsSync(fp)) {
      filesSha[fname] = await sha256FileLocal(fp);
    }
  }
  if (Array.isArray(doc?.slide_texts) && doc.slide_texts.length > 0) {
    const joined = doc.slide_texts.map((x) => String(x ?? '')).join('\n');
    filesSha.slide_texts_sha256 = createHash('sha256').update(joined, 'utf8').digest('hex');
  }
  return filesSha;
}

function auditRule195SurfaceWithPack(text, pack, { surface = 'text', visualSurface = false } = {}) {
  if (!text || !String(text).trim()) return [];
  const pTag = pack?.prosody_tag ? compileRule(pack.prosody_tag) : PROSODY_TAG_RE;
  const cleaned = String(text).replace(pTag, (_, word) => word);
  const r195 = pack?.shared_rule195_rules || R195;
  const inhalantRe = compileRule(r195.inhalant_slang);
  const controlledRe = compileRule(r195.controlled_substance);
  const recreationalRe = compileRule(r195.recreational_abuse);
  const medSupRe = compileRule(r195.medical_superlative);
  const debunkPreRe = new RegExp(r195.medical_superlative.debunk_prefix_pattern);
  const debunkSufRe = new RegExp(r195.medical_superlative.debunk_suffix_pattern);
  const directRules = (r195.direct_rules || []).map((r) => [r.code, compileRule(r)]);
  const extraTerms = [
    ...(Array.isArray(pack?.hard_prohibited_terms) ? pack.hard_prohibited_terms : []),
    ...(Array.isArray(pack?.prohibited_terms) ? pack.prohibited_terms : []),
  ].map((t) => String(t || '').trim()).filter(Boolean);

  const violations = [];
  const seen = new Set();
  const record = (code, matched, snippet) => {
    const cleanSnip = String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const key = `${surface}:${code}:${cleanSnip}`;
    if (!seen.has(key)) {
      seen.add(key);
      violations.push({ surface, code, matched, snippet: cleanSnip });
    }
  };

  for (const match of cleaned.matchAll(inhalantRe)) {
    const start = Math.max(0, match.index - 10);
    const end = Math.min(cleaned.length, match.index + match[0].length + 12);
    record(r195.inhalant_slang.code || 'recreational_inhalant_slang', match[0], cleaned.slice(start, end));
  }

  for (const clause of cleaned.split(/[。！？!?\n]+/)) {
    const chem = controlledRe.exec(clause);
    const party = recreationalRe.exec(clause);
    if (chem && party) {
      record('controlled_substance_recreational_framing', chem[0], clause);
    }
  }

  for (const match of cleaned.matchAll(medSupRe)) {
    const prefix = cleaned.slice(Math.max(0, match.index - 22), match.index);
    const suffix = cleaned.slice(match.index + match[0].length, Math.min(cleaned.length, match.index + match[0].length + 14));
    if (!debunkPreRe.test(prefix) && !debunkSufRe.test(suffix)) {
      const ctx = cleaned.slice(Math.max(0, match.index - 10), Math.min(cleaned.length, match.index + match[0].length + 10));
      record(r195.medical_superlative.code || 'unnegated_medical_superlative', match[0], ctx);
    }
  }

  for (const [code, regex] of directRules) {
    for (const match of cleaned.matchAll(regex)) {
      record(code, match[0], match[0]);
    }
  }

  if (visualSurface && r195.visual_surface_rule) {
    const visRe = compileRule(r195.visual_surface_rule);
    for (const match of cleaned.matchAll(visRe)) {
      record(r195.visual_surface_rule.code || 'visual_rule195_violation', match[0], match[0]);
    }
  }

  for (const term of extraTerms) {
    if (cleaned.includes(term)) {
      record('prohibited_term', term, term);
    }
  }

  return violations;
}

export async function auditPackageCompliance(dirPath, { bundleDoc = null, packPath = null, profile = null } = {}) {
  const resolvedDir = path.resolve(dirPath);
  const activePolicy = resolveActivePolicyPack({ packPath });
  let doc = bundleDoc;
  if (!doc) {
    doc = JSON.parse(await fs.readFile(path.join(resolvedDir, 'bundle.json'), 'utf8'));
  }
  const violations = [];
  const itemObj = doc?.item && typeof doc.item === 'object' ? doc.item : {};
  for (const [surf, val] of [
    ['bundle.title', doc?.title],
    ['bundle.xhs_title', doc?.xhs_title],
    ['bundle.item.title', itemObj?.title],
  ]) {
    if (typeof val === 'string' && val.trim()) {
      violations.push(...auditRule195SurfaceWithPack(val, activePolicy.pack, { surface: surf }));
    }
  }

  if (Array.isArray(doc?.slide_texts)) {
    doc.slide_texts.forEach((stxt, idx) => {
      if (typeof stxt === 'string' && stxt.trim()) {
        violations.push(...auditRule195SurfaceWithPack(stxt, activePolicy.pack, {
          surface: `slide/${String(idx + 1).padStart(2, '0')}`,
        }));
      }
    });
  }

  const filesMap = doc?.files && typeof doc.files === 'object' ? doc.files : {};
  if ('小红书文案.txt' in filesMap && !existsSync(path.join(resolvedDir, '小红书文案.txt'))) {
    violations.push({
      surface: '小红书文案.txt',
      code: 'missing_declared_copy',
      matched: '小红书文案.txt',
      snippet: 'missing declared copy file',
    });
  }

  for (const copyName of ['小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md']) {
    const cp = path.join(resolvedDir, copyName);
    if (existsSync(cp)) {
      const rawCopy = await fs.readFile(cp, 'utf8');
      violations.push(...auditRule195SurfaceWithPack(rawCopy, activePolicy.pack, { surface: copyName }));
    }
  }

  const postPath = path.join(resolvedDir, 'post.json');
  if (existsSync(postPath)) {
    const postDoc = JSON.parse(await fs.readFile(postPath, 'utf8'));
    for (const pk of ['title', 'body']) {
      if (typeof postDoc?.[pk] === 'string' && postDoc[pk].trim()) {
        violations.push(...auditRule195SurfaceWithPack(postDoc[pk], activePolicy.pack, { surface: `post.${pk}` }));
      }
    }
    if (Array.isArray(postDoc?.topics) && postDoc.topics.length) {
      violations.push(...auditRule195SurfaceWithPack(postDoc.topics.join(' '), activePolicy.pack, { surface: 'post.topics' }));
    }
    if (profile) {
      const profReport = await preflightPackageCompliance(postPath, { profile });
      if (!profReport.ok) {
        violations.push(...profReport.violations);
      }
    }
  }

  const seenInodes = new Set();
  for (const srtName of ['subtitles.srt', '字幕.srt', 'video.srt']) {
    const sp = path.join(resolvedDir, srtName);
    if (existsSync(sp)) {
      const st = await fs.stat(sp);
      const inoKey = `${st.dev}:${st.ino}`;
      if (seenInodes.has(inoKey)) continue;
      seenInodes.add(inoKey);
      const rawSrt = await fs.readFile(sp, 'utf8');
      violations.push(...auditRule195SurfaceWithPack(stripSubtitleTimingLines(rawSrt), activePolicy.pack, {
        surface: `subtitle/${srtName}`,
      }));
    }
  }

  const evaluatedFilesSha256 = await collectBundleEvaluatedFilesSha256(resolvedDir, doc);
  const complianceDigest = computeComplianceDigest({
    policySha256: activePolicy.policySha256,
    validatorVer: RULE195_VALIDATOR_VER,
    title: String(doc?.title || ''),
    xhsTitle: String(doc?.xhs_title || ''),
    evaluatedFilesSha256,
  });

  return {
    ok: violations.length === 0,
    profile: profile ? normalizeComplianceProfile(profile, 'general') : 'rule195',
    policyRev: activePolicy.policyRev,
    policySha256: activePolicy.policySha256,
    evaluatedFilesSha256,
    complianceDigest,
    violationCount: violations.length,
    violations,
  };
}

export async function verifyBundleComplianceAdmission(
  dirPath,
  bundleDoc = null,
  { packPath = null, profile = null } = {},
) {
  const resolvedDir = path.resolve(dirPath);
  const activePolicy = resolveActivePolicyPack({ packPath });
  let doc = bundleDoc;
  if (!doc) {
    doc = JSON.parse(await fs.readFile(path.join(resolvedDir, 'bundle.json'), 'utf8'));
  }

  const receipt = doc?.compliance_receipt;
  let mismatchReason = '';
  if (!receipt || typeof receipt !== 'object') {
    mismatchReason = 'missing_receipt';
  } else if (receipt.compliance_ok === 0 || receipt.compliance_ok === false) {
    mismatchReason = 'explicit_rejected_receipt';
  } else if (String(receipt.policy_sha256 || '') !== activePolicy.policySha256) {
    mismatchReason = 'policy_sha256_mismatch';
  } else if (String(receipt.validator_ver || '') !== RULE195_VALIDATOR_VER) {
    mismatchReason = 'validator_ver_mismatch';
  } else {
    const actualFilesSha = await collectBundleEvaluatedFilesSha256(resolvedDir, doc);
    const recFiles = receipt.evaluated_files_sha256 && typeof receipt.evaluated_files_sha256 === 'object'
      ? receipt.evaluated_files_sha256
      : null;
    if (!recFiles) {
      mismatchReason = 'missing_evaluated_files_sha256';
    } else {
      const actualKeys = Object.keys(actualFilesSha);
      for (const k of actualKeys) {
        if (String(recFiles[k] || '') !== actualFilesSha[k]) {
          mismatchReason = `file_sha256_mismatch:${k}`;
          break;
        }
      }
      if (!mismatchReason) {
        const expectedDigest = computeComplianceDigest({
          policySha256: activePolicy.policySha256,
          validatorVer: RULE195_VALIDATOR_VER,
          title: String(doc?.title || ''),
          xhsTitle: String(doc?.xhs_title || ''),
          evaluatedFilesSha256: recFiles,
        });
        if (String(receipt.compliance_digest || '') !== expectedDigest) {
          mismatchReason = 'compliance_digest_mismatch';
        } else {
          return {
            ok: true,
            mode: 'receipt_verified',
            mismatchReason: null,
            policyRev: activePolicy.policyRev,
            policySha256: activePolicy.policySha256,
            complianceDigest: expectedDigest,
          };
        }
      }
    }
  }

  const report = await auditPackageCompliance(resolvedDir, { bundleDoc: doc, packPath, profile });
  if (!report.ok) {
    throw new ComplianceError(report.violations, report.profile);
  }
  return {
    ok: true,
    mode: 'revalidated_on_mismatch',
    mismatchReason,
    policyRev: report.policyRev,
    policySha256: report.policySha256,
    complianceDigest: report.complianceDigest,
  };
}
