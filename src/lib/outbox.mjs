/**
 * Native Node SQLite WAL Transactional Outbox & Contract C TaskProviders (SSOT Rev 1.3 M-WP4).
 *
 * Implements:
 * 1. `TransactionalOutbox` (`state_outbox.sqlite`):
 *    - `PRAGMA journal_mode = WAL; synchronous = NORMAL; busy_timeout = 5000; foreign_keys = ON;`
 *    - Durably commits `outbox_acks` inside `BEGIN IMMEDIATE` BEFORE any external HTTP I/O (`SM-R2`, `SM-R3`, `SE-R3`)
 *    - Explicit `AbortSignal.timeout` on every HTTP request (`SE-R1`) and jittered exponential backoff (`SE-R4`)
 * 2. Contract C Pluggable `TaskProvider`:
 *    - `LocalQueueTaskProvider` (`--provider local-queue`): 100% standalone operation without `:18950` or `ops-matrix`
 *    - `MatrixHttpTaskProvider` (`--provider matrix-http`): integrates with `:18950` State Hub & `:18926` media gateway
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BACKOFF_SCHEDULE_SEC = [5, 15, 60, 300];

export function utcNowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isoPlusSeconds(baseIso, deltaSec) {
  const baseMs = Date.parse(baseIso);
  return utcNowIso(baseMs + Math.max(0, Number(deltaSec) || 0) * 1000);
}

export function resolveOutboxDbPath(explicitPath = null) {
  if (explicitPath) return path.resolve(explicitPath);
  if (process.env.OPL_PUB_OUTBOX_DB?.trim()) return path.resolve(process.env.OPL_PUB_OUTBOX_DB.trim());
  return path.join(os.homedir(), '.local', 'share', 'opl-pub03', 'state_outbox.sqlite');
}

export function resolveStateApiUrl(explicitUrl = null) {
  const raw = (explicitUrl || process.env.OPL_STATE_API_URL || '').trim().replace(/\/+$/, '');
  if (raw) return raw;
  const cfgPath = process.env.OPL_STATE_URL_FILE?.trim()
    ? path.resolve(process.env.OPL_STATE_URL_FILE.trim())
    : path.join(os.homedir(), '.config', 'opl', 'matrix-state-api.url');
  try {
    if (fs.existsSync(cfgPath)) {
      return fs.readFileSync(cfgPath, 'utf8').trim().replace(/\/+$/, '');
    }
  } catch {}
  return '';
}

export function loadStateBearerToken(explicitToken = null) {
  if (explicitToken != null) return String(explicitToken).trim();
  if (process.env.OPL_STATE_BEARER_TOKEN?.trim()) return process.env.OPL_STATE_BEARER_TOKEN.trim();
  const tokPath = process.env.OPL_STATE_TOKEN_FILE?.trim()
    ? path.resolve(process.env.OPL_STATE_TOKEN_FILE.trim())
    : path.join(os.homedir(), '.config', 'opl', 'matrix-state-api.token');
  try {
    if (fs.existsSync(tokPath)) {
      return fs.readFileSync(tokPath, 'utf8').trim();
    }
  } catch {}
  return '';
}

export function buildPublishIdempotencyKey({
  accountId = '',
  episodeKey = '',
  actionKind = 'publish_new',
  noteId = '',
  liveVideoSha256 = '',
  liveCoverSha256 = '',
}) {
  const seed = [
    String(accountId).trim(),
    String(episodeKey).trim(),
    String(actionKind).trim(),
    String(noteId || '').trim(),
    String(liveVideoSha256 || '').slice(0, 24),
    String(liveCoverSha256 || '').slice(0, 24),
  ].join('|');
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 24);
  return `puback:${String(accountId).trim()}:${String(actionKind).trim()}:${digest}`;
}

const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox_acks (
  idempotency_key     TEXT PRIMARY KEY,
  episode_key         TEXT NOT NULL,
  account_id          TEXT NOT NULL,
  action_kind         TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','delivered','rejected_permanent')),
  attempt_count       INTEGER NOT NULL DEFAULT 0,
  next_retry_at       TEXT NOT NULL,
  last_http_status    INTEGER,
  last_error          TEXT,
  created_at          TEXT NOT NULL,
  delivered_at        TEXT,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_status_retry
  ON outbox_acks(status, next_retry_at);
`;

function openOutboxDb(dbPath, { readOnly = false } = {}) {
  if (readOnly && !fs.existsSync(dbPath)) return null;
  if (!readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath, { readOnly, timeout: 5000 });
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(OUTBOX_DDL);
  }
  return db;
}

export class StateHubHttpClient {
  constructor({ apiUrl = null, bearerToken = null, timeoutMs = 8000, fetchImpl = globalThis.fetch } = {}) {
    this.apiUrl = resolveStateApiUrl(apiUrl);
    this.bearerToken = loadStateBearerToken(bearerToken);
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 8000);
    this.fetchImpl = fetchImpl;
  }

  get configured() {
    return Boolean(this.apiUrl && this.bearerToken);
  }

  async requestJson(method, endpointPath, payload = null, { auth = true, idempotencyKey = '' } = {}) {
    if (!this.apiUrl) throw new Error('OPL_STATE_API_URL_not_configured');
    const headers = { Accept: 'application/json' };
    if (auth && this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let body;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(payload);
    }
    const resp = await this.fetchImpl(`${this.apiUrl}${endpointPath}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const raw = await resp.text();
    let parsed = {};
    if (raw.trim()) {
      try { parsed = JSON.parse(raw); } catch { parsed = { error: raw.slice(0, 320) }; }
    }
    return { status: resp.status, body: parsed };
  }

  async sendNodeHeartbeat({
    nodeId = os.hostname(),
    role = 'publisher',
    lanBaseUrl = '',
    capabilities = ['xhs_chrome', 'publisher'],
    slots = {},
    runtimeManifestSha256 = null,
    status = 'online',
  } = {}) {
    if (!this.configured) return false;
    try {
      const payload = {
        node_id: nodeId,
        role,
        lan_base_url: lanBaseUrl || `lan://${nodeId}`,
        capabilities,
        slots,
        status,
        ...(runtimeManifestSha256 ? { runtime_manifest_sha256: runtimeManifestSha256 } : {}),
      };
      const res = await this.requestJson('POST', '/v1/nodes/heartbeat', payload);
      return res.status === 200;
    } catch {
      return false;
    }
  }
}

export class TransactionalOutbox {
  constructor({ dbPath = null, client = null } = {}) {
    this.dbPath = resolveOutboxDbPath(dbPath);
    this.client = client || new StateHubHttpClient();
    const db = openOutboxDb(this.dbPath);
    db.close();
  }

  enqueueAck(payload, { nowMs = Date.now() } = {}) {
    const accountId = String(payload.account_id || '');
    const episodeKey = String(payload.episode_key || '');
    const actionKind = String(payload.action_kind || 'publish_new');
    if (!accountId || !episodeKey) throw new Error('account_id and episode_key are required for outbox ack');

    const idem = String(payload.idempotency_key || '').trim() || buildPublishIdempotencyKey({
      accountId,
      episodeKey,
      actionKind,
      noteId: payload.note_id,
      liveVideoSha256: payload.live_video_sha256,
      liveCoverSha256: payload.live_cover_sha256,
    });
    const fullPayload = {
      platform: 'xiaohongshu',
      worker_node: os.hostname(),
      ...payload,
      idempotency_key: idem,
    };
    const nowIso = utcNowIso(nowMs);
    const db = openOutboxDb(this.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.prepare(`
          INSERT INTO outbox_acks(
            idempotency_key, episode_key, account_id, action_kind, payload_json,
            status, attempt_count, next_retry_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
          ON CONFLICT(idempotency_key) DO NOTHING
        `).run(idem, episodeKey, accountId, actionKind, JSON.stringify(fullPayload), nowIso, nowIso, nowIso);
        // SM-R3 readback verification inside transaction
        const verify = db.prepare('SELECT idempotency_key FROM outbox_acks WHERE idempotency_key = ?').get(idem);
        if (!verify) throw new Error('Outbox readback verification failed');
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    } finally {
      db.close();
    }
    return idem;
  }

  async flushPending({ limit = 32, ignoreRetrySchedule = false, nowMs = Date.now() } = {}) {
    const nowIso = utcNowIso(nowMs);
    const rdb = openOutboxDb(this.dbPath);
    let rows = [];
    try {
      rows = ignoreRetrySchedule
        ? rdb.prepare(`
            SELECT idempotency_key, payload_json, attempt_count
            FROM outbox_acks WHERE status = 'pending'
            ORDER BY created_at ASC LIMIT ?
          `).all(Math.max(1, Number(limit) || 32))
        : rdb.prepare(`
            SELECT idempotency_key, payload_json, attempt_count
            FROM outbox_acks WHERE status = 'pending' AND next_retry_at <= ?
            ORDER BY created_at ASC LIMIT ?
          `).all(nowIso, Math.max(1, Number(limit) || 32));
    } finally {
      rdb.close();
    }

    let delivered = 0;
    let deferred = 0;
    let rejected = 0;

    for (const row of rows) {
      const idem = row.idempotency_key;
      const attempts = Number(row.attempt_count || 0) + 1;
      const payload = JSON.parse(row.payload_json);
      let httpStatus = null;
      let errMsg = null;
      let nextStatus = 'pending';

      // External HTTP I/O strictly OUTSIDE BEGIN IMMEDIATE (SE-R3)
      if (!this.client.configured) {
        errMsg = 'state_api_url_or_token_unconfigured';
      } else {
        try {
          const res = await this.client.requestJson('POST', '/v1/live-bindings/ack', payload, { idempotencyKey: idem });
          httpStatus = res.status;
          if (res.status === 200 && res.body?.ok) {
            nextStatus = 'delivered';
          } else if ((res.status === 400 || res.status === 409) && !String(res.body?.error || '').includes('episode_not_found')) {
            nextStatus = 'rejected_permanent';
            errMsg = String(res.body?.error || `http_${res.status}`);
          } else {
            errMsg = String(res.body?.error || `http_${res.status}`);
          }
        } catch (err) {
          errMsg = `transport_error:${err?.message ?? String(err)}`;
        }
      }

      const updNow = utcNowIso();
      const baseSec = BACKOFF_SCHEDULE_SEC[Math.min(attempts - 1, BACKOFF_SCHEDULE_SEC.length - 1)];
      const jitterSec = Math.round(baseSec * (Math.random() * 0.2));
      const nextRetry = isoPlusSeconds(updNow, baseSec + jitterSec);

      const wdb = openOutboxDb(this.dbPath);
      try {
        wdb.exec('BEGIN IMMEDIATE;');
        try {
          // Monotonic terminal seal: never overwrite an already 'delivered' row (SM-R1)
          wdb.prepare(`
            UPDATE outbox_acks
            SET status = CASE WHEN status = 'delivered' THEN 'delivered' ELSE ? END,
                attempt_count = ?,
                next_retry_at = ?,
                last_http_status = ?,
                last_error = ?,
                delivered_at = CASE WHEN ? = 'delivered' AND delivered_at IS NULL THEN ? ELSE delivered_at END,
                updated_at = ?
            WHERE idempotency_key = ?
          `).run(nextStatus, attempts, nextRetry, httpStatus, errMsg, nextStatus, updNow, updNow, idem);
          wdb.exec('COMMIT;');
        } catch (err) {
          wdb.exec('ROLLBACK;');
          throw err;
        }
      } finally {
        wdb.close();
      }

      if (nextStatus === 'delivered') delivered += 1;
      else if (nextStatus === 'rejected_permanent') rejected += 1;
      else deferred += 1;
    }

    return { checked: rows.length, delivered, deferred, rejected };
  }

  async enqueueAndFlush(payload, { nowMs = Date.now() } = {}) {
    const idempotencyKey = this.enqueueAck(payload, { nowMs });
    const stats = await this.flushPending({ limit: 16, ignoreRetrySchedule: true, nowMs });
    return { idempotencyKey, ...stats };
  }

  pendingCount() {
    const db = openOutboxDb(this.dbPath, { readOnly: true });
    if (!db) return 0;
    try {
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM outbox_acks WHERE status = 'pending'").get();
      return Number(row?.cnt || 0);
    } finally {
      db.close();
    }
  }
}

export async function atomicWriteJsonFile(targetPath, payload) {
  const resolved = path.resolve(targetPath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(resolved), `.${path.basename(resolved)}.${process.pid}.${Date.now()}.tmp`);
  const fh = await fsp.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, resolved);
}

/**
 * Contract C Provider #1: Standalone `local-queue` TaskProvider (zero dependency on `:18950` or `ops-matrix`).
 */
