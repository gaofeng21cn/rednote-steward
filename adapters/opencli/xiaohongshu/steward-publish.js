import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { attachFiles, applyCover, readCoverPreviewSource, verifyCoverPreview } from './cover-editor.mjs';
import { applyDeclarations, hydrateOriginalStatementPermission, validateDeclarations } from './declarations.mjs';
import { emitProgress } from '../../../src/lib/progress.mjs';
import { assertCreatorLocation } from './page-check.mjs';
export { attachFiles, applyCover, readCoverPreviewSource, verifyCoverPreview } from './cover-editor.mjs';
import { validateTitle, validateBody, validateTopics, validateImages, waitFor, waitForEditor, readEditor, fillTitle, fillBody, replaceTopics, normalizeForComparison, sameTopics, IMAGE_INPUT_SELECTOR } from './editor-helpers.mjs';
import { ensureLockFreePage } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN, IS_VIS_JS } from './shared-dom.mjs';

const VIDEO_INPUT = 'input[type="file"][accept*="video"], input[type="file"][accept*=".mp4"], input[type="file"][accept*=".mov"]';
const PUBLISH_URL = `${CREATOR_ORIGIN}/publish/publish?from=menu_left`;

export function validatePublishInput(kwargs) {
  const title = validateTitle(kwargs.title), body = validateBody(kwargs.content), topics = validateTopics(kwargs.topics);
  const requiredTopics = kwargs['required-topics'] === '__none__' ? [] : (kwargs['required-topics'] ? validateTopics(kwargs['required-topics']) : null);
  const images = validateImages(kwargs.images), video = kwargs.video ? path.resolve(String(kwargs.video)) : null, cover = kwargs.cover ? path.resolve(String(kwargs.cover)) : null;
  if (Boolean(video) === Boolean(images.length)) throw new ArgumentError('Supply either --images or --video');
  if (cover && !video) throw new ArgumentError('--cover belongs to a video package');
  if (video && (!fs.existsSync(video) || !fs.statSync(video).isFile())) throw new ArgumentError('Video file not found');
  if (video && !['.mp4', '.mov', '.m4v', '.webm'].includes(path.extname(video).toLowerCase())) throw new ArgumentError('Use an MP4, MOV, M4V or WebM video');
  if (cover) validateImages(cover);
  const timeoutSec = Number(kwargs['upload-timeout'] ?? 600), coverSec = Number(kwargs['cover-timeout'] ?? process.env.XHS_OPS_COVER_TIMEOUT ?? 120);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 3600) throw new ArgumentError('upload-timeout must be 10–3600 seconds');
  if (!Number.isInteger(coverSec) || coverSec < 10 || coverSec > 900) throw new ArgumentError('cover-timeout must be 10–900 seconds');
  return { title, body, topics, requiredTopics, images, video, cover, declarations: validateDeclarations(kwargs), prepareOnly: kwargs['prepare-only'] === true || kwargs['prepare-only'] === 'true', timeoutMs: timeoutSec * 1000, coverTimeoutMs: coverSec * 1000 };
}

export async function selectPublishSurface(page, kind) {
  await page.goto(`${PUBLISH_URL}&target=${kind}`);
  await ensureLockFreePage(page); await hydrateOriginalStatementPermission(page); await page.wait({ time: 1 }); await hydrateOriginalStatementPermission(page);
  assertCreatorLocation(String(await page.evaluate('location.href')));
  const selector = kind === 'video' ? VIDEO_INPUT : IMAGE_INPUT_SELECTOR;
  if (!await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) {
    const label = kind === 'video' ? '上传视频' : '上传图文';
    await waitFor(page, async () => Boolean(await page.evaluate(`((sel,lbl)=>{if(document.querySelector(sel))return true;${IS_VIS_JS}const t=Array.from(document.querySelectorAll('[role="tab"],.creator-tab,.tab,button')).find(el=>isVis(el)&&(el.innerText||'').trim()===lbl);if(!t)return false;t.click();return true;})(${JSON.stringify(selector)},${JSON.stringify(label)})`)), 15_000, 400, `${kind} publish tab`);
  }
  await waitFor(page, async () => Boolean(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)), 15_000, 400, `${kind} file input`);
  await hydrateOriginalStatementPermission(page);
  return selector;
}

