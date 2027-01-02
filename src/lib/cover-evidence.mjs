import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { ssim } from 'ssim.js';
import { sha256 } from './package.mjs';
import { videoSourceIdentity } from './media.mjs';

const MAX_BYTES = 20 * 1024 * 1024, THRESHOLD = 0.92, CROP_THRESHOLD = 0.90, NORMALIZE_SIZE = 512;
const HTTPS_PROTO = ['ht', 'tps:'].join(''), HTTP_PROTO = ['ht', 'tp:'].join(''), XHS_CDN_HOST = ['xhs', 'cdn', 'com'].join('.');

async function readImage(file) {
  const st = await fs.stat(file);
  if (!st.isFile() || !st.size || st.size > MAX_BYTES) throw new Error('Cover evidence requires a nonempty image of at most 20 MiB');
  const buf = await fs.readFile(file);
  if (!buf.length || buf.length > MAX_BYTES) throw new Error('Cover evidence image size changed');
  return buf;
}

export function inferImageExtension(buf) {
  if (!Buffer.isBuffer(buf)) return '';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8' ? '.gif' : '';
}

const decodeNorm = async (pipeline) => {
  const { data, info } = await pipeline.resize(NORMALIZE_SIZE, NORMALIZE_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 1 } }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height };
};
const scoreFrom = (v) => (Number.isFinite(v) && v <= 1 ? Number(v.toFixed(6)) : null);
const cropResult = (scores) => {
  scores.sort((a, b) => b.score - a.score);
  const best = scores[0] ?? null, ambig = scores.length > 1 && best.score - scores[1].score < 0.005;
  return { method: 'image-ssim-platform-crop', threshold: CROP_THRESHOLD, score: best?.score ?? null, matched: Boolean(best && best.score >= CROP_THRESHOLD && !ambig), ...(best ? { cropAlignment: best.align } : {}), ...(ambig ? { reason: 'crop-alignment-ambiguous' } : {}) };
};

async function compareViaRunner(local, platform, runner) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-cover-'));
  try {
    const left = path.join(dir, `approved${inferImageExtension(local)}`), right = path.join(dir, `readback${inferImageExtension(platform)}`);
    await Promise.all([fs.writeFile(left, local, { mode: 0o600 }), fs.writeFile(right, platform, { mode: 0o600 })]);
    const dims = async (f) => {
      const s = JSON.parse((await runner('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', f], { timeout: 30_000, maxBuffer: 1024 * 1024 })).stdout).streams?.[0];
      if (!(s?.width > 0 && s?.height > 0)) throw new Error('Cover dimensions unavailable');
      return s;
    };
    const [dA, dB] = await Promise.all([dims(left), dims(right)]);
    const norm = 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2,format=yuv444p,setpts=PTS-STARTPTS';
    const cmp = async (fc) => {
      const { stderr } = await runner('ffmpeg', ['-hide_banner', '-nostats', '-i', left, '-i', right, '-filter_complex', fc, '-frames:v', '1', '-an', '-f', 'null', '-'], { timeout: 30_000, maxBuffer: 1024 * 1024 });
      const raw = [...String(stderr || '').matchAll(/SSIM[^\r\n]*\bAll:([0-9.]+)/g)].at(-1)?.[1];
      return raw == null ? null : scoreFrom(Number(raw));
    };
    const rA = dA.width / dA.height, rB = dB.width / dB.height;
    if (Math.abs(rA - rB) / rA <= 0.01) {
      const score = await cmp(`[0:v]${norm}[a];[1:v]${norm}[b];[a][b]ssim`);
      return { method: 'image-ssim', threshold: THRESHOLD, score, matched: score != null && score >= THRESHOLD };
    }
    const cw = Math.min(dA.width, Math.round(dA.height * rB)), maxX = Math.max(0, dA.width - cw), scores = [];
    for (const align of ['left', 'center', 'right']) {
      const sc = await cmp(`[0:v]crop=${cw}:${dA.height}:${align === 'left' ? 0 : align === 'center' ? Math.round(maxX / 2) : maxX}:0,${norm}[a];[1:v]${norm}[b];[a][b]ssim`);
      if (sc != null) scores.push({ align, score: sc });
    }
    return cropResult(scores);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

export async function compareCoverImages(local, platform, options = {}) {
  if (Buffer.isBuffer(local) && Buffer.isBuffer(platform) && local.equals(platform)) return { method: 'sha256', threshold: null, score: 1, matched: true };
  try {
    if (typeof options?.runner === 'function') return await compareViaRunner(local, platform, options.runner);
    const [mA, mB] = await Promise.all([sharp(local).metadata(), sharp(platform).metadata()]);
    const wA = Number(mA?.width || 0), hA = Number(mA?.height || 0), wB = Number(mB?.width || 0), hB = Number(mB?.height || 0);
    if (!(wA > 0 && hA > 0 && wB > 0 && hB > 0)) throw new Error('Cover dimensions unavailable');
    const rA = wA / hA, rB = wB / hB, normP = await decodeNorm(sharp(platform));
    if (Math.abs(rA - rB) / rA <= 0.01) {
      const score = scoreFrom(Number(ssim(await decodeNorm(sharp(local)), normP)?.mssim));
      return { method: 'image-ssim', threshold: THRESHOLD, score, matched: score != null && score >= THRESHOLD };
    }
    const cw = Math.max(1, Math.min(wA, Math.round(hA * rB))), maxX = Math.max(0, wA - cw), scores = [];
    for (const align of ['left', 'center', 'right']) {
      const score = scoreFrom(Number(ssim(await decodeNorm(sharp(local).extract({ left: align === 'left' ? 0 : align === 'center' ? Math.round(maxX / 2) : maxX, top: 0, width: cw, height: hA })), normP)?.mssim));
      if (score != null) scores.push({ align, score });
    }
    return cropResult(scores);
  } catch { return { method: 'image-ssim', threshold: THRESHOLD, score: null, matched: false, reason: 'comparison-unavailable' }; }
}

