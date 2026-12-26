/**
 * Creator-center image/video publishing through OpenCLI Browser Bridge.
 * The DOM upload and component-submit approach follows OpenCLI 1.8.5
 * (Apache-2.0). This command adds a shared readback contract and one-submit
 * semantics. Video/cover controls are capability-checked before submission.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { attachFiles, applyCover, readCoverPreviewSource, verifyCoverPreview } from './cover-editor.mjs';
import { applyDeclarations, hydrateOriginalStatementPermission, validateDeclarations } from './declarations.mjs';
import { emitProgress } from '../../../src/lib/progress.mjs';
import { assertCreatorLocation } from './page-check.mjs';
export { attachFiles, applyCover, readCoverPreviewSource, verifyCoverPreview } from './cover-editor.mjs';
import {
  validateTitle, validateBody, validateTopics, validateImages,
  waitFor, waitForEditor, readEditor, fillTitle, fillBody, replaceTopics,
  normalizeForComparison, sameTopics, IMAGE_INPUT_SELECTOR,
} from './editor-helpers.mjs';
import { ensureLockFreePage } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

const VIDEO_INPUT = 'input[type="file"][accept*="video"], input[type="file"][accept*=".mp4"], input[type="file"][accept*=".mov"]';
const PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?from=menu_left';

export function validatePublishInput(kwargs) {
  const title = validateTitle(kwargs.title);
  const body = validateBody(kwargs.content);
  const topics = validateTopics(kwargs.topics);
  const requiredTopics = kwargs['required-topics'] === '__none__'
    ? []
    : (kwargs['required-topics'] ? validateTopics(kwargs['required-topics']) : null);
  const images = validateImages(kwargs.images);
  const video = kwargs.video ? path.resolve(String(kwargs.video)) : null;
  const cover = kwargs.cover ? path.resolve(String(kwargs.cover)) : null;
  if (Boolean(video) === Boolean(images.length)) throw new ArgumentError('Supply either --images or --video');
  if (cover && !video) throw new ArgumentError('--cover belongs to a video package');
  if (video && (!fs.existsSync(video) || !fs.statSync(video).isFile())) throw new ArgumentError('Video file not found');
  if (video && !['.mp4', '.mov', '.m4v', '.webm'].includes(path.extname(video).toLowerCase())) throw new ArgumentError('Use an MP4, MOV, M4V or WebM video');
  if (cover) validateImages(cover);
  const timeoutSeconds = Number(kwargs['upload-timeout'] ?? 600);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600) throw new ArgumentError('upload-timeout must be 10–3600 seconds');
  const coverTimeoutSeconds = Number(kwargs['cover-timeout'] ?? process.env.XHS_OPS_COVER_TIMEOUT ?? 120);
  if (!Number.isInteger(coverTimeoutSeconds) || coverTimeoutSeconds < 10 || coverTimeoutSeconds > 900) {
    throw new ArgumentError('cover-timeout must be 10–900 seconds');
  }
  const prepareOnly = kwargs['prepare-only'] === true || kwargs['prepare-only'] === 'true';
  return { title, body, topics, requiredTopics, images, video, cover, declarations: validateDeclarations(kwargs),
    prepareOnly, timeoutMs: timeoutSeconds * 1000, coverTimeoutMs: coverTimeoutSeconds * 1000 };
}

export async function selectPublishSurface(page, kind) {
  await page.goto(`${PUBLISH_URL}&target=${kind}`);
  await ensureLockFreePage(page);
  await hydrateOriginalStatementPermission(page);
  await page.wait({ time: 1 });
  await hydrateOriginalStatementPermission(page);
  const url = String(await page.evaluate('location.href'));
  assertCreatorLocation(url);
  const selector = kind === 'video' ? VIDEO_INPUT : IMAGE_INPUT_SELECTOR;
  if (!await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) {
    const label = kind === 'video' ? '上传视频' : '上传图文';
    await waitFor(page, async () => Boolean(await page.evaluate(`((selector, label) => {
      if (document.querySelector(selector)) return true;
      const isVis = el => {
        if (!el) return false;
        if (typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
          if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          return true;
        }
        return el.offsetParent !== null;
      };
      const elements = Array.from(document.querySelectorAll('[role="tab"], .creator-tab, .tab, button'));
      const target = elements.find(el => isVis(el) && (el.innerText || '').trim() === label);
      if (!target) return false;
      target.click();
      return true;
    })(${JSON.stringify(selector)}, ${JSON.stringify(label)})`)), 15_000, 400, `${kind} publish tab`);
  }
  await waitFor(page, async () => Boolean(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)), 15_000, 400, `${kind} file input`);
  await hydrateOriginalStatementPermission(page);
  return selector;
}

export function uploadStateScript(filename = '') {
  return `(filename => {
    const visible = el => Boolean(el && el.offsetParent !== null);
    const errors = Array.from(document.querySelectorAll('[class*="upload"][class*="error"], [class*="upload"] [class*="error"]')).filter(visible).map(el => (el.innerText || '').trim()).filter(Boolean);
    const progress = Array.from(document.querySelectorAll('[class*="uploading"], [class*="upload"][class*="progress"], [class*="transcoding"]'))
      .filter(visible).map(el => ({ className: String(el.className), text: (el.innerText || '').trim().slice(0, 100) }));
    const pending = progress.length > 0;
    const videos = Array.from(document.querySelectorAll('video'));
    const sourceOf = video => video.currentSrc || video.src || video.querySelector('source')?.src || '';
    const playable = v => /^(https?:|blob:)/.test(sourceOf(v)) && v.readyState > 0
      && Number.isFinite(v.duration) && v.duration > 0;
    const video = videos.find(v => playable(v) && /^https?:/.test(sourceOf(v)))
      || videos.find(playable)
      || videos.find(v => /^(https?:|blob:)/.test(sourceOf(v)));
    const uploadErrors = (document.body?.innerText || '').match(/(?:视频)?(?:上传|转码|处理)(?:失败|错误)/g) || [];
    const retry = !pending && filename && Array.from(document.querySelectorAll('button, span, div'))
      .find(el => visible(el) && el.childElementCount < 2 && (el.innerText || '').trim() === '重新上传');
    let uploadedFilenameShown = false;
    for (let container = retry?.parentElement, depth = 0; container && depth < 4; container = container.parentElement, depth++) {
      const lines = (container.innerText || '').split(String.fromCharCode(10)).map(line => line.trim());
      if (lines.includes('视频文件') && lines.includes(filename)) {
        uploadedFilenameShown = true;
        break;
      }
    }
    const composerReady = Boolean(uploadedFilenameShown &&
      videos.some(v => /^(https?:|blob:)/.test(sourceOf(v)) && !v.error) &&
      Array.from(document.querySelectorAll('input[placeholder*="标题"]')).some(visible) &&
      Array.from(document.querySelectorAll('.tiptap.ProseMirror')).some(visible) &&
      document.querySelector('.cover-plugin-preview'));
    return {
      pending,
      progress,
      errors: [...new Set([...errors, ...uploadErrors])],
      composerReady,
      imageCount: document.querySelectorAll('.img-container').length,
      videoPresent: Boolean(video),
      videoDuration: Number.isFinite(video?.duration) ? video.duration : null,
      previews: videos.map(v => ({
        scheme: sourceOf(v).split(':')[0],
        readyState: v.readyState,
        networkState: v.networkState,
        duration: Number.isFinite(v.duration) ? v.duration : null,
        error: v.error?.code,
      })),
      videoInput: Array.from(document.querySelectorAll('input[type="file"]'))
        .filter(el => /video|mp4/i.test(el.accept)).map(el => el.files?.[0]?.size ?? null),
    };
  })(${JSON.stringify(filename)})`;
}

async function waitForMedia(page, input) {
  let last;
  let previous;
  const filename = input.video ? path.basename(input.video) : '';
  try {
    await waitFor(page, async () => {
      last = await page.evaluate(uploadStateScript(filename));
      if (input.video && JSON.stringify(last) !== previous) {
        previous = JSON.stringify(last);
        console.error('Publication media:', previous);
      }
      if (last?.errors?.length) throw new CommandExecutionError(last.errors.join('; '));
      if (input.video && !last?.pending && !last?.videoPresent && !last?.composerReady &&
          last?.previews?.some(preview => preview.scheme === 'blob' && preview.readyState === 0 && !preview.error)) {
        await page.evaluate(`() => {
          const player = Array.from(document.querySelectorAll('video')).find(video =>
            (video.currentSrc || video.src || video.querySelector('source')?.src || '').startsWith('blob:') &&
            video.readyState === 0 && !video.error && !video.dataset?.stewardMetadataRequested);
          if (!player) return;
          if (player.dataset) player.dataset.stewardMetadataRequested = '1';
          player.preload = 'metadata';
          if (player.networkState <= HTMLMediaElement.NETWORK_IDLE) player.load();
        }`);
      }
      return !last?.pending && (input.video
        ? Boolean(last?.videoPresent || last?.composerReady)
        : last?.imageCount === input.images.length);
    }, input.timeoutMs, typeof page.cdp === 'function' ? 450 : 1000, 'media upload and processing');
  } catch (error) {
    if (input.video && last?.pending === false && !last.videoPresent) {
      try {
        const editorState = await page.evaluate(`() => {
          const shown = element => element && element.offsetParent !== null;
          return {
            visibility: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
            mediaLabels: (document.body?.innerText || '').split(String.fromCharCode(10)).map(text => text.trim())
              .filter(text => /^(上传成功|上传失败|重新上传|更换视频|替换视频|上传视频|视频已上传|重新选择|视频预览)$/.test(text)),
            coverEditor: Boolean(Array.from(document.querySelectorAll('.cover-plugin-preview .cover-edit-entry')).find(shown)),
            publishControls: Array.from(document.querySelectorAll('xhs-publish-btn, button')).filter(shown)
              .filter(element => /^(发布|发布笔记)$/.test((element.innerText || '').trim()))
              .map(element => ({ enabled: !element.disabled && !element.hasAttribute('disabled') &&
                element.getAttribute('aria-disabled') !== 'true' })),
          };
        }`);
        console.error('Publication composer after media timeout:', JSON.stringify(editorState));
      } catch (diagnosticError) {
        console.error('Publication composer inspection failed:', diagnosticError.message);
      }
    }
    throw error;
  }
  await waitForEditor(page);
  return last;
}

export async function submitOnce(page) {
  // Exactly one handler is selected. An exception after invocation is ambiguous,
  // so a second method or click is never attempted in the same call.
  return page.evaluate(`() => {
    const visible = el => Boolean(el && el.offsetParent !== null && el.getBoundingClientRect().width > 0);
    const names = ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish'];
    for (const host of Array.from(document.querySelectorAll('xhs-publish-btn')).filter(visible)) {
      for (const name of names) {
        if (typeof host[name] !== 'function') continue;
        if (host.disabled || host.hasAttribute('disabled') || host.getAttribute('aria-disabled') === 'true') throw new Error('Publish control is disabled');
        host[name](); return { invoked: true, via: name };
      }
    }
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(visible);
    const target = buttons.find(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && /^(发布|发布笔记)$/.test((el.innerText || '').trim()));
    if (!target) throw new Error('Publish control is unavailable');
    target.click(); return { invoked: true, via: 'button' };
  }`);
}

async function applyCustomCoverWithRetry(page, coverPath, coverTimeoutMs) {
  // Wait briefly for the platform's initial first-frame preview to populate so
  // `before !== after` never triggers while the async default frame is empty.
  const settleDeadline = Date.now() + 4_000;
  while (Date.now() < settleDeadline) {
    const initial = await readCoverPreviewSource(page);
    if (initial) break;
    await page.wait({ time: 0.4 });
  }
  try {
    return await applyCover(page, coverPath, { previewTimeoutMs: coverTimeoutMs, verifyPreview: true });
  } catch (error) {
    if (error?.code !== 'cover_preview_mismatch') throw error;
    console.error(`Cover stage: preview mismatch detected (${error.message}); retrying custom cover once before submit`);
    return await applyCover(page, coverPath, { previewTimeoutMs: coverTimeoutMs, verifyPreview: true });
  }
}

export async function publishNote(page, kwargs) {
  const input = validatePublishInput(kwargs);
  const selector = await selectPublishSurface(page, input.video ? 'video' : 'image');
  emitProgress('selected', { kind: 'publish', mediaType: input.video ? 'video' : 'image' });
  emitProgress('uploading', { mediaCount: input.video ? 1 : input.images.length });
  if (input.video && process.env.XHS_HANDOFF_VIDEO_UPLOAD !== 'high-level' && typeof page.setFileInput === 'function') {
    try {
      await page.setFileInput([input.video], selector);
    } catch (error) {
      const msg = String(error?.message || error || '');
      if (!(/Not allowed/i.test(msg) || msg.includes('-32000'))) throw error;
      await attachFiles(page, [input.video], selector, { forceDataTransfer: true });
    }
  } else {
    await attachFiles(page, input.video ? [input.video] : input.images, selector);
  }
  emitProgress('processing');
  await hydrateOriginalStatementPermission(page);
  const liveBrowser = typeof page.cdp === 'function';
  let activeTopics = input.topics;
  let declarations = null;
  const fillPublishCopyFields = async () => {
    await fillTitle(page, input.title);
    await fillBody(page, input.body);
    await page.wait({ time: liveBrowser ? 0.2 : 0.4 });
    try {
      activeTopics = await replaceTopics(page, input.topics, { requiredTopics: input.requiredTopics });
    } catch (error) {
      await fillBody(page, input.body);
      if (!String(error.message).includes('Visible suggestions: none')) throw error;
      await page.wait({ time: 0.5 });
      try {
        activeTopics = await replaceTopics(page, input.topics, { requiredTopics: input.requiredTopics });
      } catch (retryError) {
        await fillBody(page, input.body);
        throw retryError;
      }
    }
  };

  let media;
  if (input.video && liveBrowser) {
    // Overlap title/body/topic filling with ongoing background video upload & CDN transcoding
    let copyOverlapped = false;
    try {
      await waitForEditor(page);
      await fillPublishCopyFields();
      copyOverlapped = true;
    } catch {
      copyOverlapped = false;
    }
    media = await waitForMedia(page, input);
    if (!copyOverlapped) {
      await fillPublishCopyFields();
    } else {
      const postUploadSnap = await readEditor(page);
      if (!postUploadSnap || postUploadSnap.title !== input.title
        || normalizeForComparison(postUploadSnap.body) !== normalizeForComparison(input.body)
        || !sameTopics(postUploadSnap.topics, activeTopics)) {
        await fillPublishCopyFields();
      }
    }
  } else {
    media = await waitForMedia(page, input);
    await fillPublishCopyFields();
  }
  let cover = input.cover ? await applyCustomCoverWithRetry(page, input.cover, input.coverTimeoutMs) : null;
  // Apply declarations AFTER media upload/processing and cover application complete,
  // because Creator Center's presetVideo handler resets `original` to false on video finish.
  declarations = await applyDeclarations(page, input.declarations);

  let prepared = await readEditor(page);
  if (!prepared || prepared.title !== input.title || normalizeForComparison(prepared.body) !== normalizeForComparison(input.body) || !sameTopics(prepared.topics, activeTopics) || prepared.topics.some(topic => !topic.id)) {
    throw new CommandExecutionError('Composer title, body or native topic nodes do not match the requested package');
  }
  if (input.video && !prepared.videoPresent) {
    throw new CommandExecutionError('The prepared composer no longer contains the uploaded video');
  }

  emitProgress('prepared', { mediaType: input.video ? 'video' : 'image', imageCount: input.images.length,
    nativeTopicCount: prepared.topics.length, resolvedTopics: activeTopics, declarations: declarations.observed,
    ...(cover ? { coverPreviewSource: prepared.cover?.url || cover.source || null } : {}),
    composer: { url: prepared.url, observedAt: new Date().toISOString(), persistence: 'not-confirmed' } });

  if (input.prepareOnly) return [{ status: 'prepared', submitted: false, title: input.title,
    mediaType: input.video ? 'video' : 'image', imageCount: input.images.length,
    topics: prepared.topics, resolvedTopics: activeTopics, media, cover, declarations, snapshot: prepared,
    recovery: { composerObserved: true, persistedDraftVerified: false,
      instruction: 'Inspect this same composer and account before continuing; no submission was invoked.' } }];

  // Blur active field and let any trailing state settle, then verify custom cover did not revert before submitting.
  await page.evaluate(`() => {
    if (typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }`);
  await page.wait({ time: liveBrowser ? 0.35 : 1 });

  if (input.cover && cover) {
    const liveSource = await readCoverPreviewSource(page);
    const revertedToDefault = !liveSource || (cover.previousSource && liveSource === cover.previousSource);
    const driftedAway = Boolean(liveSource && cover.source && liveSource !== cover.source);
    let driftMismatch = revertedToDefault;
    if (!driftMismatch && driftedAway) {
      try {
        await verifyCoverPreview(input.cover, liveSource);
      } catch (driftError) {
        if (driftError?.code === 'cover_preview_mismatch') driftMismatch = true;
        else throw driftError;
      }
    }
    if (driftMismatch) {
      console.error('Cover stage: pre-submit cover preview drifted back; re-applying custom cover once');
      cover = await applyCover(page, input.cover, { previewTimeoutMs: input.coverTimeoutMs, verifyPreview: true });
      prepared = await readEditor(page);
      const afterReapply = await readCoverPreviewSource(page);
      if (!afterReapply || (cover.previousSource && afterReapply === cover.previousSource)) {
        throw new CommandExecutionError('Custom cover reverted before publish submission; aborting to avoid video first-frame fallback');
      }
    }
  }
  if (Object.keys(input.declarations).length > 0) {
    declarations = await applyDeclarations(page, input.declarations);
  }

  emitProgress('submit_attempted', { kind: 'publish', ...(cover ? { cover } : {}) });
  const invocation = await submitOnce(page);
  try {
    await waitFor(page, async () => {
      const probe = await page.evaluate(`(() => {
        const isVis = el => {
          if (!el) return false;
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(el);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
            if (typeof el.getBoundingClientRect === 'function') {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }
            return true;
          }
          return el.offsetParent !== null;
        };
        const url = new URL(location.href);
        const success = url.origin === 'https://creator.xiaohongshu.com' &&
          (['/publish/publishSuccess', '/publish/success'].includes(url.pathname) ||
            Boolean(Array.from(document.querySelectorAll('[class*="success"]')).find(el => isVis(el) && /发布成功/.test(el.innerText || ''))));
        if (success) return { ok: true };
        const toasts = Array.from(document.querySelectorAll('[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], .d-message, .d-toast'))
          .filter(isVis).map(el => (el.innerText || '').trim()).filter(Boolean);
        const counterTexts = Array.from(document.querySelectorAll('[class*="count"], [class*="limit"], [class*="error"], [class*="length"]'))
          .filter(isVis).map(el => (el.innerText || '').trim()).filter(Boolean);
        const quotaToast = toasts.find(t => /今日发布数达到上限|发布数达到上限|发布次数已达上限|明天再试|-14000/.test(t)) || '';
        const verifyToast = toasts.find(t => /验证码|人机验证|安全验证|滑块验证/.test(t)) || '';
        let bodyLengthToast = '';
        for (const t of [...toasts, ...counterTexts]) {
          const m = t.match(/(?:^|\\D)(\\d{4,5})\\s*\\/\\s*1000(?:\\D|$)/);
          if (m && Number(m[1]) > 1000) {
            bodyLengthToast = m[1] + '/1000';
            break;
          }
        }
        return { ok: false, href: url.href, quotaToast, verifyToast, bodyLengthToast };
      })()`);
      if (probe === true || probe?.ok === true) return true;
      if (probe?.bodyLengthToast) {
        const err = new CommandExecutionError(`body_length_exceeded: Xiaohongshu editor counter reports ${probe.bodyLengthToast}`);
        err.code = 'body_length_exceeded';
        throw err;
      }
      if (probe?.quotaToast) {
        const err = new CommandExecutionError(`daily_quota_exceeded (-14000): ${probe.quotaToast}`);
        err.code = 'daily_quota_exceeded';
        throw err;
      }
      if (probe?.verifyToast || (probe?.href && /captcha|x-verify/i.test(probe.href))) {
        const err = new CommandExecutionError(`verification_required: ${probe?.verifyToast || probe?.href}`);
        err.code = 'verification_required';
        throw err;
      }
      return false;
    }, 55_000, 500, 'publish confirmation');
  } catch (error) {
    if (!['daily_quota_exceeded', 'verification_required', 'body_length_exceeded'].includes(error?.code)) {
      try {
        const state = await page.evaluate(`(() => {
          const isVis = el => Boolean(el && (typeof getComputedStyle !== 'function'
            ? el.offsetParent !== null
            : (() => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && r.width > 0 && r.height > 0; })()));
          const hints = Array.from(document.querySelectorAll('[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], .d-message, .d-toast'))
            .filter(isVis).map(el => (el.innerText || '').trim()).filter(Boolean).slice(0, 15);
          return { url: location.href, hints };
        })()`);
        console.error('Publish submit timeout state:', JSON.stringify(state));
      } catch {}
    }
    throw error;
  }
  emitProgress('platform_accepted', { confirmation: 'creator-success-page-or-message' });
  return [{ status: 'submitted', title: input.title, mediaType: input.video ? 'video' : 'image',
    imageCount: input.images.length, topics: prepared.topics, resolvedTopics: activeTopics, media, cover, declarations, invocation,
    verification: 'submission-confirmed; saved fields require same-note readback' }];
}

cli({
  site: 'xiaohongshu', name: 'steward-publish',
  description: 'Publish an image or video package through the creator UI with native topics',
  access: 'write', domain: 'creator.xiaohongshu.com', strategy: Strategy.COOKIE,
  browser: true, navigateBefore: false,
  args: [
    { name: 'content', positional: true, required: true, help: 'Body without topic hashtags' },
    { name: 'title', required: true, help: 'Title, at most 20 characters' },
    { name: 'images', help: 'Image paths in display order; use a JSON string array when a path contains a comma' },
    { name: 'video', help: 'Local video file; mutually exclusive with images' },
    { name: 'cover', help: 'Custom video cover image' },
    { name: 'topics', help: 'Comma-separated exact native topic names' },
    { name: 'required-topics', help: 'Optional comma-separated subset of topics requiring exact dropdown match' },
    { name: 'original', help: 'Explicit original declaration: true or false; omitted leaves the current setting' },
    { name: 'ai-declaration', help: 'Explicit AI-generated declaration: true or false; omitted leaves the current setting' },
    { name: 'prepare-only', type: 'bool', default: false, help: 'Prepare and inspect the composer without invoking submission' },
    { name: 'upload-timeout', type: 'int', default: 600, help: 'Upload/processing timeout in seconds' },
    { name: 'cover-timeout', type: 'int', default: 120, help: 'Custom cover preview timeout in seconds' },
  ],
  columns: ['status', 'title', 'mediaType', 'imageCount', 'topics', 'resolvedTopics', 'media', 'cover', 'declarations', 'invocation', 'verification', 'submitted', 'snapshot', 'recovery'],
  func: withOwnedTabCleanup(publishNote),
});
