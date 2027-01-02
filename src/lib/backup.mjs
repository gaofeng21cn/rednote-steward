import { DatabaseSync, backup } from 'node:sqlite';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

const PRODUCT = 'rednote-steward', DATABASE = 'xhs-ops.sqlite';
const PATH_FIELDS = new Set(['path', 'receipt', 'manifestPath', 'packageDir', 'manifest_path', 'package_dir', 'source', 'derived', 'sidecarPath']);
const digest = (v) => createHash('sha256').update(v).digest('hex');
const q = (v) => `"${v.replaceAll('"', '""')}"`;
const within = (r, f) => f === r || f.startsWith(`${r}${path.sep}`);
const exists = (f) => fs.lstat(f).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
const canonical = async (f) => { try { return await fs.realpath(f); } catch (e) { if (e.code !== 'ENOENT') throw e; return path.join(await canonical(path.dirname(f)), path.basename(f)); } };
const regFile = async (f) => { const s = await fs.lstat(f); if (!s.isFile() || s.isSymbolicLink()) throw new Error(`Expected a regular file: ${f}`); return fs.readFile(f); };
const hashReg = async (f) => { const s = await fs.lstat(f); if (!s.isFile() || s.isSymbolicLink()) throw new Error(`Expected a regular file: ${f}`); const h = createHash('sha256'); for await (const c of createReadStream(f)) h.update(c); return h.digest('hex'); };

async function emptyTarget(target, source) {
  const t = await canonical(target), s = await canonical(source);
  if (!path.isAbsolute(target) || target === path.parse(target).root || within(s, t) || within(t, s)) throw new Error('Choose a separate backup or restore directory outside the source state');
  const st = await exists(target);
  if (st && (!st.isDirectory() || st.isSymbolicLink() || (await fs.readdir(target)).length)) throw new Error('The target must be an empty directory; existing state is preserved');
}

function inspectDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    if (Object.values(db.prepare('PRAGMA quick_check').get())[0] !== 'ok') throw new Error('SQLite integrity check failed');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    const counts = Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS count FROM ${q(t)}`).get().count]));
    const cols = tables.includes('tasks') ? new Set(db.prepare('PRAGMA table_info(tasks)').all().map((r) => r.name)) : new Set();
    const tasks = tables.includes('tasks') ? db.prepare('SELECT * FROM tasks ORDER BY id').all() : [];
    const media = [];
    for (const t of tasks) {
      for (const f of ['images_json', 'video_json', 'cover_json', 'subtitle_json']) {
        if (!cols.has(f) || !t[f]) continue;
        for (const a of [].concat(JSON.parse(t[f]))) if (a?.path && a?.sha256) media.push({ taskId: t.id, field: f, path: a.path, sha256: a.sha256 });
      }
      if (cols.has('media_lineage_json') && t.media_lineage_json) {
        for (const e of [].concat(JSON.parse(t.media_lineage_json))) {
          if (e?.source && e?.sourceSha256) media.push({ taskId: t.id, field: 'media_lineage_json.source', path: e.source, sha256: e.sourceSha256 });
          if (e?.derived && e?.derivedSha256) media.push({ taskId: t.id, field: 'media_lineage_json.derived', path: e.derived, sha256: e.derivedSha256 });
        }
      }
    }
    const receipts = tables.includes('events') ? db.prepare('SELECT task_id,payload_json FROM events WHERE payload_json IS NOT NULL').all()
      .flatMap((ev) => { const p = JSON.parse(ev.payload_json); return typeof p?.receipt === 'string' ? [{ taskId: ev.task_id, path: p.receipt }] : []; }) : [];
    return { userVersion: db.prepare('PRAGMA user_version').get().user_version, counts, media, receipts, unresolved: tasks.filter((t) => ['running', 'submitted', 'needs_review'].includes(t.state)).map((t) => ({ taskId: t.id, state: t.state })), queued: tasks.filter((t) => t.state === 'queued').length };
  } finally { db.close(); }
}

const saveFile = async (stage, rel, bytes, files) => {
  const f = path.join(stage, rel);
  await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
  await fs.writeFile(f, bytes, { mode: 0o600 });
  files.push({ path: rel, bytes: bytes.length, sha256: digest(bytes) });
};

export async function createBackup({ stateRoot, destination, includeReceipts = true }) {
  const source = path.resolve(stateRoot), sourceCanonicalRoot = await fs.realpath(source), target = path.resolve(destination);
  await emptyTarget(target, source);
  const dbStat = await exists(path.join(source, DATABASE));
  if (!dbStat?.isFile() || dbStat.isSymbolicLink()) throw new Error('No regular task database exists in this state directory');
  const acctPath = path.join(source, 'accounts.json'), acctBytes = await exists(acctPath) ? await regFile(acctPath) : null;
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const stage = await fs.mkdtemp(path.join(path.dirname(target), '.rednote-backup-'));
  try {
    const db = new DatabaseSync(path.join(source, DATABASE), { readOnly: true, timeout: 5000 });
    try { await backup(db, path.join(stage, DATABASE)); } finally { db.close(); }
    const snapshot = inspectDatabase(path.join(stage, DATABASE)), files = [];
    await fs.chmod(path.join(stage, DATABASE), 0o600);
    const dbBytes = await regFile(path.join(stage, DATABASE));
    files.push({ path: DATABASE, bytes: dbBytes.length, sha256: digest(dbBytes) });
    if (acctBytes) await saveFile(stage, 'accounts.json', acctBytes, files);
    const copied = new Set(), missingReceipts = includeReceipts ? [] : snapshot.receipts.map((r) => ({ ...r, reason: 'Receipt bytes were excluded from this backup' }));
    if (includeReceipts) for (const r of snapshot.receipts) {
      const rp = path.resolve(r.path), rRoot = path.join(sourceCanonicalRoot, 'receipts');
      const real = await fs.realpath(rp).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (!real || !within(rRoot, real) || real === rRoot) { missingReceipts.push({ ...r, reason: 'Receipt reference is outside this state directory' }); continue; }
      const rel = path.relative(sourceCanonicalRoot, real);
      if (copied.has(rel)) continue;
      try { await saveFile(stage, rel, await regFile(rp), files); copied.add(rel); }
      catch (e) { if (e.code === 'ENOENT') missingReceipts.push({ ...r, reason: 'Referenced receipt is missing' }); else throw e; }
    }
    if (digest(acctBytes || '') !== digest((await exists(acctPath) ? await regFile(acctPath) : null) || '')) throw new Error('Account bindings changed during backup; create a fresh snapshot');
    const manifest = { schemaVersion: 1, product: PRODUCT, createdAt: new Date().toISOString(), sourceRoot: source, sourceCanonicalRoot, database: DATABASE, ...snapshot, files, missingReceipts, receiptsIncluded: includeReceipts, mediaIncluded: false, browserCredentialsIncluded: false };
    await fs.writeFile(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await emptyTarget(target, source); await fs.rename(stage, target);
    return { ok: true, backupRoot: target, manifest, note: 'Snapshot created. Media remains referenced at its source paths.' };
  } catch (e) { await fs.rm(stage, { recursive: true, force: true }); throw e; }
}

const mapPath = (v, maps) => { if (typeof v !== 'string' || !path.isAbsolute(v)) return v; const m = maps.find((i) => within(i.from, v)); return m ? path.join(m.to, path.relative(m.from, v)) : v; };
const parseMaps = (input) => {
  if (!Array.isArray(input)) throw new Error('pathMappings must be an array of {from,to}');
  return input.map((m) => { if (!m || typeof m.from !== 'string' || typeof m.to !== 'string' || !path.isAbsolute(m.from) || !path.isAbsolute(m.to)) throw new Error('Every path mapping needs absolute from and to paths'); return { from: path.resolve(m.from), to: path.resolve(m.to) }; }).sort((a, b) => b.from.length - a.from.length);
};

async function loadBackup(backupRoot) {
  const root = await fs.realpath(path.resolve(backupRoot));
  const manifest = JSON.parse(await regFile(path.join(root, 'manifest.json')));
  if (manifest.product !== PRODUCT || manifest.schemaVersion !== 1 || manifest.database !== DATABASE || !Array.isArray(manifest.files) || typeof manifest.sourceRoot !== 'string' || !path.isAbsolute(manifest.sourceRoot)) throw new Error('Backup manifest is not a supported RedNote Steward snapshot');
  const seen = new Set();
  for (const f of manifest.files) {
    const rel = f?.path;
    if (typeof rel !== 'string' || path.isAbsolute(rel) || rel.includes('\\') || rel.split('/').includes('..') || !([DATABASE, 'accounts.json'].includes(rel) || /^receipts\/[A-Za-z0-9_.-]+\.json$/.test(rel)) || seen.has(rel)) throw new Error('Backup manifest contains an invalid or duplicate file path');
    seen.add(rel);
    if (!within(root, await fs.realpath(path.join(root, rel)))) throw new Error('Backup file resolves outside the snapshot directory');
    const bytes = await regFile(path.join(root, rel));
    if (bytes.length !== f.bytes || digest(bytes) !== f.sha256) throw new Error(`Backup file checksum mismatch: ${rel}`);
  }
  if (!seen.has(DATABASE)) throw new Error('Backup has no task database');
  return { root, manifest, snapshot: inspectDatabase(path.join(root, DATABASE)) };
}

export async function previewRestore({ backupRoot, stateRoot, pathMappings = [] }) {
  const loaded = await loadBackup(backupRoot), target = path.resolve(stateRoot);
  await emptyTarget(target, loaded.root);
  const mappings = parseMaps(pathMappings), mediaChecks = [], seen = new Map();
  for (const a of loaded.snapshot.media) {
    const dest = mapPath(a.path, mappings);
    let status;
    try { if (!seen.has(dest)) seen.set(dest, await hashReg(dest)); status = seen.get(dest) === a.sha256 ? 'matched' : 'mismatch'; }
    catch (e) { if (e.code !== 'ENOENT') throw e; status = 'missing'; }
    mediaChecks.push({ ...a, destination: dest, mapped: dest !== a.path, status });
  }
  return { ok: true, dryRun: true, backupRoot: loaded.root, stateRoot: target, sourceRoot: loaded.manifest.sourceRoot, counts: loaded.snapshot.counts, unresolved: loaded.snapshot.unresolved, queued: loaded.snapshot.queued, pathMappings: mappings, mediaChecks, missingReceipts: loaded.manifest.missingReceipts || [], note: 'Restoration preserves authorization and history. Recheck account identity and state ownership before execution; no platform action is performed.' };
}

const rewritePaths = (val, maps, srcRoots, targetRoot, key = '') => {
  const all = [...maps, ...(key === 'receipt' ? [].concat(srcRoots).filter(Boolean).map((from) => ({ from, to: targetRoot })) : [])].sort((a, b) => b.from.length - a.from.length);
  if (typeof val === 'string') return PATH_FIELDS.has(key) ? mapPath(val, all) : val;
  if (Array.isArray(val)) return val.map((i) => rewritePaths(i, maps, srcRoots, targetRoot, key));
  return val && typeof val === 'object' ? Object.fromEntries(Object.entries(val).map(([k, i]) => [k, rewritePaths(i, maps, srcRoots, targetRoot, k)])) : val;
};

export async function restoreBackup(options) {
  const preview = await previewRestore(options);
  if (preview.mediaChecks.some((i) => i.mapped && i.status !== 'matched')) throw new Error('Mapped media is missing or changed; restore preview lists each failed checksum');
  const { root, manifest } = await loadBackup(options.backupRoot), target = preview.stateRoot;
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const stage = await fs.mkdtemp(path.join(path.dirname(target), '.rednote-restore-'));
  try {
    for (const f of manifest.files) { await fs.mkdir(path.dirname(path.join(stage, f.path)), { recursive: true, mode: 0o700 }); await fs.writeFile(path.join(stage, f.path), await regFile(path.join(root, f.path)), { mode: 0o600 }); }
    const db = new DatabaseSync(path.join(stage, DATABASE), { timeout: 5000 });
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    try {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name));
      if (tables.has('tasks')) {
        const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((r) => r.name));
        db.exec('BEGIN IMMEDIATE');
        for (const t of db.prepare('SELECT * FROM tasks').all()) {
          const upd = {};
          for (const c of ['manifest_path', 'package_dir']) if (cols.has(c) && t[c]) upd[c] = mapPath(t[c], preview.pathMappings);
          for (const c of ['images_json', 'video_json', 'cover_json', 'subtitle_json', 'baseline_note_json', 'readback_json', 'media_lineage_json']) if (cols.has(c) && t[c]) upd[c] = JSON.stringify(rewritePaths(JSON.parse(t[c]), preview.pathMappings, [manifest.sourceRoot, manifest.sourceCanonicalRoot], target));
          for (const c of ['runner_pid', 'adapter_pid']) if (cols.has(c)) upd[c] = null;
          if (t.state === 'running') upd.state = 'needs_review';
          if (Object.keys(upd).length) db.prepare(`UPDATE tasks SET ${Object.keys(upd).map((c) => `${q(c)}=?`).join(',')} WHERE id=?`).run(...Object.values(upd), t.id);
          if (tables.has('events')) db.prepare('INSERT INTO events(task_id,event,payload_json,created_at) VALUES(?,?,?,?)').run(t.id, 'state_restored', JSON.stringify({ previousState: t.state, backupCreatedAt: manifest.createdAt, processIdsCleared: true }), new Date().toISOString());
        }
        if (tables.has('events')) for (const ev of db.prepare('SELECT id,payload_json FROM events WHERE payload_json IS NOT NULL').all()) db.prepare('UPDATE events SET payload_json=? WHERE id=?').run(JSON.stringify(rewritePaths(JSON.parse(ev.payload_json), preview.pathMappings, [manifest.sourceRoot, manifest.sourceCanonicalRoot], target)), ev.id);
        db.exec('COMMIT');
      }
      if (tables.has('catalog_notes') && db.prepare('PRAGMA table_info(catalog_notes)').all().some((c) => c.name === 'source_path')) {
        for (const r of db.prepare('SELECT rowid,source_path FROM catalog_notes WHERE source_path IS NOT NULL').all()) db.prepare('UPDATE catalog_notes SET source_path=? WHERE rowid=?').run(mapPath(r.source_path, preview.pathMappings), r.rowid);
      }
    } finally { db.close(); }
    await fs.writeFile(path.join(stage, 'restore.json'), `${JSON.stringify({ product: PRODUCT, restoredAt: new Date().toISOString(), backupCreatedAt: manifest.createdAt, sourceRoot: manifest.sourceRoot, pathMappings: preview.pathMappings }, null, 2)}\n`, { mode: 0o600 });
    await emptyTarget(target, root); await fs.rename(stage, target);
    return { ...preview, dryRun: false, restored: true, platformWrites: false, note: 'History restored. Running attempts require reconciliation; verify account identity and owner before continuing.' };
  } catch (e) { await fs.rm(stage, { recursive: true, force: true }); throw e; }
}
