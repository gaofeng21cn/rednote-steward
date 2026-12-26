/**
 * Account-Level Soft-Block Cooldown State Machine & 2-Strike Selector Circuit Breaker (SSOT Rev 1.3 M-WP4).
 *
 * Strictly separates:
 * - Content defects (`content_defect` -> single episode `fail_count++`, auto-healed when `input_digest` changes)
 * - Platform / environment soft blocks (`daily_quota_exceeded`, `original_declaration_cap`,
 *   `note_edit_cap_100024`, `opencli_disconnected`, `auth_required`):
 *   - NEVER increments any episode's `fail_count`
 *   - NEVER marks any innocent episode `quarantined` (0 false quarantine)
 *   - `auth_required` pauses ONLY that single account and emits an alert without affecting sibling accounts
 *   - `daily_quota_exceeded` (-14000) parks the account in `cooldown_until` next day `00:05:00+08:00` (CST)
 *   - `original_declaration_cap` automatically downgrades `declarations.original = false` for today or parks in `cooldown_until`
 *   - 2-strike selector failure circuit breaker (`SelectorCircuitBreaker`) trips on 2 consecutive identical
 *     selector failures in `adapters/` so DOM changes isolate cleanly to a 10-min single-file hotfix.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CST_OFFSET_MS = 8 * 3600 * 1000;

export function cstDateString(nowMs = Date.now()) {
  const cst = new Date(nowMs + CST_OFFSET_MS);
  return cst.toISOString().slice(0, 10);
}

export function nextDayCst0005Iso(nowMs = Date.now()) {
  const cst = new Date(nowMs + CST_OFFSET_MS);
  const nextMidnightCstUtcMs = Date.UTC(
    cst.getUTCFullYear(),
    cst.getUTCMonth(),
    cst.getUTCDate() + 1,
    0,
    5,
    0,
    0,
  ) - CST_OFFSET_MS;
  return new Date(nextMidnightCstUtcMs).toISOString();
}

export function summarizePublishError(errorOrMessage, maxLen = 360) {
  const raw = String(errorOrMessage?.message ?? errorOrMessage ?? '').trim();
  const limit = Math.max(24, Number(maxLen) || 360);
  if (!raw) return '';

  const lines = raw.split(/\r?\n/);
  // Prefer OpenCLI YAML `message:` block when present so leading upload telemetry JSON never hides the real error.
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*message:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const head = m[1].trim();
    if (head === '>-' || head === '|' || head === '>' || head === '|-') {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j];
        if (!nextLine.trim()) continue;
        if (!/^\s{2,}/.test(nextLine)) break;
        if (/^\s*(?:exitCode|trace|help|code):/.test(nextLine)) break;
        parts.push(nextLine.trim());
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
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:Replacement media:|Publication media:|Cover stage:|#\s*AutoFix:|#\s*opencli\b|ok:\s*false$|error:$|exitCode:\s*\d+$)/i.test(line));
  const candidate = meaningful.length ? meaningful.join(' | ') : raw.replace(/\s+/g, ' ');
  return candidate.length <= limit ? candidate : `...${candidate.slice(-(limit - 3))}`;
}

export function classifyPublishFailure(errorOrMessage) {
  const raw = String(errorOrMessage?.message ?? errorOrMessage ?? '').trim();
  const low = raw.toLowerCase();
  const code = String(errorOrMessage?.code ?? '').toLowerCase();

  if (code === 'daily_quota_exceeded' || low.includes('daily_quota_exceeded') || low.includes('-14000') || raw.includes('单日发布上限')) {
    return {
      kind: 'soft_block',
      category: 'daily_quota_exceeded',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    code === 'security_rate_limit_300013'
    || low.includes('security_rate_limit_300013')
    || low.includes('error_code=300013')
    || low.includes('website-login/error')
    || /(?<![0-9])300013(?![0-9])/.test(raw)
    || raw.includes('检测到异常访问')
    || raw.includes('由于安全限制')
    || raw.includes('安全限制')
  ) {
    return {
      kind: 'soft_block',
      category: 'security_rate_limit_300013',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    code === 'original_declaration_cap'
    || low.includes('original declaration control is unsupported')
    || raw.includes('原创声明次数已达上限')
    || low.includes('original_cap_reached')
  ) {
    return {
      kind: 'soft_block',
      category: 'original_declaration_cap',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    code === 'note_delete_pending_review'
    || low.includes('note_delete_pending_review')
    || low.includes('note_in_review_retry_later')
  ) {
    return {
      kind: 'soft_block',
      category: 'note_delete_pending_review',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (low.includes('100024') || raw.includes('修改次数已达上限') || raw.includes('不可继续修改')) {
    return {
      kind: 'soft_block',
      category: 'note_edit_cap_100024',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    code === 'auth_required'
    || low.includes('xiaohongshu login required')
    || low.includes('verification_required')
    || low.includes('account identity mismatch')
    || raw.includes('请先登录')
    || raw.includes('扫码登录')
  ) {
    return {
      kind: 'soft_block',
      category: 'auth_required',
      quarantineEpisode: false,
      pauseAccountOnly: true,
    };
  }
  if (
    code === 'opencli_disconnected'
    || low.includes('19825')
    || low.includes('econnrefused')
    || low.includes('browser connection dropped')
    || low.includes('daemon not running')
    || low.includes('not connected')
  ) {
    return {
      kind: 'soft_block',
      category: 'opencli_disconnected',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    low.includes('no creator note cards loaded')
    || low.includes('creator note manager returned an unexpected card list')
  ) {
    return {
      kind: 'selector_drift',
      category: 'selector_failure',
      selectorKey: 'creator_note_manager_inventory',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    low.includes('the custom cover control is unavailable')
    || low.includes('the custom cover preview is unavailable')
  ) {
    return {
      kind: 'selector_drift',
      category: 'selector_failure',
      selectorKey: 'creator_cover_edit_entry',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  const selectorMatch = raw.match(/selector[=:_\s]+([A-Za-z0-9_.:#[\]="'*-]{2,80})/i);
  if (code === 'selector_failed' || selectorMatch || low.includes('selector_drift') || low.includes('waiting for selector')) {
    return {
      kind: 'selector_drift',
      category: 'selector_failure',
      selectorKey: selectorMatch ? selectorMatch[1] : 'unknown_selector',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  if (
    ['account_write_unresolved', 'account_write_active', 'state_owner_conflict', 'flock_busy', 'account_blocker_unresolved', 'queue_paused'].includes(code)
    || /account is blocked by\s+xhs_[a-z0-9_]+/i.test(raw)
    || /reconcile (?:that|an unresolved|the) attempt/i.test(raw)
    || low.includes('task queue is paused:')
    || low.includes('belongs to another state owner')
    || low.includes('different task owns the account write lease')
    || low.includes('task worker or browser writer is still running')
    || /cover edit task\s+xhs_[a-z0-9_]+\s+is still running/i.test(raw)
  ) {
    return {
      kind: 'soft_block',
      category: 'account_blocker_unresolved',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  const isExplicitContentDefect =
    code === 'body_length_exceeded'
    || low.includes('body_length_exceeded')
    || low.includes('sm-r3')
    || low.includes('sha-256 mismatch')
    || low.includes('pre-submit')
    || low.includes('compliance')
    || low.includes('rule195')
    || code === 'media_kind_mismatch'
    || low.includes('media_kind_mismatch')
    || low.includes('missing media')
    || low.includes('invalid file')
    || low.includes('corrupt');
  const transientTimeoutCodes = new Set([
    'publish_timeout',
    'upload_timeout',
    'cover_timeout',
    'timeout',
    'etimedout',
    'readback_needs_review',
    'adapter_failed',
    'browser_timeout',
    'navigation_timeout',
  ]);
  if (
    !isExplicitContentDefect
    && (
      transientTimeoutCodes.has(code)
      || /publish confirmation timed out|upload timed out|cover (?:edit|upload) timed out|navigation timeout|waiting for .* timed out|\btimed out\b|etimedout|err_timed_out|err_network|err_connection|target closed|session closed|page crashed|execution context was destroyed|protocol error/i.test(low)
    )
  ) {
    return {
      kind: 'soft_block',
      category: 'transient_browser_timeout',
      quarantineEpisode: false,
      pauseAccountOnly: false,
    };
  }
  return {
    kind: 'content_defect',
    category: 'content_or_package_defect',
    quarantineEpisode: true,
    pauseAccountOnly: false,
  };
}

const GUARD_DDL = `
CREATE TABLE IF NOT EXISTS account_runtime_states (
  account_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'ready'
    CHECK (state IN ('ready', 'cooldown', 'paused_auth_required', 'retired')),
  epoch INTEGER NOT NULL DEFAULT 1,
  cooldown_until TEXT,
  cooldown_reason TEXT,
  original_downgraded_date TEXT,
  auth_alert TEXT,
  opencli_heal_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_runtime_state
  ON account_runtime_states(state, cooldown_until);

CREATE TABLE IF NOT EXISTS episode_guard_states (
  episode_key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'eligible'
    CHECK (state IN ('eligible', 'retry_backoff', 'quarantined', 'published_verified', 'deleted_on_platform')),
  epoch INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  quarantined_digest TEXT,
  verified_digest TEXT,
  bound_note_id TEXT,
  cooldown_until TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episode_guard_acct_state
  ON episode_guard_states(account_id, state);

CREATE TABLE IF NOT EXISTS selector_circuit_breakers (
  breaker_key TEXT PRIMARY KEY,
  action_name TEXT NOT NULL,
  selector_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'closed'
    CHECK (state IN ('closed', 'open')),
  epoch INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  tripped_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_selector_breaker_state
  ON selector_circuit_breakers(state, action_name);
`;

const IN_PLACE_SWAP_ACTIONS = new Set(['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel']);

function openGuardDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(GUARD_DDL);
  const cols = db.prepare('PRAGMA table_info(episode_guard_states);').all();
  if (!cols.some((c) => c.name === 'verified_digest')) {
    db.exec('ALTER TABLE episode_guard_states ADD COLUMN verified_digest TEXT;');
  }
  if (!cols.some((c) => c.name === 'bound_note_id')) {
    db.exec('ALTER TABLE episode_guard_states ADD COLUMN bound_note_id TEXT;');
  }
  return db;
}

export class AccountSoftBlockStateMachine {
  constructor({ dbPath, maxContentFailures = 3, originalCapPolicy = 'downgrade' } = {}) {
    if (!dbPath) throw new Error('dbPath is required for AccountSoftBlockStateMachine');
    this.dbPath = path.resolve(dbPath);
    this.maxContentFailures = Math.max(1, Number(maxContentFailures) || 3);
    this.originalCapPolicy = originalCapPolicy === 'cooldown' ? 'cooldown' : 'downgrade';
    const db = openGuardDb(this.dbPath);
    db.close();
  }

  _withImmediateTx(work) {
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

  getAccountState(accountId, { nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._withImmediateTx((db) => {
      let row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
      if (!row) {
        db.prepare(`
          INSERT INTO account_runtime_states (account_id, state, epoch, updated_at)
          VALUES (?, 'ready', 1, ?)
        `).run(String(accountId), nowIso);
        row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
      }
      if (row.state === 'cooldown' && row.cooldown_until && row.cooldown_until <= nowIso) {
        const nextEpoch = Number(row.epoch) + 1;
        db.prepare(`
          UPDATE account_runtime_states
          SET state = 'ready', epoch = ?, cooldown_until = NULL, cooldown_reason = NULL, updated_at = ?
          WHERE account_id = ? AND epoch = ?
        `).run(nextEpoch, nowIso, String(accountId), row.epoch);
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

  getEpisodeState(
    episodeKey,
    accountId = 'default',
    {
      inputDigest = null,
      quarantineDigest = null,
      actionKind = null,
      boundNoteId = null,
      liveBindingState = null,
      forceRepublishOnEditCap = false,
      nowMs = Date.now(),
    } = {},
  ) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanBoundNoteId = boundNoteId ? String(boundNoteId).trim().toLowerCase() : '';
    return this._withImmediateTx((db) => {
      let row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (!row) {
        return {
          episodeKey: String(episodeKey),
          accountId: String(accountId),
          state: 'eligible',
          epoch: 0,
          failCount: 0,
          quarantinedDigest: null,
          boundNoteId: cleanBoundNoteId || null,
          eligible: true,
        };
      }
      const prevBoundNoteId = row.bound_note_id ? String(row.bound_note_id).trim().toLowerCase() : '';
      const errNoteMatch = /[a-f0-9]{24}/i.exec(String(row.last_error || ''));
      const errNoteId = errNoteMatch ? errNoteMatch[0].toLowerCase() : '';
      const boundNoteRotated = Boolean(
        cleanBoundNoteId
        && (
          (prevBoundNoteId && prevBoundNoteId !== cleanBoundNoteId)
          || (!prevBoundNoteId && row.state === 'deleted_on_platform' && (
            (errNoteId && errNoteId !== cleanBoundNoteId)
            || IN_PLACE_SWAP_ACTIONS.has(String(actionKind || ''))
            || String(liveBindingState || '') === 'published'
          ))
        ),
      );
      if (boundNoteRotated) {
        const nextEpoch = Number(row.epoch) + 1;
        db.prepare(`
          UPDATE episode_guard_states
          SET state = 'eligible', epoch = ?, fail_count = 0, quarantined_digest = NULL,
              cooldown_until = NULL, bound_note_id = ?, updated_at = ?
          WHERE episode_key = ? AND epoch = ?
        `).run(nextEpoch, cleanBoundNoteId, nowIso, String(episodeKey), row.epoch);
        row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      }
      // Terminal monotonicity (SM-R1): published_verified is permanent for publish_new and same-digest
      // callbacks; when a newer master bundle digest arrives for an in-place swap (swap_video / swap_cover /
      // swap_carousel) OR mandatory compliance republish is latched, advance epoch and re-open eligibility.
      if (
        row.state === 'published_verified'
        && IN_PLACE_SWAP_ACTIONS.has(String(actionKind || ''))
        && ((inputDigest && row.verified_digest !== String(inputDigest)) || forceRepublishOnEditCap === true)
      ) {
        const nextEpoch = Number(row.epoch) + 1;
        db.prepare(`
          UPDATE episode_guard_states
          SET state = 'eligible', epoch = ?, fail_count = 0, quarantined_digest = NULL,
              cooldown_until = NULL, bound_note_id = COALESCE(?, bound_note_id), updated_at = ?
          WHERE episode_key = ? AND epoch = ?
        `).run(nextEpoch, cleanBoundNoteId || null, nowIso, String(episodeKey), row.epoch);
        row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      } else if (row.state === 'published_verified' || row.state === 'deleted_on_platform') {
        const allowRepublish = row.state === 'deleted_on_platform' && actionKind === 'republish_deleted';
        return {
          episodeKey: row.episode_key,
          accountId: row.account_id,
          state: row.state,
          epoch: Number(row.epoch),
          failCount: Number(row.fail_count),
          quarantinedDigest: row.quarantined_digest,
          verifiedDigest: row.verified_digest || null,
          boundNoteId: row.bound_note_id || null,
          lastError: row.last_error || null,
          eligible: allowRepublish,
        };
      }
      // Auto-unquarantine when input_digest/manifest revision changes or mandatory compliance republish is latched.
      // Preserve raw inputDigest comparison for 100024 edit-cap preservation so manifest-only re-seals never retry capped notes.
      const isEditCap100024 = /note_edit_cap_100024|(?<![0-9])100024(?![0-9])/.test(String(row.last_error || ''));
      const effectiveQuarantineDigest = isEditCap100024
        ? String(inputDigest || '')
        : String(quarantineDigest || inputDigest || '');
      if (
        row.state === 'quarantined'
        && ((effectiveQuarantineDigest && row.quarantined_digest && row.quarantined_digest !== effectiveQuarantineDigest) || forceRepublishOnEditCap === true)
      ) {
        const nextEpoch = Number(row.epoch) + 1;
        db.prepare(`
          UPDATE episode_guard_states
          SET state = 'eligible', epoch = ?, fail_count = 0, quarantined_digest = NULL,
              cooldown_until = NULL, bound_note_id = COALESCE(?, bound_note_id), updated_at = ?
          WHERE episode_key = ? AND epoch = ?
        `).run(nextEpoch, cleanBoundNoteId || null, nowIso, String(episodeKey), row.epoch);
        row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      } else if (row.state === 'retry_backoff' && row.cooldown_until && row.cooldown_until <= nowIso) {
        const nextEpoch = Number(row.epoch) + 1;
        db.prepare(`
          UPDATE episode_guard_states
          SET state = 'eligible', epoch = ?, cooldown_until = NULL,
              bound_note_id = COALESCE(?, bound_note_id), updated_at = ?
          WHERE episode_key = ? AND epoch = ?
        `).run(nextEpoch, cleanBoundNoteId || null, nowIso, String(episodeKey), row.epoch);
        row = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      }
      return {
        episodeKey: row.episode_key,
        accountId: row.account_id,
        state: row.state,
        epoch: Number(row.epoch),
        failCount: Number(row.fail_count),
        quarantinedDigest: row.quarantined_digest || null,
        boundNoteId: row.bound_note_id || null,
        cooldownUntil: row.cooldown_until || null,
        lastError: row.last_error || null,
        eligible: row.state === 'eligible',
      };
    });
  }

  sealEpisodeTerminal(
    episodeKey,
    accountId,
    terminalState = 'published_verified',
    {
      expectedEpoch = null,
      allowRepublishPromotion = false,
      allowForceEditCapDelete = false,
      verifiedDigest = null,
      boundNoteId = null,
      nowMs = Date.now(),
    } = {},
  ) {
    if (!['published_verified', 'deleted_on_platform'].includes(terminalState)) {
      throw new Error(`Invalid terminal state: ${terminalState}`);
    }
    const nowIso = new Date(nowMs).toISOString();
    const cleanVerifiedDigest = terminalState === 'published_verified' && verifiedDigest ? String(verifiedDigest) : null;
    const cleanBoundNoteId = boundNoteId ? String(boundNoteId).trim().toLowerCase() : null;
    return this._withImmediateTx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      const noteRotatedFromExisting = Boolean(
        existing
        && cleanBoundNoteId
        && existing.bound_note_id
        && String(existing.bound_note_id).trim().toLowerCase() !== cleanBoundNoteId,
      );
      const canPromoteDeleted = Boolean(
        existing
        && (
          (existing.state === 'deleted_on_platform' && terminalState === 'published_verified' && allowRepublishPromotion)
          || (existing.state === 'published_verified' && terminalState === 'deleted_on_platform' && allowForceEditCapDelete)
          || noteRotatedFromExisting
        ),
      );
      if (existing && (existing.state === 'published_verified' || existing.state === 'deleted_on_platform') && !canPromoteDeleted) {
        return {
          sealed: true,
          unchanged: true,
          state: existing.state,
          epoch: Number(existing.epoch),
          boundNoteId: existing.bound_note_id || null,
        };
      }
      if (existing && expectedEpoch != null && Number(existing.epoch) !== Number(expectedEpoch)) {
        return { sealed: false, rejectedLateCallback: true, state: existing.state, epoch: Number(existing.epoch) };
      }
      const nextEpoch = existing ? Number(existing.epoch) + 1 : 1;
      db.prepare(`
        INSERT INTO episode_guard_states (episode_key, account_id, state, epoch, fail_count, verified_digest, bound_note_id, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(episode_key) DO UPDATE SET
          state = excluded.state,
          epoch = excluded.epoch,
          fail_count = 0,
          quarantined_digest = NULL,
          verified_digest = CASE
            WHEN excluded.state = 'published_verified' THEN COALESCE(excluded.verified_digest, episode_guard_states.verified_digest)
            ELSE NULL
          END,
          bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
          cooldown_until = NULL,
          updated_at = excluded.updated_at
      `).run(String(episodeKey), String(accountId), terminalState, nextEpoch, cleanVerifiedDigest, cleanBoundNoteId, nowIso);
      return {
        sealed: true,
        promotedFromDeleted: canPromoteDeleted,
        state: terminalState,
        epoch: nextEpoch,
        verifiedDigest: cleanVerifiedDigest,
        boundNoteId: cleanBoundNoteId || existing?.bound_note_id || null,
      };
    });
  }

  resetEpisodeToEligible(episodeKey, accountId, { boundNoteId = null, reason = 'transient_deferred_sync', nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanBoundNoteId = boundNoteId ? String(boundNoteId).trim().toLowerCase() : null;
    return this._withImmediateTx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (!existing || existing.state === 'published_verified' || existing.state === 'deleted_on_platform') {
        return { reset: false, state: existing?.state || 'eligible', epoch: existing ? Number(existing.epoch) : 0 };
      }
      const nextEpoch = Number(existing.epoch) + 1;
      db.prepare(`
        UPDATE episode_guard_states
        SET state = 'eligible',
            epoch = ?,
            fail_count = 0,
            quarantined_digest = NULL,
            cooldown_until = NULL,
            bound_note_id = COALESCE(?, bound_note_id),
            last_error = ?,
            updated_at = ?
        WHERE episode_key = ? AND epoch = ?
      `).run(nextEpoch, cleanBoundNoteId, summarizePublishError(reason, 240), nowIso, String(episodeKey), existing.epoch);
      return { reset: true, state: 'eligible', epoch: nextEpoch };
    });
  }

  quarantineEpisode(episodeKey, accountId, { inputDigest = 'digest-default', quarantineDigest = null, reason = 'quarantined', boundNoteId = null, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanBoundNoteId = boundNoteId ? String(boundNoteId).trim().toLowerCase() : null;
    return this._withImmediateTx((db) => {
      const existing = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (existing && (existing.state === 'published_verified' || existing.state === 'deleted_on_platform')) {
        return { quarantined: false, rejectedPostTerminal: true, state: existing.state, epoch: Number(existing.epoch) };
      }
      const nextEpoch = existing ? Number(existing.epoch) + 1 : 1;
      const digest = String(quarantineDigest || inputDigest || 'digest-default');
      const errText = summarizePublishError(reason || 'quarantined', 360);
      db.prepare(`
        INSERT INTO episode_guard_states (
          episode_key, account_id, state, epoch, fail_count, quarantined_digest, bound_note_id, cooldown_until, last_error, updated_at
        ) VALUES (?, ?, 'quarantined', ?, 0, ?, ?, NULL, ?, ?)
        ON CONFLICT(episode_key) DO UPDATE SET
          state = 'quarantined',
          epoch = excluded.epoch,
          quarantined_digest = excluded.quarantined_digest,
          bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
          cooldown_until = NULL,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `).run(String(episodeKey), String(accountId), nextEpoch, digest, cleanBoundNoteId, errText, nowIso);
      return {
        quarantined: true,
        state: 'quarantined',
        epoch: nextEpoch,
        quarantinedDigest: digest,
        boundNoteId: cleanBoundNoteId || existing?.bound_note_id || null,
      };
    });
  }

  recordOutcome({
    accountId,
    episodeKey,
    inputDigest = 'digest-default',
    quarantineDigest = null,
    actionName = 'publish',
    error = null,
    expectedEpisodeEpoch = null,
    allowRepublishPromotion = false,
    boundNoteId = null,
    nowMs = Date.now(),
  }) {
    const nowIso = new Date(nowMs).toISOString();
    const cleanBoundNoteId = boundNoteId ? String(boundNoteId).trim().toLowerCase() : null;
    if (!error) {
      const sealed = this.sealEpisodeTerminal(episodeKey, accountId, 'published_verified', {
        expectedEpoch: expectedEpisodeEpoch,
        allowRepublishPromotion,
        verifiedDigest: inputDigest ? String(inputDigest) : null,
        boundNoteId: cleanBoundNoteId,
        nowMs,
      });
      this.resetSelectorBreaker(actionName, { nowMs });
      return { ok: true, classification: { kind: 'success' }, ...sealed };
    }

    const cls = classifyPublishFailure(error);
    const errText = summarizePublishError(error, 360);

    if (cls.kind === 'soft_block') {
      return this._withImmediateTx((db) => {
        const curEp = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
        if (curEp && (curEp.state === 'published_verified' || curEp.state === 'deleted_on_platform')) {
          return {
            ok: false,
            rejectedPostTerminal: true,
            classification: cls,
            episodeState: curEp.state,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        let acct = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
        if (!acct) {
          db.prepare(`
            INSERT INTO account_runtime_states (account_id, state, epoch, updated_at)
            VALUES (?, 'ready', 1, ?)
          `).run(String(accountId), nowIso);
          acct = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
        }
        if (acct.state === 'retired') {
          return { ok: false, rejectedPostTerminal: true, classification: cls, accountState: 'retired' };
        }

        const nextEpoch = Number(acct.epoch) + 1;
        const todayCst = cstDateString(nowMs);

        if (cls.category === 'daily_quota_exceeded') {
          const untilIso = nextDayCst0005Iso(nowMs);
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = ?, updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, untilIso, 'daily_quota_exceeded (-14000)', nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'cooldown_until_next_day_0005',
            accountState: 'cooldown',
            cooldownUntil: untilIso,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'security_rate_limit_300013') {
          const untilIso = new Date(nowMs + 90 * 60 * 1000).toISOString();
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = ?, updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, untilIso, 'security_rate_limit_300013', nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'cooldown_90m_security_300013',
            accountState: 'cooldown',
            cooldownUntil: untilIso,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'original_declaration_cap') {
          if (this.originalCapPolicy === 'downgrade') {
            db.prepare(`
              UPDATE account_runtime_states
              SET epoch = ?, original_downgraded_date = ?, updated_at = ?
              WHERE account_id = ? AND epoch = ?
            `).run(nextEpoch, todayCst, nowIso, String(accountId), acct.epoch);
            return {
              ok: false,
              classification: cls,
              accountAction: 'downgraded_original_for_today_retry_immediately',
              accountState: acct.state,
              originalDowngradedDate: todayCst,
              episodeQuarantined: false,
              quarantinedCount: this._countQuarantined(db),
            };
          }
          const untilIso = nextDayCst0005Iso(nowMs);
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = ?, updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, untilIso, 'original_declaration_cap', nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'cooldown_until_next_day_0005',
            accountState: 'cooldown',
            cooldownUntil: untilIso,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'note_delete_pending_review') {
          const prevErr = String(curEp?.last_error || '');
          const isPriorReviewBackoff = curEp?.state === 'retry_backoff'
            && /note_delete_pending_review|note_in_review_retry_later|auto-delete unconfirmed/i.test(prevErr);
          const stepMatch = prevErr.match(/\[review_backoff_step=(\d+)\]/);
          const nextStep = isPriorReviewBackoff
            ? (stepMatch ? Number(stepMatch[1]) + 1 : 1)
            : 0;
          const backoffMin = Math.min(60, 5 * (2 ** Math.min(3, nextStep)));
          const untilIso = new Date(nowMs + backoffMin * 60 * 1000).toISOString();
          const epEpoch = curEp ? Number(curEp.epoch) + 1 : 1;
          const storedErr = `${errText} [review_backoff_step=${nextStep}]`;
          db.prepare(`
            INSERT INTO episode_guard_states (episode_key, account_id, state, epoch, fail_count, bound_note_id, cooldown_until, last_error, updated_at)
            VALUES (?, ?, 'retry_backoff', ?, 0, ?, ?, ?, ?)
            ON CONFLICT(episode_key) DO UPDATE SET
              state = 'retry_backoff',
              epoch = excluded.epoch,
              bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
              cooldown_until = excluded.cooldown_until,
              last_error = excluded.last_error,
              updated_at = excluded.updated_at
          `).run(String(episodeKey), String(accountId), epEpoch, cleanBoundNoteId, untilIso, storedErr, nowIso);
          return {
            ok: false,
            classification: cls,
            accountAction: 'defer_delete_until_review_clears',
            cooldownUntil: untilIso,
            backoffMinutes: backoffMin,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'note_edit_cap_100024') {
          const untilIso = new Date(nowMs + 6 * 3600 * 1000).toISOString();
          const epEpoch = curEp ? Number(curEp.epoch) + 1 : 1;
          db.prepare(`
            INSERT INTO episode_guard_states (episode_key, account_id, state, epoch, fail_count, bound_note_id, cooldown_until, last_error, updated_at)
            VALUES (?, ?, 'retry_backoff', ?, 0, ?, ?, ?, ?)
            ON CONFLICT(episode_key) DO UPDATE SET
              state = 'retry_backoff',
              epoch = excluded.epoch,
              bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
              cooldown_until = excluded.cooldown_until,
              last_error = excluded.last_error,
              updated_at = excluded.updated_at
          `).run(String(episodeKey), String(accountId), epEpoch, cleanBoundNoteId, untilIso, errText, nowIso);
          return {
            ok: false,
            classification: cls,
            accountAction: 'defer_note_edit_across_daily_cap',
            cooldownUntil: untilIso,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'opencli_disconnected') {
          const untilIso = new Date(nowMs + 30_000).toISOString();
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = 'opencli_19825_auto_heal',
                opencli_heal_count = opencli_heal_count + 1, updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, untilIso, nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'auto_restart_opencli_19825_and_retry',
            accountState: 'cooldown',
            cooldownUntil: untilIso,
            triggerOpencliHeal: true,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'account_blocker_unresolved') {
          const untilIso = new Date(nowMs + 30_000).toISOString();
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = 'account_blocker_unresolved', updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, untilIso, nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'cooldown_30s_account_blocker_reconcile',
            accountState: 'cooldown',
            cooldownUntil: untilIso,
            triggerBlockerHeal: true,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        if (cls.category === 'transient_browser_timeout') {
          const prevErr = String(curEp?.last_error || '');
          const stepMatch = prevErr.match(/\[timeout_backoff_step=(\d+)\]/);
          const nextStep = stepMatch ? Number(stepMatch[1]) + 1 : 0;
          const backoffMin = Math.min(15, 2 * (2 ** Math.min(3, nextStep)));
          const untilIso = new Date(nowMs + backoffMin * 60 * 1000).toISOString();
          const epEpoch = curEp ? Number(curEp.epoch) + 1 : 1;
          const storedErr = `${errText} [timeout_backoff_step=${nextStep}]`;
          db.prepare(`
            INSERT INTO episode_guard_states (episode_key, account_id, state, epoch, fail_count, bound_note_id, cooldown_until, last_error, updated_at)
            VALUES (?, ?, 'retry_backoff', ?, 0, ?, ?, ?, ?)
            ON CONFLICT(episode_key) DO UPDATE SET
              state = 'retry_backoff',
              epoch = excluded.epoch,
              bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
              cooldown_until = excluded.cooldown_until,
              last_error = excluded.last_error,
              updated_at = excluded.updated_at
          `).run(String(episodeKey), String(accountId), epEpoch, cleanBoundNoteId, untilIso, storedErr, nowIso);
          return {
            ok: false,
            classification: cls,
            accountAction: 'episode_short_retry_backoff',
            accountState: acct.state,
            cooldownUntil: untilIso,
            backoffMinutes: backoffMin,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        // auth_required: pause ONLY this account, alert, never touch sibling accounts or quarantine episodes
        if (cls.category === 'auth_required') {
          db.prepare(`
            UPDATE account_runtime_states
            SET state = 'paused_auth_required', epoch = ?, auth_alert = ?, updated_at = ?
            WHERE account_id = ? AND epoch = ?
          `).run(nextEpoch, errText, nowIso, String(accountId), acct.epoch);
          return {
            ok: false,
            classification: cls,
            accountAction: 'pause_single_account_and_alert',
            accountState: 'paused_auth_required',
            authAlert: errText,
            episodeQuarantined: false,
            quarantinedCount: this._countQuarantined(db),
          };
        }

        // Safe bounded fallback for any unenumerated soft_block category (never permanent auth lock)
        const fallbackUntilIso = new Date(nowMs + 5 * 60 * 1000).toISOString();
        db.prepare(`
          UPDATE account_runtime_states
          SET state = 'cooldown', epoch = ?, cooldown_until = ?, cooldown_reason = ?, updated_at = ?
          WHERE account_id = ? AND epoch = ?
        `).run(nextEpoch, fallbackUntilIso, String(cls.category || 'soft_block_cooldown'), nowIso, String(accountId), acct.epoch);
        return {
          ok: false,
          classification: cls,
          accountAction: 'cooldown_5m_soft_block_fallback',
          accountState: 'cooldown',
          cooldownUntil: fallbackUntilIso,
          episodeQuarantined: false,
          quarantinedCount: this._countQuarantined(db),
        };
      });
    }

    if (cls.kind === 'selector_drift') {
      const breaker = this.recordSelectorFailure(actionName, cls.selectorKey, errText, { nowMs });
      return {
        ok: false,
        classification: cls,
        selectorBreaker: breaker,
        episodeQuarantined: false,
        quarantinedCount: this.countQuarantinedEpisodes(),
      };
    }

    // Genuine content/package defect on this specific item
    return this._withImmediateTx((db) => {
      const curEp = db.prepare('SELECT * FROM episode_guard_states WHERE episode_key = ?').get(String(episodeKey));
      if (curEp && (curEp.state === 'published_verified' || curEp.state === 'deleted_on_platform')) {
        return {
          ok: false,
          rejectedPostTerminal: true,
          classification: cls,
          episodeState: curEp.state,
          quarantinedCount: this._countQuarantined(db),
        };
      }
      if (curEp && expectedEpisodeEpoch != null && Number(curEp.epoch) !== Number(expectedEpisodeEpoch)) {
        return {
          ok: false,
          rejectedStaleEpoch: true,
          classification: cls,
          episodeState: curEp.state,
          quarantinedCount: this._countQuarantined(db),
        };
      }
      const nextFails = (curEp ? Number(curEp.fail_count) : 0) + 1;
      const nextEpoch = (curEp ? Number(curEp.epoch) : 0) + 1;
      const shouldQuarantine = nextFails >= this.maxContentFailures;
      const nextState = shouldQuarantine ? 'quarantined' : 'retry_backoff';
      const backoffIso = shouldQuarantine ? null : new Date(nowMs + Math.min(900_000, 30_000 * (2 ** (nextFails - 1)))).toISOString();
      const qDigest = shouldQuarantine ? String(quarantineDigest || inputDigest || 'digest-default') : null;
      db.prepare(`
        INSERT INTO episode_guard_states (
          episode_key, account_id, state, epoch, fail_count, quarantined_digest, bound_note_id, cooldown_until, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(episode_key) DO UPDATE SET
          state = excluded.state,
          epoch = excluded.epoch,
          fail_count = excluded.fail_count,
          quarantined_digest = excluded.quarantined_digest,
          bound_note_id = COALESCE(excluded.bound_note_id, episode_guard_states.bound_note_id),
          cooldown_until = excluded.cooldown_until,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `).run(String(episodeKey), String(accountId), nextState, nextEpoch, nextFails, qDigest, cleanBoundNoteId, backoffIso, errText, nowIso);
      return {
        ok: false,
        classification: cls,
        episodeState: nextState,
        failCount: nextFails,
        episodeQuarantined: shouldQuarantine,
        quarantinedDigest: qDigest,
        quarantinedCount: this._countQuarantined(db),
      };
    });
  }

  recordSelectorFailure(actionName, selectorKey, errorText = '', { threshold = 2, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const bKey = `${actionName}::${selectorKey}`;
    return this._withImmediateTx((db) => {
      const prev = db.prepare('SELECT * FROM selector_circuit_breakers WHERE breaker_key = ?').get(bKey);
      const fails = (prev ? Number(prev.consecutive_failures) : 0) + 1;
      const epoch = (prev ? Number(prev.epoch) : 0) + 1;
      const tripped = fails >= Math.max(2, Number(threshold) || 2);
      const state = tripped ? 'open' : 'closed';
      const trippedAt = tripped ? (prev?.tripped_at || nowIso) : null;
      db.prepare(`
        INSERT INTO selector_circuit_breakers (
          breaker_key, action_name, selector_key, state, epoch, consecutive_failures, tripped_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(breaker_key) DO UPDATE SET
          state = excluded.state,
          epoch = excluded.epoch,
          consecutive_failures = excluded.consecutive_failures,
          tripped_at = excluded.tripped_at,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `).run(bKey, String(actionName), String(selectorKey), state, epoch, fails, trippedAt, String(errorText).slice(0, 320), nowIso);
      return {
        breakerKey: bKey,
        actionName: String(actionName),
        selectorKey: String(selectorKey),
        state,
        tripped,
        consecutiveFailures: fails,
        trippedAt,
      };
    });
  }

  isActionCircuitOpen(actionName) {
    const db = openGuardDb(this.dbPath);
    try {
      const row = db.prepare(
        "SELECT * FROM selector_circuit_breakers WHERE action_name = ? AND state = 'open' ORDER BY updated_at DESC LIMIT 1",
      ).get(String(actionName));
      return row ? { open: true, selectorKey: row.selector_key, consecutiveFailures: Number(row.consecutive_failures), trippedAt: row.tripped_at } : { open: false };
    } finally {
      db.close();
    }
  }

  resetSelectorBreaker(actionName, { selectorKey = null, nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._withImmediateTx((db) => {
      if (selectorKey) {
        db.prepare(`
          UPDATE selector_circuit_breakers
          SET state = 'closed', consecutive_failures = 0, tripped_at = NULL, epoch = epoch + 1, updated_at = ?
          WHERE breaker_key = ?
        `).run(nowIso, `${actionName}::${selectorKey}`);
      } else {
        db.prepare(`
          UPDATE selector_circuit_breakers
          SET state = 'closed', consecutive_failures = 0, tripped_at = NULL, epoch = epoch + 1, updated_at = ?
          WHERE action_name = ?
        `).run(nowIso, String(actionName));
      }
      return { ok: true };
    });
  }

  resumeAccountAuth(accountId, { nowMs = Date.now() } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    return this._withImmediateTx((db) => {
      db.prepare(`
        UPDATE account_runtime_states
        SET state = 'ready', auth_alert = NULL, cooldown_until = NULL, cooldown_reason = NULL, epoch = epoch + 1, updated_at = ?
        WHERE account_id = ? AND state != 'retired'
      `).run(nowIso, String(accountId));
      return this.getAccountStateInTx(db, accountId);
    });
  }

  getAccountStateInTx(db, accountId) {
    const row = db.prepare('SELECT * FROM account_runtime_states WHERE account_id = ?').get(String(accountId));
    return row ? { accountId: row.account_id, state: row.state, epoch: Number(row.epoch) } : null;
  }

  _countQuarantined(db) {
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM episode_guard_states WHERE state = 'quarantined'").get();
    return Number(row?.cnt || 0);
  }

  countQuarantinedEpisodes() {
    const db = openGuardDb(this.dbPath);
    try {
      return this._countQuarantined(db);
    } finally {
      db.close();
    }
  }
}

/**
 * Build the authoritative local quarantine digest bound to StateHub's revision URI,
 * manifest SHA-256, and monotonic `manifest_epoch` so Hub-side retries/re-seals never
 * bounce off stale local guard entries (while `100024` still checks raw `inputDigest`).
 */
export function buildQuarantineGuardDigest(lease, inputDigest) {
  const base = String(inputDigest || '');
  const payload = lease?.input_payload || {};
  const manifestUri = String(lease?.manifest_uri || payload?.manifest_uri || '').trim();
  const manifestSha = String(lease?.bundle_manifest_sha256 || payload?.bundle_manifest_sha256 || '').trim().toLowerCase();
  const rawEpoch = lease?.manifest_epoch ?? payload?.manifest_epoch;
  const manifestEpoch = Number.isFinite(Number(rawEpoch)) ? Math.max(0, Math.trunc(Number(rawEpoch))) : 0;
  const manifestRevisionToken = (manifestUri || manifestSha) ? `${manifestUri}@${manifestSha}` : '';
  if (manifestRevisionToken && manifestEpoch > 0) {
    return `${base}|m:${manifestRevisionToken}|e:${manifestEpoch}`;
  }
  if (manifestRevisionToken) {
    return `${base}|m:${manifestRevisionToken}`;
  }
  if (manifestEpoch > 0) {
    return `${base}|e:${manifestEpoch}`;
  }
  return base;
}
