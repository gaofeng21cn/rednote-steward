import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openWalSqliteDb } from './sqlite-util.mjs';

const REGISTRY_DDL = `CREATE TABLE IF NOT EXISTS account_owners (account_user_id TEXT PRIMARY KEY, browser_profile TEXT NOT NULL UNIQUE, home TEXT NOT NULL, alias TEXT NOT NULL, registered_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS write_leases (token TEXT PRIMARY KEY, account_user_id TEXT NOT NULL, browser_profile TEXT NOT NULL, home TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT, pid INTEGER NOT NULL, process_start TEXT, state TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);`;
const OS_BOOT_EPOCH_SEC = Math.round(Date.now() / 1000 - os.uptime());
const SELF_PROCESS_START = `boot:${OS_BOOT_EPOCH_SEC}:pid:${process.pid}`;

export const ownerRoot = () => path.resolve(process.env.XHS_OPS_OWNER_HOME || path.join(os.homedir(), '.local', 'share', 'rednote-steward', 'owners'));
const canonicalHome = (v) => {
  const abs = path.resolve(v || process.env.XHS_OPS_HOME || path.join(os.homedir(), '.local', 'share', 'rednote-steward'));
  try { return fs.realpathSync(abs); } catch (e) { if (e.code !== 'ENOENT') throw e; const p = path.dirname(abs); return p === abs ? abs : path.join(canonicalHome(p), path.basename(abs)); }
};
const fail = (code, msg, details) => Object.assign(new Error(msg), { code, ...(details ? { details } : {}) });
const identity = (input, opts = {}) => {
  const uid = input.accountUserId || input.userId, prof = input.browserProfile || input.profile;
  if (!uid || !prof) throw new Error('A stable account ID and browser profile are required for state ownership');
  return { accountUserId: String(uid), browserProfile: String(prof), home: canonicalHome(opts.home || input.home), alias: String(input.alias || '') };
};
const openReg = ({ readOnly = false } = {}) => openWalSqliteDb(path.join(ownerRoot(), 'registry.sqlite'), { readOnly, timeout: 5000, initSql: readOnly ? '' : REGISTRY_DDL });
const mutate = (work) => {
  const db = openReg();
  try { db.exec('BEGIN IMMEDIATE'); try { const r = work(db); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } } finally { db.close(); }
};
const matching = (db, table, o) => db.prepare(`SELECT * FROM ${table} WHERE account_user_id=? OR browser_profile=?`).all(o.accountUserId, o.browserProfile);
const isAlive = (pid) => { const n = Number(pid); if (!Number.isInteger(n) || n <= 0) return false; try { process.kill(n, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const activeLease = (row) => {
  if (row.state !== 'active' || !isAlive(row.pid)) return false;
  const m = /^boot:(\d+):pid:(\d+)$/.exec(String(row.process_start || ''));
  return !m || (Math.abs(Number(m[1]) - OS_BOOT_EPOCH_SEC) <= 10 && Number(m[2]) === Number(row.pid));
};

function register(db, o) {
  const prev = matching(db, 'account_owners', o);
  const conflict = prev.find((r) => r.home !== o.home || r.account_user_id !== o.accountUserId || r.browser_profile !== o.browserProfile);
  if (conflict) throw fail('state_owner_conflict', `This account or browser profile belongs to another state owner at ${conflict.home}; inspect it before transferring ownership`, { owner: conflict });
  const registeredAt = prev[0]?.registered_at || new Date().toISOString();
  db.prepare('INSERT INTO account_owners(account_user_id,browser_profile,home,alias,registered_at) VALUES(?,?,?,?,?) ON CONFLICT(account_user_id) DO UPDATE SET alias=excluded.alias').run(o.accountUserId, o.browserProfile, o.home, o.alias || prev[0]?.alias || '', registeredAt);
  return { ...o, registeredAt };
}

export const registerAccountOwner = (account, opts = {}) => mutate((db) => { const r = register(db, identity(account, opts)); opts.commit?.(r); return r; });

export function inspectAccountOwner(account, opts = {}) {
  const o = identity(account, opts), db = openReg({ readOnly: true });
  if (!db) return { state: 'unregistered', home: o.home, owners: [], leases: [], conflicts: [] };
  try {
    const owners = matching(db, 'account_owners', o);
    const leases = matching(db, 'write_leases', o).map((r) => { const a = activeLease(r); return { ...r, process_active: a, observed_state: r.state === 'active' && !a ? 'stale_unknown' : r.state }; });
    const conflicts = owners.filter((r) => r.home !== o.home || r.account_user_id !== o.accountUserId || r.browser_profile !== o.browserProfile);
    return { state: conflicts.length ? 'conflict' : owners.length ? 'owned' : 'unregistered', home: o.home, owners, leases, conflicts };
  } finally { db.close(); }
}

export function acquireAccountWrite(input) {
  const o = identity(input);
  if (!input.taskId) throw new Error('A task ID is required for an account write lease');
  const lease = mutate((db) => {
    register(db, o);
    let prev = matching(db, 'write_leases', o)[0];
    if (prev && prev.state === 'active' && !activeLease(prev) && prev.home === o.home && prev.task_id === String(input.taskId)) {
      db.prepare('DELETE FROM write_leases WHERE token=?').run(prev.token);
      prev = matching(db, 'write_leases', o)[0];
    }
    if (prev) throw fail('account_write_unresolved', `Account is blocked by ${prev.task_id} in ${prev.home}; reconcile that attempt before another write`, { lease: { ...prev, process_active: activeLease(prev) } });
    const ts = new Date().toISOString();
    const row = { token: randomUUID(), ...o, taskId: String(input.taskId), attemptId: input.attemptId == null ? null : String(input.attemptId), pid: process.pid, processStart: SELF_PROCESS_START, startedAt: ts };
    db.prepare("INSERT INTO write_leases(token,account_user_id,browser_profile,home,task_id,attempt_id,pid,process_start,state,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'active',?,?)").run(row.token, o.accountUserId, o.browserProfile, o.home, row.taskId, row.attemptId, row.pid, row.processStart, ts, ts);
    return row;
  });
  return {
    ...lease,
    release({ unresolved = false } = {}) {
      return mutate((db) => {
        const r = db.prepare('SELECT * FROM write_leases WHERE token=?').get(lease.token);
        if (!r) return { released: true, unchanged: true };
        if (r.home !== lease.home || r.task_id !== lease.taskId) throw new Error('Account write lease identity changed');
        if (unresolved) db.prepare("UPDATE write_leases SET state='unresolved',updated_at=? WHERE token=?").run(new Date().toISOString(), lease.token);
        else db.prepare('DELETE FROM write_leases WHERE token=?').run(lease.token);
        return { released: !unresolved, unresolved };
      });
    },
  };
}

export function resolveAccountWrite(input) {
  const o = identity(input);
  if (!input.taskId || !String(input.reason || '').trim()) throw new Error('Resolved task ID and reconciliation reason are required');
  return mutate((db) => {
    const leases = matching(db, 'write_leases', o);
    if (leases.some((r) => r.home !== o.home || r.task_id !== String(input.taskId))) throw fail('account_write_unresolved', 'A different task owns the account write lease');
    if (leases.some(activeLease)) throw fail('account_write_active', 'The account write process is still active; wait before resolving its lease');
    return { released: true, leases: Number(db.prepare('DELETE FROM write_leases WHERE home=? AND task_id=? AND (account_user_id=? OR browser_profile=?)').run(o.home, String(input.taskId), o.accountUserId, o.browserProfile).changes), reason: String(input.reason).trim() };
  });
}

function unresolvedInHome(home, o, alias) {
  const db = openWalSqliteDb(path.join(home, 'xhs-ops.sqlite'), { readOnly: true, timeout: 5000 });
  if (!db) throw fail('owner_source_unavailable', 'The previous owner database is unavailable; restore it before transferring ownership');
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((r) => r.name));
    if (!cols.has('state')) throw fail('owner_source_unavailable', 'The previous owner database cannot be inspected');
    const preds = [], vals = [];
    for (const [k, v] of [['account_user_id', o.accountUserId], ['browser_profile', o.browserProfile], ['account', alias]]) if (cols.has(k) && v) { preds.push(`${k}=?`); vals.push(v); }
    if (!preds.length) throw fail('owner_source_unavailable', 'The previous owner has no verifiable account identity');
    return db.prepare(`SELECT id,state FROM tasks WHERE state IN ('running','submitted','needs_review') AND (${preds.join(' OR ')})`).all(...vals);
  } finally { db.close(); }
}

export function transferAccountOwner(account, { home, fromHome, reason, commit } = {}) {
  const o = identity(account, { home });
  if (!fromHome || !String(reason || '').trim()) throw new Error('An exact --from-home and a transfer reason are required');
  const source = canonicalHome(fromHome);
  if (source === o.home) throw new Error('The previous and new state homes must differ');
  return mutate((db) => {
    const regs = matching(db, 'account_owners', o);
    if (!regs.length || regs.some((r) => r.home !== source)) throw fail('state_owner_conflict', 'The specified previous home does not own this account or profile');
    if (matching(db, 'write_leases', o).length) throw fail('account_write_unresolved', 'An active or unresolved write lease must be reconciled before ownership transfer');
    for (const r of regs) {
      const unresolved = unresolvedInHome(source, o, r.alias);
      if (unresolved.length) throw fail('account_write_unresolved', 'The previous state has unresolved tasks; reconcile them there before ownership transfer', { tasks: unresolved });
    }
    db.prepare('DELETE FROM account_owners WHERE account_user_id=? OR browser_profile=?').run(o.accountUserId, o.browserProfile);
    const result = { ...register(db, o), previousHome: source, reason: String(reason).trim() };
    commit?.(result);
    return result;
  });
}
