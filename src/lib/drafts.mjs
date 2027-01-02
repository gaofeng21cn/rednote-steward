import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getAccount, privateDirectory } from './config.mjs';
import { deleteDraft, readDrafts, rowOf, verifiedIdentity } from './opencli.mjs';

export const DRAFT_TYPES = ['video', 'image', 'article', 'audio'];
const DRAFT_ID_RE = /(?:^|[\s"'\[,(])((?:s|n|b|j):[A-Za-z0-9._%-]{4,160})(?=$|[\s"'\]),])/g;

export function normalizeDraftTypes(type = 'all') {
  const raw = String(type ?? 'all').trim().toLowerCase();
  if (raw === 'all') return [...DRAFT_TYPES];
  const items = raw.split(',').map((v) => v.trim()).filter(Boolean);
  if (!items.length || items.some((v) => !DRAFT_TYPES.includes(v))) throw new Error(`Unsupported draft type "${type}"; expected one of all, ${DRAFT_TYPES.join(', ')}`);
  return [...new Set(items)];
}

const addIds = (val, target) => {
  if (val == null) return;
  for (const m of (typeof val === 'string' ? val : JSON.stringify(val)).matchAll(DRAFT_ID_RE)) target.add(m[1]);
};
const pushMap = (map, key, val) => { const list = map.get(key) || []; list.push(val); map.set(key, list); };

export function collectActiveTaskWhitelist(db, accountUserId) {
  const activeTitles = new Map(), activeDraftIds = new Map(), publishedTitles = new Set();
  if (!db) return { activeTitles, activeDraftIds, publishedTitles };
  for (const row of db.prepare("SELECT id,title,state,last_error_detail_json,readback_json FROM tasks WHERE account_user_id=? AND state IN ('draft','queued','paused','running','submitted','needs_review')").all(accountUserId)) {
    const title = String(row.title || '').trim();
    if (title) pushMap(activeTitles, title, row.id);
    const ids = new Set();
    addIds(row.last_error_detail_json, ids); addIds(row.readback_json, ids);
    for (const ev of db.prepare('SELECT payload_json FROM events WHERE task_id=?').all(row.id)) addIds(ev.payload_json, ids);
    for (const id of ids) pushMap(activeDraftIds, id, row.id);
  }
  for (const row of db.prepare("SELECT title FROM tasks WHERE account_user_id=? AND state='verified'").all(accountUserId)) {
    if (String(row.title || '').trim()) publishedTitles.add(String(row.title).trim());
  }
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_notes'").get()) {
      for (const r of db.prepare('SELECT title FROM catalog_notes WHERE account_user_id=?').all(accountUserId)) if (String(r.title || '').trim()) publishedTitles.add(String(r.title).trim());
    }
  } catch {}
  return { activeTitles, activeDraftIds, publishedTitles };
}

export function classifyDrafts(drafts, { keepIds = [], keepTitles = [], activeWhitelist = null, keepActiveTasks = true, keepUntitled = false, keepRecentHours = null, nowMs = Date.now() } = {}) {
  const keepIdSet = new Set(keepIds.map((v) => String(v || '').trim()).filter(Boolean));
  const keepTitleSet = new Set(keepTitles.map((v) => String(v || '').trim()).filter(Boolean));
  const cutoff = Number.isFinite(keepRecentHours) && keepRecentHours > 0 ? nowMs - keepRecentHours * 3600_000 : null;
  const kept = [], pruneCandidates = [], observedIds = new Set();
  for (const draft of drafts) {
    const id = String(draft.id || '').trim(), rawTitle = String(draft.title || '').trim();
    const isUntitled = !rawTitle || rawTitle === '(untitled)';
    if (id) observedIds.add(id);
    const keepReasons = [];
    if (id && keepIdSet.has(id)) keepReasons.push('keep-id');
    if (!isUntitled && keepTitleSet.has(rawTitle)) keepReasons.push('keep-title');
    if (keepActiveTasks && activeWhitelist) {
      if (id) for (const tid of (activeWhitelist.activeDraftIds?.get(id) || [])) keepReasons.push(`active-task-id:${tid}`);
      if (!isUntitled) for (const tid of (activeWhitelist.activeTitles?.get(rawTitle) || [])) keepReasons.push(`active-task:${tid}`);
    }
    if (isUntitled && keepUntitled) keepReasons.push('keep-untitled');
    if (cutoff != null && draft.updated_at && Number.isFinite(Date.parse(String(draft.updated_at))) && Date.parse(String(draft.updated_at)) >= cutoff) keepReasons.push('recent');
    if (keepReasons.length) kept.push({ ...draft, keepReasons: [...new Set(keepReasons)] });
    else pruneCandidates.push({ ...draft, reasons: [isUntitled ? 'untitled' : (activeWhitelist?.publishedTitles?.has(rawTitle) ? 'already-published' : 'not-whitelisted')] });
  }
  return { kept, pruneCandidates, missingKeepIds: [...keepIdSet].filter((id) => !observedIds.has(id)) };
}

