/**
 * Account-Level Soft-Block Cooldown State Machine & 2-Strike Selector Circuit Breaker.
 * Separates content defects (episode fail_count -> quarantine) from platform/env soft blocks
 * (account cooldown / auth pause / retry backoff, 0 false quarantine).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const IN_PLACE_SWAP_ACTIONS = new Set(['swap_video', 'swap_cover', 'swap_carousel', 'swap_copy']);
const TERMINAL_EPISODE_STATES = new Set(['published_verified', 'deleted_on_platform']);

export function cstDateString(nowMs = Date.now()) {
  return new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 10);
}

export function nextDayCst0005Iso(nowMs = Date.now()) {
  const cst = new Date(nowMs + CST_OFFSET_MS);
  return new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() + 1, 0, 5, 0, 0) - CST_OFFSET_MS).toISOString();
}

export function summarizePublishError(errorOrMessage, maxLen = 360) {
  const raw = String(errorOrMessage?.message ?? errorOrMessage ?? '').trim();
  const limit = Math.max(24, Number(maxLen) || 360);
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*message:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const head = m[1].trim();
    if (['>-', '|', '>', '|-'].includes(head)) {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nl = lines[j];
        if (!nl.trim()) continue;
        if (!/^\s{2,}/.test(nl) || /^\s*(?:exitCode|trace|help|code):/.test(nl)) break;
        parts.push(nl.trim());
      }
      if (parts.length) {
        const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
        return joined.length <= limit ? joined : `${joined.slice(0, limit - 3)}...`;
      }
    } else if (head) {
      const cleaned = head.replace(/^['"]|['"]$/g, '').trim();
      if (cleaned) return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 3)}...`;
    }
  }
  const meaningful = lines
    .map((l) => l.trim())
    .filter((l) => l && !/^(?:Replacement media:|Publication media:|Cover stage:|#\s*AutoFix:|#\s*opencli\b|ok:\s*false$|error:$|exitCode:\s*\d+$)/i.test(l));
  const cand = meaningful.length ? meaningful.join(' | ') : raw.replace(/\s+/g, ' ');
  return cand.length <= limit ? cand : `...${cand.slice(-(limit - 3))}`;
}

const FAILURE_RULES = [
  ['soft_block', 'daily_quota_exceeded', (r, l, c) => c === 'daily_quota_exceeded' || l.includes('daily_quota_exceeded') || l.includes('-14000') || r.includes('单日发布上限')],
  ['soft_block', 'security_rate_limit_300013', (r, l, c) => c === 'security_rate_limit_300013' || l.includes('security_rate_limit_300013') || l.includes('error_code=300013') || l.includes('website-login/error') || /(?<![0-9])300013(?![0-9])/.test(r) || r.includes('检测到异常访问') || r.includes('安全限制')],
  ['soft_block', 'original_declaration_cap', (r, l, c) => c === 'original_declaration_cap' || l.includes('original declaration control is unsupported') || r.includes('原创声明次数已达上限') || l.includes('original_cap_reached')],
  ['soft_block', 'note_delete_pending_review', (_r, l, c) => c === 'note_delete_pending_review' || l.includes('note_delete_pending_review') || l.includes('note_in_review_retry_later')],
  ['soft_block', 'note_edit_cap_100024', (r, l) => l.includes('100024') || r.includes('修改次数已达上限') || r.includes('不可继续修改')],
  ['soft_block', 'auth_required', (r, l, c) => c === 'auth_required' || l.includes('xiaohongshu login required') || l.includes('verification_required') || l.includes('account identity mismatch') || r.includes('请先登录') || r.includes('扫码登录'), { pauseAccountOnly: true }],
  ['soft_block', 'opencli_disconnected', (_r, l, c) => c === 'opencli_disconnected' || l.includes('19825') || l.includes('econnrefused') || l.includes('browser connection dropped') || l.includes('daemon not running') || l.includes('not connected')],
  ['selector_drift', 'selector_failure', (_r, l) => l.includes('no creator note cards loaded') || l.includes('creator note manager returned an unexpected card list'), { selectorKey: 'creator_note_manager_inventory' }],
  ['selector_drift', 'selector_failure', (_r, l) => l.includes('the custom cover control is unavailable') || l.includes('the custom cover preview is unavailable'), { selectorKey: 'creator_cover_edit_entry' }],
];

const BLOCKER_CODES = new Set(['account_write_unresolved', 'account_write_active', 'state_owner_conflict', 'flock_busy', 'account_blocker_unresolved', 'queue_paused']);
const TIMEOUT_CODES = new Set(['publish_timeout', 'upload_timeout', 'cover_timeout', 'timeout', 'etimedout', 'readback_needs_review', 'adapter_failed', 'browser_timeout', 'navigation_timeout']);
const DEFECT_RE = /body_length_exceeded|sm-r3|sha-256 mismatch|pre-submit|compliance|rule195|media_kind_mismatch|missing media|invalid file|corrupt/i;
const TIMEOUT_RE = /publish confirmation timed out|upload timed out|cover (?:edit|upload) timed out|navigation timeout|waiting for .* timed out|\btimed out\b|etimedout|err_timed_out|err_network|err_connection|target closed|session closed|page crashed|execution context was destroyed|protocol error/i;
const BLOCKER_RE = /account is blocked by\s+xhs_[a-z0-9_]+|reconcile (?:that|an unresolved|the) attempt|task queue is paused:|belongs to another state owner|different task owns the account write lease|task worker or browser writer is still running|cover edit task\s+xhs_[a-z0-9_]+\s+is still running/i;

export function classifyPublishFailure(errorOrMessage) {
  const raw = String(errorOrMessage?.message ?? errorOrMessage ?? '').trim();
  const low = raw.toLowerCase();
  const code = String(errorOrMessage?.code ?? '').toLowerCase();
  for (const [kind, category, test, extra] of FAILURE_RULES) {
    if (test(raw, low, code)) {
      return { kind, category, quarantineEpisode: false, pauseAccountOnly: false, ...(extra || {}) };
    }
  }
  const selMatch = raw.match(/selector[=:_\s]+([A-Za-z0-9_.:#[\]="'*-]{2,80})/i);
  if (code === 'selector_failed' || selMatch || low.includes('selector_drift') || low.includes('waiting for selector')) {
    return { kind: 'selector_drift', category: 'selector_failure', selectorKey: selMatch ? selMatch[1] : 'unknown_selector', quarantineEpisode: false, pauseAccountOnly: false };
  }
  if (BLOCKER_CODES.has(code) || BLOCKER_RE.test(raw)) {
    return { kind: 'soft_block', category: 'account_blocker_unresolved', quarantineEpisode: false, pauseAccountOnly: false };
  }
  const isDefect = ['body_length_exceeded', 'media_kind_mismatch'].includes(code) || DEFECT_RE.test(low);
  if (!isDefect && (TIMEOUT_CODES.has(code) || TIMEOUT_RE.test(low))) {
    return { kind: 'soft_block', category: 'transient_browser_timeout', quarantineEpisode: false, pauseAccountOnly: false };
  }
  return { kind: 'content_defect', category: 'content_or_package_defect', quarantineEpisode: true, pauseAccountOnly: false };
}

const GUARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS account_runtime_states (
  account_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','cooldown','paused_auth_required','retired')),
  epoch INTEGER NOT NULL DEFAULT 1,
  cooldown_until TEXT,
  cooldown_reason TEXT,
  original_downgraded_date TEXT,
  auth_alert TEXT,
  opencli_heal_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_runtime_state_cooldown ON account_runtime_states(state, cooldown_until);
CREATE TABLE IF NOT EXISTS episode_guard_states (
  episode_key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'eligible' CHECK (state IN ('eligible','retry_backoff','quarantined','published_verified','deleted_on_platform')),
  epoch INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  quarantined_digest TEXT,
  verified_digest TEXT,
  bound_note_id TEXT,
  cooldown_until TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episode_guard_account_state ON episode_guard_states(account_id, state);
CREATE TABLE IF NOT EXISTS selector_circuit_breakers (
  breaker_key TEXT PRIMARY KEY,
  action_name TEXT NOT NULL,
  selector_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'closed' CHECK (state IN ('closed','open')),
  epoch INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  tripped_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
`;

function openGuardDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(GUARD_SCHEMA_SQL);
  const cols = db.prepare('PRAGMA table_info(episode_guard_states);').all().map((c) => c.name);
  if (!cols.includes('verified_digest')) db.exec('ALTER TABLE episode_guard_states ADD COLUMN verified_digest TEXT;');
  if (!cols.includes('bound_note_id')) db.exec('ALTER TABLE episode_guard_states ADD COLUMN bound_note_id TEXT;');
  return db;
}

const normNoteId = (v) => (v ? String(v).trim().toLowerCase() : null);

export class AccountSoftBlockStateMachine {
  constructor({ dbPath, maxContentFailures = 3, originalCapPolicy = 'downgrade' } = {}) {
    if (!dbPath) throw new Error('dbPath is required for AccountSoftBlockStateMachine');
    this.dbPath = path.resolve(dbPath);
    this.maxContentFailures = Math.max(1, Number(maxContentFailures) || 3);
    this.originalCapPolicy = originalCapPolicy === 'cooldown' ? 'cooldown' : 'downgrade';
    openGuardDb(this.dbPath).close();
  }

  _tx(work) {
    const db = openGuardDb(this.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const out = work(db);
        db.exec('COMMIT;');
        return out;
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    } finally {
      db.close();
    }
  }

  _ensureAccount(db, accountId, nowIso) {
    const id = String(accountId);
    let row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(id);
    if (!row) {
      db.prepare("INSERT INTO account_runtime_states (account_id, state, epoch, updated_at) VALUES (?, 'ready', 1, ?)").run(id, nowIso);
      row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(id);
    }
    return row;
  }

  _upsertEp(db, { episodeKey, accountId, state, epoch, failCount = 0, qDigest = null, vDigest = null, boundNoteId = null, cooldownUntil = null, lastError = null, nowIso, preserveVerified = false, preserveError = false }) {
    db.prepare(`
      INSERT INTO episode_guard_states (
        episode_key, account_id, state, epoch, fail_count, quarantined_digest, verified_digest, bound_note_id, cooldown_until, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(episode_key) DO UPDATE SET
        state = excluded.state,
        epoch = excluded.epoch,
        fail_count = excluded.fail_count,
        quarantined_digest = excluded.quarantined_digest,
        verified_digest = ${preserveVerified ? "CASE WHEN excluded.state = 'published_verified' THEN COALESCE(excluded.verified_digest, episode_guard_states.verified_digest) ELSE NULL END" : 'excluded.verified_digest'},
        bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
        cooldown_until = excluded.cooldown_until,
        last_error = ${preserveError ? 'COALESCE(excluded.last_error, episode_guard_states.last_error)' : 'excluded.last_error'},
        updated_at = excluded.updated_at
    `).run(String(episodeKey), String(accountId), state, epoch, failCount, qDigest, vDigest, boundNoteId, cooldownUntil, lastError, nowIso);
  }

  _reopenEp(db, row, nowIso, cleanNoteId, resetFailCount = true) {
    const nextEpoch = Number(row.epoch) + 1;
    const failSql = resetFailCount ? 'fail_count = 0, quarantined_digest = NULL,' : '';
    db.prepare(`
      UPDATE episode_guard_states
      SET state = 'eligible', epoch = ?, ${failSql}
          cooldown_until = NULL, bound_note_id = COALESCE(?, bound_note_id), updated_at = ?
      WHERE episode_key = ? AND epoch = ?
    `).run(nextEpoch, cleanNoteId, nowIso, row.episode_key, row.epoch);
    return db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(row.episode_key);
  }

  _countQuarantined(db) {
    return Number(db.prepare("SELECT COUNT(*) AS cnt FROM episode_guard_states WHERE state = 'quarantined'").get()?.cnt || 0);
  }

  countQuarantinedEpisodes() {
    const db = openGuardDb(this.dbPath);
    try { return this._countQuarantined(db); } finally { db.close(); }
  }

  getAccountState(accountId, { nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._tx((db) => {
      let row = this._ensureAccount(db, accountId, nowIso);
      if (row.state === 'cooldown' && row.cooldown_until && row.cooldown_until <= nowIso) {
        db.prepare("UPDATE account_runtime_states SET state = 'ready', epoch = ?, cooldown_until = NULL, cooldown_reason = NULL, updated_at = ? WHERE account_id = ? AND epoch = ?")
          .run(Number(row.epoch) + 1, nowIso, String(accountId), row.epoch);
        row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
      }
      const todayCst = cstDateString(nowMs);
      return {
        accountId: row.account_id,
        state: row.state,
        epoch: Number(row.epoch),
        cooldownUntil: row.cooldown_until || null,
        cooldownReason: row.cooldown_reason || null,
        originalDowngradedToday: row.original_downgraded_date === todayCst,
        originalDowngradedDate: row.original_downgraded_date || null,
        authAlert: row.auth_alert || null,
        opencliHealCount: Number(row.opencli_heal_count || 0),
        dispatchAllowed: row.state === 'ready',
      };
    });
  }

  getEpisodeState(episodeKey, accountId = 'default', {
    inputDigest = null, quarantineDigest = null, actionKind = null, boundNoteId = null,
    liveBindingState = null, forceRepublishOnEditCap = false, nowMs = Date.now(),
  } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanNote = normNoteId(boundNoteId);
    return this._tx((db) => {
      let row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (!row) {
        return { episodeKey: String(episodeKey), accountId: String(accountId), state: 'eligible', epoch: 0, failCount: 0, quarantinedDigest: null, boundNoteId: cleanNote, eligible: true };
      }
      const prevNote = normNoteId(row.bound_note_id);
      const errNote = (/[a-f0-9]{24}/i.exec(String(row.last_error || '')) || [''])[0].toLowerCase();
      const noteRotated = Boolean(cleanNote && (
        (prevNote && prevNote !== cleanNote)
        || (!prevNote && row.state === 'deleted_on_platform' && ((errNote && errNote !== cleanNote) || IN_PLACE_SWAP_ACTIONS.has(String(actionKind || '')) || String(liveBindingState || '') === 'published'))
      ));
      if (noteRotated) row = this._reopenEp(db, row, nowIso, cleanNote);

      if (row.state === 'published_verified' && IN_PLACE_SWAP_ACTIONS.has(String(actionKind || ''))
          && ((inputDigest && row.verified_digest !== String(inputDigest)) || forceRepublishOnEditCap === true)) {
        row = this._reopenEp(db, row, nowIso, cleanNote);
      } else if (TERMINAL_EPISODE_STATES.has(row.state)) {
        return {
          episodeKey: row.episode_key, accountId: row.account_id, state: row.state, epoch: Number(row.epoch),
          failCount: Number(row.fail_count), quarantinedDigest: row.quarantined_digest, verifiedDigest: row.verified_digest || null,
          boundNoteId: row.bound_note_id || null, lastError: row.last_error || null,
          eligible: row.state === 'deleted_on_platform' && actionKind === 'republish_deleted',
        };
      }
      const is100024 = /note_edit_cap_100024|(?<![0-9])100024(?![0-9])/.test(String(row.last_error || ''));
      const effDigest = is100024 ? String(inputDigest || '') : String(quarantineDigest || inputDigest || '');
      if (row.state === 'quarantined' && ((effDigest && row.quarantined_digest && row.quarantined_digest !== effDigest) || forceRepublishOnEditCap === true)) {
        row = this._reopenEp(db, row, nowIso, cleanNote);
      } else if (row.state === 'retry_backoff' && row.cooldown_until && row.cooldown_until <= nowIso) {
        row = this._reopenEp(db, row, nowIso, cleanNote, false);
      }
      return {
        episodeKey: row.episode_key, accountId: row.account_id, state: row.state, epoch: Number(row.epoch),
        failCount: Number(row.fail_count), quarantinedDigest: row.quarantined_digest || null,
        boundNoteId: row.bound_note_id || null, cooldownUntil: row.cooldown_until || null,
        lastError: row.last_error || null, eligible: row.state === 'eligible',
      };
    });
  }

  sealEpisodeTerminal(episodeKey, accountId, terminalState = 'published_verified', {
    expectedEpoch = null, allowRepublishPromotion = false, allowForceEditCapDelete = false,
    verifiedDigest = null, boundNoteId = null, nowMs = Date.now(),
  } = {}) {
    if (!TERMINAL_EPISODE_STATES.has(terminalState)) throw new Error(`Invalid terminal state: ${terminalState}`);
    const nowIso = new Date(nowMs).toISOString();
    const cleanV = terminalState === 'published_verified' && verifiedDigest ? String(verifiedDigest) : null;
    const cleanNote = normNoteId(boundNoteId);
    return this._tx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      const rotated = Boolean(existing && cleanNote && existing.bound_note_id && normNoteId(existing.bound_note_id) !== cleanNote);
      const canPromote = Boolean(existing && (
        (existing.state === 'deleted_on_platform' && terminalState === 'published_verified' && allowRepublishPromotion)
        || (existing.state === 'published_verified' && terminalState === 'deleted_on_platform' && allowForceEditCapDelete)
        || rotated
      ));
      if (existing && TERMINAL_EPISODE_STATES.has(existing.state) && !canPromote) {
        return { sealed: true, unchanged: true, state: existing.state, epoch: Number(existing.epoch), boundNoteId: existing.bound_note_id || null };
      }
      if (existing && expectedEpoch != null && Number(existing.epoch) !== Number(expectedEpoch)) {
        return { sealed: false, rejectedLateCallback: true, state: existing.state, epoch: Number(existing.epoch) };
      }
      const nextEpoch = existing ? Number(existing.epoch) + 1 : 1;
      this._upsertEp(db, { episodeKey, accountId, state: terminalState, epoch: nextEpoch, vDigest: cleanV, boundNoteId: cleanNote, nowIso, preserveVerified: true, preserveError: true });
      return { sealed: true, promotedFromDeleted: canPromote, state: terminalState, epoch: nextEpoch, verifiedDigest: cleanV, boundNoteId: cleanNote || existing?.bound_note_id || null };
    });
  }

  resetEpisodeToEligible(episodeKey, _accountId, { boundNoteId = null, reason = 'transient_deferred_sync', nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanNote = normNoteId(boundNoteId);
    return this._tx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (!existing || TERMINAL_EPISODE_STATES.has(existing.state)) {
        return { reset: false, state: existing?.state || 'eligible', epoch: existing ? Number(existing.epoch) : 0 };
      }
      const nextEpoch = Number(existing.epoch) + 1;
      db.prepare(`
        UPDATE episode_guard_states SET state = 'eligible', epoch = ?, fail_count = 0, quarantined_digest = NULL,
          cooldown_until = NULL, bound_note_id = COALESCE(?, bound_note_id), last_error = ?, updated_at = ?
        WHERE episode_key = ? AND epoch = ?
      `).run(nextEpoch, cleanNote, summarizePublishError(reason, 240), nowIso, String(episodeKey), existing.epoch);
      return { reset: true, state: 'eligible', epoch: nextEpoch };
    });
  }

  quarantineEpisode(episodeKey, accountId, { inputDigest = 'digest-default', quarantineDigest = null, reason = 'quarantined', boundNoteId = null, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanNote = normNoteId(boundNoteId);
    return this._tx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (existing && TERMINAL_EPISODE_STATES.has(existing.state)) {
        return { quarantined: false, rejectedPostTerminal: true, state: existing.state, epoch: Number(existing.epoch) };
      }
      const nextEpoch = existing ? Number(existing.epoch) + 1 : 1;
      const digest = String(quarantineDigest || inputDigest || 'digest-default');
      this._upsertEp(db, {
        episodeKey, accountId, state: 'quarantined', epoch: nextEpoch, failCount: 0, qDigest: digest,
        boundNoteId: cleanNote, lastError: summarizePublishError(reason || 'quarantined', 360), nowIso,
      });
      return { quarantined: true, state: 'quarantined', epoch: nextEpoch, quarantinedDigest: digest, boundNoteId: cleanNote || existing?.bound_note_id || null };
    });
  }

  recordOutcome({
    accountId, episodeKey, inputDigest = 'digest-default', quarantineDigest = null,
    actionName = 'publish', error = null, expectedEpisodeEpoch = null,
    allowRepublishPromotion = false, boundNoteId = null, nowMs = Date.now(),
  }) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanNote = normNoteId(boundNoteId);
    if (!error) {
      const sealed = this.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', {
        expectedEpoch: expectedEpisodeEpoch, allowRepublishPromotion,
        verifiedDigest: inputDigest ? String(inputDigest) : null, boundNoteId: cleanNote, nowMs,
      });
      this.resetSelectorBreaker(actionName, { nowMs });
      return { ok: true, classification: { kind: 'success' }, ...sealed };
    }
    const cls = classifyPublishFailure(error);
    const errText = summarizePublishError(error, 360);

    if (cls.kind === 'soft_block') {
      return this._tx((db) => {
        const curEp = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
        if (curEp && TERMINAL_EPISODE_STATES.has(curEp.state)) {
          return { ok: false, rejectedPostTerminal: true, classification: cls, episodeState: curEp.state, quarantinedCount: this._countQuarantined(db) };
        }
        const acct = this._ensureAccount(db, accountId, nowIso);
        if (acct.state === 'retired') return { ok: false, rejectedPostTerminal: true, classification: cls, accountState: 'retired' };
        const nextEpoch = Number(acct.epoch) + 1;
        const qc = () => this._countQuarantined(db);
        const setAcctCooldown = (untilIso, reason, extraCol = '') => {
          db.prepare(`UPDATE account_runtime_states SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = ?${extraCol}, updated_at = ? WHERE account_id = ? AND epoch = ?`)
            .run(nextEpoch, untilIso, reason, nowIso, String(accountId), acct.epoch);
        };
        const setEpBackoff = (untilIso, storedErr = errText) => {
          const epEpoch = curEp ? Number(curEp.epoch) + 1 : 1;
          this._upsertEp(db, { episodeKey, accountId, state: 'retry_backoff', epoch: epEpoch, boundNoteId: cleanNote, cooldownUntil: untilIso, lastError: storedErr, nowIso });
        };

        if (cls.category === 'daily_quota_exceeded') {
          const u = nextDayCst0005Iso(nowMs);
          setAcctCooldown(u, 'daily_quota_exceeded (-14000)');
          return { ok: false, classification: cls, accountAction: 'cooldown_until_next_day_0005', accountState: 'cooldown', cooldownUntil: u, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'security_rate_limit_300013') {
          const u = new Date(nowMs + 90 * 60_000).toISOString();
          setAcctCooldown(u, 'security_rate_limit_300013');
          return { ok: false, classification: cls, accountAction: 'cooldown_90m_security_300013', accountState: 'cooldown', cooldownUntil: u, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'original_declaration_cap') {
          if (this.originalCapPolicy === 'downgrade') {
            const today = cstDateString(nowMs);
            db.prepare('UPDATE account_runtime_states SET epoch = ?, original_downgraded_date = ?, updated_at = ? WHERE account_id = ? AND epoch = ?')
              .run(nextEpoch, today, nowIso, String(accountId), acct.epoch);
            return { ok: false, classification: cls, accountAction: 'downgraded_original_for_today_retry_immediately', accountState: acct.state, originalDowngradedDate: today, episodeQuarantined: false, quarantinedCount: qc() };
          }
          const u = nextDayCst0005Iso(nowMs);
          setAcctCooldown(u, 'original_declaration_cap');
          return { ok: false, classification: cls, accountAction: 'cooldown_until_next_day_0005', accountState: 'cooldown', cooldownUntil: u, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'note_delete_pending_review' || cls.category === 'transient_browser_timeout') {
          const isRev = cls.category === 'note_delete_pending_review';
          const tag = isRev ? 'review_backoff_step' : 'timeout_backoff_step';
          const prevErr = String(curEp?.last_error || '');
          const priorOk = !isRev || (curEp?.state === 'retry_backoff' && /note_delete_pending_review|note_in_review_retry_later|auto-delete unconfirmed/i.test(prevErr));
          const m = prevErr.match(new RegExp(`\\[${tag}=(\\d+)\\]`));
          const nextStep = priorOk ? (m ? Number(m[1]) + 1 : (isRev ? 0 : 0)) : 0;
          const backoffMin = isRev ? Math.min(60, 5 * (2 ** Math.min(3, nextStep))) : Math.min(15, 2 * (2 ** Math.min(3, nextStep)));
          const u = new Date(nowMs + backoffMin * 60_000).toISOString();
          setEpBackoff(u, `${errText} [${tag}=${nextStep}]`);
          return {
            ok: false, classification: cls,
            accountAction: isRev ? 'defer_delete_until_review_clears' : 'episode_short_retry_backoff',
            ...(isRev ? {} : { accountState: acct.state }),
            cooldownUntil: u, backoffMinutes: backoffMin, episodeQuarantined: false, quarantinedCount: qc(),
          };
        }
        if (cls.category === 'note_edit_cap_100024') {
          const u = new Date(nowMs + 6 * 3600_000).toISOString();
          setEpBackoff(u);
          return { ok: false, classification: cls, accountAction: 'defer_note_edit_across_daily_cap', cooldownUntil: u, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'opencli_disconnected') {
          const u = new Date(nowMs + 30_000).toISOString();
          setAcctCooldown(u, 'opencli_19825_auto_heal', ', opencli_heal_count = opencli_heal_count + 1');
          return { ok: false, classification: cls, accountAction: 'auto_restart_opencli_19825_and_retry', accountState: 'cooldown', cooldownUntil: u, triggerOpencliHeal: true, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'account_blocker_unresolved') {
          const u = new Date(nowMs + 30_000).toISOString();
          setAcctCooldown(u, 'account_blocker_unresolved');
          return { ok: false, classification: cls, accountAction: 'cooldown_30s_account_blocker_reconcile', accountState: 'cooldown', cooldownUntil: u, triggerBlockerHeal: true, episodeQuarantined: false, quarantinedCount: qc() };
        }
        if (cls.category === 'auth_required') {
          db.prepare("UPDATE account_runtime_states SET state = 'paused_auth_required', epoch = ?, auth_alert = ?, updated_at = ? WHERE account_id = ? AND epoch = ?")
            .run(nextEpoch, errText, nowIso, String(accountId), acct.epoch);
          return { ok: false, classification: cls, accountAction: 'pause_single_account_and_alert', accountState: 'paused_auth_required', authAlert: errText, episodeQuarantined: false, quarantinedCount: qc() };
        }
        const u = new Date(nowMs + 5 * 60_000).toISOString();
        setAcctCooldown(u, String(cls.category || 'soft_block_cooldown'));
        return { ok: false, classification: cls, accountAction: 'cooldown_5m_soft_block_fallback', accountState: 'cooldown', cooldownUntil: u, episodeQuarantined: false, quarantinedCount: qc() };
      });
    }
    if (cls.kind === 'selector_drift') {
      return { ok: false, classification: cls, selectorBreaker: this.recordSelectorFailure(actionName, cls.selectorKey, errText, { nowMs }), episodeQuarantined: false, quarantinedCount: this.countQuarantinedEpisodes() };
    }
    return this._tx((db) => {
      const curEp = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (curEp && TERMINAL_EPISODE_STATES.has(curEp.state)) {
        return { ok: false, rejectedPostTerminal: true, classification: cls, episodeState: curEp.state, quarantinedCount: this._countQuarantined(db) };
      }
      if (curEp && expectedEpisodeEpoch != null && Number(curEp.epoch) !== Number(expectedEpisodeEpoch)) {
        return { ok: false, rejectedStaleEpoch: true, classification: cls, episodeState: curEp.state, quarantinedCount: this._countQuarantined(db) };
      }
      const nextFails = (curEp ? Number(curEp.fail_count) : 0) + 1;
      const nextEpoch = (curEp ? Number(curEp.epoch) : 0) + 1;
      const shouldQ = nextFails >= this.maxContentFailures;
      const nextState = shouldQ ? 'quarantined' : 'retry_backoff';
      const backoffIso = shouldQ ? null : new Date(nowMs + Math.min(900_000, 30_000 * (2 ** (nextFails - 1)))).toISOString();
      const qDigest = shouldQ ? String(quarantineDigest || inputDigest || 'digest-default') : null;
      this._upsertEp(db, { episodeKey, accountId, state: nextState, epoch: nextEpoch, failCount: nextFails, qDigest, boundNoteId: cleanNote, cooldownUntil: backoffIso, lastError: errText, nowIso });
      return { ok: false, classification: cls, episodeState: nextState, failCount: nextFails, episodeQuarantined: shouldQ, quarantinedDigest: qDigest, quarantinedCount: this._countQuarantined(db) };
    });
  }

  recordSelectorFailure(actionName, selectorKey, errorText = '', { threshold = 2, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const bKey = `${actionName}::${selectorKey}`;
    return this._tx((db) => {
      const prev = db.prepare('SELECT * FROM selector_circuit_breakers WHERE breaker_key = ?').get(bKey);
      const fails = (prev ? Number(prev.consecutive_failures) : 0) + 1;
      const tripped = fails >= Math.max(2, Number(threshold) || 2);
      const state = tripped ? 'open' : 'closed';
      const trippedAt = tripped ? (prev?.tripped_at || nowIso) : null;
      db.prepare(`
        INSERT INTO selector_circuit_breakers (breaker_key, action_name, selector_key, state, epoch, consecutive_failures, tripped_at, last_error, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(breaker_key) DO UPDATE SET state = excluded.state, epoch = excluded.epoch,
          consecutive_failures = excluded.consecutive_failures, tripped_at = excluded.tripped_at,
          last_error = excluded.last_error, updated_at = excluded.updated_at
      `).run(bKey, String(actionName), String(selectorKey), state, (prev ? Number(prev.epoch) : 0) + 1, fails, trippedAt, String(errorText).slice(0, 320), nowIso);
      return { breakerKey: bKey, actionName: String(actionName), selectorKey: String(selectorKey), state, tripped, consecutiveFailures: fails, trippedAt };
    });
  }

  isActionCircuitOpen(actionName) {
    const db = openGuardDb(this.dbPath);
    try {
      const row = db.prepare("SELECT * FROM selector_circuit_breakers WHERE action_name = ? AND state = 'open' ORDER BY updated_at DESC LIMIT 1").get(String(actionName));
      return row ? { open: true, selectorKey: row.selector_key, consecutiveFailures: Number(row.consecutive_failures), trippedAt: row.tripped_at } : { open: false };
    } finally { db.close(); }
  }

  resetSelectorBreaker(actionName, { selectorKey = null, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._tx((db) => {
      if (selectorKey) {
        db.prepare("UPDATE selector_circuit_breakers SET state = 'closed', consecutive_failures = 0, tripped_at = NULL, epoch = epoch + 1, updated_at = ? WHERE breaker_key = ?").run(nowIso, `${actionName}::${selectorKey}`);
      } else {
        db.prepare("UPDATE selector_circuit_breakers SET state = 'closed', consecutive_failures = 0, tripped_at = NULL, epoch = epoch + 1, updated_at = ? WHERE action_name = ?").run(nowIso, String(actionName));
      }
      return { ok: true };
    });
  }

  resumeAccountAuth(accountId, { nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._tx((db) => {
      db.prepare("UPDATE account_runtime_states SET state = 'ready', auth_alert = NULL, cooldown_until = NULL, cooldown_reason = NULL, epoch = epoch + 1, updated_at = ? WHERE account_id = ? AND state != 'retired'")
        .run(nowIso, String(accountId));
      const row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
      return row ? { accountId: row.account_id, state: row.state, epoch: Number(row.epoch) } : null;
    });
  }
}

export function buildQuarantineGuardDigest(lease, inputDigest) {
  const base = String(inputDigest || '');
  const payload = lease?.input_payload || {};
  const manifestUri = String(lease?.manifest_uri || payload?.manifest_uri || '').trim();
  const manifestSha = String(lease?.bundle_manifest_sha256 || payload?.bundle_manifest_sha256 || '').trim().toLowerCase();
  const rawEpoch = lease?.manifest_epoch ?? payload?.manifest_epoch;
  const manifestEpoch = Number.isFinite(Number(rawEpoch)) ? Math.max(0, Math.trunc(Number(rawEpoch))) : 0;
  const rev = (manifestUri || manifestSha) ? `${manifestUri}@${manifestSha}` : '';
  return [base, rev ? `m:${rev}` : '', manifestEpoch > 0 ? `e:${manifestEpoch}` : ''].filter(Boolean).join('|');
}
