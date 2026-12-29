import { readJsonSafe } from './accounts.mjs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import PQueue from 'p-queue';
import writeFileAtomic from 'write-file-atomic';
import { runBoardSyncForAccount } from '../board_sync.mjs';
import { runCollectionSyncForAccount } from '../collection_sync.mjs';
import {
  assertPackageCompliance,
  auditTextCompliance,
  fitBodyToXhsBudget,
  preflightPackageCompliance,
  sanitizeTextForProfile,
} from '../compliance.mjs';
import { listAccounts, stateRoot } from '../config.mjs';
import { Controller } from '../controller.mjs';
import { verifyRemoteCoverMatchesLocal } from '../cover-evidence.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError, withKernelFlock } from '../flock.mjs';
import { runOpencli } from '../opencli.mjs';
import { pub03AccountFgLockPath, pub03UrgentVideoFlagPath } from '../original_backfill.mjs';
import {
  atomicWriteJsonFile,
  LocalQueueTaskProvider,
  MatrixHttpTaskProvider,
  utcNowIso,
} from '../outbox.mjs';
import {
  buildGovernancePreset,
  evaluateDailyPublishQuota,
  evaluateEditQuotaBlock,
  evaluateGovernancePreflight,
  evaluatePublishDiversityGuard,
  evaluateTrafficAutoFreeze,
  evaluateWarmupPublishBlock,
  getStoredGovernancePolicy,
  isActionHeldByCooldownPolicy,
  listGovernancePresets,
  resolveWarmupStagePolicy,
} from '../governance.mjs';
import { AccountSoftBlockStateMachine, buildQuarantineGuardDigest, cstDateString, summarizePublishError } from '../soft-block-cooldown.mjs';
import {
  CST_OFFSET_MS,
  COVER_SSIM_MIN_THRESHOLD,
  XHS_CDN_DOMAIN,
  HTTPS_PROTO,
  HTTP_PROTO,
  DELETED_NOTE_SIGNAL_RE,
  NOTE_EDIT_CAP_100024_RE,
  INVALID_TOPIC_PUNCT_RE,
  MEDIA_KIND_MISMATCH_RE,
  HARD_TERMINAL_PLATFORM_CODES,
  DEFAULT_BANNED_TOPICS,
  PROFILE_DEFAULTS,
} from './constants.mjs';
export { HARD_TERMINAL_PLATFORM_CODES };

