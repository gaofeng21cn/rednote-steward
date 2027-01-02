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
const SLIDE_RE = /^slides\/[^/]+\.(?:png|jpg|jpeg|webp)$/i;
const MEDIA_EXT_RE = /\.(mp4|jpg|jpeg|png|webp|json|srt|txt|md|flac|wav)$/i;
const READ_OPTS = { readOnly: true, timeout: 5000 };
const OUTBOX_DDL = `CREATE TABLE IF NOT EXISTS outbox_acks(idempotency_key TEXT PRIMARY KEY,episode_key TEXT NOT NULL,account_id TEXT NOT NULL,action_kind TEXT NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','delivered','rejected_permanent')),attempt_count INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT NOT NULL,last_http_status INTEGER,last_error TEXT,created_at TEXT NOT NULL,delivered_at TEXT,updated_at TEXT NOT NULL);CREATE INDEX IF NOT EXISTS idx_outbox_status_retry ON outbox_acks(status,next_retry_at);`;

export const DEFAULT_PUBLISHER_ACTION_KINDS = Object.freeze(['republish_deleted', 'swap_video', 'swap_cover', 'swap_copy', 'publish_new', 'swap_carousel']);
export const utcNowIso = (nowMs = Date.now()) => new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const isoPlusSeconds = (baseIso, deltaSec) => utcNowIso(Date.parse(baseIso) + Math.max(0, Number(deltaSec) || 0) * 1000);
const readTrimmedFile = (p) => { try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''; } catch { return ''; } };
const stripSlashes = (s) => String(s || '').trim().replace(/\/+$/, '');
const encodeUri = (rel) => String(rel || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
const openOutboxDb = (dbPath, readOnly = false) => openWalSqliteDb(dbPath, { ...READ_OPTS, readOnly, ddl: OUTBOX_DDL });

export const resolveOutboxDbPath = (explicit = null) => explicit ? path.resolve(explicit)
  : ((process.env.OPL_OUTBOX_DB || process.env.OPL_PUB_OUTBOX_DB || '').trim() ? path.resolve((process.env.OPL_OUTBOX_DB || process.env.OPL_PUB_OUTBOX_DB).trim()) : path.join(os.homedir(), '.local', 'share', 'opl-publisher', 'state_outbox.sqlite'));

export const resolveStateApiUrl = (explicit = null) => stripSlashes(explicit || process.env.OPL_STATE_API_URL)
  || stripSlashes(readTrimmedFile(process.env.OPL_STATE_URL_FILE?.trim() ? path.resolve(process.env.OPL_STATE_URL_FILE.trim()) : path.join(os.homedir(), '.config', 'opl', 'matrix-state-api.url')));

export function resolveArtifactGatewayUrl(explicit = null, stateApiUrl = null) {
  const direct = stripSlashes(explicit || process.env.OPL_ARTIFACT_GATEWAY_URL || process.env.OPL_VAULT_HTTP_URL || process.env.OPL_VAULT_HTTP_HOST);
  if (direct) return direct.includes('://') ? direct : `${HTTP_SCHEME}${direct}`;
  const hub = resolveStateApiUrl(stateApiUrl);
  if (!hub) return '';
  try { const u = new URL(hub); u.port = '18926'; u.pathname = ''; u.search = ''; return stripSlashes(u.toString()); } catch { return ''; }
}

export const loadStateBearerToken = (explicit = null) => explicit != null ? String(explicit).trim()
  : (process.env.OPL_STATE_BEARER_TOKEN?.trim() || readTrimmedFile(process.env.OPL_STATE_TOKEN_FILE?.trim() ? path.resolve(process.env.OPL_STATE_TOKEN_FILE.trim()) : path.join(os.homedir(), '.config', 'opl', 'matrix-state-api.token')));

export function buildPublishIdempotencyKey({ accountId = '', episodeKey = '', actionKind = 'publish_new', leaseId = '', noteId = '', liveVideoSha256 = '', liveCoverSha256 = '', liveCopySha256 = '' } = {}) {
  const acct = String(accountId || '').trim(), act = String(actionKind || 'publish_new').trim() || 'publish_new', copy = String(liveCopySha256 || '').trim().slice(0, 24);
  const seed = canonicalize({ account_id: acct, action_kind: act, episode_key: String(episodeKey || '').trim(), lease_id: String(leaseId || '').trim(), ...(copy ? { live_copy_sha256: copy } : {}), live_cover_sha256: String(liveCoverSha256 || '').trim().slice(0, 24), live_video_sha256: String(liveVideoSha256 || '').trim().slice(0, 24), note_id: String(noteId || '').trim() });
  return `puback:${acct}:${act}:${createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 24)}`;
}

export async function sha256FileHex(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export function resolveLeaseManifestUri(lease) {
  const raw = String(lease?.manifest_uri || lease?.input_payload?.manifest_uri || '').trim().replace(/^\/+/, '');
  if (!raw) return '';
  if (raw.includes('\\') || raw.startsWith('~') || /^[A-Za-z]:/.test(raw) || raw.split('/').some((s) => !s || s === '.' || s === '..')) throw new Error(`Invalid lease manifest_uri: ${raw}`);
  return raw;
}

export function deriveLeaseBundleRelDir(lease) {
  const p = lease?.input_payload || {}, st = p.stages || {};
  for (const c of [lease?.manifest_uri, p.manifest_uri, p.source_rel_dir, lease?.artifact_uri, st?.video?.artifact_uri, st?.cover?.artifact_uri].map((x) => String(x || '').trim().replace(/^\/+|\/+$/g, '')).filter(Boolean)) {
    if (c.includes('..') || c.includes('\\')) continue;
    const base = path.posix.basename(c);
    let dir = MEDIA_EXT_RE.test(base) ? path.posix.dirname(c) : c;
    if (!dir || dir === '.') continue;
    if (['slides', 'revs'].includes(path.posix.basename(dir))) { const g = path.posix.dirname(dir); if (g && g !== '.') dir = g; }
    return dir;
  }
  return '';
}

export async function atomicWriteJsonFile(targetPath, payload) {
  const resolved = path.resolve(targetPath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  await writeFileAtomic(resolved, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

export class StateHubHttpClient {
  constructor({ apiUrl = null, bearerToken = null, timeoutMs = 10_000, fetchImpl = globalThis.fetch } = {}) {
    this.apiUrl = resolveStateApiUrl(apiUrl);
    this.bearerToken = loadStateBearerToken(bearerToken);
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 10_000);
    this.fetchImpl = fetchImpl;
  }
  get configured() { return Boolean(this.apiUrl && this.bearerToken); }
  async requestJson(method, endpointPath, payload = null, { auth = true, idempotencyKey = '', timeoutMs = null } = {}) {
    if (!this.apiUrl) throw new Error('OPL_STATE_API_URL_not_configured');
    const headers = { Accept: 'application/json', ...(auth && this.bearerToken ? { Authorization: `Bearer ${this.bearerToken}` } : {}), ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}), ...(payload !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) };
    const resp = await this.fetchImpl(`${this.apiUrl}${endpointPath}`, { method, headers, body: payload !== null ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || this.timeoutMs)) });
    const raw = await resp.text();
    let body = {};
    if (raw.trim()) try { body = JSON.parse(raw); } catch { body = { error: raw.slice(0, 320) }; }
    return { status: resp.status, body };
  }
  async sendNodeHeartbeat({ nodeId = os.hostname(), role = 'publisher', lanBaseUrl = '', capabilities = ['xhs_chrome', 'publisher'], slots = {}, runtimeManifestSha256 = null, status = 'online' } = {}) {
    if (!this.configured) return false;
    try {
      const r = await this.requestJson('POST', '/v1/nodes/heartbeat', { node_id: nodeId, role, lan_base_url: lanBaseUrl || `${LAN_SCHEME}${nodeId}`, capabilities, slots, status, ...(runtimeManifestSha256 ? { runtime_manifest_sha256: runtimeManifestSha256 } : {}) });
      return r.status === 200;
    } catch { return false; }
  }
}

