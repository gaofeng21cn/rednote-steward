import { randomUUID } from 'node:crypto';
import { transaction } from './db.mjs';

export const MAINTENANCE_STATUSES = ['unreviewed', 'keep', 'needs_fact_check', 'needs_copy', 'needs_media', 'updated', 'waiting_evidence', 'video_pending', 'superseded'];
const NOTE_FIELDS = new Map([['seriesId', 'series_id'], ['episode', 'episode'], ['contentType', 'content_type'], ['maintenanceStatus', 'maintenance_status'], ['reason', 'maintenance_reason'], ['sourcePath', 'source_path'], ['latestTaskId', 'latest_task_id']]);
const CONSOLIDATION_FIELDS = new Map([['seriesId', 'series_id'], ['episode', 'episode'], ['contentType', 'content_type'], ['sourcePath', 'source_path']]);

const required = (v, l) => { if (typeof v !== 'string' || !v.trim()) throw new Error(`${l} is required`); return v.trim(); };
const noteIdentity = (v) => { const id = required(v, 'noteId').toLowerCase(); if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('noteId must be a 24-character platform note ID'); return id; };
const timestamp = (v = new Date().toISOString()) => { if (!Number.isFinite(Date.parse(v))) throw new Error('A valid observation time is required'); return new Date(v).toISOString(); };
const jsonRow = (r) => { if (!r) return null; const { inventory_json, ...rest } = r; return { ...rest, inventory: inventory_json ? JSON.parse(inventory_json) : null }; };
const hasTable = (db, n) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(n));
const checkLimit = (limit) => { if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error('limit must be an integer between 1 and 10000'); };
const whereClause = (pairs) => {
  const w = [], p = [];
  for (const [col, val] of pairs) if (val != null) { w.push(`${col} = ?`); p.push(val); }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', params: p };
};
const validateChanges = (changes, allowed) => {
  for (const k of Object.keys(changes)) if (!allowed.has(k)) throw new Error(`Unknown catalog field: ${k}`);
  if (changes.seriesId != null && !/^[A-Za-z0-9_-]{1,128}$/.test(changes.seriesId)) throw new Error('seriesId must use letters, numbers, _ or -');
  for (const [k, v] of Object.entries(changes)) if (v != null && typeof v !== 'string' && !(k === 'episode' && Number.isInteger(v))) throw new Error(`${k} must be a string or null`);
  return Object.entries(changes).map(([k, v]) => [k, allowed.get(k), v == null ? null : String(v)]);
};

