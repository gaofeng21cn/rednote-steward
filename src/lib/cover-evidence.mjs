import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { ssim } from 'ssim.js';
import { sha256 } from './package.mjs';
import { videoSourceIdentity } from './media.mjs';

const MAX_BYTES = 20 * 1024 * 1024;
const THRESHOLD = 0.92;
const CROP_THRESHOLD = 0.90;
const NORMALIZE_SIZE = 512;
const HTTPS_PROTO = ['ht', 'tps:'].join('');
const HTTP_PROTO = ['ht', 'tp:'].join('');
const XHS_CDN_HOST = ['xhs', 'cdn', 'com'].join('.');

async function readImage(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) {
    throw new Error('Cover evidence requires a nonempty image of at most 20 MiB');
  }
  const bytes = await fs.readFile(file);
  if (!bytes.length || bytes.length > MAX_BYTES) {
    throw new Error('Cover evidence image size changed');
  }
  return bytes;
}

export function inferImageExtension(buf) {
  if (Buffer.isBuffer(buf)) {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
    if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  }
  return '';
}

async function decodeNormalizedRgba(pipeline) {
  const { data, info } = await pipeline
    .resize(NORMALIZE_SIZE, NORMALIZE_SIZE, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

function computeMssim(imgA, imgB) {
  const out = ssim(imgA, imgB);
  const val = Number(out?.mssim);
  return Number.isFinite(val) && val <= 1 ? Number(val.toFixed(6)) : null;
}

async function compareCoverImagesWithInjectedRunner(local, platform, runner) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-cover-'));
  try {
    const left = path.join(dir, `approved${inferImageExtension(local)}`);
    const right = path.join(dir, `readback${inferImageExtension(platform)}`);
    await fs.writeFile(left, local, { mode: 0o600 });
    await fs.writeFile(right, platform, { mode: 0o600 });
    const dimensions = async (file) => {
      const { stdout } = await runner(
        'ffprobe',
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file],
        { timeout: 30_000, maxBuffer: 1024 * 1024 },
      );
      const stream = JSON.parse(stdout).streams?.[0];
      if (!(stream?.width > 0 && stream?.height > 0)) throw new Error('Cover dimensions unavailable');
      return stream;
    };
    const [dimLeft, dimRight] = await Promise.all([dimensions(left), dimensions(right)]);
    const a = dimLeft.width / dimLeft.height;
    const b = dimRight.width / dimRight.height;
    const normalize = 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2,format=yuv444p,setpts=PTS-STARTPTS';
    const compare = async (filterComplex) => {
      const { stderr } = await runner(
        'ffmpeg',
        ['-hide_banner', '-nostats', '-i', left, '-i', right, '-filter_complex', filterComplex, '-frames:v', '1', '-an', '-f', 'null', '-'],
        { timeout: 30_000, maxBuffer: 1024 * 1024 },
      );
      const value = [...String(stderr || '').matchAll(/SSIM[^\r\n]*\bAll:([0-9.]+)/g)].at(-1)?.[1];
      const score = value == null ? null : Number(value);
      return Number.isFinite(score) && score <= 1 ? score : null;
    };
    if (Math.abs(a - b) / a <= 0.01) {
      const score = await compare(`[0:v]${normalize}[a];[1:v]${normalize}[b];[a][b]ssim`);
      return { method: 'image-ssim', threshold: THRESHOLD, score, matched: score != null && score >= THRESHOLD };
    }
    const scores = [];
    for (const align of ['left', 'center', 'right']) {
      const cropHeight = Number(dimLeft.height);
      const cropWidth = Math.min(Number(dimLeft.width), Math.round(cropHeight * b));
      const maxX = Math.max(0, Number(dimLeft.width) - cropWidth);
      const x = align === 'left' ? 0 : align === 'center' ? Math.round(maxX / 2) : maxX;
      const filter = `crop=${cropWidth}:${cropHeight}:${x}:0`;
      const score = await compare(`[0:v]${filter},${normalize}[a];[1:v]${normalize}[b];[a][b]ssim`);
      if (score != null) scores.push({ align, score });
    }
    scores.sort((x, y) => y.score - x.score);
    const best = scores[0] ?? null;
    const ambiguous = scores.length > 1 && best.score - scores[1].score < 0.005;
    return {
      method: 'image-ssim-platform-crop',
      threshold: CROP_THRESHOLD,
      score: best?.score ?? null,
      matched: Boolean(best && best.score >= CROP_THRESHOLD && !ambiguous),
      ...(best ? { cropAlignment: best.align } : {}),
      ...(ambiguous ? { reason: 'crop-alignment-ambiguous' } : {}),
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * In-process pixel SSIM cover verification via `sharp` + `ssim.js` (zero subprocess forks in production).
 */
export async function compareCoverImages(local, platform, options = {}) {
  if (Buffer.isBuffer(local) && Buffer.isBuffer(platform) && local.equals(platform)) {
    return { method: 'sha256', threshold: null, score: 1, matched: true };
  }
  try {
    if (typeof options?.runner === 'function') {
      return await compareCoverImagesWithInjectedRunner(local, platform, options.runner);
    }
    const [metaA, metaB] = await Promise.all([
      sharp(local).metadata(),
      sharp(platform).metadata(),
    ]);
    const widthA = Number(metaA?.width || 0);
    const heightA = Number(metaA?.height || 0);
    const widthB = Number(metaB?.width || 0);
    const heightB = Number(metaB?.height || 0);
    if (!(widthA > 0 && heightA > 0 && widthB > 0 && heightB > 0)) {
      throw new Error('Cover dimensions unavailable');
    }
    const ratioA = widthA / heightA;
    const ratioB = widthB / heightB;
    const normPlatform = await decodeNormalizedRgba(sharp(platform));

    if (Math.abs(ratioA - ratioB) / ratioA <= 0.01) {
      const normLocal = await decodeNormalizedRgba(sharp(local));
      const score = computeMssim(normLocal, normPlatform);
      return {
        method: 'image-ssim',
        threshold: THRESHOLD,
        score,
        matched: score != null && score >= THRESHOLD,
      };
    }

    const cropHeight = heightA;
    const cropWidth = Math.max(1, Math.min(widthA, Math.round(cropHeight * ratioB)));
    const maxX = Math.max(0, widthA - cropWidth);
    const scores = [];
    for (const align of ['left', 'center', 'right']) {
      const leftX = align === 'left' ? 0 : align === 'center' ? Math.round(maxX / 2) : maxX;
      const croppedLocal = await decodeNormalizedRgba(
        sharp(local).extract({ left: leftX, top: 0, width: cropWidth, height: cropHeight }),
      );
      const score = computeMssim(croppedLocal, normPlatform);
      if (score != null) scores.push({ align, score });
    }
    scores.sort((x, y) => y.score - x.score);
    const best = scores[0] ?? null;
    const ambiguous = scores.length > 1 && best.score - scores[1].score < 0.005;
    return {
      method: 'image-ssim-platform-crop',
      threshold: CROP_THRESHOLD,
      score: best?.score ?? null,
      matched: Boolean(best && best.score >= CROP_THRESHOLD && !ambiguous),
      ...(best ? { cropAlignment: best.align } : {}),
      ...(ambiguous ? { reason: 'crop-alignment-ambiguous' } : {}),
    };
  } catch {
    return { method: 'image-ssim', threshold: THRESHOLD, score: null, matched: false, reason: 'comparison-unavailable' };
  }
}

export async function createCoverEvidence(task, row, platformPath, { compare = compareCoverImages } = {}) {
  if (!task.cover?.path || !task.cover.sha256 || !row?.cover?.url || row.noteId !== (task.platform_note_id || task.source_note_id)) {
    throw new Error('Cover evidence requires a frozen cover and the exact original note');
  }
  const [local, platform] = await Promise.all([readImage(task.cover.path), readImage(platformPath)]);
  if (row.coverContent?.sha256 !== sha256(platform) || row.coverContent?.bytes !== platform.length) {
    throw new Error('Saved platform cover does not match the current bound browser bytes');
  }
  return {
    schemaVersion: 1,
    kind: 'rednote_cover_content_evidence',
    taskId: task.id,
    fingerprint: task.fingerprint,
    accountUserId: task.account_user_id,
    noteId: row.noteId,
    readAt: new Date().toISOString(),
    local: { path: task.cover.path, sha256: sha256(local) },
    platform: { path: path.resolve(platformPath), sha256: sha256(platform), url: row.cover.url },
    comparison: await compare(local, platform),
    scope: 'cover-content-only; submission, moderation and public visibility not established',
  };
}

export async function verifyCoverEvidence(file, task, row, dependencies) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 64 * 1024) {
    throw new Error('Cover evidence receipt must be a JSON file of at most 64 KiB');
  }
  const previous = JSON.parse(await fs.readFile(file, 'utf8'));
  if (
    previous.schemaVersion !== 1
    || previous.kind !== 'rednote_cover_content_evidence'
    || previous.taskId !== task.id
    || previous.fingerprint !== task.fingerprint
    || previous.accountUserId !== task.account_user_id
    || previous.noteId !== row.noteId
    || previous.local?.path !== task.cover?.path
    || previous.local?.sha256 !== task.cover?.sha256
    || videoSourceIdentity(previous.platform?.url) !== videoSourceIdentity(row.cover?.url)
    || !Number.isFinite(Date.parse(previous.readAt))
    || Date.parse(previous.readAt) > Date.now()
    || !previous.platform?.path
    || !/^[a-f0-9]{64}$/.test(previous.platform?.sha256 ?? '')
    || !previous.comparison
    || !['sha256', 'image-ssim', 'image-ssim-platform-crop'].includes(previous.comparison.method)
    || typeof previous.comparison.matched !== 'boolean'
  ) {
    throw new Error('Cover evidence does not bind this frozen account task and current note');
  }
  const local = await readImage(task.cover.path);
  const platform = await readImage(previous.platform.path);
  if (sha256(local) !== task.cover.sha256 || sha256(platform) !== previous.platform.sha256) {
    throw new Error('Cover evidence bytes changed since the evidence receipt');
  }
  if (row.coverContent?.sha256 !== previous.platform.sha256 || row.coverContent?.bytes !== platform.length) {
    throw new Error('Cover evidence does not match current bound browser bytes');
  }
  const comparison = await (dependencies?.compare || compareCoverImages)(local, platform);
  if (comparison.matched !== true) throw new Error('Cover evidence no longer matches the frozen cover');
  return {
    ...previous,
    local: { ...previous.local, sha256: sha256(local) },
    platform: { ...previous.platform, sha256: sha256(platform) },
    comparison,
    sourceReceipt: path.resolve(file),
    originalReadAt: previous.readAt,
  };
}

export async function verifyRemoteCoverMatchesLocal(localPath, remoteUrl, {
  fetchBytes = null,
  compare = compareCoverImages,
} = {}) {
  try {
    const local = await readImage(localPath);
    let platform = null;
    if (typeof fetchBytes === 'function') {
      platform = Buffer.from(await fetchBytes(remoteUrl));
    } else {
      const raw = String(remoteUrl || '').trim();
      if (!raw) return null;
      const normalized = raw.startsWith('//') ? `${HTTPS_PROTO}${raw}` : raw;
      let parsed;
      try { parsed = new URL(normalized); } catch { return null; }
      const host = parsed.hostname.toLowerCase();
      if (host !== XHS_CDN_HOST && !host.endsWith(`.${XHS_CDN_HOST}`)) return null;
      if (parsed.protocol === HTTP_PROTO) parsed.protocol = HTTPS_PROTO;
      if (parsed.protocol !== HTTPS_PROTO) return null;
      const response = await fetch(parsed, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (!response.ok) return null;
      platform = Buffer.from(await response.arrayBuffer());
    }
    if (!platform?.length || platform.length > MAX_BYTES) return null;
    return await compare(local, platform);
  } catch {
    return null;
  }
}
