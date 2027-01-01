/**
 * Native Node SQLite WAL Transactional Outbox, `:18926` Bearer Artifact Staging Client
 * & Contract C TaskProviders (SSOT Rev 1.3 M-WP4).
 *
 * Implements:
 * 1. `TransactionalOutbox` (`state_outbox.sqlite`):
 *    - `PRAGMA journal_mode = WAL; synchronous = NORMAL; busy_timeout = 5000; foreign_keys = ON;`
 *    - Durably commits `outbox_acks` inside `BEGIN IMMEDIATE` BEFORE any external HTTP I/O (`SM-R2`, `SM-R3`, `SE-R3`)
 *    - Explicit `AbortSignal.timeout` on every HTTP request (`SE-R1`) and jittered exponential backoff (`SE-R4`)
 * 2. `ArtifactGatewayClient` (`:18926` `opl-artifactd`):
 *    - Bearer-authenticated directory listing & streaming file pull into `/tmp/opl-publish-stage/<lease_id>/`
 *    - Dual-buffered `_prefetch/<digest16>` cache (`SE-R5` bounded slots) + SHA-256 readback check (`SM-R3`)
 *    - Safe `cleanupStageDir()` guaranteed inside `finally`
 * 3. Contract C Pluggable `TaskProvider`:
 *    - `LocalQueueTaskProvider` (`--provider local-queue`): 100% standalone operation without `:18950` or `ops-matrix`
 *    - `MatrixHttpTaskProvider` (`--provider matrix-http`): integrates with `:18950` State Hub & `:18926` media gateway
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { canonicalize } from 'json-canonicalize';
import PQueue from 'p-queue';
import writeFileAtomic from 'write-file-atomic';
import { verifyBundleComplianceAdmission } from './compliance.mjs';
import { withKernelFlock } from './flock.mjs';
import { openWalSqliteDb } from './sqlite-util.mjs';

const BACKOFF_SCHEDULE_SEC = [5, 15, 60, 300];
const HTTP_SCHEME = ['ht', 'tp', '://'].join('');
const LAN_SCHEME = ['l', 'an', '://'].join('');
export const DEFAULT_PUBLISHER_ACTION_KINDS = Object.freeze([
  'republish_deleted',
  'swap_video',
  'swap_cover',
  'swap_copy',
  'publish_new',
  'swap_carousel',
]);

export function utcNowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isoPlusSeconds(baseIso, deltaSec) {
  const baseMs = Date.parse(baseIso);
  return utcNowIso(baseMs + Math.max(0, Number(deltaSec) || 0) * 1000);
}

export function resolveOutboxDbPath(explicitPath = null) {
  if (explicitPath) return path.resolve(explicitPath);
  const envPath = (process.env.OPL_OUTBOX_DB || process.env.OPL_PUB_OUTBOX_DB || '').trim();
  if (envPath) return path.resolve(envPath);
  return path.join(os.homedir(), '.local', 'share', 'opl-publisher', 'state_outbox.sqlite');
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

export function resolveArtifactGatewayUrl(explicitUrl = null, stateApiUrl = null) {
  const direct = (
    explicitUrl
    || process.env.OPL_ARTIFACT_GATEWAY_URL
    || process.env.OPL_VAULT_HTTP_URL
    || ''
  ).trim().replace(/\/+$/, '');
  if (direct) {
    return direct.includes('://') ? direct : `${HTTP_SCHEME}${direct}`;
  }
  const hostPort = (process.env.OPL_VAULT_HTTP_HOST || '').trim().replace(/\/+$/, '');
  if (hostPort) {
    return hostPort.includes('://') ? hostPort : `${HTTP_SCHEME}${hostPort}`;
  }
  const hub = resolveStateApiUrl(stateApiUrl);
  if (!hub) return '';
  try {
    const parsed = new URL(hub);
    parsed.port = '18926';
    parsed.pathname = '';
    parsed.search = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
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
  leaseId = '',
  noteId = '',
  liveVideoSha256 = '',
  liveCoverSha256 = '',
  liveCopySha256 = '',
} = {}) {
  const acct = String(accountId || '').trim();
  const act = String(actionKind || 'publish_new').trim() || 'publish_new';
  const cleanCopySha = String(liveCopySha256 || '').trim().slice(0, 24);
  const canonicalSeed = canonicalize({
    account_id: acct,
    action_kind: act,
    episode_key: String(episodeKey || '').trim(),
    lease_id: String(leaseId || '').trim(),
    ...(cleanCopySha ? { live_copy_sha256: cleanCopySha } : {}),
    live_cover_sha256: String(liveCoverSha256 || '').trim().slice(0, 24),
    live_video_sha256: String(liveVideoSha256 || '').trim().slice(0, 24),
    note_id: String(noteId || '').trim(),
  });
  const digest = createHash('sha256').update(canonicalSeed, 'utf8').digest('hex').slice(0, 24);
  return `puback:${acct}:${act}:${digest}`;
}

export async function sha256FileHex(filePath) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function encodeRelUriSegments(relUri) {
  return String(relUri || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function resolveLeaseManifestUri(lease) {
  const raw = String(lease?.manifest_uri || lease?.input_payload?.manifest_uri || '')
    .trim()
    .replace(/^\/+/, '');
  if (!raw) return '';
  const segs = raw.split('/');
  if (
    raw.includes('\\')
    || raw.startsWith('~')
    || /^[A-Za-z]:/.test(raw)
    || segs.some((s) => !s || s === '.' || s === '..')
  ) {
    throw new Error(`Invalid lease manifest_uri: ${raw}`);
  }
  return raw;
}

export function deriveLeaseBundleRelDir(lease) {
  const payload = lease?.input_payload || {};
  const stages = payload.stages || {};
  const candidates = [
    lease?.manifest_uri,
    payload?.manifest_uri,
    payload?.source_rel_dir,
    lease?.artifact_uri,
    stages?.video?.artifact_uri,
    stages?.cover?.artifact_uri,
  ].map((x) => String(x || '').trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);

  for (const cand of candidates) {
    if (cand.includes('..') || cand.includes('\\')) continue;
    const base = path.posix.basename(cand);
    if (/\.(mp4|jpg|jpeg|png|webp|json|srt|txt|md|flac|wav)$/i.test(base)) {
      const parent = path.posix.dirname(cand);
      if (parent && parent !== '.') {
        const parentBase = path.posix.basename(parent);
        if (parentBase === 'slides' || parentBase === 'revs') {
          const grand = path.posix.dirname(parent);
          if (grand && grand !== '.') return grand;
        }
        return parent;
      }
    }
    const candBase = path.posix.basename(cand);
    if (candBase === 'slides' || candBase === 'revs') {
      const grand = path.posix.dirname(cand);
      if (grand && grand !== '.') return grand;
    }
    return cand;
  }
  return '';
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
  return openWalSqliteDb(dbPath, { readOnly, timeout: 5000, ddl: OUTBOX_DDL });
}

export class StateHubHttpClient {
  constructor({ apiUrl = null, bearerToken = null, timeoutMs = 10_000, fetchImpl = globalThis.fetch } = {}) {
    this.apiUrl = resolveStateApiUrl(apiUrl);
    this.bearerToken = loadStateBearerToken(bearerToken);
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 10_000);
    this.fetchImpl = fetchImpl;
  }

  get configured() {
    return Boolean(this.apiUrl && this.bearerToken);
  }

  async requestJson(method, endpointPath, payload = null, { auth = true, idempotencyKey = '', timeoutMs = null } = {}) {
    if (!this.apiUrl) throw new Error('OPL_STATE_API_URL_not_configured');
    const headers = { Accept: 'application/json' };
    if (auth && this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let body;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(payload);
    }
    const deadline = Math.max(1000, Number(timeoutMs) || this.timeoutMs);
    const resp = await this.fetchImpl(`${this.apiUrl}${endpointPath}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(deadline),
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
        lan_base_url: lanBaseUrl || `${LAN_SCHEME}${nodeId}`,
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

/**
 * `:18926` `opl-artifactd` Bearer-authenticated staging & dual-buffer prefetch client.
 */