export function ensureCatalogSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_notes (
    account_user_id TEXT NOT NULL, note_id TEXT NOT NULL, account TEXT NOT NULL, title TEXT, published_at TEXT,
    platform_url TEXT, media_type TEXT, inventory_json TEXT, series_id TEXT, episode TEXT, content_type TEXT,
    maintenance_status TEXT NOT NULL DEFAULT 'unreviewed', maintenance_reason TEXT, source_path TEXT,
    latest_task_id TEXT, last_seen_at TEXT NOT NULL, last_readback_at TEXT, last_inspected_at TEXT,
    PRIMARY KEY (account_user_id, note_id)
  );
  CREATE INDEX IF NOT EXISTS catalog_notes_account_series ON catalog_notes(account_user_id,series_id,episode);
  CREATE TABLE IF NOT EXISTS catalog_series (
    account_user_id TEXT NOT NULL, series_id TEXT NOT NULL, account TEXT NOT NULL, title TEXT NOT NULL,
    description TEXT, expected_episodes_json TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (account_user_id,series_id)
  );
  CREATE TABLE IF NOT EXISTS inspection_cursors (
    account_user_id TEXT PRIMARY KEY, account TEXT NOT NULL, watermark TEXT NOT NULL,
    boundary_note_ids_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS account_policies (
    account_user_id TEXT PRIMARY KEY, account TEXT NOT NULL, policy_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS catalog_receipts (
    id TEXT PRIMARY KEY, account_user_id TEXT NOT NULL, account TEXT NOT NULL, kind TEXT NOT NULL,
    canonical_note_id TEXT NOT NULL, superseded_note_id TEXT NOT NULL, reason TEXT NOT NULL,
    payload_json TEXT NOT NULL, created_at TEXT NOT NULL
  );`);
}

export function importInventory(db, { account, accountUserId, notes, capturedAt, source = 'inventory' }) {
  const alias = required(account, 'account'), userId = required(accountUserId, 'accountUserId');
  if (!Array.isArray(notes)) throw new Error('notes must be an array');
  const captured = timestamp(capturedAt);
  const rows = notes.map((note) => {
    if (!note || typeof note !== 'object' || Array.isArray(note)) throw new Error('Each inventory note must be an object');
    return { note, id: noteIdentity(note.noteId ?? note.id) };
  });
  ensureCatalogSchema(db);
  return transaction(db, () => {
    const stmt = db.prepare(`INSERT INTO catalog_notes(account_user_id,note_id,account,title,published_at,platform_url,media_type,inventory_json,last_seen_at,last_readback_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_user_id,note_id) DO UPDATE SET
      account=excluded.account, title=COALESCE(excluded.title,catalog_notes.title), published_at=COALESCE(excluded.published_at,catalog_notes.published_at),
      platform_url=COALESCE(excluded.platform_url,catalog_notes.platform_url), media_type=COALESCE(excluded.media_type,catalog_notes.media_type),
      inventory_json=excluded.inventory_json, last_seen_at=excluded.last_seen_at, last_readback_at=COALESCE(excluded.last_readback_at,catalog_notes.last_readback_at)
      WHERE excluded.last_seen_at >= catalog_notes.last_seen_at`);
    for (const { note, id } of rows) stmt.run(userId, id, alias, typeof note.title === 'string' ? note.title : null, note.publishedAt ?? note.published_at ?? note.date ?? null, note.url ?? note.platformUrl ?? null, note.mediaType ?? note.media_type ?? null, JSON.stringify({ ...note, source }), captured, source === 'readback' ? captured : null);
    return { ok: true, account: alias, accountUserId: userId, imported: rows.length, capturedAt: captured, publicationTasksCreated: 0 };
  });
}

export function catalogNotes(db, { account, accountUserId, seriesId, contentType, status, limit = 100 } = {}) {
  checkLimit(limit);
  if (status && !MAINTENANCE_STATUSES.includes(status)) throw new Error('Unknown maintenance status');
  if (!hasTable(db, 'catalog_notes')) return { ok: true, notes: [] };
  const { sql, params } = whereClause([['account', account], ['account_user_id', accountUserId], ['series_id', seriesId], ['content_type', contentType], ['maintenance_status', status]]);
  return { ok: true, notes: db.prepare(`SELECT * FROM catalog_notes ${sql} ORDER BY COALESCE(published_at,last_seen_at) DESC,note_id LIMIT ?`).all(...params, limit).map(jsonRow) };
}

export function updateCatalogNote(db, { accountUserId, noteId, ...changes }) {
  const userId = required(accountUserId, 'accountUserId'), id = noteIdentity(noteId);
  const entries = validateChanges(changes, NOTE_FIELDS);
  if (changes.maintenanceStatus != null && !MAINTENANCE_STATUSES.includes(changes.maintenanceStatus)) throw new Error('Unknown maintenance status');
  if (changes.maintenanceStatus === 'superseded') throw new Error('Use catalog consolidation to mark a duplicate note superseded');
  ensureCatalogSchema(db);
  return transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, id)) throw new Error('Catalog note not found; import its platform identity first');
    if (entries.length) db.prepare(`UPDATE catalog_notes SET ${entries.map(([, c]) => `${c}=?`).join(',')},last_inspected_at=? WHERE account_user_id=? AND note_id=?`).run(...entries.map(([, , v]) => v), timestamp(), userId, id);
    return { ok: true, note: jsonRow(db.prepare('SELECT * FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, id)), publicationTasksCreated: 0 };
  });
}

export function consolidateCatalogNotes(db, { account, accountUserId, canonicalNoteId, supersededNoteId, reason, seriesId, episode, contentType, sourcePath } = {}) {
  const userId = required(accountUserId, 'accountUserId'), alias = required(account, 'account');
  const canId = noteIdentity(canonicalNoteId), supId = noteIdentity(supersededNoteId);
  if (canId === supId) throw new Error('Canonical and superseded note IDs must differ');
  const consolidationReason = required(reason, 'reason');
  const explicit = Object.fromEntries(validateChanges({
    ...(seriesId !== undefined ? { seriesId } : {}), ...(episode !== undefined ? { episode } : {}),
    ...(contentType !== undefined ? { contentType } : {}), ...(sourcePath !== undefined ? { sourcePath } : {}),
  }, CONSOLIDATION_FIELDS).map(([k, , v]) => [k, v]));
  ensureCatalogSchema(db);
  return transaction(db, () => {
    const can = db.prepare('SELECT * FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, canId);
    const sup = db.prepare('SELECT * FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, supId);
    if (!can) throw new Error('Canonical catalog note not found; import its platform identity first');
    if (!sup) throw new Error('Superseded catalog note not found; import its platform identity first');
    if (can.maintenance_status === 'superseded') throw new Error('A superseded note cannot become canonical');
    for (const key of ['seriesId', 'episode']) {
      const col = CONSOLIDATION_FIELDS.get(key);
      if (explicit[key] === undefined && can[col] != null && sup[col] != null && can[col] !== sup[col]) throw new Error(`Canonical and superseded ${key} mappings conflict; specify --${key === 'seriesId' ? 'series' : 'episode'}`);
    }
    const resolved = Object.fromEntries([...CONSOLIDATION_FIELDS].map(([k, col]) => [k, explicit[k] !== undefined ? explicit[k] : (can[col] ?? sup[col] ?? null)]));
    const capturedAt = timestamp(), receiptId = `catalog_${randomUUID().replaceAll('-', '')}`;
    const canBefore = jsonRow(can), supBefore = jsonRow(sup);
    db.prepare('UPDATE catalog_notes SET series_id=?,episode=?,content_type=?,source_path=?,last_inspected_at=? WHERE account_user_id=? AND note_id=?').run(resolved.seriesId, resolved.episode, resolved.contentType, resolved.sourcePath, capturedAt, userId, canId);
    db.prepare("UPDATE catalog_notes SET series_id=NULL,episode=NULL,content_type=NULL,source_path=NULL,maintenance_status='superseded',maintenance_reason=?,last_inspected_at=? WHERE account_user_id=? AND note_id=?").run(consolidationReason, capturedAt, userId, supId);
    const canAfter = jsonRow(db.prepare('SELECT * FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, canId));
    const supAfter = jsonRow(db.prepare('SELECT * FROM catalog_notes WHERE account_user_id=? AND note_id=?').get(userId, supId));
    const payload = { canonicalNoteId: canId, supersededNoteId: supId, reason: consolidationReason, resolved, canonicalBefore: canBefore, canonicalAfter: canAfter, supersededBefore: supBefore, supersededAfter: supAfter };
    db.prepare('INSERT INTO catalog_receipts(id,account_user_id,account,kind,canonical_note_id,superseded_note_id,reason,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(receiptId, userId, alias, 'catalog-consolidation', canId, supId, consolidationReason, JSON.stringify(payload), capturedAt);
    return { ok: true, account: alias, accountUserId: userId, canonical: canAfter, superseded: supAfter, receipt: { id: receiptId, kind: 'catalog-consolidation', createdAt: capturedAt, ...payload }, publicationTasksCreated: 0 };
  });
}

export function catalogReceipts(db, { account, accountUserId, limit = 100 } = {}) {
  checkLimit(limit);
  if (!hasTable(db, 'catalog_receipts')) return { ok: true, receipts: [] };
  const { sql, params } = whereClause([['account', account], ['account_user_id', accountUserId]]);
  return { ok: true, receipts: db.prepare(`SELECT * FROM catalog_receipts ${sql} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...params, limit).map(({ payload_json, ...r }) => ({ ...r, payload: JSON.parse(payload_json) })) };
}

