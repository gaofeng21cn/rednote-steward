import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Shared Node 24 native SQLite WAL connection helper (`SE-R3`).
 * Centralizes `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = NORMAL`,
 * and `foreign_keys = ON`. When switching a rollback-journal database to WAL while
 * another writer holds `BEGIN IMMEDIATE`, acquiring an empty `BEGIN IMMEDIATE; ROLLBACK;`
 * delegates waiting to SQLite's native C `busy_handler` (`usleep`) before `PRAGMA journal_mode = WAL`.
 */
export function openWalSqliteDb(dbPath, {
  readOnly = false,
  timeout = 5000,
  dirMode = 0o700,
  fileMode = 0o600,
  initSql = '',
  ddl = '',
} = {}) {
  const resolved = path.resolve(dbPath);
  if (readOnly && !fs.existsSync(resolved)) return null;
  if (!readOnly) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: dirMode });
  }
  const busyMs = Math.max(1000, Number(timeout) || 5000);
  const db = new DatabaseSync(resolved, { readOnly, timeout: busyMs });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs};`);
    db.exec('PRAGMA foreign_keys = ON;');
    if (!readOnly) {
      const deadline = Date.now() + busyMs;
      while (true) {
        try {
          const curMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
          if (curMode !== 'wal') {
            db.exec('BEGIN IMMEDIATE; ROLLBACK;');
            db.exec('PRAGMA journal_mode = WAL;');
          }
          break;
        } catch (err) {
          if (!/locked|busy/i.test(String(err?.message || '')) || Date.now() >= deadline) {
            throw err;
          }
        }
      }
      db.exec('PRAGMA synchronous = NORMAL;');
      const schemaSql = initSql || ddl;
      if (schemaSql) {
        db.exec(schemaSql);
      }
      try {
        fs.chmodSync(resolved, fileMode);
      } catch {}
    }
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}