export class LocalQueueTaskProvider {
  constructor({ queueFile, receiptsFile = null } = {}) {
    if (!queueFile) throw new Error('--queue-file is required for local-queue TaskProvider');
    this.kind = 'local-queue';
    this.queueFile = path.resolve(queueFile);
    this.receiptsFile = receiptsFile
      ? path.resolve(receiptsFile)
      : path.join(path.dirname(this.queueFile), 'local-queue-receipts.json');
    this._watermark = { mtimeMs: -1, size: -1, items: [] };
  }

  async pollEligibleTasks({ accountFilter = null } = {}) {
    let st;
    try {
      st = await fsp.stat(this.queueFile);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    if (st.mtimeMs !== this._watermark.mtimeMs || st.size !== this._watermark.size) {
      const doc = JSON.parse(await fsp.readFile(this.queueFile, 'utf8'));
      const items = Array.isArray(doc) ? doc : (Array.isArray(doc?.items) ? doc.items : []);
      this._watermark = { mtimeMs: st.mtimeMs, size: st.size, items };
    }
    let completed = new Set();
    try {
      const rdoc = JSON.parse(await fsp.readFile(this.receiptsFile, 'utf8'));
      for (const r of (rdoc?.receipts || [])) {
        if (r?.episodeKey && r?.status === 'completed') completed.add(r.episodeKey);
      }
    } catch {}

    return this._watermark.items
      .filter((item) => item && item.status !== 'verified' && item.status !== 'completed')
      .map((item, idx) => ({
        episodeKey: String(item.episodeKey || item.id || `local:${item.account || 'default'}:${idx}`),
        accountId: String(item.accountId || item.account || 'default'),
        alias: String(item.alias || item.account || 'default'),
        actionKind: String(item.kind || item.actionKind || 'publish_new'),
        packagePath: item.packagePath ? path.resolve(path.dirname(this.queueFile), item.packagePath) : null,
        complianceProfile: String(item.complianceProfile || 'general'),
        inputDigest: String(item.inputDigest || 'local-digest-v1'),
        title: item.title || '',
        body: item.body || '',
        topics: Array.isArray(item.topics) ? item.topics : [],
      }))
      .filter((t) => !completed.has(t.episodeKey) && (!accountFilter || accountFilter.includes(t.accountId) || accountFilter.includes(t.alias)));
  }

  async acknowledgeTask(task, receipt) {
    let doc = { schema: 'rednote.local_queue_receipts.v1', updatedAt: utcNowIso(), receipts: [] };
    try {
      doc = JSON.parse(await fsp.readFile(this.receiptsFile, 'utf8'));
      if (!Array.isArray(doc.receipts)) doc.receipts = [];
    } catch {}
    doc.updatedAt = utcNowIso();
    doc.receipts = doc.receipts.filter((r) => r.episodeKey !== task.episodeKey);
    doc.receipts.push({
      episodeKey: task.episodeKey,
      accountId: task.accountId,
      actionKind: task.actionKind,
      ...receipt,
      ackedAt: doc.updatedAt,
    });
    await atomicWriteJsonFile(this.receiptsFile, doc);
    return { ok: true, provider: 'local-queue', receiptsFile: this.receiptsFile };
  }
}

/**
 * Contract C Provider #2: `matrix-http` TaskProvider (`:18950` State Hub + Transactional Outbox).
 */
export class MatrixHttpTaskProvider {
  constructor({
    apiUrl = null,
    bearerToken = null,
    outboxDbPath = null,
    workerNode = os.hostname(),
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.kind = 'matrix-http';
    this.workerNode = workerNode;
    this.client = new StateHubHttpClient({ apiUrl, bearerToken, fetchImpl });
    this.outbox = new TransactionalOutbox({ dbPath: outboxDbPath, client: this.client });
  }

  async fetchDashboardSnapshot() {
    if (!this.client.apiUrl) return null;
    const res = await this.client.requestJson('GET', '/v1/dashboard-snapshot', null, { auth: Boolean(this.client.bearerToken) });
    return res.status === 200 ? res.body : null;
  }

  async claimNextPublishLease({ accountId = null, ttlSec = 600 } = {}) {
    if (!this.client.configured) return null;
    const res = await this.client.requestJson('POST', '/v1/leases/claim', {
      worker_node: this.workerNode,
      stage: 'publish',
      ttl_sec: ttlSec,
      ...(accountId ? { account_id: accountId } : {}),
    });
    if (res.status === 200 && res.body?.claimed) {
      return res.body.lease || res.body;
    }
    return null;
  }

  async acknowledgeTask(task, receipt) {
    return this.outbox.enqueueAndFlush({
      episode_key: task.episodeKey,
      account_id: task.accountId,
      action_kind: task.actionKind || 'publish_new',
      live_state: receipt.liveState || 'published',
      note_id: receipt.noteId || null,
      live_video_sha256: receipt.liveVideoSha256 || null,
      live_cover_sha256: receipt.liveCoverSha256 || null,
      replaces_note_id: receipt.replacesNoteId || null,
      published_at: receipt.publishedAt || utcNowIso(),
    });
  }
}