export function upsertSeries(db, { account, accountUserId, seriesId, title, description = '', expectedEpisodes = [] }) {
  const userId = required(accountUserId, 'accountUserId'), alias = required(account, 'account');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(seriesId ?? '')) throw new Error('seriesId must use letters, numbers, _ or -');
  if (!Array.isArray(expectedEpisodes) || expectedEpisodes.some((v) => !['string', 'number'].includes(typeof v))) throw new Error('expectedEpisodes must contain episode names');
  ensureCatalogSchema(db);
  db.prepare(`INSERT INTO catalog_series(account_user_id,series_id,account,title,description,expected_episodes_json,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(account_user_id,series_id) DO UPDATE SET account=excluded.account,title=excluded.title,description=excluded.description,expected_episodes_json=excluded.expected_episodes_json,updated_at=excluded.updated_at`)
    .run(userId, seriesId, alias, required(title, 'title'), String(description), JSON.stringify([...new Set(expectedEpisodes.map(String))]), timestamp());
  return seriesOverview(db, { accountUserId: userId, seriesId });
}

export function seriesOverview(db, { account, accountUserId, seriesId } = {}) {
  if (!hasTable(db, 'catalog_series')) return { ok: true, series: [] };
  const { sql, params } = whereClause([['account', account], ['account_user_id', accountUserId], ['series_id', seriesId]]);
  const hasSeriesCol = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name)).has('series_id');
  const series = db.prepare(`SELECT * FROM catalog_series ${sql} ORDER BY account,series_id`).all(...params).map(({ expected_episodes_json, ...item }) => {
    const expectedEpisodes = JSON.parse(expected_episodes_json || '[]');
    const notes = db.prepare('SELECT note_id,title,episode,maintenance_status,platform_url FROM catalog_notes WHERE account_user_id=? AND series_id=? ORDER BY episode,note_id').all(item.account_user_id, item.series_id);
    const tasks = hasSeriesCol ? db.prepare('SELECT id,title,episode,state,platform_note_id FROM tasks WHERE account_user_id=? AND series_id=? ORDER BY episode,created_at').all(item.account_user_id, item.series_id) : [];
    const present = new Set(notes.map((n) => n.episode).filter((v) => v != null));
    const prepared = new Set(tasks.filter((t) => !['cancelled', 'superseded', 'failed'].includes(t.state)).map((t) => t.episode).filter((v) => v != null));
    return { ...item, expectedEpisodes, notes, tasks, unpublishedEpisodes: expectedEpisodes.filter((v) => !present.has(v)), missingEpisodes: expectedEpisodes.filter((v) => !present.has(v) && !prepared.has(v)) };
  });
  return { ok: true, series };
}