export const uploadStateScript = (filename = '') => `(filename=>{
  const vis=el=>Boolean(el&&el.offsetParent!==null);
  const errors=[...new Set([...Array.from(document.querySelectorAll('[class*="upload"][class*="error"],[class*="upload"] [class*="error"]')).filter(vis).map(e=>(e.innerText||'').trim()).filter(Boolean),...(document.body?.innerText?.match(/(?:视频)?(?:上传|转码|处理)(?:失败|错误)/g)||[])])];
  const progress=Array.from(document.querySelectorAll('[class*="uploading"],[class*="upload"][class*="progress"],[class*="transcoding"]')).filter(vis).map(e=>({className:String(e.className),text:(e.innerText||'').trim().slice(0,100)}));
  const pending=progress.length>0,videos=Array.from(document.querySelectorAll('video')),srcOf=v=>v.currentSrc||v.src||v.querySelector('source')?.src||'';
  const play=v=>/^(https?:|blob:)/.test(srcOf(v))&&v.readyState>0&&Number.isFinite(v.duration)&&v.duration>0;
  const video=videos.find(v=>play(v)&&/^https?:/.test(srcOf(v)))||videos.find(play)||videos.find(v=>/^(https?:|blob:)/.test(srcOf(v)));
  const retry=!pending&&filename&&Array.from(document.querySelectorAll('button,span,div')).find(e=>vis(e)&&e.childElementCount<2&&(e.innerText||'').trim()==='重新上传');
  let shown=false;for(let c=retry?.parentElement,d=0;c&&d<4;c=c.parentElement,d++){const ls=(c.innerText||'').split(String.fromCharCode(10)).map(l=>l.trim());if(ls.includes('视频文件')&&ls.includes(filename)){shown=true;break;}}
  return{pending,progress,errors,composerReady:Boolean(shown&&videos.some(v=>/^(https?:|blob:)/.test(srcOf(v))&&!v.error)&&Array.from(document.querySelectorAll('input[placeholder*="标题"]')).some(vis)&&Array.from(document.querySelectorAll('.tiptap.ProseMirror')).some(vis)&&document.querySelector('.cover-plugin-preview')),imageCount:document.querySelectorAll('.img-container').length,videoPresent:Boolean(video),videoDuration:Number.isFinite(video?.duration)?video.duration:null,previews:videos.map(v=>({scheme:srcOf(v).split(':')[0],readyState:v.readyState,networkState:v.networkState,duration:Number.isFinite(v.duration)?v.duration:null,error:v.error?.code})),videoInput:Array.from(document.querySelectorAll('input[type="file"]')).filter(e=>/video|mp4/i.test(e.accept)).map(e=>e.files?.[0]?.size??null)};
})(${JSON.stringify(filename)})`;

async function waitForMedia(page, input) {
  let last, prev; const fn = input.video ? path.basename(input.video) : '';
  await waitFor(page, async () => {
    last = await page.evaluate(uploadStateScript(fn));
    if (input.video && JSON.stringify(last) !== prev) { prev = JSON.stringify(last); console.error('Publication media:', prev); }
    if (last?.errors?.length) throw new CommandExecutionError(last.errors.join('; '));
    if (input.video && !last?.pending && !last?.videoPresent && !last?.composerReady && last?.previews?.some((p) => p.scheme === 'blob' && p.readyState === 0 && !p.error)) {
      await page.evaluate(`()=>{const v=Array.from(document.querySelectorAll('video')).find(x=>(x.currentSrc||x.src||x.querySelector('source')?.src||'').startsWith('blob:')&&x.readyState===0&&!x.error&&!x.dataset?.stewardMetadataRequested);if(!v)return;if(v.dataset)v.dataset.stewardMetadataRequested='1';v.preload='metadata';if(v.networkState<=HTMLMediaElement.NETWORK_IDLE)v.load();}`);
    }
    return !last?.pending && (input.video ? Boolean(last?.videoPresent || last?.composerReady) : last?.imageCount === input.images.length);
  }, input.timeoutMs, typeof page.cdp === 'function' ? 450 : 1000, 'media upload and processing');
  await waitForEditor(page);
  return last;
}

