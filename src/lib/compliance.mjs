import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { inspectPackage, unicodeLength } from './package.mjs';

export const COMPLIANCE_PROFILES = Object.freeze(['off', 'general', 'medical-science']);

const PROSODY_TAG_RE = /<([^<>|]+)\|([^<>|]+)>/g;
const RAW_MD_BOLD_RE = /\*\*[^*\n]{1,120}\*\*/g;
const RAW_MD_CODE_RE = /`[^`\n]{1,120}`/g;
const RAW_MD_HEADING_RE = /(?:^|\n)\s*#{1,6}\s+\S[^\n]{0,80}/g;
const RAW_MD_LINK_RE = new RegExp('\\[[^\\]\\n]{1,80}\\]\\((?:ht' + 'tps?:\\/\\/|\\/)[^)\\s]+\\)', 'g');
const RAW_PLATFORM_TOPIC_TOKEN_RE = /#[^\s#]{1,40}\[话题\]#/g;

const INHALANT_SLANG_RE = /笑气/g;
const CONTROLLED_SUBSTANCE_RE = /一氧化二氮|氧化亚氮|乙醚|氯仿|吗啡|鸦片|阿片|古柯碱|可卡因|海洛因|冰毒|大麻|致幻剂|迷幻蘑菇|死藤水|佩奥特|麦角酸|麻沸散|通仙散|蒙汗药|曼陀罗/;
const RECREATIONAL_ABUSE_RE = /杂耍派对|杂耍秀|狂欢夜|街头派对|致幻派对|娱乐玩具|吸一袋|吸一口|吸完[^，。！？；：\n]{0,12}(?:狂笑|大笑|撞破)|嗨翻/;
const MED_SUPERLATIVE_RE = /救命神药|包治百病|药到病除|根治百病|一针见效|永不复发|神效奇方|祖传秘方|灵丹妙药|百分之百治愈|100%治愈/g;
const DEBUNK_PREFIX_RE = /(?:不是|并非|绝非|没有|不存在|别信|勿信|切勿|不要信|不信|别冲着|别被|别买|警惕|远离|拒绝|所谓|号称|宣称|吹嘘|鼓吹|夸大宣传|虚假宣传|三无|迷信|骗局|不能|无法|难保|哪有|世上无|从无)[^。！？；：\n]{0,18}$/;
const DEBUNK_SUFFIX_RE = /^[^，。！？；：\n]{0,10}(?:虚假宣传|夸大宣传|骗局|迷信|幌子|噱头|谣言|陷阱)/;
const GRAPHIC_GORE_RE = /清醒锯腿|活生生锯断|活生生锯开|嘴咬血刀|血流如注|血肉横飞|开膛破肚|像屠宰场|如同屠宰场/g;
const VIOLENT_MANIPULATION_RE = /(?:高速|猛力|大力)?暴力(?:旋颈)?(?:推拿|正骨|复位|按摩|扳脖子|掰脖子|扭脖子)|(?:猛|大力|使劲|乱|暴力)?(?:掰|扳)脖子|把脖子(?:掰|扳|扭)得咔哒响|\bhigh-velocity\s+(?:neck|cervical)\s+manipulation\b|\bforceful\s+(?:high-velocity\s+)?neck\s+(?:cracking|manipulation)\b|\bforce-crack(?:ing)?\s+(?:your\s+)?neck\b/gi;
const STREET_IV_INFUSION_RE = /(?:输|打|挂|排队输)(?:点)?(?:活血|通血管|疏通血管|冲血管)(?:通血管)?(?:针|液|水)|活血通血管针|通血管针|美白针|水光针|溶脂针|童颜针|少女针|\bvessel-flushing\s+iv\s+drips?\b|\bflushing\s+blood\s+vessels\s+with\s+iv\b/gi;
const STAGE_INJECTION_VISUAL_RE = /\b(?:iv[_\s-]+hydration|iv[_\s-]+drip|iv[_\s-]+bag|infusion[_\s-]+bag|syringe|hypodermic|botox|hyaluronic[_\s-]+injection)\b|输液袋|吊瓶|注射器|针管/gi;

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
  if (['medical', 'medical-popular-science', 'clinical', 'rule195'].includes(value)) return 'medical-science';
  if (!COMPLIANCE_PROFILES.includes(value)) {
    throw new Error(`Unsupported compliance profile "${profile}"; expected ${COMPLIANCE_PROFILES.join(', ')}`);
  }
  return value;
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
    for (const [code, regex] of [
      ['raw_markdown_bold', RAW_MD_BOLD_RE],
      ['raw_markdown_code', RAW_MD_CODE_RE],
      ['raw_markdown_heading', RAW_MD_HEADING_RE],
      ['raw_markdown_link', RAW_MD_LINK_RE],
      ['raw_platform_topic_token', RAW_PLATFORM_TOPIC_TOKEN_RE],
    ]) {
      for (const match of cleaned.matchAll(regex)) {
        const hit = match[0].trim();
        record(code, hit, hit.slice(0, 80));
      }
    }
  }

  if (resolvedProfile === 'medical-science') {
    for (const match of cleaned.matchAll(INHALANT_SLANG_RE)) {
      const start = Math.max(0, match.index - 10);
      const end = Math.min(cleaned.length, match.index + match[0].length + 12);
      record('recreational_inhalant_slang', match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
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
        record('unnegated_medical_superlative', match[0], ctx);
      }
    }

    for (const [code, regex] of [
      ['graphic_surgical_gore', GRAPHIC_GORE_RE],
      ['high_risk_cervical_manipulation', VIOLENT_MANIPULATION_RE],
      ['unregulated_iv_or_cosmetic_injection', STREET_IV_INFUSION_RE],
    ]) {
      for (const match of cleaned.matchAll(regex)) {
        record(code, match[0], match[0]);
      }
    }

    if (visualSurface) {
      for (const match of cleaned.matchAll(STAGE_INJECTION_VISUAL_RE)) {
        record('visual_injection_or_iv_prop', match[0], match[0]);
      }
    }
  }

  return violations;
}

export async function preflightPackageCompliance(inputOrContent, { profile = 'general' } = {}) {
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

  if (content.title != null) {
    surfacesChecked.push('post.title');
    if (unicodeLength(content.title) > 20) {
      violations.push({ surface: 'post.title', code: 'title_length_exceeded', matched: String(unicodeLength(content.title)), snippet: content.title });
    }
    violations.push(...auditTextCompliance(content.title, { profile: resolvedProfile, surface: 'post.title', checkMarkdown: true }));
  }

  if (content.body != null) {
    surfacesChecked.push('post.body');
    if (unicodeLength(content.body) > 1000) {
      violations.push({ surface: 'post.body', code: 'body_length_exceeded', matched: String(unicodeLength(content.body)), snippet: content.body.slice(0, 80) });
    }
    violations.push(...auditTextCompliance(content.body, { profile: resolvedProfile, surface: 'post.body', checkMarkdown: true }));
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

  return {
    ok: violations.length === 0,
    profile: resolvedProfile,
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
