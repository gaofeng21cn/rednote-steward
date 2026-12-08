import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { privateDirectory } from './config.mjs';
import { deleteDraft, readDrafts, rowOf, verifiedIdentity } from './opencli.mjs';

export const DRAFT_TYPES = ['video', 'image', 'article', 'audio'];
const DRAFT_ID_REGEX = /(?:^|[\s"'\[,(])((?:s|n|b|j):[A-Za-z0-9._%-]{4,160})(?=$|[\s"'\]),])/g;

export function normalizeDraftTypes(type = 'all') {
  const raw = String(type ?? 'all').trim().toLowerCase();
  if (raw === 'all') return [...DRAFT_TYPES];
  const items = raw.split(',').map(v => v.trim()).filter(Boolean);
  if (!items.length || items.some(v => !DRAFT_TYPES.includes(v))) {
    throw new Error(`Unsupported draft type "${type}"; expected one of all, ${DRAFT_TYPES.join(', ')}`);
  }
  return [...new Set(items)];
}

function extractDraftIdsFromValue(value, target) {
  if (value == null) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const match of text.matchAll(DRAFT_ID_REGEX)) {
    target.add(match[1]);
  }
}

export function collectActiveTaskWhitelist(db, accountUserId) {
  const activeTitles = new Map();
  const activeDraftIds = new Map();
  const publishedTitles = new Set();

  if (!db) return { activeTitles, activeDraftIds, publishedTitles };

  const activeRows = db.prepare(`
    SELECT id, title, state, last_error_detail_json, readback_json
    FROM tasks
    WHERE account_user_id = ? AND state IN ('draft','queued','paused','running','submitted','needs_review')
  `).all(accountUserId);

  for (const row of activeRows) {
    const title = String(row.title || '').trim();
    if (title) {
      const list = activeTitles.get(title) || [];
      list.push(row.id);
      activeTitles.set(title, list);
    }
    const ids = new Set();
    extractDraftIdsFromValue(row.last_error_detail_json, ids);
    extractDraftIdsFromValue(row.readback_json, ids);
    const events = db.prepare('SELECT payload_json FROM events WHERE task_id = ?').all(row.id);
    for (const ev of events) extractDraftIdsFromValue(ev.payload_json, ids);
    for (const draftId of ids) {
      const list = activeDraftIds.get(draftId) || [];
      list.push(row.id);
      activeDraftIds.set(draftId, list);
    }
  }

  const verifiedRows = db.prepare(`
    SELECT title FROM tasks WHERE account_user_id = ? AND state = 'verified'
  `).all(accountUserId);
  for (const row of verifiedRows) {
    const t = String(row.title || '').trim();
    if (t) publishedTitles.add(t);
  }

  try {
    const hasCatalog = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_notes'").get();
    if (hasCatalog) {
      const catRows = db.prepare('SELECT title FROM catalog_notes WHERE account_user_id = ?').all(accountUserId);
      for (const row of catRows) {
        const t = String(row.title || '').trim();
        if (t) publishedTitles.add(t);
      }
    }
  } catch {}

  return { activeTitles, activeDraftIds, publishedTitles };
}

export function classifyDrafts(drafts, {
  keepIds = [],
  keepTitles = [],
  activeWhitelist = null,
  keepActiveTasks = true,
  keepUntitled = false,
  keepRecentHours = null,
  nowMs = Date.now(),
} = {}) {
  const keepIdSet = new Set((keepIds || []).map(v => String(v || '').trim()).filter(Boolean));
  const keepTitleSet = new Set((keepTitles || []).map(v => String(v || '').trim()).filter(Boolean));
  const recentCutoffMs = Number.isFinite(keepRecentHours) && keepRecentHours > 0
    ? nowMs - keepRecentHours * 3600 * 1000
    : null;

  const kept = [];
  const pruneCandidates = [];
  const observedIds = new Set();

  for (const draft of drafts) {
    const id = String(draft.id || '').trim();
    if (id) observedIds.add(id);
    const rawTitle = String(draft.title || '').trim();
    const isUntitled = !rawTitle || rawTitle === '(untitled)';
    const keepReasons = [];

    if (id && keepIdSet.has(id)) keepReasons.push('keep-id');
    if (!isUntitled && keepTitleSet.has(rawTitle)) keepReasons.push('keep-title');

    if (keepActiveTasks && activeWhitelist) {
      const byId = id ? (activeWhitelist.activeDraftIds?.get(id) || []) : [];
      for (const taskId of byId) keepReasons.push(`active-task-id:${taskId}`);
      const byTitle = !isUntitled ? (activeWhitelist.activeTitles?.get(rawTitle) || []) : [];
      for (const taskId of byTitle) keepReasons.push(`active-task:${taskId}`);
    }

    if (isUntitled && keepUntitled) keepReasons.push('keep-untitled');

    if (recentCutoffMs != null && draft.updated_at) {
      const parsedMs = Date.parse(String(draft.updated_at));
      if (Number.isFinite(parsedMs) && parsedMs >= recentCutoffMs) keepReasons.push('recent');
    }

    if (keepReasons.length > 0) {
      kept.push({ ...draft, keepReasons: [...new Set(keepReasons)] });
    } else {
      const reasons = [];
      if (isUntitled) reasons.push('untitled');
      else if (activeWhitelist?.publishedTitles?.has(rawTitle)) reasons.push('already-published');
      else reasons.push('not-whitelisted');
      pruneCandidates.push({ ...draft, reasons });
    }
  }

  const missingKeepIds = [...keepIdSet].filter(id => !observedIds.has(id));
  return { kept, pruneCandidates, missingKeepIds };
}

async function fetchDraftsByTypes(types, profile, { window } = {}) {
  const all = [];
  const byType = {};
  for (const draftType of types) {
    const response = await readDrafts(draftType, profile, { window });
    if (response.exitCode !== 0 || !Array.isArray(response.json)) {
      throw new Error(response.stderr?.trim() || `Failed to read ${draftType} drafts`);
    }
    const items = response.json.map(row => ({ ...row, type: row.type || draftType }));
    byType[draftType] = items.length;
    all.push(...items);
  }
  return { drafts: all, byType };
}

export async function auditDrafts(controller, {
  account,
  type = 'all',
  keepIds = [],
  keepTitles = [],
  keepActiveTasks = true,
  keepUntitled = false,
  keepRecentHours = null,
  window,
} = {}) {
  if (!account) throw new Error('Draft audit requires --account ALIAS');
  const types = normalizeDraftTypes(type);
  const { getAccount } = await import('./config.mjs');
  const acct = getAccount(account);
  const identity = await verifiedIdentity(acct, { window });
  const { drafts, byType } = await fetchDraftsByTypes(types, acct.profile, { window });

  const activeWhitelist = controller.withReadDatabase(
    db => collectActiveTaskWhitelist(db, acct.userId),
    { activeTitles: new Map(), activeDraftIds: new Map(), publishedTitles: new Set() },
  );

  const classified = classifyDrafts(drafts, {
    keepIds,
    keepTitles,
    activeWhitelist,
    keepActiveTasks,
    keepUntitled,
    keepRecentHours,
  });

  return {
    ok: true,
    account,
    identity,
    types,
    countsByType: byType,
    total: drafts.length,
    keepCount: classified.kept.length,
    pruneCandidateCount: classified.pruneCandidates.length,
    kept: classified.kept,
    pruneCandidates: classified.pruneCandidates,
    missingKeepIds: classified.missingKeepIds,
    activeTaskWhitelist: {
      enabled: keepActiveTasks,
      titles: [...activeWhitelist.activeTitles.keys()],
      draftIds: [...activeWhitelist.activeDraftIds.keys()],
    },
    auditedAt: new Date().toISOString(),
  };
}

export async function pruneDrafts(controller, {
  account,
  type = 'all',
  keepIds = [],
  keepTitles = [],
  keepActiveTasks = true,
  keepUntitled = false,
  keepRecentHours = null,
  maxDelete = 200,
  apply = false,
  receiptPath = null,
  window,
} = {}) {
  if (!Number.isInteger(maxDelete) || maxDelete < 1 || maxDelete > 1000) {
    throw new Error('--max-delete must be an integer between 1 and 1000');
  }
  const audit = await auditDrafts(controller, {
    account, type, keepIds, keepTitles, keepActiveTasks, keepUntitled, keepRecentHours, window,
  });

  if (!apply) {
    const wouldDelete = audit.pruneCandidates.slice(0, maxDelete);
    return {
      ...audit,
      dryRun: true,
      applied: false,
      wouldDeleteCount: wouldDelete.length,
      wouldDeleteIds: wouldDelete.map(d => d.id),
      capped: audit.pruneCandidates.length > maxDelete,
    };
  }

  if (audit.missingKeepIds.length > 0) {
    throw new Error(
      `Refusing to prune drafts: whitelisted draft IDs were not found in current draft box: ${audit.missingKeepIds.join(', ')}`,
    );
  }

  const { getAccount } = await import('./config.mjs');
  const acct = getAccount(account);
  const targets = audit.pruneCandidates.slice(0, maxDelete);
  const skipped = audit.pruneCandidates.slice(maxDelete);
  const deletedIds = [];
  const failed = [];

  for (const draft of targets) {
    const resp = await deleteDraft(draft.id, draft.type, acct.profile, { execute: true, window });
    const row = rowOf(resp.json);
    const ok = resp.exitCode === 0 && (row?.deleted === true || row?.status === 'deleted' || row?.ok === true);
    if (ok) deletedIds.push(draft.id);
    else failed.push({ id: draft.id, type: draft.type, title: draft.title, error: resp.stderr?.trim() || row?.message || 'delete failed' });
  }

  const afterRead = await fetchDraftsByTypes(audit.types, acct.profile, { window });
  const afterIds = new Set(afterRead.drafts.map(d => String(d.id || '')));
  const missingAfterPrune = audit.kept.map(d => String(d.id || '')).filter(id => id && !afterIds.has(id));
  const keptVerified = missingAfterPrune.length === 0;

  const cleanedAt = new Date().toISOString();
  const stamp = cleanedAt.replace(/[:.]/g, '-');
  const resolvedReceipt = receiptPath
    ? path.resolve(receiptPath)
    : path.join(controller.root, 'receipts', `drafts-prune-${stamp}.json`);
  privateDirectory(path.dirname(resolvedReceipt));

  const receipt = {
    ok: failed.length === 0 && keptVerified,
    dryRun: false,
    applied: true,
    account,
    identity: audit.identity,
    types: audit.types,
    beforeTotal: audit.total,
    afterTotal: afterRead.drafts.length,
    deletedCount: deletedIds.length,
    deletedIds,
    keptCount: audit.kept.length,
    kept: audit.kept,
    keptVerified,
    missingAfterPrune,
    skippedCount: skipped.length,
    skipped,
    failed,
    receiptPath: resolvedReceipt,
    cleanedAt,
  };
  await fs.writeFile(resolvedReceipt, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}