export const submitOnce = async (page) => page.evaluate(`()=>{
  const vis=e=>Boolean(e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0);
  for(const h of Array.from(document.querySelectorAll('xhs-publish-btn')).filter(vis))for(const m of ['_onPublish','onPublish','_onSubmit','_handlePublish']){if(typeof h[m]!=='function')continue;if(h.disabled||h.hasAttribute('disabled')||h.getAttribute('aria-disabled')==='true')throw new Error('Publish control is disabled');h[m]();return{invoked:true,via:m};}
  const t=Array.from(document.querySelectorAll('button,[role="button"]')).filter(vis).find(e=>!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&/^(发布|发布笔记)$/.test((e.innerText||'').trim()));
  if(!t)throw new Error('Publish control is unavailable');t.click();return{invoked:true,via:'button'};
}`);

async function applyCoverRetry(page, coverPath, ms) {
  for (const dl = Date.now() + 4000; Date.now() < dl && !(await readCoverPreviewSource(page));) await page.wait({ time: 0.4 });
  try { return await applyCover(page, coverPath, { previewTimeoutMs: ms, verifyPreview: true }); }
  catch (e) { if (e?.code !== 'cover_preview_mismatch') throw e; return applyCover(page, coverPath, { previewTimeoutMs: ms, verifyPreview: true }); }
}