export function setInspectionCursor(db, { account, accountUserId, watermark, boundaryNoteIds = [] }) {
  const userId = required(accountUserId, 'accountUserId'), alias = required(account, 'account');
  if (!Array.isArray(boundaryNoteIds)) throw new Error('boundaryNoteIds must be an array');
  const boundary = [...new Set(boundaryNoteIds.map(noteIdentity))].sort(), value = timestamp(watermark);
  ensureCatalogSchema(db);
  return transaction(db, () => {
    const prev = db.prepare('SELECT watermark,boundary_note_ids_json FROM inspection_cursors WHERE account_user_id=?').get(userId);
    if (prev && value < prev.watermark) throw new Error('Inspection watermark cannot move backwards');
    const merged = prev?.watermark === value ? [...new Set([...JSON.parse(prev.boundary_note_ids_json), ...boundary])].sort() : boundary;
    db.prepare(`INSERT INTO inspection_cursors(account_user_id,account,watermark,boundary_note_ids_json,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(account_user_id) DO UPDATE SET account=excluded.account,watermark=excluded.watermark,boundary_note_ids_json=excluded.boundary_note_ids_json,updated_at=excluded.updated_at`)
      .run(userId, alias, value, JSON.stringify(merged), timestamp());
    return getInspectionCursor(db, { accountUserId: userId });
  });
}

