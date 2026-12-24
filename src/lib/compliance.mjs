import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { inspectPackage, unicodeLength } from './package.mjs';

const PACK_URL = new URL('../../compliance_packs/xiaohongshu_rule195.json', import.meta.url);
const RAW_PACK = Object.freeze(JSON.parse(readFileSync(PACK_URL, 'utf8')));

export function loadCompliancePack() {
  return RAW_PACK;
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

const BROKEN_COMMA_MAP = RAW_PACK.mid_word_broken_comma_map || {};
const BROKEN_COMMA_KEYS = Object.keys(BROKEN_COMMA_MAP).sort((a, b) => b.length - a.length);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BROKEN_COMMA_RE = BROKEN_COMMA_KEYS.length
  ? new RegExp(BROKEN_COMMA_KEYS.map(escapeRegex).join('|'), 'g')
  : null;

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
const MED_SANITIZE_RULES = (RAW_PACK.medical_sanitize_rules || []).map(compileSanitizeRulePair);
const HUM_SANITIZE_RULES = (RAW_PACK.humanities_sanitize_rules || []).map(compileSanitizeRulePair);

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
const PROTO_RE_PART = ['ht', 'tps?:\\/\\/'].join('');
const RAW_MD_LINK_CLEAN_RE = new RegExp(`\\[([^\\]\\n]{1,80})\\]\\((?:${PROTO_RE_PART}|\\/)[^)\\s]+\\)`, 'g');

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

export function healMidWordBrokenCommas(text) {
  if (!text || !BROKEN_COMMA_RE || !String(text).includes('，')) return String(text ?? '');
  return String(text).replace(BROKEN_COMMA_RE, (m) => BROKEN_COMMA_MAP[m] ?? m);
}

export function sanitizeMedicalComplianceText(text, { maxLen = null, contextHint = '', brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  let out = healMidWordBrokenCommas(String(text));
  out = applyCopyRewriteRules(out, SHARED_SANITIZE_RULES, { brandName });
  out = applyCopyRewriteRules(out, MED_SANITIZE_RULES, { brandName });
  if (Array.isArray(extraRules) && extraRules.length) {
    out = applyCopyRewriteRules(out, extraRules, { brandName });
  }
  const fullEyeCtx = `${contextHint}\n${out}`.replaceAll(GUIDELINE_GUARD.citation_term, '');
  if (out.includes(GUIDELINE_GUARD.citation_term) && !EYE_TOPIC_CONTEXT_RE.test(fullEyeCtx)) {
    out = out.replace(/中国干眼临床诊疗专家共识（\d{4}年）[、，,]?\s*/g, '');
    out = out.replace(/[、，,]\s*中国干眼临床诊疗专家共识（\d{4}年）/g, '');
  }
  out = out.replace(/(?:^|\n)[ \t]*参考资料[ \t]*\n[ \t]*(?:\n[ \t]*)*(?=(?:医学科普|健康科普|本内容|【话题】|【置顶评论】|$))/g, '\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  if (maxLen != null && unicodeLength(out) > maxLen) {
    out = [...out].slice(0, maxLen).join('');
  }
  return out;
}

function sanitizeHumanitiesBlock(block, { stripMarkdown = true, brandName = '', extraRules = null } = {}) {
  if (!block) return String(block ?? '');
  let out = healMidWordBrokenCommas(String(block));
  if (stripMarkdown) {
    out = out.replace(RAW_MD_LINK_CLEAN_RE, '$1');
    out = out.replace(/\*\*([^*\n]{1,120})\*\*/g, '$1');
    out = out.replace(/`([^`\n]{1,120})`/g, '$1');
    out = out.replace(/^\s*#{1,6}\s+/gm, '');
    out = out.replace(/#([^\s#]{1,40})\[话题\]#/g, '#$1');
  }
  out = applyCopyRewriteRules(out, SHARED_SANITIZE_RULES, { brandName });
  out = applyCopyRewriteRules(out, HUM_SANITIZE_RULES, { brandName });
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

export function sanitizeHumanitiesEditorialText(text, { maxLen = null, isSrt = false, brandName = '', extraRules = null } = {}) {
  if (!text) return String(text ?? '');
  const raw = String(text);
  if (isSrt) {
    const linesOut = raw.split(/\r?\n/).map((ln) => {
      if (!ln.trim() || SRT_TIMING_LINE_RE.test(ln.trim())) return ln;
      return sanitizeHumanitiesBlock(ln, { stripMarkdown: false, brandName, extraRules });
    });
    return linesOut.join('\n') + (raw.endsWith('\n') && !linesOut.at(-1)?.endsWith('\n') ? '' : '');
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
  return String(raw ?? '')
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