export class ArtifactGatewayClient {
  constructor({
    gatewayUrl = null,
    stateApiUrl = null,
    bearerToken = null,
    stageRoot = '/tmp/opl-publish-stage',
    maxPrefetchSlots = 2,
    listTimeoutMs = 15_000,
    downloadTimeoutMs = 180_000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.stateApiUrl = resolveStateApiUrl(stateApiUrl);
    this.gatewayUrl = resolveArtifactGatewayUrl(gatewayUrl, this.stateApiUrl);
    this.bearerToken = loadStateBearerToken(bearerToken);
    this.stageRoot = path.resolve(stageRoot || '/tmp/opl-publish-stage');
    this.prefetchRoot = path.join(this.stageRoot, '_prefetch');
    this.maxPrefetchSlots = Math.max(1, Math.min(8, Number(maxPrefetchSlots) || 2));
    this.listTimeoutMs = Math.max(2000, Number(listTimeoutMs) || 15_000);
    this.downloadTimeoutMs = Math.max(5000, Number(downloadTimeoutMs) || 180_000);
    this.fetchImpl = fetchImpl;
    this._prefetchPromises = new Map();
  }

  get configured() {
    return Boolean((this.gatewayUrl || this.stateApiUrl) && this.bearerToken);
  }

  _candidateBaseUrls() {
    const out = [];
    if (this.gatewayUrl) out.push(this.gatewayUrl);
    if (this.stateApiUrl && !out.includes(this.stateApiUrl)) out.push(this.stateApiUrl);
    return out;
  }

  _authHeaders(extra = {}) {
    const headers = { ...extra };
    if (this.bearerToken) {
      headers.Authorization = `Bearer ${this.bearerToken}`;
    }
    return headers;
  }

  async listBundleFiles(bundleRelDir) {
    const bases = this._candidateBaseUrls();
    if (!bases.length) throw new Error('artifact_gateway_url_unconfigured');
    const encoded = encodeRelUriSegments(bundleRelDir);
    let lastErr = null;
    for (const base of bases) {
      try {
        const resp = await this.fetchImpl(`${base}/v1/artifacts/${encoded}?list=1`, {
          method: 'GET',
          headers: this._authHeaders({ Accept: 'application/json' }),
          signal: AbortSignal.timeout(this.listTimeoutMs),
        });
        if (resp.status === 200) {
          const doc = await resp.json();
          if (Array.isArray(doc?.files)) {
            return { baseUrl: base, files: doc.files };
          }
        }
        lastErr = new Error(`artifact_list_http_${resp.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`Failed listing bundle files for ${bundleRelDir}`);
  }

  async _downloadArtifactToFile(baseUrl, relUri, destPath) {
    const encoded = encodeRelUriSegments(relUri);
    const resp = await this.fetchImpl(`${baseUrl}/v1/artifacts/${encoded}`, {
      method: 'GET',
      headers: this._authHeaders(),
      signal: AbortSignal.timeout(this.downloadTimeoutMs),
    });
    if (resp.status !== 200 && resp.status !== 206) {
      throw new Error(`artifact_download_http_${resp.status}:${relUri}`);
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${destPath}.part.${process.pid}.${Date.now()}`;
    const hash = createHash('sha256');
    let bytes = 0;
    const fh = await fsp.open(tmpPath, 'w', 0o600);
    try {
      if (resp.body && typeof resp.body.getReader === 'function') {
        for await (const chunk of Readable.fromWeb(resp.body)) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          bytes += buf.length;
          await fh.write(buf);
        }
      } else {
        const buf = Buffer.from(await resp.arrayBuffer());
        hash.update(buf);
        bytes += buf.length;
        await fh.write(buf);
      }
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => {});
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    await fh.close();
    await fsp.rename(tmpPath, destPath);
    return { sha256: hash.digest('hex'), bytes };
  }

  _isCarouselLease(lease, { isCarousel = false } = {}) {
    return Boolean(
      isCarousel
      || lease?.action_kind === 'swap_carousel'
      || lease?.input_payload?.media_kind === 'image_carousel',
    );
  }

  async _verifyStagedDirectory(dirPath, lease, { includeVideo = true, isCarousel = false } = {}) {
    const carouselMode = this._isCarouselLease(lease, { isCarousel });
    const manifestUri = resolveLeaseManifestUri(lease);
    let bundlePath = path.join(dirPath, 'bundle.json');
    if (manifestUri && manifestUri.includes('/revs/')) {
      const revCand = path.join(dirPath, 'revs', path.posix.basename(manifestUri));
      if (fs.existsSync(revCand)) {
        bundlePath = revCand;
      }
    }
    const expectedManifestSha = String(
      lease?.bundle_manifest_sha256 || lease?.input_payload?.bundle_manifest_sha256 || '',
    ).trim().toLowerCase();
    if (manifestUri && expectedManifestSha) {
      const actualManifestSha = await sha256FileHex(bundlePath);
      if (actualManifestSha !== expectedManifestSha) {
        throw new Error(`SM-R3 manifest SHA-256 mismatch for ${manifestUri} (${actualManifestSha} !== ${expectedManifestSha})`);
      }
    }
    const bundleDoc = JSON.parse(await fsp.readFile(bundlePath, 'utf8'));
    const filesMap = bundleDoc?.files || {};
    const expectedStages = lease?.input_payload?.stages || {};

    const entries = await fsp.readdir(dirPath);
    const copyFileName = entries.find((n) => n === '小红书文案.txt' || n === 'copy.txt') || null;
    const stagedPostFileName = entries.includes('post.json') ? 'post.json' : null;
    const copyFileSha256 = copyFileName ? await sha256FileHex(path.join(dirPath, copyFileName)) : '';
    if (lease?.action_kind === 'swap_copy') {
      if (!copyFileName && !stagedPostFileName) {
        throw new Error(`Missing staged copy file for swap_copy in ${dirPath}`);
      }
      const expectedDesiredCopySha = String(lease?.input_payload?.desired_copy_sha256 || '').trim().toLowerCase();
      if (expectedDesiredCopySha && copyFileSha256 && copyFileSha256 !== expectedDesiredCopySha) {
        throw new Error(`SM-R3 copy SHA-256 mismatch vs desired_copy_sha256 (${copyFileSha256} !== ${expectedDesiredCopySha})`);
      }
    }
    const complianceAdmission = await verifyBundleComplianceAdmission(dirPath, bundleDoc, {
      profile: lease?.input_payload?.compliance_profile || null,
    });

    if (carouselMode || bundleDoc?.media_kind === 'image_carousel') {
      let slideFileNames = Object.keys(filesMap)
        .filter((k) => /^slides\/[^/]+\.(?:png|jpg|jpeg|webp)$/i.test(k))
        .sort();
      if (!slideFileNames.length && entries.includes('slides')) {
        const sEntries = await fsp.readdir(path.join(dirPath, 'slides'));
        slideFileNames = sEntries
          .filter((n) => /\.(?:png|jpg|jpeg|webp)$/i.test(n))
          .sort()
          .map((n) => `slides/${n}`);
      }
      if (!slideFileNames.length) {
        throw new Error(`Missing staged carousel slides in ${dirPath}`);
      }
      let firstSlideSha = '';
      for (let idx = 0; idx < slideFileNames.length; idx += 1) {
        const rel = slideFileNames[idx];
        const actualSha = await sha256FileHex(path.join(dirPath, rel));
        if (idx === 0) firstSlideSha = actualSha;
        const expectedSlideSha = String(filesMap[rel]?.sha256 || '').trim();
        if (expectedSlideSha && actualSha !== expectedSlideSha) {
          throw new Error(`SM-R3 carousel slide SHA-256 mismatch for ${rel} (${actualSha} !== ${expectedSlideSha})`);
        }
      }
      const expectedPrimarySha = String(
        bundleDoc?.primary_sha256
        || expectedStages?.cover?.artifact_sha256
        || '',
      ).trim();
      if (expectedPrimarySha && firstSlideSha !== expectedPrimarySha) {
        throw new Error(`SM-R3 carousel primary SHA-256 mismatch (${firstSlideSha} !== ${expectedPrimarySha})`);
      }
      return {
        bundleDoc,
        complianceAdmission,
        isCarousel: true,
        slideFileNames,
        stagedPostFileName,
        coverFileName: slideFileNames[0],
        videoFileName: null,
        subtitleFileName: null,
        copyFileName,
        copyFileSha256,
        coverSha256: firstSlideSha,
        videoSha256: firstSlideSha,
      };
    }

    const coverFileName = entries.find((n) => n === '封面.jpg' || n === 'cover.jpg' || n === 'cover.png') || null;
    const videoFileName = entries.find((n) => n === 'video.mp4') || null;
    const subtitleFileName = entries.find((n) => n === 'subtitles.srt' || n === '字幕.srt') || null;

    if (!coverFileName) {
      throw new Error(`Missing staged cover image in ${dirPath}`);
    }
    if (includeVideo && !videoFileName) {
      throw new Error(`Missing staged video.mp4 in ${dirPath}`);
    }

    const coverSha = await sha256FileHex(path.join(dirPath, coverFileName));
    const expectedBundleCoverSha = filesMap[coverFileName]?.sha256 || filesMap['封面.jpg']?.sha256 || filesMap['cover.jpg']?.sha256 || '';
    const expectedStageCoverSha = String(expectedStages?.cover?.artifact_sha256 || '').trim();
    const expectedStageCoverBase = path.posix.basename(String(expectedStages?.cover?.artifact_uri || '').trim());
    if (expectedBundleCoverSha && coverSha !== expectedBundleCoverSha) {
      throw new Error(`SM-R3 cover SHA-256 mismatch vs bundle.json (${coverSha} !== ${expectedBundleCoverSha})`);
    }
    if (
      expectedStageCoverSha
      && (!expectedBundleCoverSha || expectedStageCoverBase === coverFileName)
      && coverSha !== expectedStageCoverSha
    ) {
      throw new Error(`SM-R3 cover SHA-256 mismatch vs lease stage (${coverSha} !== ${expectedStageCoverSha})`);
    }

    let videoSha = String(expectedStages?.video?.artifact_sha256 || filesMap['video.mp4']?.sha256 || '').trim();
    if (includeVideo && videoFileName) {
      videoSha = await sha256FileHex(path.join(dirPath, videoFileName));
      const expectedBundleVideoSha = filesMap[videoFileName]?.sha256 || filesMap['video.mp4']?.sha256 || '';
      const expectedStageVideoSha = String(expectedStages?.video?.artifact_sha256 || '').trim();
      if (expectedBundleVideoSha && videoSha !== expectedBundleVideoSha) {
        throw new Error(`SM-R3 video SHA-256 mismatch vs bundle.json (${videoSha} !== ${expectedBundleVideoSha})`);
      }
      if (expectedStageVideoSha && videoSha !== expectedStageVideoSha) {
        throw new Error(`SM-R3 video SHA-256 mismatch vs lease stage (${videoSha} !== ${expectedStageVideoSha})`);
      }
    }

    return {
      bundleDoc,
      complianceAdmission,
      isCarousel: false,
      slideFileNames: [],
      stagedPostFileName,
      coverFileName,
      videoFileName: includeVideo ? videoFileName : null,
      subtitleFileName,
      copyFileName,
      copyFileSha256,
      coverSha256: coverSha,
      videoSha256: videoSha,
    };
  }

  async _pullBundleIntoTempDir(lease, targetDir, { includeVideo = true, isCarousel = false } = {}) {
    const carouselMode = this._isCarouselLease(lease, { isCarousel });
    const manifestUri = resolveLeaseManifestUri(lease);
    const bundleRelDir = deriveLeaseBundleRelDir(lease);
    if (!bundleRelDir) {
      throw new Error(`Cannot derive bundle relative URI for lease ${lease?.lease_id || 'unknown'}`);
    }
    const t0 = Date.now();
    const { baseUrl, files } = await this.listBundleFiles(bundleRelDir);
    const wantedNames = carouselMode
      ? new Set(['post.json', '小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md'])
      : new Set(['post.json', '封面.jpg', 'cover.jpg', 'cover.png', '小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md', 'subtitles.srt', '字幕.srt', 'video.srt']);
    if (!manifestUri) wantedNames.add('bundle.json');
    if (!carouselMode && includeVideo) wantedNames.add('video.mp4');

    const selected = files.filter((f) => {
      if (!f?.name) return false;
      if (!f.name.includes('/') && wantedNames.has(f.name)) return true;
      if (carouselMode && /^slides\/[^/]+\.(?:png|jpg|jpeg|webp)$/i.test(f.name)) return true;
      return false;
    });
    if (!manifestUri && !selected.some((f) => f.name === 'bundle.json')) {
      throw new Error(`Remote bundle ${bundleRelDir} on ${baseUrl} is missing bundle.json`);
    }

    const tmpBuildDir = `${targetDir}.staging.${process.pid}.${Date.now()}`;
    await fsp.rm(tmpBuildDir, { recursive: true, force: true });
    await fsp.mkdir(tmpBuildDir, { recursive: true, mode: 0o700 });

    let bytesDownloaded = 0;
    const filesDownloaded = [];
    try {
      if (manifestUri) {
        const mdl = await this._downloadArtifactToFile(baseUrl, manifestUri, path.join(tmpBuildDir, 'bundle.json'));
        bytesDownloaded += mdl.bytes;
        filesDownloaded.push({ name: 'bundle.json', bytes: mdl.bytes, sha256: mdl.sha256, relUri: manifestUri });
      }
      for (const entry of selected) {
        const relUri = entry.rel_uri || `${bundleRelDir}/${entry.name}`;
        const dl = await this._downloadArtifactToFile(baseUrl, relUri, path.join(tmpBuildDir, entry.name));
        bytesDownloaded += dl.bytes;
        filesDownloaded.push({ name: entry.name, bytes: dl.bytes, sha256: dl.sha256, relUri });
      }
      if (carouselMode && !filesDownloaded.some((f) => /^slides\/[^/]+\.(?:png|jpg|jpeg|webp)$/i.test(f.name))) {
        let slideEntries = [];
        try {
          const bDoc = JSON.parse(await fsp.readFile(path.join(tmpBuildDir, 'bundle.json'), 'utf8'));
          const fMap = bDoc?.files || {};
          const relKeys = Object.keys(fMap)
            .filter((k) => /^slides\/[^/]+\.(?:png|jpg|jpeg|webp)$/i.test(k))
            .sort();
          slideEntries = relKeys.map((k) => ({ name: k, rel_uri: `${bundleRelDir}/${k}` }));
        } catch {}
        if (!slideEntries.length) {
          try {
            const sub = await this.listBundleFiles(`${bundleRelDir}/slides`);
            slideEntries = (sub.files || [])
              .filter((f) => f?.name && !f.name.includes('/') && /\.(?:png|jpg|jpeg|webp)$/i.test(f.name))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((f) => ({
                name: `slides/${f.name}`,
                rel_uri: f.rel_uri || `${bundleRelDir}/slides/${f.name}`,
              }));
          } catch {}
        }
        for (const sEntry of slideEntries) {
          const dl = await this._downloadArtifactToFile(baseUrl, sEntry.rel_uri, path.join(tmpBuildDir, sEntry.name));
          bytesDownloaded += dl.bytes;
          filesDownloaded.push({ name: sEntry.name, bytes: dl.bytes, sha256: dl.sha256, relUri: sEntry.rel_uri });
        }
      }
      const verified = await this._verifyStagedDirectory(tmpBuildDir, lease, {
        includeVideo: carouselMode ? false : includeVideo,
        isCarousel: carouselMode,
      });
      await fsp.rm(targetDir, { recursive: true, force: true });
      await fsp.mkdir(path.dirname(targetDir), { recursive: true, mode: 0o700 });
      await fsp.rename(tmpBuildDir, targetDir);
      return {
        stageDir: targetDir,
        bundleRelDir,
        manifestUri: manifestUri || `${bundleRelDir}/bundle.json`,
        manifestSource: manifestUri ? 'immutable_revision' : 'top_level_fallback',
        gatewayUrl: baseUrl,
        bearerAuthenticated: Boolean(this.bearerToken),
        prefetchHit: false,
        elapsedMs: Date.now() - t0,
        bytesDownloaded,
        filesDownloaded,
        ...verified,
      };
    } catch (err) {
      await fsp.rm(tmpBuildDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  _prefetchSlotKey(lease, includeVideo, isCarousel = false) {
    const rel = deriveLeaseBundleRelDir(lease);
    const vSha = lease?.input_payload?.stages?.video?.artifact_sha256 || '';
    const cSha = lease?.input_payload?.stages?.cover?.artifact_sha256 || '';
    const copySha = String(lease?.input_payload?.desired_copy_sha256 || '').trim();
    const mUri = resolveLeaseManifestUri(lease);
    const mSha = String(lease?.bundle_manifest_sha256 || lease?.input_payload?.bundle_manifest_sha256 || '').trim();
    const mode = this._isCarouselLease(lease, { isCarousel })
      ? 'carousel'
      : (lease?.action_kind === 'swap_copy' ? 'copy' : (includeVideo ? 'full' : 'cover'));
    const revSuffix = (mUri || mSha || copySha) ? `|${mUri}|${mSha}|${copySha}` : '';
    return createHash('sha256')
      .update(`${rel}|${mode}|${vSha}|${cSha}${revSuffix}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
  }

  async _evictOldPrefetchDirs() {
    try {
      const entries = await fsp.readdir(this.prefetchRoot, { withFileTypes: true });
      const dirs = [];
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.includes('.staging.')) continue;
        const full = path.join(this.prefetchRoot, ent.name);
        const st = await fsp.stat(full).catch(() => null);
        if (st) dirs.push({ full, mtimeMs: st.mtimeMs });
      }
      if (dirs.length <= this.maxPrefetchSlots) return;
      dirs.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toRemove = dirs.slice(0, dirs.length - this.maxPrefetchSlots);
      for (const d of toRemove) {
        await fsp.rm(d.full, { recursive: true, force: true }).catch(() => {});
      }
    } catch {}
  }

  prefetchLeaseBundle(lease, { includeVideo = true, isCarousel = false } = {}) {
    if (!lease || !this.configured) return null;
    const key = this._prefetchSlotKey(lease, includeVideo, isCarousel);
    if (this._prefetchPromises.has(key)) return this._prefetchPromises.get(key);
    if (this._prefetchPromises.size >= this.maxPrefetchSlots * 2) {
      const oldest = this._prefetchPromises.keys().next().value;
      if (oldest) this._prefetchPromises.delete(oldest);
    }
    const prefDir = path.join(this.prefetchRoot, key);
    const p = (async () => {
      try {
        await this._evictOldPrefetchDirs();
        return await this._pullBundleIntoTempDir(lease, prefDir, { includeVideo, isCarousel });
      } finally {
        this._prefetchPromises.delete(key);
      }
    })();
    p.catch(() => {});
    this._prefetchPromises.set(key, p);
    return p;
  }

  async stageLeaseBundle(lease, { includeVideo = true, isCarousel = false } = {}) {
    const safeLeaseId = String(lease?.lease_id || `lease_${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
    const finalDir = path.join(this.stageRoot, safeLeaseId);
    const prefKey = this._prefetchSlotKey(lease, includeVideo, isCarousel);
    const prefDir = path.join(this.prefetchRoot, prefKey);

    const inflight = this._prefetchPromises.get(prefKey);
    if (inflight) {
      await inflight.catch(() => null);
    }

    if (fs.existsSync(path.join(prefDir, 'bundle.json'))) {
      try {
        const verified = await this._verifyStagedDirectory(prefDir, lease, { includeVideo, isCarousel });
        await fsp.rm(finalDir, { recursive: true, force: true });
        await fsp.mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
        await fsp.rename(prefDir, finalDir);
        const resolvedManifestUri = resolveLeaseManifestUri(lease);
        const relDir = deriveLeaseBundleRelDir(lease);
        return {
          stageDir: finalDir,
          bundleRelDir: relDir,
          manifestUri: resolvedManifestUri || `${relDir}/bundle.json`,
          manifestSource: resolvedManifestUri ? 'immutable_revision' : 'top_level_fallback',
          gatewayUrl: this.gatewayUrl || this.stateApiUrl,
          bearerAuthenticated: Boolean(this.bearerToken),
          prefetchHit: true,
          elapsedMs: 0,
          bytesDownloaded: 0,
          filesDownloaded: [],
          ...verified,
        };
      } catch {
        await fsp.rm(prefDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    return this._pullBundleIntoTempDir(lease, finalDir, { includeVideo, isCarousel });
  }

  async cleanupStageDir(stageDir) {
    if (!stageDir) return;
    const resolved = path.resolve(stageDir);
    const rootResolved = path.resolve(this.stageRoot);
    if (resolved !== rootResolved && resolved.startsWith(`${rootResolved}${path.sep}`)) {
      await fsp.rm(resolved, { recursive: true, force: true });
    }
  }
}

export class TransactionalOutbox {
  constructor({ dbPath = null, client = null } = {}) {
    this.dbPath = resolveOutboxDbPath(dbPath);
    this.client = client || new StateHubHttpClient();
    this._flushQueue = new PQueue({ concurrency: 1 });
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
      leaseId: payload.lease_id,
      noteId: payload.note_id,
      liveVideoSha256: payload.live_video_sha256,
      liveCoverSha256: payload.live_cover_sha256,
      liveCopySha256: payload.live_copy_sha256,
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

  async flushPending(opts = {}) {
    return this._flushQueue.add(() =>
      withKernelFlock(
        `${this.dbPath}.flush.lock`,
        { nonBlocking: false, timeoutMs: 15_000, ownerTag: 'outbox-flush' },
        () => this._flushPendingSerial(opts),
      ),
    );
  }

  async _flushPendingSerial({ limit = 32, ignoreRetrySchedule = false, nowMs = Date.now() } = {}) {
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
          // Monotonic terminal seal: never overwrite already 'delivered' or 'rejected_permanent' rows (SM-R1)
          wdb.prepare(`
            UPDATE outbox_acks
            SET status = CASE WHEN status IN ('delivered', 'rejected_permanent') THEN status ELSE ? END,
                attempt_count = ?,
                next_retry_at = ?,
                last_http_status = ?,
                last_error = ?,
                delivered_at = CASE WHEN ? = 'delivered' AND delivered_at IS NULL THEN ? ELSE delivered_at END,
                updated_at = ?
            WHERE idempotency_key = ? AND status = 'pending'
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
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox_acks'").get();
      if (!hasTable) return 0;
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
  await writeFileAtomic(resolved, `${JSON.stringify(payload, null, 2)}
`, { mode: 0o600 });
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
    const completed = new Set();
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
 * Contract C Provider #2: `matrix-http` TaskProvider (`:18950` State Hub + `:18926` Artifact Gateway + Transactional Outbox).
 */
export class MatrixHttpTaskProvider {
  constructor({
    apiUrl = null,
    artifactGatewayUrl = null,
    bearerToken = null,
    outboxDbPath = null,
    stageRoot = '/tmp/opl-publish-stage',
    workerNode = os.hostname(),
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.kind = 'matrix-http';
    this.workerNode = workerNode;
    this.client = new StateHubHttpClient({ apiUrl, bearerToken, fetchImpl });
    this.outbox = new TransactionalOutbox({ dbPath: outboxDbPath, client: this.client });
    this.artifacts = new ArtifactGatewayClient({
      gatewayUrl: artifactGatewayUrl,
      stateApiUrl: this.client.apiUrl,
      bearerToken: this.client.bearerToken,
      stageRoot,
      fetchImpl,
    });
  }

  async fetchDashboardSnapshot() {
    if (!this.client.apiUrl) return null;
    const res = await this.client.requestJson('GET', '/v1/dashboard-snapshot', null, { auth: Boolean(this.client.bearerToken) });
    return res.status === 200 ? res.body : null;
  }

  async claimPublishLeases({
    accountId = null,
    actionKinds = DEFAULT_PUBLISHER_ACTION_KINDS,
    capabilities = ['xhs_chrome', 'publisher'],
    maxItems = 1,
    ttlSec = 600,
  } = {}) {
    if (!this.client.configured) return [];
    const kinds = Array.isArray(actionKinds) && actionKinds.length ? actionKinds : [...DEFAULT_PUBLISHER_ACTION_KINDS];
    const res = await this.client.requestJson('POST', '/v1/leases/claim', {
      worker_node: this.workerNode,
      role: 'publisher',
      action_kinds: kinds,
      capabilities,
      max_items: Math.max(1, Math.min(8, Number(maxItems) || 1)),
      ttl_sec: Math.max(60, Number(ttlSec) || 600),
      worker_pid: process.pid,
      ...(accountId ? { account_id: String(accountId) } : {}),
    });
    if (res.status !== 200) return [];
    if (Array.isArray(res.body?.leases)) return res.body.leases;
    if (res.body?.claimed && res.body?.lease) return [res.body.lease];
    return [];
  }

  async claimNextPublishLease(options = {}) {
    const leases = await this.claimPublishLeases({ ...options, maxItems: 1 });
    return leases[0] || null;
  }

  async peekPublishLeases({ accountId = null, actionKinds = DEFAULT_PUBLISHER_ACTION_KINDS, limit = 2 } = {}) {
    if (!this.client.configured) return [];
    try {
      const qs = new URLSearchParams();
      if (accountId) qs.set('account_id', String(accountId));
      if (Array.isArray(actionKinds) && actionKinds.length) qs.set('action_kinds', actionKinds.join(','));
      qs.set('limit', String(Math.max(1, Math.min(8, Number(limit) || 2))));
      const res = await this.client.requestJson('GET', `/v1/leases/peek?${qs.toString()}`, null, { timeoutMs: 4000 });
      if (res.status !== 200 || !Array.isArray(res.body?.leases)) return [];
      return res.body.leases;
    } catch {
      return [];
    }
  }

  async heartbeatLease(leaseId, claimToken, { extendSec = 300 } = {}) {
    if (!this.client.configured || !leaseId || !claimToken) return { ok: false };
    const res = await this.client.requestJson('POST', '/v1/leases/heartbeat', {
      lease_id: String(leaseId),
      claim_token: String(claimToken),
      extend_sec: Math.max(60, Number(extendSec) || 300),
    });
    return { ok: res.status === 200 && Boolean(res.body?.ok), status: res.status, body: res.body };
  }

  async releaseLease(leaseId, claimToken, { reason = 'soft_block_yield' } = {}) {
    if (!this.client.configured || !leaseId || !claimToken) return { ok: false };
    const res = await this.client.requestJson('POST', '/v1/leases/release', {
      lease_id: String(leaseId),
      claim_token: String(claimToken),
      reason: String(reason || '').slice(0, 240),
    });
    return { ok: res.status === 200 && Boolean(res.body?.ok), status: res.status, body: res.body };
  }

  async reportPublishFailure(
    leaseId,
    claimToken,
    {
      episodeKey,
      actionKind,
      errorCode = 'publish_content_defect',
      errorDetail = '',
      quarantine = false,
      failureScope = 'deterministic',
    } = {},
  ) {
    if (!this.client.configured || !leaseId || !claimToken) return { ok: false, status: 0 };
    try {
      const res = await this.client.requestJson('POST', '/v1/publish/fail', {
        lease_id: String(leaseId),
        claim_token: String(claimToken),
        episode_key: String(episodeKey || ''),
        action_kind: String(actionKind || 'publish_new'),
        error_code: String(errorCode || 'publish_content_defect').slice(0, 120),
        error_detail: String(errorDetail || '').slice(0, 2000),
        quarantine: Boolean(quarantine),
        failure_scope: String(failureScope || 'deterministic'),
        worker_node: this.workerNode,
      });
      return { ok: res.status === 200 && Boolean(res.body?.ok), status: res.status, body: res.body };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  async acknowledgeTask(task, receipt) {
    const actionKind = String(task.actionKind || 'publish_new');
    const preserveExistingPublishedAt = !receipt.publishedAt && (
      receipt.preservePublishedAt === true
      || receipt.editCapLocked === true
      || receipt.editCapReviewRequired === true
      || ['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel'].includes(actionKind)
    );
    return this.outbox.enqueueAndFlush({
      ...(task.leaseId ? { lease_id: task.leaseId } : {}),
      ...(task.claimToken ? { claim_token: task.claimToken } : {}),
      ...(receipt.idempotencyKey ? { idempotency_key: String(receipt.idempotencyKey) } : {}),
      episode_key: task.episodeKey,
      account_id: task.accountId,
      action_kind: actionKind,
      live_state: receipt.liveState || 'published',
      note_id: receipt.noteId || null,
      live_video_sha256: receipt.liveVideoSha256 || null,
      live_cover_sha256: receipt.liveCoverSha256 || null,
      ...(receipt.liveCopySha256 ? { live_copy_sha256: receipt.liveCopySha256 } : {}),
      ...(receipt.liveCoverSsim != null ? { live_cover_ssim: Number(receipt.liveCoverSsim) } : {}),
      ...(typeof receipt.editCapLocked === 'boolean' ? { edit_cap_locked: receipt.editCapLocked } : {}),
      ...(receipt.editCapWaivedSha256 !== undefined ? { edit_cap_waived_sha256: receipt.editCapWaivedSha256 } : {}),
      ...(typeof receipt.editCapReviewRequired === 'boolean' ? { edit_cap_review_required: receipt.editCapReviewRequired } : {}),
      ...(receipt.deleteOrigin ? { delete_origin: String(receipt.deleteOrigin) } : {}),
      ...(receipt.takedownReason ? { takedown_reason: String(receipt.takedownReason) } : {}),
      replaces_note_id: receipt.replacesNoteId || null,
      ...(!preserveExistingPublishedAt ? { published_at: receipt.publishedAt || utcNowIso() } : {}),
    });
  }

  async pushMetricsSnapshot({ accountId, platform = 'xiaohongshu', snapshot }) {
    if (!this.client.configured || !accountId || !snapshot || typeof snapshot !== 'object') {
      return { ok: false, status: 0 };
    }
    try {
      const res = await this.client.requestJson('POST', '/v1/metrics/snapshot', {
        account_id: String(accountId).trim(),
        platform: String(platform || 'xiaohongshu').trim(),
        snapshot,
      }, { timeoutMs: 15_000 });
      return { ok: res.status === 200 && Boolean(res.body?.ok), status: res.status, body: res.body };
    } catch {
      return { ok: false, status: 0 };
    }
  }
}