export function getInspectionCursor(db, { accountUserId }) {
  const userId = required(accountUserId, 'accountUserId');
  if (!hasTable(db, 'inspection_cursors')) return { ok: true, cursor: null };
  const row = db.prepare('SELECT * FROM inspection_cursors WHERE account_user_id=?').get(userId);
  if (!row) return { ok: true, cursor: null };
  const { boundary_note_ids_json, ...cursor } = row;
  return { ok: true, cursor: { ...cursor, boundaryNoteIds: JSON.parse(boundary_note_ids_json) } };
}

export function inspectionCandidates(db, { accountUserId, limit = 6 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Inspection limit must be between 1 and 100');
  const userId = required(accountUserId, 'accountUserId');
  const { cursor } = getInspectionCursor(db, { accountUserId: userId });
  const { policy } = getAccountPolicy(db, { accountUserId: userId });
  if (policy?.inspectionMode === 'off') return { ok: true, notes: [], cursor, reason: 'Inspection is disabled for this account', schedulingCreated: false };
  const boundary = new Set(cursor?.boundaryNoteIds ?? []), cutoff = cursor ? Date.parse(cursor.watermark) : NaN;
  const rows = catalogNotes(db, { accountUserId: userId, limit: 10_000 }).notes.filter((n) => {
    if (['keep', 'updated', 'superseded'].includes(n.maintenance_status)) return false;
    if (n.content_type && (policy?.preserveContentTypes ?? []).includes(n.content_type)) return false;
    if (!cursor) return true;
    const pub = Date.parse(n.published_at ?? '');
    return !Number.isFinite(pub) ? !n.last_inspected_at : (pub > cutoff || (pub === cutoff && !boundary.has(n.note_id)));
  });
  return { ok: true, notes: rows.slice(0, limit), remaining: Math.max(0, rows.length - limit), cursor, judgment: 'These are inspection candidates. Retaining an existing post is a valid outcome.', schedulingCreated: false };
}

export function setAccountPolicy(db, { account, accountUserId, policy }) {
  const userId = required(accountUserId, 'accountUserId'), alias = required(account, 'account');
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('policy must be an object');
  if (policy.inspectionMode != null && !['off', 'manual', 'incremental'].includes(policy.inspectionMode)) throw new Error('inspectionMode must be off, manual or incremental');
  for (const f of ['preserveContentTypes', 'contextRefs']) if (policy[f] != null && (!Array.isArray(policy[f]) || policy[f].some((v) => typeof v !== 'string'))) throw new Error(`${f} must be an array of strings`);
  ensureCatalogSchema(db);
  db.prepare(`INSERT INTO account_policies(account_user_id,account,policy_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(account_user_id) DO UPDATE SET account=excluded.account,policy_json=excluded.policy_json,updated_at=excluded.updated_at`)
    .run(userId, alias, JSON.stringify(policy), timestamp());
  return getAccountPolicy(db, { accountUserId: userId });
}

export function getAccountPolicy(db, { accountUserId }) {
  const userId = required(accountUserId, 'accountUserId');
  if (!hasTable(db, 'account_policies')) return { ok: true, policy: null, schedulingCreated: false };
  const row = db.prepare('SELECT * FROM account_policies WHERE account_user_id=?').get(userId);
  return { ok: true, policy: row ? { ...JSON.parse(row.policy_json), account: row.account, accountUserId: row.account_user_id, updatedAt: row.updated_at } : null, schedulingCreated: false };
}