export class ArtifactGatewayClient {
  constructor({ gatewayUrl = null, stateApiUrl = null, bearerToken = null, stageRoot = '/tmp/opl-publish-stage', maxPrefetchSlots = 2, listTimeoutMs = 15_000, downloadTimeoutMs = 180_000, fetchImpl = globalThis.fetch } = {}) {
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
  get configured() { return Boolean((this.gatewayUrl || this.stateApiUrl) && this.bearerToken); }
  _isCarouselLease(lease, { isCarousel = false } = {}) { return Boolean(isCarousel || lease?.action_kind === 'swap_carousel' || lease?.input_payload?.media_kind === 'image_carousel'); }
  _headers(extra = {}) { return { ...extra, ...(this.bearerToken ? { Authorization: `Bearer ${this.bearerToken}` } : {}) }; }
  async listBundleFiles(bundleRelDir) {
    const bases = [this.gatewayUrl, this.stateApiUrl].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
    if (!bases.length) throw new Error('artifact_gateway_url_unconfigured');
    let lastErr = null;
    for (const base of bases) {
      try {
        const resp = await this.fetchImpl(`${base}/v1/artifacts/${encodeUri(bundleRelDir)}?list=1`, { method: 'GET', headers: this._headers({ Accept: 'application/json' }), signal: AbortSignal.timeout(this.listTimeoutMs) });
        if (resp.status === 200) { const doc = await resp.json(); if (Array.isArray(doc?.files)) return { baseUrl: base, files: doc.files }; }
        lastErr = new Error(`artifact_list_http_${resp.status}`);
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error(`Failed listing bundle files for ${bundleRelDir}`);
  }
  async _downloadArtifactToFile(baseUrl, relUri, destPath) {
    const resp = await this.fetchImpl(`${baseUrl}/v1/artifacts/${encodeUri(relUri)}`, { method: 'GET', headers: this._headers(), signal: AbortSignal.timeout(this.downloadTimeoutMs) });
    if (resp.status !== 200 && resp.status !== 206) throw new Error(`artifact_download_http_${resp.status}:${relUri}`);
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const tmp = `${destPath}.part.${process.pid}.${Date.now()}`, hash = createHash('sha256');
    let bytes = 0; const fh = await fsp.open(tmp, 'w', 0o600);
    try {
      const iter = resp.body?.getReader ? Readable.fromWeb(resp.body) : [Buffer.from(await resp.arrayBuffer())];
      for await (const chunk of iter) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); hash.update(b); bytes += b.length; await fh.write(b); }
      await fh.sync();
    } catch (e) { await fh.close().catch(() => {}); await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
    await fh.close(); await fsp.rename(tmp, destPath);
    return { sha256: hash.digest('hex'), bytes };
  }
  async _verifyStagedDirectory(dirPath, lease, { includeVideo = true, isCarousel = false } = {}) {
    const carousel = this._isCarouselLease(lease, { isCarousel }), mUri = resolveLeaseManifestUri(lease);
    const revCand = mUri && mUri.includes('/revs/') ? path.join(dirPath, 'revs', path.posix.basename(mUri)) : '';
    const bundlePath = revCand && fs.existsSync(revCand) ? revCand : path.join(dirPath, 'bundle.json');
    const expMan = String(lease?.bundle_manifest_sha256 || lease?.input_payload?.bundle_manifest_sha256 || '').trim().toLowerCase();
    if (mUri && expMan) { const act = await sha256FileHex(bundlePath); if (act !== expMan) throw new Error(`SM-R3 manifest SHA-256 mismatch for ${mUri} (${act} !== ${expMan})`); }
    const bundleDoc = JSON.parse(await fsp.readFile(bundlePath, 'utf8')), fm = bundleDoc?.files || {}, es = lease?.input_payload?.stages || {}, entries = await fsp.readdir(dirPath);
    const copyFileName = entries.find((n) => n === '小红书文案.txt' || n === 'copy.txt') || null, stagedPostFileName = entries.includes('post.json') ? 'post.json' : null;
    const copyFileSha256 = copyFileName ? await sha256FileHex(path.join(dirPath, copyFileName)) : '';
    if (lease?.action_kind === 'swap_copy') {
      if (!copyFileName && !stagedPostFileName) throw new Error(`Missing staged copy file for swap_copy in ${dirPath}`);
      const expCopy = String(lease?.input_payload?.desired_copy_sha256 || '').trim().toLowerCase();
      if (expCopy && copyFileSha256 && copyFileSha256 !== expCopy) throw new Error(`SM-R3 copy SHA-256 mismatch vs desired_copy_sha256 (${copyFileSha256} !== ${expCopy})`);
    }
    const complianceAdmission = await verifyBundleComplianceAdmission(dirPath, bundleDoc, { profile: lease?.input_payload?.compliance_profile || null });
    const assertSha = (actual, expected, label) => { if (expected && actual !== expected) throw new Error(`SM-R3 ${label} (${actual} !== ${expected})`); };
    if (carousel || bundleDoc?.media_kind === 'image_carousel') {
      let slides = Object.keys(fm).filter((k) => SLIDE_RE.test(k)).sort();
      if (!slides.length && entries.includes('slides')) slides = (await fsp.readdir(path.join(dirPath, 'slides'))).filter((n) => /\.(?:png|jpg|jpeg|webp)$/i.test(n)).sort().map((n) => `slides/${n}`);
      if (!slides.length) throw new Error(`Missing staged carousel slides in ${dirPath}`);
      let firstSha = '';
      for (const [i, rel] of slides.entries()) { const s = await sha256FileHex(path.join(dirPath, rel)); if (!i) firstSha = s; assertSha(s, String(fm[rel]?.sha256 || '').trim(), `carousel slide SHA-256 mismatch for ${rel}`); }
      assertSha(firstSha, String(bundleDoc?.primary_sha256 || es?.cover?.artifact_sha256 || '').trim(), 'carousel primary SHA-256 mismatch');
      return { bundleDoc, complianceAdmission, isCarousel: true, slideFileNames: slides, stagedPostFileName, coverFileName: slides[0], videoFileName: null, subtitleFileName: null, copyFileName, copyFileSha256, coverSha256: firstSha, videoSha256: firstSha };
    }
    const coverFileName = entries.find((n) => n === '封面.jpg' || n === 'cover.jpg' || n === 'cover.png') || null;
    const videoFileName = entries.find((n) => n === 'video.mp4') || null, subtitleFileName = entries.find((n) => n === 'subtitles.srt' || n === '字幕.srt') || null;
    if (!coverFileName) throw new Error(`Missing staged cover image in ${dirPath}`);
    if (includeVideo && !videoFileName) throw new Error(`Missing staged video.mp4 in ${dirPath}`);
    const coverSha = await sha256FileHex(path.join(dirPath, coverFileName));
    const bCov = fm[coverFileName]?.sha256 || fm['封面.jpg']?.sha256 || fm['cover.jpg']?.sha256 || '', sCov = String(es?.cover?.artifact_sha256 || '').trim();
    assertSha(coverSha, bCov, 'cover SHA-256 mismatch vs bundle.json');
    if (sCov && (!bCov || path.posix.basename(String(es?.cover?.artifact_uri || '').trim()) === coverFileName)) assertSha(coverSha, sCov, 'cover SHA-256 mismatch vs lease stage');
    let videoSha = String(es?.video?.artifact_sha256 || fm['video.mp4']?.sha256 || '').trim();
    if (includeVideo && videoFileName) {
      videoSha = await sha256FileHex(path.join(dirPath, videoFileName));
      assertSha(videoSha, fm[videoFileName]?.sha256 || fm['video.mp4']?.sha256 || '', 'video SHA-256 mismatch vs bundle.json');
      assertSha(videoSha, String(es?.video?.artifact_sha256 || '').trim(), 'video SHA-256 mismatch vs lease stage');
    }
    return { bundleDoc, complianceAdmission, isCarousel: false, slideFileNames: [], stagedPostFileName, coverFileName, videoFileName: includeVideo ? videoFileName : null, subtitleFileName, copyFileName, copyFileSha256, coverSha256: coverSha, videoSha256: videoSha };
  }
  async _pullBundleIntoTempDir(lease, targetDir, { includeVideo = true, isCarousel = false } = {}) {
    const carousel = this._isCarouselLease(lease, { isCarousel }), mUri = resolveLeaseManifestUri(lease), relDir = deriveLeaseBundleRelDir(lease);
    if (!relDir) throw new Error(`Cannot derive bundle relative URI for lease ${lease?.lease_id || 'unknown'}`);
    const t0 = Date.now(), { baseUrl, files } = await this.listBundleFiles(relDir);
    const wanted = new Set(carousel ? ['post.json', '小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md'] : ['post.json', '封面.jpg', 'cover.jpg', 'cover.png', '小红书文案.txt', 'copy.txt', '微信视频号文案.txt', '发布交付包.md', 'subtitles.srt', '字幕.srt', 'video.srt']);
    if (!mUri) wanted.add('bundle.json');
    if (!carousel && includeVideo) wanted.add('video.mp4');
    const selected = files.filter((f) => f?.name && ((!f.name.includes('/') && wanted.has(f.name)) || (carousel && SLIDE_RE.test(f.name))));
    if (!mUri && !selected.some((f) => f.name === 'bundle.json')) throw new Error(`Remote bundle ${relDir} on ${baseUrl} is missing bundle.json`);
    const tmpDir = `${targetDir}.staging.${process.pid}.${Date.now()}`;
    await fsp.rm(tmpDir, { recursive: true, force: true }); await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    let bytesDownloaded = 0; const filesDownloaded = [];
    const pull = async (name, relUri) => { const dl = await this._downloadArtifactToFile(baseUrl, relUri, path.join(tmpDir, name)); bytesDownloaded += dl.bytes; filesDownloaded.push({ name, bytes: dl.bytes, sha256: dl.sha256, relUri }); };
    try {
      if (mUri) await pull('bundle.json', mUri);
      for (const e of selected) await pull(e.name, e.rel_uri || `${relDir}/${e.name}`);
      if (carousel && !filesDownloaded.some((f) => SLIDE_RE.test(f.name))) {
        let sEnts = [];
        try { const bd = JSON.parse(await fsp.readFile(path.join(tmpDir, 'bundle.json'), 'utf8')); sEnts = Object.keys(bd?.files || {}).filter((k) => SLIDE_RE.test(k)).sort().map((k) => ({ name: k, rel_uri: `${relDir}/${k}` })); } catch {}
        if (!sEnts.length) try { sEnts = ((await this.listBundleFiles(`${relDir}/slides`)).files || []).filter((f) => f?.name && !f.name.includes('/') && /\.(?:png|jpg|jpeg|webp)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name)).map((f) => ({ name: `slides/${f.name}`, rel_uri: f.rel_uri || `${relDir}/slides/${f.name}` })); } catch {}
        for (const se of sEnts) await pull(se.name, se.rel_uri);
      }
      const verified = await this._verifyStagedDirectory(tmpDir, lease, { includeVideo: !carousel && includeVideo, isCarousel: carousel });
      await fsp.rm(targetDir, { recursive: true, force: true }); await fsp.mkdir(path.dirname(targetDir), { recursive: true, mode: 0o700 }); await fsp.rename(tmpDir, targetDir);
      return { stageDir: targetDir, bundleRelDir: relDir, manifestUri: mUri || `${relDir}/bundle.json`, manifestSource: mUri ? 'immutable_revision' : 'top_level_fallback', gatewayUrl: baseUrl, bearerAuthenticated: Boolean(this.bearerToken), prefetchHit: false, elapsedMs: Date.now() - t0, bytesDownloaded, filesDownloaded, ...verified };
    } catch (e) { await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); throw e; }
  }
  _prefetchSlotKey(lease, includeVideo, isCarousel = false) {
    const mode = this._isCarouselLease(lease, { isCarousel }) ? 'carousel' : (lease?.action_kind === 'swap_copy' ? 'copy' : (includeVideo ? 'full' : 'cover'));
    const mUri = resolveLeaseManifestUri(lease), mSha = String(lease?.bundle_manifest_sha256 || lease?.input_payload?.bundle_manifest_sha256 || '').trim(), cSha = String(lease?.input_payload?.desired_copy_sha256 || '').trim();
    return createHash('sha256').update(`${deriveLeaseBundleRelDir(lease)}|${mode}|${lease?.input_payload?.stages?.video?.artifact_sha256 || ''}|${lease?.input_payload?.stages?.cover?.artifact_sha256 || ''}${(mUri || mSha || cSha) ? `|${mUri}|${mSha}|${cSha}` : ''}`, 'utf8').digest('hex').slice(0, 16);
  }
  async _evictOldPrefetchDirs() {
    try {
      const dirs = (await Promise.all((await fsp.readdir(this.prefetchRoot, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.includes('.staging.')).map(async (e) => { const full = path.join(this.prefetchRoot, e.name), st = await fsp.stat(full).catch(() => null); return st ? { full, mtimeMs: st.mtimeMs } : null; }))).filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const d of dirs.slice(0, Math.max(0, dirs.length - this.maxPrefetchSlots))) await fsp.rm(d.full, { recursive: true, force: true }).catch(() => {});
    } catch {}
  }
  prefetchLeaseBundle(lease, { includeVideo = true, isCarousel = false } = {}) {
    if (!lease || !this.configured) return null;
    const key = this._prefetchSlotKey(lease, includeVideo, isCarousel);
    if (this._prefetchPromises.has(key)) return this._prefetchPromises.get(key);
    if (this._prefetchPromises.size >= this.maxPrefetchSlots * 2) this._prefetchPromises.delete(this._prefetchPromises.keys().next().value);
    const p = (async () => { try { await this._evictOldPrefetchDirs(); return await this._pullBundleIntoTempDir(lease, path.join(this.prefetchRoot, key), { includeVideo, isCarousel }); } finally { this._prefetchPromises.delete(key); } })();
    p.catch(() => {}); this._prefetchPromises.set(key, p); return p;
  }
  async stageLeaseBundle(lease, { includeVideo = true, isCarousel = false } = {}) {
    const finalDir = path.join(this.stageRoot, String(lease?.lease_id || `lease_${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, '_'));
    const prefKey = this._prefetchSlotKey(lease, includeVideo, isCarousel), prefDir = path.join(this.prefetchRoot, prefKey);
    await this._prefetchPromises.get(prefKey)?.catch(() => null);
    if (fs.existsSync(path.join(prefDir, 'bundle.json'))) {
      try {
        const verified = await this._verifyStagedDirectory(prefDir, lease, { includeVideo, isCarousel });
        await fsp.rm(finalDir, { recursive: true, force: true }); await fsp.mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 }); await fsp.rename(prefDir, finalDir);
        const mUri = resolveLeaseManifestUri(lease), relDir = deriveLeaseBundleRelDir(lease);
        return { stageDir: finalDir, bundleRelDir: relDir, manifestUri: mUri || `${relDir}/bundle.json`, manifestSource: mUri ? 'immutable_revision' : 'top_level_fallback', gatewayUrl: this.gatewayUrl || this.stateApiUrl, bearerAuthenticated: Boolean(this.bearerToken), prefetchHit: true, elapsedMs: 0, bytesDownloaded: 0, filesDownloaded: [], ...verified };
      } catch { await fsp.rm(prefDir, { recursive: true, force: true }).catch(() => {}); }
    }
    return this._pullBundleIntoTempDir(lease, finalDir, { includeVideo, isCarousel });
  }
  async cleanupStageDir(stageDir) {
    if (!stageDir) return;
    const r = path.resolve(stageDir), root = path.resolve(this.stageRoot);
    if (r !== root && r.startsWith(`${root}${path.sep}`)) await fsp.rm(r, { recursive: true, force: true });
  }
}

export class TransactionalOutbox {
  constructor({ dbPath = null, client = null } = {}) {
    this.dbPath = resolveOutboxDbPath(dbPath);
    this.client = client || new StateHubHttpClient();
    this._flushQueue = new PQueue({ concurrency: 1 });
    openOutboxDb(this.dbPath).close();
  }
  enqueueAck(payload, { nowMs = Date.now() } = {}) {
    const accountId = String(payload.account_id || ''), episodeKey = String(payload.episode_key || ''), actionKind = String(payload.action_kind || 'publish_new');
    if (!accountId || !episodeKey) throw new Error('account_id and episode_key are required for outbox ack');
    const idem = String(payload.idempotency_key || '').trim() || buildPublishIdempotencyKey({ accountId, episodeKey, actionKind, leaseId: payload.lease_id, noteId: payload.note_id, liveVideoSha256: payload.live_video_sha256, liveCoverSha256: payload.live_cover_sha256, liveCopySha256: payload.live_copy_sha256 });
    const nowIso = utcNowIso(nowMs), db = openOutboxDb(this.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.prepare(`INSERT INTO outbox_acks(idempotency_key,episode_key,account_id,action_kind,payload_json,status,attempt_count,next_retry_at,created_at,updated_at) VALUES(?,?,?,?,?,'pending',0,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`).run(idem, episodeKey, accountId, actionKind, JSON.stringify({ platform: 'xiaohongshu', worker_node: os.hostname(), ...payload, idempotency_key: idem }), nowIso, nowIso, nowIso);
        if (!db.prepare('SELECT idempotency_key FROM outbox_acks WHERE idempotency_key=?').get(idem)) throw new Error('Outbox readback verification failed');
        db.exec('COMMIT;');
      } catch (e) { db.exec('ROLLBACK;'); throw e; }
    } finally { db.close(); }
    return idem;
  }
  flushPending(opts = {}) { return this._flushQueue.add(() => withKernelFlock(`${this.dbPath}.flush.lock`, { nonBlocking: false, timeoutMs: 15_000, ownerTag: 'outbox-flush' }, () => this._flushSerial(opts))); }
  async _flushSerial({ limit = 32, ignoreRetrySchedule = false, nowMs = Date.now() } = {}) {
    const cap = Math.max(1, Number(limit) || 32), rdb = openOutboxDb(this.dbPath);
    let rows;
    try {
      rows = ignoreRetrySchedule
        ? rdb.prepare(`SELECT idempotency_key,payload_json,attempt_count FROM outbox_acks WHERE status='pending' ORDER BY created_at ASC LIMIT ?`).all(cap)
        : rdb.prepare(`SELECT idempotency_key,payload_json,attempt_count FROM outbox_acks WHERE status='pending' AND next_retry_at<=? ORDER BY created_at ASC LIMIT ?`).all(utcNowIso(nowMs), cap);
    } finally { rdb.close(); }
    let delivered = 0, deferred = 0, rejected = 0;
    for (const row of rows) {
      const idem = row.idempotency_key, attempts = Number(row.attempt_count || 0) + 1;
      let httpStatus = null, errMsg = null, nextStatus = 'pending';
      if (!this.client.configured) errMsg = 'state_api_url_or_token_unconfigured';
      else {
        try {
          const res = await this.client.requestJson('POST', '/v1/live-bindings/ack', JSON.parse(row.payload_json), { idempotencyKey: idem });
          httpStatus = res.status;
          if (res.status === 200 && res.body?.ok) nextStatus = 'delivered';
          else if ((res.status === 400 || res.status === 409) && !String(res.body?.error || '').includes('episode_not_found')) { nextStatus = 'rejected_permanent'; errMsg = String(res.body?.error || `http_${res.status}`); }
          else errMsg = String(res.body?.error || `http_${res.status}`);
        } catch (e) { errMsg = `transport_error:${e?.message ?? String(e)}`; }
      }
      const updNow = utcNowIso(), base = BACKOFF_SCHEDULE_SEC[Math.min(attempts - 1, BACKOFF_SCHEDULE_SEC.length - 1)];
      const nextRetry = isoPlusSeconds(updNow, base + Math.round(base * Math.random() * 0.2));
      const wdb = openOutboxDb(this.dbPath);
      try {
        wdb.exec('BEGIN IMMEDIATE;');
        try {
          wdb.prepare(`UPDATE outbox_acks SET status=CASE WHEN status IN('delivered','rejected_permanent') THEN status ELSE ? END,attempt_count=?,next_retry_at=?,last_http_status=?,last_error=?,delivered_at=CASE WHEN ?='delivered' AND delivered_at IS NULL THEN ? ELSE delivered_at END,updated_at=? WHERE idempotency_key=? AND status='pending'`).run(nextStatus, attempts, nextRetry, httpStatus, errMsg, nextStatus, updNow, updNow, idem);
          wdb.exec('COMMIT;');
        } catch (e) { wdb.exec('ROLLBACK;'); throw e; }
      } finally { wdb.close(); }
      if (nextStatus === 'delivered') delivered += 1; else if (nextStatus === 'rejected_permanent') rejected += 1; else deferred += 1;
    }
    return { checked: rows.length, delivered, deferred, rejected };
  }
  async enqueueAndFlush(payload, { nowMs = Date.now() } = {}) { return { idempotencyKey: this.enqueueAck(payload, { nowMs }), ...(await this.flushPending({ limit: 16, ignoreRetrySchedule: true, nowMs })) }; }
  pendingCount() {
    const db = openOutboxDb(this.dbPath, true);
    if (!db) return 0;
    try { return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox_acks'").get() ? Number(db.prepare("SELECT COUNT(*) AS cnt FROM outbox_acks WHERE status='pending'").get()?.cnt || 0) : 0; }
    finally { db.close(); }
  }
}

export class LocalQueueTaskProvider {
  constructor({ queueFile, receiptsFile = null } = {}) {
    if (!queueFile) throw new Error('--queue-file is required for local-queue TaskProvider');
    this.kind = 'local-queue'; this.queueFile = path.resolve(queueFile);
    this.receiptsFile = receiptsFile ? path.resolve(receiptsFile) : path.join(path.dirname(this.queueFile), 'local-queue-receipts.json');
    this._watermark = { mtimeMs: -1, size: -1, items: [] };
  }
  async pollEligibleTasks({ accountFilter = null } = {}) {
    let st; try { st = await fsp.stat(this.queueFile); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    if (st.mtimeMs !== this._watermark.mtimeMs || st.size !== this._watermark.size) {
      const doc = JSON.parse(await fsp.readFile(this.queueFile, 'utf8'));
      this._watermark = { mtimeMs: st.mtimeMs, size: st.size, items: Array.isArray(doc) ? doc : (Array.isArray(doc?.items) ? doc.items : []) };
    }
    const done = new Set();
    try { for (const r of JSON.parse(await fsp.readFile(this.receiptsFile, 'utf8'))?.receipts || []) if (r?.episodeKey && r.status === 'completed') done.add(r.episodeKey); } catch {}
    return this._watermark.items.filter((it) => it && !['verified', 'completed'].includes(it.status)).map((it, i) => ({
      episodeKey: String(it.episodeKey || it.id || `local:${it.account || 'default'}:${i}`), accountId: String(it.accountId || it.account || 'default'),
      alias: String(it.alias || it.account || 'default'), actionKind: String(it.kind || it.actionKind || 'publish_new'),
      packagePath: it.packagePath ? path.resolve(path.dirname(this.queueFile), it.packagePath) : null, complianceProfile: String(it.complianceProfile || 'general'),
      inputDigest: String(it.inputDigest || 'local-digest-v1'), title: it.title || '', body: it.body || '', topics: Array.isArray(it.topics) ? it.topics : [],
    })).filter((t) => !done.has(t.episodeKey) && (!accountFilter || accountFilter.includes(t.accountId) || accountFilter.includes(t.alias)));
  }
  async acknowledgeTask(task, receipt) {
    let doc = { schema: 'rednote.local_queue_receipts.v1', updatedAt: utcNowIso(), receipts: [] };
    try { doc = JSON.parse(await fsp.readFile(this.receiptsFile, 'utf8')); if (!Array.isArray(doc.receipts)) doc.receipts = []; } catch {}
    doc.updatedAt = utcNowIso();
    doc.receipts = [...doc.receipts.filter((r) => r.episodeKey !== task.episodeKey), { episodeKey: task.episodeKey, accountId: task.accountId, actionKind: task.actionKind, ...receipt, ackedAt: doc.updatedAt }];
    await atomicWriteJsonFile(this.receiptsFile, doc);
    return { ok: true, provider: 'local-queue', receiptsFile: this.receiptsFile };
  }
}

export class MatrixHttpTaskProvider {
  constructor({ apiUrl = null, artifactGatewayUrl = null, bearerToken = null, outboxDbPath = null, stageRoot = '/tmp/opl-publish-stage', workerNode = os.hostname(), fetchImpl = globalThis.fetch } = {}) {
    this.kind = 'matrix-http'; this.workerNode = workerNode;
    this.client = new StateHubHttpClient({ apiUrl, bearerToken, fetchImpl });
    this.outbox = new TransactionalOutbox({ dbPath: outboxDbPath, client: this.client });
    this.artifacts = new ArtifactGatewayClient({ gatewayUrl: artifactGatewayUrl, stateApiUrl: this.client.apiUrl, bearerToken: this.client.bearerToken, stageRoot, fetchImpl });
  }
  async fetchDashboardSnapshot() {
    if (!this.client.apiUrl) return null;
    const r = await this.client.requestJson('GET', '/v1/dashboard-snapshot', null, { auth: Boolean(this.client.bearerToken) });
    return r.status === 200 ? r.body : null;
  }
  async claimPublishLeases({ accountId = null, actionKinds = DEFAULT_PUBLISHER_ACTION_KINDS, capabilities = ['xhs_chrome', 'publisher'], maxItems = 1, ttlSec = 600 } = {}) {
    if (!this.client.configured) return [];
    const r = await this.client.requestJson('POST', '/v1/leases/claim', { worker_node: this.workerNode, role: 'publisher', action_kinds: actionKinds?.length ? actionKinds : [...DEFAULT_PUBLISHER_ACTION_KINDS], capabilities, max_items: Math.max(1, Math.min(8, Number(maxItems) || 1)), ttl_sec: Math.max(60, Number(ttlSec) || 600), worker_pid: process.pid, ...(accountId ? { account_id: String(accountId) } : {}) });
    return r.status !== 200 ? [] : (Array.isArray(r.body?.leases) ? r.body.leases : (r.body?.claimed && r.body?.lease ? [r.body.lease] : []));
  }
  async claimNextPublishLease(opts = {}) { return (await this.claimPublishLeases({ ...opts, maxItems: 1 }))[0] || null; }
  async peekPublishLeases({ accountId = null, actionKinds = DEFAULT_PUBLISHER_ACTION_KINDS, limit = 2 } = {}) {
    if (!this.client.configured) return [];
    try {
      const qs = new URLSearchParams({ limit: String(Math.max(1, Math.min(8, Number(limit) || 2))), ...(accountId ? { account_id: String(accountId) } : {}), ...(actionKinds?.length ? { action_kinds: actionKinds.join(',') } : {}) });
      const r = await this.client.requestJson('GET', `/v1/leases/peek?${qs}`, null, { timeoutMs: 4000 });
      return r.status === 200 && Array.isArray(r.body?.leases) ? r.body.leases : [];
    } catch { return []; }
  }
  async _leasePost(endpoint, leaseId, claimToken, extra) {
    if (!this.client.configured || !leaseId || !claimToken) return { ok: false };
    const r = await this.client.requestJson('POST', endpoint, { lease_id: String(leaseId), claim_token: String(claimToken), ...extra });
    return { ok: r.status === 200 && Boolean(r.body?.ok), status: r.status, body: r.body };
  }
  heartbeatLease(leaseId, claimToken, { extendSec = 300 } = {}) { return this._leasePost('/v1/leases/heartbeat', leaseId, claimToken, { extend_sec: Math.max(60, Number(extendSec) || 300) }); }
  releaseLease(leaseId, claimToken, { reason = 'soft_block_yield' } = {}) { return this._leasePost('/v1/leases/release', leaseId, claimToken, { reason: String(reason || '').slice(0, 240) }); }
  async reportPublishFailure(leaseId, claimToken, { episodeKey, actionKind, errorCode = 'publish_content_defect', errorDetail = '', quarantine = false, failureScope = 'deterministic' } = {}) {
    if (!this.client.configured || !leaseId || !claimToken) return { ok: false, status: 0 };
    try { return await this._leasePost('/v1/publish/fail', leaseId, claimToken, { episode_key: String(episodeKey || ''), action_kind: String(actionKind || 'publish_new'), error_code: String(errorCode || 'publish_content_defect').slice(0, 120), error_detail: String(errorDetail || '').slice(0, 2000), quarantine: Boolean(quarantine), failure_scope: String(failureScope || 'deterministic'), worker_node: this.workerNode }); }
    catch { return { ok: false, status: 0 }; }
  }
  acknowledgeTask(task, receipt) {
    const actionKind = String(task.actionKind || 'publish_new');
    const keepPubAt = !receipt.publishedAt && (receipt.preservePublishedAt === true || receipt.editCapLocked === true || receipt.editCapReviewRequired === true || ['swap_video', 'swap_cover', 'swap_copy', 'swap_carousel'].includes(actionKind));
    return this.outbox.enqueueAndFlush({
      ...(task.leaseId ? { lease_id: task.leaseId } : {}), ...(task.claimToken ? { claim_token: task.claimToken } : {}), ...(receipt.idempotencyKey ? { idempotency_key: String(receipt.idempotencyKey) } : {}),
      episode_key: task.episodeKey, account_id: task.accountId, action_kind: actionKind, live_state: receipt.liveState || 'published', note_id: receipt.noteId || null,
      live_video_sha256: receipt.liveVideoSha256 || null, live_cover_sha256: receipt.liveCoverSha256 || null,
      ...(receipt.liveCopySha256 ? { live_copy_sha256: receipt.liveCopySha256 } : {}), ...(receipt.liveCoverSsim != null ? { live_cover_ssim: Number(receipt.liveCoverSsim) } : {}),
      ...(typeof receipt.editCapLocked === 'boolean' ? { edit_cap_locked: receipt.editCapLocked } : {}), ...(receipt.editCapWaivedSha256 !== undefined ? { edit_cap_waived_sha256: receipt.editCapWaivedSha256 } : {}),
      ...(typeof receipt.editCapReviewRequired === 'boolean' ? { edit_cap_review_required: receipt.editCapReviewRequired } : {}),
      ...(receipt.deleteOrigin ? { delete_origin: String(receipt.deleteOrigin) } : {}), ...(receipt.takedownReason ? { takedown_reason: String(receipt.takedownReason) } : {}),
      replaces_note_id: receipt.replacesNoteId || null, ...(!keepPubAt ? { published_at: receipt.publishedAt || utcNowIso() } : {}),
    });
  }
  async pushMetricsSnapshot({ accountId, platform = 'xiaohongshu', snapshot }) {
    if (!this.client.configured || !accountId || !snapshot || typeof snapshot !== 'object') return { ok: false, status: 0 };
    try { const r = await this.client.requestJson('POST', '/v1/metrics/snapshot', { account_id: String(accountId).trim(), platform: String(platform || 'xiaohongshu').trim(), snapshot }, { timeoutMs: 15_000 }); return { ok: r.status === 200 && Boolean(r.body?.ok), status: r.status, body: r.body }; }
    catch { return { ok: false, status: 0 }; }
  }
}