export function sanitizeAsciiSeriesId(rawSid) {
  const s = String(rawSid || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (s && /^[A-Za-z0-9_-]+$/.test(s)) return s.slice(0, 64);
  const h = createHash('md5').update(String(rawSid || 'series'), 'utf8').digest('hex').slice(0, 10);
  return `series_${h}`;
}

export function parseEpisodeNumber(itemId, title = '') {
  for (const cand of [String(itemId || ''), String(title || '')]) {
    const m = /^(\d{1,3})(?:\b|_)/.exec(cand.trim()) || /^(\d{1,3})/.exec(cand.trim());
    if (m) return Math.max(0, Number(m[1]));
  }
  return 1;
}

export function filterBannedTopics(rawList, bannedTopics = [], fallbackTopics = ['医学科普']) {
  const bannedSet = new Set([
    ...DEFAULT_BANNED_TOPICS,
    ...(bannedTopics || []).map((x) => String(x || '').trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, '')),
  ]);
  const cleaned = (rawList || [])
    .map((x) => String(x || '').trim().replace(/^#+/, ''))
    .filter((x) => x && !bannedSet.has(x.toLowerCase().replace(/\./g, '').replace(/\s+/g, '')));
  return cleaned.length ? cleaned : [...fallbackTopics];
}

export function splitTieredTopics(accountId, rawTopics = [], { complianceProfile = '', anchorTopic = '', bannedTopics = [], fallbackTopics = null } = {}) {
  const profile = complianceProfile
    || (String(accountId || '').includes('clinician') ? 'clinical-peer'
      : (String(accountId || '').includes('humanities') || String(accountId || '').includes('anthropolog') ? 'humanities-editorial' : 'general'));
  const pDef = PROFILE_DEFAULTS[profile] || PROFILE_DEFAULTS.general;
  let cleaned = (rawTopics || [])
    .map((x) => String(x || '').trim().replace(/^#+/, ''))
    .filter((x) => x && !INVALID_TOPIC_PUNCT_RE.test(x) && [...x].length <= 14);
  cleaned = filterBannedTopics(cleaned, bannedTopics, fallbackTopics || pDef.fallbackTopics);
  const anchor = String(anchorTopic || pDef.anchorTopic || cleaned[0] || '科普').trim();
  if (!cleaned.includes(anchor)) cleaned.unshift(anchor);
  const dedup = [...new Set(cleaned)].slice(0, 10);
  return {
    topics: dedup,
    requiredTopics: [anchor],
    optionalTopics: dedup.filter((x) => x !== anchor),
  };
}

const COPY_TITLE_HEADER_RE = /^(?:【\s*(?:标题|题目)\s*】|(?:标题|题目|Title)\s*[:：])\s*(.*)$/i;
const COPY_BODY_HEADER_RE = /^(?:【\s*正文\s*】|(?:正文|内容|Body)\s*[:：])\s*(.*)$/i;
const COPY_TOPICS_HEADER_RE = /^(?:【\s*(?:话题|标签)\s*】|(?:话题|标签|Tags?)\s*[:：])\s*(.*)$/i;
const COPY_PINNED_HEADER_RE = /^(?:【\s*置顶评论\s*】|(?:置顶评论|Pinned\s*Comment)\s*[:：])/i;
const LEADING_TITLE_LABEL_RE = /^\s*(?:【\s*(?:标题|题目)\s*】|(?:标题|题目|Title)\s*[:：])\s*/i;
const LEADING_BODY_LABEL_RE = /^\s*(?:【\s*正文\s*】|(?:正文|内容|Body)\s*[:：])\s*(?:\r?\n)*\s*/i;

function isHashtagOnlyLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('#') || /^#+\s/.test(trimmed)) return false;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.length > 0 && parts.every((p) => p.startsWith('#') && p.length > 1);
}

function extractTagsFromText(text) {
  return String(text || '')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.startsWith('#') && t.length > 1)
    .map((t) => t.replace(/^#+/, ''));
}

export function stripLeadingTitleLabel(text) {
  let out = String(text || '').trim();
  while (LEADING_TITLE_LABEL_RE.test(out)) {
    out = out.replace(LEADING_TITLE_LABEL_RE, '').trim();
  }
  return out;
}

export function stripLeadingBodyLabel(text) {
  let out = String(text || '').trim();
  while (LEADING_BODY_LABEL_RE.test(out)) {
    out = out.replace(LEADING_BODY_LABEL_RE, '').trim();
  }
  return out;
}

export function parseStructuredCopyText(rawInput) {
  const rawTxt = String(rawInput || '').trim();
  if (!rawTxt) return { title: '', body: '', rawTopics: [] };

  // Branch A: canonical bracketed format (【标题】 ... 【正文】 ...)
  if (rawTxt.includes('【标题】') && rawTxt.includes('【正文】')) {
    const title = stripLeadingTitleLabel(rawTxt.split('【标题】')[1].split('【正文】')[0]);
    const rest = rawTxt.split('【正文】')[1] || '';
    const [bPart, tagPart = ''] = rest.includes('【话题】') ? rest.split('【话题】') : [rest, ''];
    const body = stripLeadingBodyLabel(bPart.split('【置顶评论】')[0]);
    const tagLine = tagPart.split('【置顶评论】')[0].trim();
    const rawTopics = extractTagsFromText(tagLine);
    return { title, body, rawTopics };
  }

  const lines = rawTxt.split(/\r?\n/);
  const hasLabeledHeader = lines.some((line) => {
    const t = line.trim();
    return COPY_TITLE_HEADER_RE.test(t) || COPY_BODY_HEADER_RE.test(t);
  });

  // Branch B: labeled colon/bracket headers (标题：... / 正文： / 话题： / Title: / Body:)
  if (hasLabeledHeader) {
    let section = 'none';
    const titleLines = [];
    const bodyLines = [];
    const rawTopics = [];

    for (const rawLine of lines) {
      const t = rawLine.trim();
      if (COPY_PINNED_HEADER_RE.test(t)) {
        section = 'pinned';
        continue;
      }
      if (section === 'pinned') continue;

      const titleMatch = COPY_TITLE_HEADER_RE.exec(t);
      if (titleMatch) {
        section = 'title';
        const rem = String(titleMatch[1] || '').trim();
        if (rem) titleLines.push(rem);
        continue;
      }
      const bodyMatch = COPY_BODY_HEADER_RE.exec(t);
      if (bodyMatch) {
        section = 'body';
        const rem = String(bodyMatch[1] || '').trim();
        if (rem) bodyLines.push(rem);
        continue;
      }
      const topicMatch = COPY_TOPICS_HEADER_RE.exec(t);
      if (topicMatch) {
        section = 'topics';
        rawTopics.push(...extractTagsFromText(topicMatch[1]));
        continue;
      }

      if (section === 'title') {
        if (t) titleLines.push(t);
      } else if (section === 'body') {
        if (isHashtagOnlyLine(t)) {
          rawTopics.push(...extractTagsFromText(t));
        } else {
          bodyLines.push(rawLine.trimEnd());
        }
      } else if (section === 'topics') {
        rawTopics.push(...extractTagsFromText(t));
      } else if (t) {
        if (isHashtagOnlyLine(t)) {
          rawTopics.push(...extractTagsFromText(t));
        } else if (!titleLines.length) {
          titleLines.push(t);
        }
      }
    }

    const title = stripLeadingTitleLabel(titleLines.join(' ').trim());
    const body = stripLeadingBodyLabel(bodyLines.join('\n').replace(/\n{3,}/g, '\n\n').trim());
    return { title, body, rawTopics };
  }

  // Branch C: plain unlabeled fallback (strip stray leading prefixes before 20-char slice)
  const mainPart = rawTxt.split('【置顶评论】')[0].trim();
  const nonEmpty = mainPart.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstClean = stripLeadingTitleLabel(nonEmpty[0] || '');
  const title = firstClean ? [...firstClean].slice(0, 20).join('') : '';
  const tagLines = nonEmpty.slice(1).filter((l) => isHashtagOnlyLine(l));
  const bodyLines = nonEmpty.slice(1).filter((l) => !isHashtagOnlyLine(l));
  if (bodyLines.length && COPY_BODY_HEADER_RE.test(bodyLines[0])) {
    const bm = COPY_BODY_HEADER_RE.exec(bodyLines[0]);
    const rem = String(bm?.[1] || '').trim();
    if (rem) bodyLines[0] = rem;
    else bodyLines.shift();
  }
  const body = stripLeadingBodyLabel(bodyLines.join('\n\n'));
  const rawTopics = tagLines.flatMap((tl) => extractTagsFromText(tl));
  return { title, body, rawTopics };
}

export async function extractAndSanitizeStagedCopy({
  stageDir,
  staged,
  lease,
  accountMeta,
  fallbackNote = null,
}) {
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
      if (Array.isArray(pdoc.topics)) {
        rawTopics = pdoc.topics.map((t) => String(t || '').trim()).filter(Boolean);
      }
    }
  }

  if (staged.copyFileName) {
    const rawTxt = (await fsp.readFile(path.join(stageDir, staged.copyFileName), 'utf8')).trim();
    if (rawTxt) {
      const parsed = parseStructuredCopyText(rawTxt);
      title = parsed.title;
      body = parsed.body;
      rawTopics = parsed.rawTopics;
    }
  }

  if (!title) {
    title = String(
      fallbackNote?.title
      || staged.bundleDoc?.xhs_title
      || payload.title
      || staged.bundleDoc?.title
      || payload.item_id
      || '科普剧场',
    ).trim();
  }
  if (!body) {
    body = String(
      fallbackNote?.body
      || staged.bundleDoc?.xhs_copy
      || staged.bundleDoc?.description
      || title,
    ).trim();
  }
  // Universal post-strip safety net before any truncation or compliance audit
  title = stripLeadingTitleLabel(title);
  body = stripLeadingBodyLabel(body);
  if (!rawTopics.length && Array.isArray(fallbackNote?.topics)) {
    rawTopics = fallbackNote.topics.map((t) => (typeof t === 'object' ? t.name : t)).filter(Boolean);
  }

  const bannedTopics = Array.isArray(accountMeta?.bannedTopics) ? accountMeta.bannedTopics : [];
  const defaultTopics = Array.isArray(accountMeta?.defaultTopics) && accountMeta.defaultTopics.length
    ? accountMeta.defaultTopics
    : (PROFILE_DEFAULTS[profile]?.fallbackTopics || ['科普']);
  rawTopics = filterBannedTopics(rawTopics, bannedTopics, defaultTopics);

  const brandName = String(accountMeta?.display_name || '').trim();
  const extraRules = Array.isArray(accountMeta?.copyRewrites) ? accountMeta.copyRewrites : null;

  title = sanitizeTextForProfile(title, { profile, maxLen: 20, brandName, extraRules });
  body = sanitizeTextForProfile(body, { profile, maxLen: 1000, contextHint: title, brandName, extraRules });
  rawTopics = rawTopics
    .map((x) => sanitizeTextForProfile(x, { profile, brandName, extraRules }))
    .filter((x) => x && (profile === 'off' || auditTextCompliance(x, { profile, surface: 'post.topics', checkMarkdown: false }).length === 0));

  for (const fn of [staged.copyFileName, staged.subtitleFileName].filter(Boolean)) {
    const fp = path.join(stageDir, fn);
    try {
      const orig = await fsp.readFile(fp, 'utf8');
      const cleaned = sanitizeTextForProfile(orig, {
        profile,
        isSrt: fn.endsWith('.srt'),
        contextHint: title,
        brandName,
        extraRules,
      });
      if (cleaned !== orig) {
        await fsp.writeFile(fp, cleaned, 'utf8');
      }
    } catch {}
  }

  // Final safety scrub if any title/body residual violation remains
  if (profile !== 'off') {
    for (const v of auditTextCompliance(title, { profile, surface: 'post.title' })) {
      if (v.matched) title = title.replaceAll(v.matched, '');
    }
    for (const v of auditTextCompliance(body, { profile, surface: 'post.body', contextHint: title })) {
      if (v.matched) body = body.replaceAll(v.matched, '');
    }
  }
  if (!title.trim()) title = '科普笔记';
  if (!body.trim()) body = title;

  const tiered = splitTieredTopics(accountId, rawTopics, {
    complianceProfile: profile,
    anchorTopic: accountMeta?.anchorTopic || '',
    bannedTopics,
    fallbackTopics: defaultTopics,
  });
  body = fitBodyToXhsBudget(body, tiered.topics, 1000);
  if (!body.trim()) body = title;
  const copySha256 = createHash('sha256')
    .update(`${title}\n${body}\n${tiered.topics.join(',')}`, 'utf8')
    .digest('hex');

  return {
    title,
    body,
    ...tiered,
    copySha256,
  };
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

    const resp = await fetchImpl(parsed, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) return null;
      current = new URL(loc, parsed).toString();
      continue;
    }
    if (!resp.ok) return null;
    return Buffer.from(await resp.arrayBuffer());
  }
  return null;
}