async function fetchDraftsByTypes(types, profile, { window } = {}) {
  const drafts = [], byType = {};
  for (const t of types) {
    const res = await readDrafts(t, profile, { window });
    if (res.exitCode !== 0 || !Array.isArray(res.json)) throw new Error(res.stderr?.trim() || `Failed to read ${t} drafts`);
    const items = res.json.map((r) => ({ ...r, type: r.type || t }));
    byType[t] = items.length; drafts.push(...items);
  }
  return { drafts, byType };
}

export async function auditDrafts(controller, { account, type = 'all', keepIds = [], keepTitles = [], keepActiveTasks = true, keepUntitled = false, keepRecentHours = null, window } = {}) {
  if (!account) throw new Error('Draft audit requires --account ALIAS');
  const types = normalizeDraftTypes(type), acct = getAccount(account), identity = await verifiedIdentity(acct, { window });
  const { drafts, byType } = await fetchDraftsByTypes(types, acct.profile, { window });
  const wl = controller.withReadDatabase((db) => collectActiveTaskWhitelist(db, acct.userId), { activeTitles: new Map(), activeDraftIds: new Map(), publishedTitles: new Set() });
  const classified = classifyDrafts(drafts, { keepIds, keepTitles, activeWhitelist: wl, keepActiveTasks, keepUntitled, keepRecentHours });
  return {
    ok: true, account, identity, types, countsByType: byType, total: drafts.length,
    keepCount: classified.kept.length, pruneCandidateCount: classified.pruneCandidates.length,
    kept: classified.kept, pruneCandidates: classified.pruneCandidates, missingKeepIds: classified.missingKeepIds,
    activeTaskWhitelist: { enabled: keepActiveTasks, titles: [...wl.activeTitles.keys()], draftIds: [...wl.activeDraftIds.keys()] },
    auditedAt: new Date().toISOString(),
  };
}

export async function pruneDrafts(controller, { maxDelete = 200, apply = false, receiptPath = null, window, ...auditOpts } = {}) {
  if (!Number.isInteger(maxDelete) || maxDelete < 1 || maxDelete > 1000) throw new Error('--max-delete must be an integer between 1 and 1000');
  const audit = await auditDrafts(controller, { ...auditOpts, window });
  if (!apply) {
    const would = audit.pruneCandidates.slice(0, maxDelete);
    return { ...audit, dryRun: true, applied: false, wouldDeleteCount: would.length, wouldDeleteIds: would.map((d) => d.id), capped: audit.pruneCandidates.length > maxDelete };
  }
  if (audit.missingKeepIds.length) throw new Error(`Refusing to prune drafts: whitelisted draft IDs were not found in current draft box: ${audit.missingKeepIds.join(', ')}`);
  const acct = getAccount(auditOpts.account), targets = audit.pruneCandidates.slice(0, maxDelete), skipped = audit.pruneCandidates.slice(maxDelete);
  const deletedIds = [], failed = [];
  for (const d of targets) {
    const resp = await deleteDraft(d.id, d.type, acct.profile, { execute: true, window }), row = rowOf(resp.json);
    if (resp.exitCode === 0 && (row?.deleted === true || row?.status === 'deleted' || row?.ok === true)) deletedIds.push(d.id);
    else failed.push({ id: d.id, type: d.type, title: d.title, error: resp.stderr?.trim() || row?.message || 'delete failed' });
  }
  const afterRead = await fetchDraftsByTypes(audit.types, acct.profile, { window });
  const afterIds = new Set(afterRead.drafts.map((d) => String(d.id || '')));
  const missingAfterPrune = audit.kept.map((d) => String(d.id || '')).filter((id) => id && !afterIds.has(id));
  const cleanedAt = new Date().toISOString();
  const resolvedReceipt = receiptPath ? path.resolve(receiptPath) : path.join(controller.root, 'receipts', `drafts-prune-${cleanedAt.replace(/[:.]/g, '-')}.json`);
  privateDirectory(path.dirname(resolvedReceipt));
  const receipt = {
    ok: !failed.length && !missingAfterPrune.length, dryRun: false, applied: true, account: auditOpts.account, identity: audit.identity,
    types: audit.types, beforeTotal: audit.total, afterTotal: afterRead.drafts.length, deletedCount: deletedIds.length, deletedIds,
    keptCount: audit.kept.length, kept: audit.kept, keptVerified: !missingAfterPrune.length, missingAfterPrune,
    skippedCount: skipped.length, skipped, failed, receiptPath: resolvedReceipt, cleanedAt,
  };
  await fs.writeFile(resolvedReceipt, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}
