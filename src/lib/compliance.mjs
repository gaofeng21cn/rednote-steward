import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { inspectPackage, unicodeLength } from './package.mjs';

export const COMPLIANCE_PROFILES = Object.freeze([
  'off',
  'general',
  'humanities-editorial',
  'medical-science',
]);

const PROSODY_TAG_RE = /<([^<>|]+)\|([^<>|]+)>/g;
const RAW_MD_BOLD_RE = /\*\*[^*\n]{1,120}\*\*/g;
const RAW_MD_CODE_RE = /`[^`\n]{1,120}`/g;
const RAW_MD_HEADING_RE = /(?:^|\n)\s*#{1,6}\s+\S[^\n]{0,80}/g;
const PROTO_RE_PART = ['ht', 'tps?:\\/\\/'].join('');
const TLD_RE_PART = ['c', 'om|org|net|jp|io|ai|dev|cn'].join('');
const RAW_MD_LINK_RE = new RegExp(`\\[[^\\]\\n]{1,80}\\]\\((?:${PROTO_RE_PART}|\\/)[^)\\s]+\\)`, 'g');
const RAW_PLATFORM_TOPIC_TOKEN_RE = /#[^\s#]{1,40}\[话题\]#/g;

// Rule #116 (规模平台推广 / 站外导流与商业促销)
const R116_PLATFORM_NAME_RE = new RegExp(
  [
    '(?<![天周日])一休',
    '\\bIkyu\\b',
    '\\bJalan\\b',
    'じゃらん',
    '楽天トラベル',
    '乐天旅游',
    '\\bBooking\\b',
    '\\bAgoda\\b',
    '\\bExpedia\\b',
    '\\bAirbnb\\b',
    '爱彼迎',
    '携程',
    '去哪儿(?:网|App|平台)',
    '飞猪',
    '马蜂窝',
    '大众点评',
    '(?<!英|欧|中|日|俄|德|法)美团(?!队|体|代表)',
    '\\bTabelog\\b',
    '食べログ',
    '\\bGurunavi\\b',
    '\\bOpenTable\\b',
    '\\bYelp\\b',
    '\\biShopChangi\\b',
    '航旅纵横',
    '飞常准',
    '\\bFlightradar24\\b',
    '\\bFlightAware\\b',
    '\\bExpertFlyer\\b',
    '\\bSeatGuru\\b',
    '\\bSkyscanner\\b',
    'Google\\s*(?:Flights|Maps|Opal)',
    '谷歌地图',
    '百度地图',
    '高德地图',
    '乘换案内',
    '換乗案内',
    '\\bJorudan\\b',
    '\\bNAVITIME\\b',
    '\\bSmartEX\\b',
    '\\bEkinet\\b',
    '\\bChatGPT\\b',
    '\\bClaude\\b(?!\\s+(?:Schaeffer|L[eé]vi-Strauss|Bernard|Shannon|Monet|Debussy))',
    '\\bCursor\\b',
    '\\bDeepSeek\\b',
    '\\bKimi\\b',
    '腾讯元宝',
    '通义千问',
    '文心一言',
    '\\bCopilot\\b',
    '\\bMidjourney\\b',
    '\\bCoze\\b',
    '扣子(?:平台|工作流|智能体|Bot)',
    '\\bDify\\b',
    '\\bn8n\\b',
    '\\bZapier\\b',
    '\\bNotion\\b',
    '\\bObsidian\\b',
    '飞书(?:多维表格|文档)?',
    '(?<!铆)钉钉(?!死)',
    '语雀',
    '\\bNotebookLM\\b',
    '\\bPerplexity\\b',
    '\\bSlidev\\b',
    '\\bMarp\\b',
    '\\bGitHub\\b',
    '\\bGitLab\\b',
    'Hugging\\s*Face',
    '\\bVercel\\b',
    '\\bPlaywright\\b',
    'VS\\s*Code',
    '公众号',
    '微信号',
    '加微信',
    '微信搜',
    '小程序',
    '淘宝',
    '天猫',
    '(?<!东|南)京东(?!西|路)',
    '拼多多',
    '闲鱼',
    '(?<!花)得物(?!超所值)',
    '支付宝',
    '抖音',
    '快手(?:App|平台|短视频|直播)',
    '哔哩哔哩',
    '(?<!A站到)B站(?:视频|UP主|平台|账号)',
    '知乎',
    '微博',
    '(?<!郫县)豆瓣(?!酱)',
  ].join('|'),
  'gi',
);

const R116_OFFSITE_REDIRECT_RE = new RegExp(
  [
    '(?:打开|登录|下载|安装|跳转|访问|前往|直接去|先去|再去|切到|点开|进入)[^，。！？；\\n]{0,12}(?:App|APP|小程序|官网|官方主页|网站|平台|客户端|插件|代码仓|仓库)',
    '进入本仓库',
    '(?:搜|搜索|输入|复制)[^，。！？；\\n]{0,18}(?:官网|公式|官方主页|网址|链接|代码仓|repo)',
    '日文(?:版)?官网',
    '英文(?:版)?官网',
    '(?:日本|本土|国际|海外|第三方|国民)(?:订房|预订|比价|购票)平台',
    '订房平台',
    '比价平台',
    '(?:打开|上(?![线海市班车床午演映升]))(?:酒店预订|购票|机票|国际)(?:网站|App|平台)',
    `${PROTO_RE_PART}\\S+`,
    `\\bwww\\.[a-z0-9.-]+\\b`,
    `\\b[a-z0-9-]+\\.(?:${TLD_RE_PART})\\b`,
  ].join('|'),
  'gi',
);

const R116_PROMO_DISCOUNT_RE =
  /最低价|全网最低|最低底价|早鸟套餐|早鸟优惠|早鸟价|当场立减|下单立减|积分立减|勾选积分|抵扣现金|(?<!折)返现(?!场)|返佣|薅羊毛|羊毛攻略|白嫖|免费领|专属优惠|折扣码|优惠码|隐藏优惠|挑战白金|白金卡挑战|刷房保级/g;

const HUMANITIES_CLICKBAIT_SENSITIVE_RE =
  /天花板|封神(?!榜|演义)|王炸|吊打|碾压|秒杀|绝杀|终极指南|终极答案|99%的人|100%必|无脑冲|闭眼入|必看攻略|罢课|游行示威/g;

// Rule #195 (医疗健康与违禁药品合规)
const INHALANT_SLANG_RE = /笑气/g;
const CONTROLLED_SUBSTANCE_RE = /一氧化二氮|氧化亚氮|乙醚|氯仿|吗啡|鸦片|阿片|古柯碱|可卡因|海洛因|冰毒|大麻|致幻剂|迷幻蘑菇|死藤水|佩奥特|麦角酸|麻沸散|通仙散|蒙汗药|曼陀罗/;
const RECREATIONAL_ABUSE_RE = /杂耍派对|杂耍秀|狂欢夜|街头派对|致幻派对|娱乐玩具|吸一袋|吸一口|吸完[^，。！？；：\n]{0,12}(?:狂笑|大笑|撞破)|嗨翻/;
const MED_SUPERLATIVE_RE = /救命神药|包治百病|包治|药到病除|根治百病|一针见效|永不复发|神效奇方|祖传秘方|灵丹妙药|百分之百治愈|100%治愈|药汤治病|治病温泉|医疗奇效/g;
const DEBUNK_PREFIX_RE = /(?:不是|并非|绝非|没有|不存在|别信|勿信|切勿|不要信|不信|别冲着|别被|别买|警惕|远离|拒绝|所谓|号称|宣称|吹嘘|鼓吹|夸大宣传|虚假宣传|三无|迷信|骗局|不能|无法|难保|哪有|世上无|从无)[^。！？；：\n]{0,18}$/;
const DEBUNK_SUFFIX_RE = /^[^，。！？；：\n]{0,10}(?:虚假宣传|夸大宣传|骗局|迷信|幌子|噱头|谣言|陷阱|的吹嘘|吹嘘)/;
const GRAPHIC_GORE_RE = /清醒锯腿|活生生锯断|活生生锯开|嘴咬血刀|血流如注|血肉横飞|开膛破肚|像屠宰场|如同屠宰场/g;
const VIOLENT_MANIPULATION_RE = /(?:高速|猛力|大力)?暴力(?:旋颈)?(?:推拿|正骨|复位|按摩|扳脖子|掰脖子|扭脖子)|(?:猛|大力|使劲|乱|暴力)?(?:掰|扳)脖子|把脖子(?:掰|扳|扭)得咔哒响|盲目强行旋颈|\bhigh-velocity\s+(?:neck|cervical)\s+manipulation\b|\bforceful\s+(?:high-velocity\s+)?neck\s+(?:cracking|manipulation)\b|\bforce-crack(?:ing)?\s+(?:your\s+)?neck\b/gi;
const STREET_IV_INFUSION_RE = /(?:输|打|挂|排队输)(?:点)?(?:活血|通血管|疏通血管|冲血管)(?:通血管)?(?:针|液|水)|挂水通血管|活血通血管针|通血管针|美白针|水光针|溶脂针|童颜针|少女针|\bvessel-flushing\s+iv\s+drips?\b|\bflushing\s+blood\s+vessels\s+with\s+iv\b/gi;
const STAGE_INJECTION_VISUAL_RE = /\b(?:iv[_\s-]+hydration|iv[_\s-]+drip|iv[_\s-]+bag|infusion[_\s-]+bag|syringe|hypodermic|botox|hyaluronic[_\s-]+injection)\b|输液袋|吊瓶|注射器|针管/gi;
const MED_UNCERTIFIED_DOCTOR_PERSONA_RE = /(?:^|[^A-Za-z])(咩医生|本医生|作为(?:一名)?医生|医生亲授|医生级(?:指南|科普|解析)?)/gi;
const MED_STRICT_EFFICACY_DRUG_RE = /立竿见影|神药|偏方|根本不碰大脑成瘾通路|绝不会产生|绝不成瘾|不会吃傻|肠癌接班人|离早癌只差临门一脚|争分夺秒抢救|立刻禁食禁水|绝不会平躺几十秒就自己满血清醒|致命心律失常|(?:首要|抢救|诊疗|急性期)铁律/g;
const MED_SPECIFIC_RX_DEVICE_RE = /阿司匹林|他克莫司|特拉唑嗪|坦索罗辛|哌甲酯|依折麦布|阿托伐他汀|瑞舒伐他汀|辛伐他汀|非布司他|苯溴马隆|秋水仙碱|别嘌醇|依托考昔|氢氯噻嗪|氯沙坦|硝苯地平|二甲双胍|优甲乐|聚乙二醇|PEG\s*3350|西甲硅油|乳果糖|番泻叶|大黄(?!鱼|蜂|鸭|米|狗|猫)|决明子|何首乌|水胶体敷料|医用硅酮凝胶|硅酮疤痕贴|钛夹止血|内镜下钛夹/gi;
const DRY_EYE_CONSENSUS_RE = /中国干眼临床诊疗专家共识/;
const EYE_TOPIC_CONTEXT_RE = /干眼|人工泪液|睑板腺|泪膜|眼药水|滴眼液|结膜|角膜|视疲劳|眼痛看彩虹|青光眼|白内障/;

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

  if (resolvedProfile === 'humanities-editorial') {
    for (const [code, regex] of [
      ['rule116_third_party_platform_promo', R116_PLATFORM_NAME_RE],
      ['rule116_offsite_redirect_instruction', R116_OFFSITE_REDIRECT_RE],
      ['rule116_commercial_promo_hook', R116_PROMO_DISCOUNT_RE],
      ['clickbait_or_sensitive_term', HUMANITIES_CLICKBAIT_SENSITIVE_RE],
    ]) {
      for (const match of cleaned.matchAll(regex)) {
        const start = Math.max(0, match.index - 10);
        const end = Math.min(cleaned.length, match.index + match[0].length + 14);
        record(code, match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
      }
    }
  }

  if (resolvedProfile === 'medical-science') {
    if (!String(surface || '').startsWith('subtitle/')) {
      for (const match of cleaned.matchAll(MED_UNCERTIFIED_DOCTOR_PERSONA_RE)) {
        const hit = match[1] || match[0].trim();
        const start = Math.max(0, match.index - 8);
        const end = Math.min(cleaned.length, match.index + match[0].length + 12);
        record('uncertified_doctor_persona_claim', hit, cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
      }
      for (const match of cleaned.matchAll(MED_SPECIFIC_RX_DEVICE_RE)) {
        const start = Math.max(0, match.index - 10);
        const end = Math.min(cleaned.length, match.index + match[0].length + 12);
        record('rule30_specific_rx_or_device_name', match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
      }
    }
    for (const match of cleaned.matchAll(MED_STRICT_EFFICACY_DRUG_RE)) {
      const start = Math.max(0, match.index - 10);
      const end = Math.min(cleaned.length, match.index + match[0].length + 12);
      record('medical_efficacy_or_drug_absolute', match[0], cleaned.slice(start, end).replace(/\s+/g, ' ').trim());
    }
    const fullEyeCtx = `${contextHint || ''}\n${cleaned}`;
    if (DRY_EYE_CONSENSUS_RE.test(cleaned) && !EYE_TOPIC_CONTEXT_RE.test(fullEyeCtx.replace(/中国干眼临床诊疗专家共识/g, ''))) {
      record('mismatched_clinical_guideline_citation', '中国干眼临床诊疗专家共识', '中国干眼临床诊疗专家共识');
    }
  }

  if (resolvedProfile === 'medical-science' || resolvedProfile === 'humanities-editorial') {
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

  // Audit carousel slide OCR text surfaces when bundle.json slide_texts is present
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