export async function publishNote(page, kwargs) {
  const input = validatePublishInput(kwargs), selector = await selectPublishSurface(page, input.video ? 'video' : 'image');
  emitProgress('selected', { kind: 'publish', mediaType: input.video ? 'video' : 'image' });
  emitProgress('uploading', { mediaCount: input.video ? 1 : input.images.length });
  if (input.video && process.env.XHS_HANDOFF_VIDEO_UPLOAD !== 'high-level' && typeof page.setFileInput === 'function') {
    try { await page.setFileInput([input.video], selector); } catch (e) {
      if (!(/Not allowed/i.test(String(e?.message || e)) || String(e?.message || e).includes('-32000'))) throw e;
      await attachFiles(page, [input.video], selector, { forceDataTransfer: true });
    }
  } else await attachFiles(page, input.video ? [input.video] : input.images, selector);
  emitProgress('processing'); await hydrateOriginalStatementPermission(page);
  const live = typeof page.cdp === 'function'; let activeTopics = input.topics;
  const fillCopy = async () => {
    await fillTitle(page, input.title); await fillBody(page, input.body); await page.wait({ time: live ? 0.2 : 0.4 });
    try { activeTopics = await replaceTopics(page, input.topics, { requiredTopics: input.requiredTopics }); }
    catch (e) {
      await fillBody(page, input.body); if (!String(e.message).includes('Visible suggestions: none')) throw e;
      await page.wait({ time: 0.5 });
      try { activeTopics = await replaceTopics(page, input.topics, { requiredTopics: input.requiredTopics }); } catch (e2) { await fillBody(page, input.body); throw e2; }
    }
  };
  let media;
  if (input.video && live) {
    let early = false; try { await waitForEditor(page); await fillCopy(); early = true; } catch {}
    media = await waitForMedia(page, input);
    const snap = early ? await readEditor(page) : null;
    if (!early || !snap || snap.title !== input.title || normalizeForComparison(snap.body) !== normalizeForComparison(input.body) || !sameTopics(snap.topics, activeTopics)) await fillCopy();
  } else { media = await waitForMedia(page, input); await fillCopy(); }
  let cover = input.cover ? await applyCoverRetry(page, input.cover, input.coverTimeoutMs) : null;
  let declarations = await applyDeclarations(page, input.declarations);
  let prepared = await readEditor(page);
  if (!prepared || prepared.title !== input.title || normalizeForComparison(prepared.body) !== normalizeForComparison(input.body) || !sameTopics(prepared.topics, activeTopics) || prepared.topics.some((t) => !t.id)) throw new CommandExecutionError('Composer title, body or native topic nodes do not match the requested package');
  if (input.video && !prepared.videoPresent) throw new CommandExecutionError('The prepared composer no longer contains the uploaded video');
  emitProgress('prepared', { mediaType: input.video ? 'video' : 'image', imageCount: input.images.length, nativeTopicCount: prepared.topics.length, resolvedTopics: activeTopics, declarations: declarations.observed, ...(cover ? { coverPreviewSource: prepared.cover?.url || cover.source || null } : {}), composer: { url: prepared.url, observedAt: new Date().toISOString(), persistence: 'not-confirmed' } });
  if (input.prepareOnly) return [{ status: 'prepared', submitted: false, title: input.title, mediaType: input.video ? 'video' : 'image', imageCount: input.images.length, topics: prepared.topics, resolvedTopics: activeTopics, media, cover, declarations, snapshot: prepared, recovery: { composerObserved: true, persistedDraftVerified: false, instruction: 'Inspect this same composer and account before continuing; no submission was invoked.' } }];

  await page.evaluate(`()=>{if(typeof HTMLElement!=='undefined'&&document.activeElement instanceof HTMLElement)document.activeElement.blur();}`);
  await page.wait({ time: live ? 0.35 : 1 });
  if (input.cover && cover) {
    const ls = await readCoverPreviewSource(page);
    let drift = !ls || (cover.previousSource && ls === cover.previousSource);
    if (!drift && ls && cover.source && ls !== cover.source) { try { await verifyCoverPreview(input.cover, ls); } catch (e) { if (e?.code === 'cover_preview_mismatch') drift = true; else throw e; } }
    if (drift) {
      cover = await applyCover(page, input.cover, { previewTimeoutMs: input.coverTimeoutMs, verifyPreview: true });
      const re = (await readEditor(page))?.cover?.url || await readCoverPreviewSource(page);
      if (!re || (cover.previousSource && re === cover.previousSource)) throw new CommandExecutionError('Custom cover reverted before publish submission; aborting to avoid video first-frame fallback');
    }
  }
  if (Object.keys(input.declarations).length) declarations = await applyDeclarations(page, input.declarations);
  emitProgress('submit_attempted', { kind: 'publish', ...(cover ? { cover } : {}) });
  const invocation = await submitOnce(page);
  await waitFor(page, async () => {
    const p = await page.evaluate(`(()=>{${IS_VIS_JS}const u=new URL(location.href);if(u.origin===${JSON.stringify(CREATOR_ORIGIN)}&&(['/publish/publishSuccess','/publish/success'].includes(u.pathname)||Array.from(document.querySelectorAll('[class*="success"]')).some(e=>isVis(e)&&/发布成功/.test(e.innerText||''))))return{ok:true};const ts=Array.from(document.querySelectorAll('[role="alert"],[class*="toast"],[class*="message"],[class*="notice"],[class*="error"],.d-message,.d-toast')).filter(isVis).map(e=>(e.innerText||'').trim()).filter(Boolean),cs=Array.from(document.querySelectorAll('[class*="count"],[class*="limit"],[class*="error"],[class*="length"]')).filter(isVis).map(e=>(e.innerText||'').trim()).filter(Boolean);let bodyLengthToast='';for(const t of [...ts,...cs]){const m=t.match(/(?:^|\\D)(\\d{4,5})\\s*\\/\\s*1000(?:\\D|$)/);if(m&&Number(m[1])>1000){bodyLengthToast=m[1]+'/1000';break;}}return{ok:false,href:u.href,quotaToast:ts.find(t=>/今日发布数达到上限|发布数达到上限|发布次数已达上限|明天再试|-14000/.test(t))||'',verifyToast:ts.find(t=>/验证码|人机验证|安全验证|滑块验证/.test(t))||'',bodyLengthToast};})()`);
    if (p === true || p?.ok === true) return true;
    const fail = (code, msg) => { const e = new CommandExecutionError(msg); e.code = code; throw e; };
    if (p?.bodyLengthToast) fail('body_length_exceeded', `body_length_exceeded: Xiaohongshu editor counter reports ${p.bodyLengthToast}`);
    if (p?.quotaToast) fail('daily_quota_exceeded', `daily_quota_exceeded (-14000): ${p.quotaToast}`);
    if (p?.verifyToast || (p?.href && /captcha|x-verify/i.test(p.href))) fail('verification_required', `verification_required: ${p?.verifyToast || p?.href}`);
    return false;
  }, 55_000, 500, 'publish confirmation');
  emitProgress('platform_accepted', { confirmation: 'creator-success-page-or-message' });
  return [{ status: 'submitted', title: input.title, mediaType: input.video ? 'video' : 'image', imageCount: input.images.length, topics: prepared.topics, resolvedTopics: activeTopics, media, cover, declarations, invocation, verification: 'submission-confirmed; saved fields require same-note readback' }];
}

cli({
  site: 'xiaohongshu', name: 'steward-publish', description: 'Publish an image or video package through the creator UI with native topics',
  access: 'write', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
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
