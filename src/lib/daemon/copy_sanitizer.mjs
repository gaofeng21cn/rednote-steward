import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { readJsonSafe } from './accounts.mjs';
import { auditTextCompliance, fitBodyToXhsBudget, sanitizeTextForProfile } from '../compliance.mjs';
import { DEFAULT_BANNED_TOPICS, HARD_TERMINAL_PLATFORM_CODES, HTTPS_PROTO, HTTP_PROTO, INVALID_TOPIC_PUNCT_RE, PROFILE_DEFAULTS, XHS_CDN_DOMAIN } from './constants.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

const HEADERS = [
  ['title', /^(?:【\s*(?:标题|题目)\s*】|(?:标题|题目|Title)\s*[:：])\s*(.*)$/i],
  ['body', /^(?:【\s*正文\s*】|(?:正文|内容|Body)\s*[:：])\s*(.*)$/i],
  ['topics', /^(?:【\s*(?:话题|标签)\s*】|(?:话题|标签|Tags?)\s*[:：])\s*(.*)$/i],
  ['pinned', /^(?:【\s*置顶评论\s*】|(?:置顶评论|Pinned\s*Comment)\s*[:：])/i],
];
const LEAD_TITLE_RE = /^\s*(?:【\s*(?:标题|题目)\s*】|(?:标题|题目|Title)\s*[:：])\s*/i;
const LEAD_BODY_RE = /^\s*(?:【\s*正文\s*】|(?:正文|内容|Body)\s*[:：])\s*(?:\r?\n)*\s*/i;
const normKey = (x) => String(x || '').trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, '');
const stripLead = (text, re) => { let out = String(text || '').trim(); while (re.test(out)) out = out.replace(re, '').trim(); return out; };
const isTagLine = (ln) => { const t = String(ln || '').trim(); return t.startsWith('#') && !/^#+\s/.test(t) && t.split(/\s+/).every((p) => p.startsWith('#') && p.length > 1); };
const extractTags = (s) => String(s || '').split(/\s+/).filter((t) => t.startsWith('#') && t.length > 1).map((t) => t.replace(/^#+/, ''));

export function sanitizeAsciiSeriesId(rawSid) {
  const s = String(rawSid || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return s ? s.slice(0, 64) : `series_${createHash('md5').update(String(rawSid || 'series'), 'utf8').digest('hex').slice(0, 10)}`;
}

export function parseEpisodeNumber(itemId, title = '') {
  for (const cand of [itemId, title]) {
    const m = /^(\d{1,3})/.exec(String(cand || '').trim());
    if (m) return Math.max(0, Number(m[1]));
  }
  return 1;
}

export function filterBannedTopics(rawList, bannedTopics = [], fallbackTopics = ['医学科普']) {
  const banned = new Set([...DEFAULT_BANNED_TOPICS, ...(bannedTopics || []).map(normKey)]);
  const cleaned = (rawList || []).map((x) => String(x || '').trim().replace(/^#+/, '')).filter((x) => x && !banned.has(normKey(x)));
  return cleaned.length ? cleaned : [...fallbackTopics];
}

export function splitTieredTopics(accountId, rawTopics = [], { complianceProfile = '', anchorTopic = '', bannedTopics = [], fallbackTopics = null } = {}) {
  const id = String(accountId || '');
  const profile = complianceProfile || (id.includes('clinician') ? 'clinical-peer' : ((id.includes('humanities') || id.includes('anthropolog')) ? 'humanities-editorial' : 'general'));
  const pDef = PROFILE_DEFAULTS[profile] || PROFILE_DEFAULTS.general;
  const cleaned = filterBannedTopics(
    (rawTopics || []).map((x) => String(x || '').trim().replace(/^#+/, '')).filter((x) => x && !INVALID_TOPIC_PUNCT_RE.test(x) && [...x].length <= 14),
    bannedTopics,
    fallbackTopics || pDef.fallbackTopics,
  );
  const anchor = String(anchorTopic || pDef.anchorTopic || cleaned[0] || '科普').trim();
  const topics = [...new Set(cleaned.includes(anchor) ? cleaned : [anchor, ...cleaned])].slice(0, 10);
  return { topics, requiredTopics: [anchor], optionalTopics: topics.filter((x) => x !== anchor) };
}

export const stripLeadingTitleLabel = (text) => stripLead(text, LEAD_TITLE_RE);
export const stripLeadingBodyLabel = (text) => stripLead(text, LEAD_BODY_RE);

export function parseStructuredCopyText(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return { title: '', body: '', rawTopics: [] };
  const lines = raw.split(/\r?\n/);
  const hasHeader = lines.some((l) => HEADERS[0][1].test(l.trim()) || HEADERS[1][1].test(l.trim()));
  if (hasHeader) {
    let sec = 'none';
    const titleLines = [];
    const bodyLines = [];
    const rawTopics = [];
    for (const rawLine of lines) {
      const t = rawLine.trim();
      const hit = HEADERS.find(([, re]) => re.test(t));
      if (hit) {
        sec = hit[0];
        const rem = String(hit[1].exec(t)?.[1] || '').trim();
        if (sec === 'title' && rem) titleLines.push(rem);
        else if (sec === 'body' && rem) bodyLines.push(rem);
        else if (sec === 'topics') rawTopics.push(...extractTags(rem));
        continue;
      }
      if (sec === 'pinned') continue;
      if (sec === 'title' && t) titleLines.push(t);
      else if (sec === 'body') isTagLine(t) ? rawTopics.push(...extractTags(t)) : bodyLines.push(rawLine.trimEnd());
      else if (sec === 'topics') rawTopics.push(...extractTags(t));
      else if (t) isTagLine(t) ? rawTopics.push(...extractTags(t)) : (!titleLines.length && titleLines.push(t));
    }
    return { title: stripLeadingTitleLabel(titleLines.join(' ')), body: stripLeadingBodyLabel(bodyLines.join('\n').replace(/\n{3,}/g, '\n\n')), rawTopics };
  }
  const nonEmpty = raw.split('【置顶评论】')[0].trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const title = [...stripLeadingTitleLabel(nonEmpty[0] || '')].slice(0, 20).join(''), rest = nonEmpty.slice(1);
  return { title, body: stripLeadingBodyLabel(rest.filter((l) => !isTagLine(l)).join('\n\n')), rawTopics: rest.filter(isTagLine).flatMap(extractTags) };
}

export async function extractAndSanitizeStagedCopy({ stageDir, staged, lease, accountMeta, fallbackNote = null }) {
  const accountId = accountMeta.account_id;
  const profile = accountMeta.complianceProfile || 'general';
  const payload = lease?.input_payload || {};
  let title = '';
  let body = '';
  let rawTopics = [];
  if (!staged.copyFileName && staged.stagedPostFileName) {
    const pdoc = await readJsonSafe(path.join(stageDir, staged.stagedPostFileName), null);
    if (pdoc && typeof pdoc === 'object') {
      title = String(pdoc.title || '').trim();
      body = String(pdoc.body || '').trim();
      rawTopics = Array.isArray(pdoc.topics) ? pdoc.topics.map((t) => String(t || '').trim()).filter(Boolean) : [];
    }
  }
  if (staged.copyFileName) {
    const rawTxt = (await fsp.readFile(path.join(stageDir, staged.copyFileName), 'utf8')).trim();
    if (rawTxt) ({ title, body, rawTopics } = parseStructuredCopyText(rawTxt));
  }
  title = stripLeadingTitleLabel(title || fallbackNote?.title || staged.bundleDoc?.xhs_title || payload.title || staged.bundleDoc?.title || payload.item_id || '科普剧场');
  body = stripLeadingBodyLabel(body || fallbackNote?.body || staged.bundleDoc?.xhs_copy || staged.bundleDoc?.description || title);
  if (!rawTopics.length && Array.isArray(fallbackNote?.topics)) rawTopics = fallbackNote.topics.map((t) => (typeof t === 'object' ? t.name : t)).filter(Boolean);
  const bannedTopics = Array.isArray(accountMeta?.bannedTopics) ? accountMeta.bannedTopics : [];
  const defaultTopics = Array.isArray(accountMeta?.defaultTopics) && accountMeta.defaultTopics.length ? accountMeta.defaultTopics : (PROFILE_DEFAULTS[profile]?.fallbackTopics || ['科普']);
  const brandName = String(accountMeta?.display_name || '').trim();
  const extraRules = Array.isArray(accountMeta?.copyRewrites) ? accountMeta.copyRewrites : null;
  title = sanitizeTextForProfile(title, { profile, maxLen: 20, brandName, extraRules });
  body = sanitizeTextForProfile(body, { profile, maxLen: 1000, contextHint: title, brandName, extraRules });
  rawTopics = filterBannedTopics(rawTopics, bannedTopics, defaultTopics)
    .map((x) => sanitizeTextForProfile(x, { profile, brandName, extraRules }))
    .filter((x) => x && (profile === 'off' || !auditTextCompliance(x, { profile, surface: 'post.topics', checkMarkdown: false }).length));
  for (const fn of [staged.copyFileName, staged.subtitleFileName].filter(Boolean)) {
    const fp = path.join(stageDir, fn);
    try {
      const orig = await fsp.readFile(fp, 'utf8');
      const cleaned = sanitizeTextForProfile(orig, { profile, isSrt: fn.endsWith('.srt'), contextHint: title, brandName, extraRules });
      if (cleaned !== orig) await fsp.writeFile(fp, cleaned, 'utf8');
    } catch {}
  }
  if (profile !== 'off') {
    for (const v of auditTextCompliance(title, { profile, surface: 'post.title' })) if (v.matched) title = title.replaceAll(v.matched, '');
    for (const v of auditTextCompliance(body, { profile, surface: 'post.body', contextHint: title })) if (v.matched) body = body.replaceAll(v.matched, '');
  }
  title = title.trim() || '科普笔记';
  body = body.trim() || title;
  const tiered = splitTieredTopics(accountId, rawTopics, { complianceProfile: profile, anchorTopic: accountMeta?.anchorTopic || '', bannedTopics, fallbackTopics: defaultTopics });
  body = fitBodyToXhsBudget(body, tiered.topics, 1000).trim() || title;
  return { title, body, ...tiered, copySha256: createHash('sha256').update(`${title}\n${body}\n${tiered.topics.join(',')}`, 'utf8').digest('hex') };
}

export async function fetchXhsCdnCoverBytesWithSafeRedirects(rawUrl, fetchImpl = globalThis.fetch) {
  let current = String(rawUrl || '').trim();
  if (!current) return null;
  if (current.startsWith('//')) current = `${HTTPS_PROTO}${current}`;
  for (let hop = 0; hop < 4; hop += 1) {
    let parsed;
    try { parsed = new URL(current); } catch { return null; }
    const host = parsed.hostname.toLowerCase();
    if (host !== XHS_CDN_DOMAIN && !host.endsWith(`.${XHS_CDN_DOMAIN}`)) return null;
    if (parsed.protocol === HTTP_PROTO) parsed.protocol = HTTPS_PROTO;
    if (parsed.protocol !== HTTPS_PROTO) return null;
    const resp = await fetchImpl(parsed, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) return null;
      current = new URL(loc, parsed).toString();
      continue;
    }
    return resp.ok ? Buffer.from(await resp.arrayBuffer()) : null;
  }
  return null;
}