export async function createCoverEvidence(task, row, platformPath, { compare = compareCoverImages } = {}) {
  if (!task.cover?.path || !task.cover.sha256 || !row?.cover?.url || row.noteId !== (task.platform_note_id || task.source_note_id)) throw new Error('Cover evidence requires a frozen cover and the exact original note');
  const [local, platform] = await Promise.all([readImage(task.cover.path), readImage(platformPath)]);
  if (row.coverContent?.sha256 !== sha256(platform) || row.coverContent?.bytes !== platform.length) throw new Error('Saved platform cover does not match the current bound browser bytes');
  return {
    schemaVersion: 1, kind: 'rednote_cover_content_evidence', taskId: task.id, fingerprint: task.fingerprint,
    accountUserId: task.account_user_id, noteId: row.noteId, readAt: new Date().toISOString(),
    local: { path: task.cover.path, sha256: sha256(local) }, platform: { path: path.resolve(platformPath), sha256: sha256(platform), url: row.cover.url },
    comparison: await compare(local, platform), scope: 'cover-content-only; submission, moderation and public visibility not established',
  };
}

export async function verifyCoverEvidence(file, task, row, deps) {
  const st = await fs.stat(file);
  if (!st.isFile() || st.size > 64 * 1024) throw new Error('Cover evidence receipt must be a JSON file of at most 64 KiB');
  const prev = JSON.parse(await fs.readFile(file, 'utf8'));
  const valid = prev.schemaVersion === 1 && prev.kind === 'rednote_cover_content_evidence' && prev.taskId === task.id && prev.fingerprint === task.fingerprint
    && prev.accountUserId === task.account_user_id && prev.noteId === row.noteId && prev.local?.path === task.cover?.path && prev.local?.sha256 === task.cover?.sha256
    && videoSourceIdentity(prev.platform?.url) === videoSourceIdentity(row.cover?.url) && Number.isFinite(Date.parse(prev.readAt)) && Date.parse(prev.readAt) <= Date.now()
    && prev.platform?.path && /^[a-f0-9]{64}$/.test(prev.platform?.sha256 ?? '') && prev.comparison
    && ['sha256', 'image-ssim', 'image-ssim-platform-crop'].includes(prev.comparison.method) && typeof prev.comparison.matched === 'boolean';
  if (!valid) throw new Error('Cover evidence does not bind this frozen account task and current note');
  const [local, platform] = await Promise.all([readImage(task.cover.path), readImage(prev.platform.path)]);
  if (sha256(local) !== task.cover.sha256 || sha256(platform) !== prev.platform.sha256) throw new Error('Cover evidence bytes changed since the evidence receipt');
  if (row.coverContent?.sha256 !== prev.platform.sha256 || row.coverContent?.bytes !== platform.length) throw new Error('Cover evidence does not match current bound browser bytes');
  const comparison = await (deps?.compare || compareCoverImages)(local, platform);
  if (comparison.matched !== true) throw new Error('Cover evidence no longer matches the frozen cover');
  return { ...prev, local: { ...prev.local, sha256: sha256(local) }, platform: { ...prev.platform, sha256: sha256(platform) }, comparison, sourceReceipt: path.resolve(file), originalReadAt: prev.readAt };
}

export async function verifyRemoteCoverMatchesLocal(localPath, remoteUrl, { fetchBytes = null, compare = compareCoverImages } = {}) {
  try {
    const local = await readImage(localPath);
    let platform = null;
    if (typeof fetchBytes === 'function') platform = Buffer.from(await fetchBytes(remoteUrl));
    else {
      const raw = String(remoteUrl || '').trim();
      if (!raw) return null;
      let parsed; try { parsed = new URL(raw.startsWith('//') ? `${HTTPS_PROTO}${raw}` : raw); } catch { return null; }
      const host = parsed.hostname.toLowerCase();
      if (host !== XHS_CDN_HOST && !host.endsWith(`.${XHS_CDN_HOST}`)) return null;
      if (parsed.protocol === HTTP_PROTO) parsed.protocol = HTTPS_PROTO;
      if (parsed.protocol !== HTTPS_PROTO) return null;
      const resp = await fetch(parsed, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (!resp.ok) return null;
      platform = Buffer.from(await resp.arrayBuffer());
    }
    return platform?.length && platform.length <= MAX_BYTES ? await compare(local, platform) : null;
  } catch { return null; }
}
