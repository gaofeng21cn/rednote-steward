import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { applyCover } from './cover-editor.mjs';
import { applyDeclarations, readDeclarations, validateDeclarations } from './declarations.mjs';
import { emitProgress } from '../../../src/lib/progress.mjs';
import { videoSourceChanged, videoSourceIdentity } from '../../../src/lib/media.mjs';
import { validateNoteId, validateTitle, validateBody, validateTopics, validateImages, validateVideo, openEditor, readEditor, fillTitle, fillBody, replaceTopics, replaceImages, replaceVideo, normalizeForComparison, sameTopics, submitEdit, editUrl, waitFor } from './editor-helpers.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, toNoteSnapshot } from './shared-dom.mjs';

const emptyDecl = { values: {}, capabilities: {}, verification: 'saved-composer-controls' };
const safeReadDecl = async (page, need, opts = {}) => (!need && typeof page.cdp !== 'function') ? emptyDecl : readDeclarations(page, opts).catch(() => emptyDecl);
const syncBodyTopics = async (page, cur, content, topics, req) => (normalizeForComparison(cur.body) === normalizeForComparison(content) && sameTopics(cur.topics, topics)) ? topics : (await fillBody(page, content), await replaceTopics(page, topics, { requiredTopics: req }));
const applyCoverRetry = async (page, coverPath, ms) => {
  try { return await applyCover(page, coverPath, { previewTimeoutMs: ms, verifyPreview: true }); }
  catch (e) { if (e?.code !== 'cover_preview_mismatch') throw e; return applyCover(page, coverPath, { previewTimeoutMs: ms, verifyPreview: true }); }
};
const kindErr = (msg, exp, obs) => { const e = new CommandExecutionError(`media_kind_mismatch: ${msg}`); e.code = 'media_kind_mismatch'; e.detail = { expectedMediaType: exp, observedMediaType: obs }; return e; };

cli({
  site: 'xiaohongshu', name: 'edit-note', description: '批量编辑已发布小红书笔记（文案、真实话题、图片或视频），并回读验收',
  access: 'write', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
  args: [
    { name: 'note-id', required: true, positional: true, help: '24-character note ID' },
    { name: 'title', default: '', help: 'Replacement title (max 20 characters; required unless --dry-run)' },
    { name: 'content', default: '', help: 'Replacement body without hashtags (required unless --dry-run)' },
    { name: 'topics', default: '', help: 'Comma-separated exact Xiaohongshu topics; empty removes topics when replacing the body' },
    { name: 'required-topics', default: '', help: 'Optional comma-separated subset of topics requiring exact dropdown match' },
    { name: 'images', default: '', help: 'Comma-separated complete image list in display order; empty keeps existing images' },
    { name: 'video', default: '', help: 'Replacement video file; empty keeps existing video' },
    { name: 'cover', default: '', help: 'Custom video cover; may be used alone to preserve the saved video' },
    { name: 'original', help: 'Explicit original declaration: true or false; omitted leaves the current setting' },
    { name: 'ai-declaration', help: 'Explicit AI-generated declaration: true or false; omitted leaves the current setting' },
    { name: 'prepare-only', type: 'bool', default: false, help: 'Prepare the edit without invoking submission' },
    { name: 'upload-timeout', type: 'int', default: 600, help: 'Video upload/processing timeout in seconds' },
    { name: 'cover-timeout', type: 'int', default: 120, help: 'Custom cover preview timeout in seconds' },
    { name: 'dry-run', type: 'bool', default: false, help: 'Open and read the note without changing or submitting it' },
  ],
  columns: ['status', 'noteId', 'title', 'body', 'topicNodes', 'topics', 'resolvedTopics', 'images', 'mediaType', 'videoPresent', 'video', 'cover', 'replacement', 'declarations', 'observedNote', 'readback', 'submitted', 'snapshot', 'recovery'],
  func: withOwnedTabCleanup(async (page, kw) => {
    const noteId = validateNoteId(kw['note-id']), dry = Boolean(kw['dry-run']);
    const title = dry ? String(kw.title ?? '').trim() : validateTitle(kw.title), content = dry ? String(kw.content ?? '').trim() : validateBody(kw.content);
    const topics = validateTopics(kw.topics), requiredTopics = kw['required-topics'] === '__none__' ? [] : (kw['required-topics'] ? validateTopics(kw['required-topics']) : null);
    const images = validateImages(kw.images), video = validateVideo(kw.video), cover = kw.cover ? validateImages(kw.cover) : [];
    const desired = validateDeclarations(kw), prepareOnly = kw['prepare-only'] === true || kw['prepare-only'] === 'true';
    if (cover.length > 1) throw new CommandExecutionError('Choose at most one custom cover');
    if (video && images.length) throw new CommandExecutionError('Choose replacement video or images, not both');
    if (cover.length && images.length) throw new CommandExecutionError('A custom video cover cannot replace images');
    const timeoutSec = Number(kw['upload-timeout'] ?? 600), coverSec = Number(kw['cover-timeout'] ?? process.env.XHS_OPS_COVER_TIMEOUT ?? 120);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 3600) throw new CommandExecutionError('upload-timeout must be between 10 and 3600 seconds');
    if (!Number.isInteger(coverSec) || coverSec < 10 || coverSec > 900) throw new CommandExecutionError('cover-timeout must be between 10 and 900 seconds');

    const editsVideo = Boolean(video) || cover.length > 0, live = typeof page.cdp === 'function';
    await openEditor(page, noteId, editsVideo ? 'video' : 'normal');
    let before = await readEditor(page);
    if (!before) throw new CommandExecutionError('The note editor loaded but its fields could not be read');
    if ((editsVideo || before.videoPresent) && before.mediaType === 'video' && !before.video?.src) {
      await waitFor(page, async () => { before = await readEditor(page); return before?.videoPresent && Boolean(before.video?.src); }, 15_000, 350, 'initial saved video source');
    }
    if (images.length && before.mediaType === 'video') throw kindErr('Video notes cannot replace media with images', 'image', before.mediaType);
    if (editsVideo && before.mediaType !== 'video') throw kindErr('Video replacement and custom covers require an existing video note', 'video', before.mediaType);
    const savedVidId = videoSourceIdentity(before.video?.src);
    if (cover.length && !video && !savedVidId) throw new CommandExecutionError('The saved video source must be readable before changing its cover');
    if (live && !editsVideo && typeof page.wait === 'function') await page.wait({ time: 0.35 });
    const beforeDecl = await safeReadDecl(page, Object.keys(desired).length > 0, { settleMs: live ? 1200 : 0 });
    const effDecl = { ...desired, ...(editsVideo && desired.original === undefined && beforeDecl?.values?.original === true ? { original: true } : {}) };
    const baselineNote = toNoteSnapshot(noteId, before, beforeDecl);
    emitProgress('selected', { kind: 'edit', noteId, baselineNote });
    if (dry) return [{ status: 'dry-run', noteId, title: before.title, body: before.body, topicNodes: before.topics, topics: before.topics.map((t) => t.name).join(', '), images: String(before.imageCount), mediaType: before.mediaType, videoPresent: before.videoPresent, video: before.video, cover: before.cover, observedNote: baselineNote, readback: 'unchanged' }];

    let filledEarly = false, activeTopics = topics;
    const fillCopy = async () => { if (before.title !== title) await fillTitle(page, title); activeTopics = await syncBodyTopics(page, before, content, topics, requiredTopics); filledEarly = true; };
    const replacement = video ? await replaceVideo(page, video, timeoutSec * 1000, { beforeSnapshot: before, onUploadStarted: live ? fillCopy : null }) : null;
    let coverSel = null;
    if (cover.length && !video) {
      const preCover = videoSourceIdentity(before.cover?.url) ? before.cover.url : null;
      if (!preCover) throw new CommandExecutionError(`The saved video stage has no readable cover source for note ${noteId}`, `Inspect ${editUrl(noteId)} before changing its custom cover.`);
      coverSel = { ...(await applyCoverRetry(page, cover[0], coverSec * 1000)), preCoverSource: preCover };
    }
    if (!filledEarly) await fillCopy();
    await replaceImages(page, images);
    let prepared = await readEditor(page);
    if (video && prepared && (prepared.title !== title || normalizeForComparison(prepared.body) !== normalizeForComparison(content) || !sameTopics(prepared.topics, activeTopics))) {
      if (prepared.title !== title) await fillTitle(page, title);
      await fillBody(page, content); activeTopics = await replaceTopics(page, topics, { requiredTopics });
      await page.wait({ time: live ? 0.25 : 0.4 }); prepared = await readEditor(page);
    }
    let declarations = await applyDeclarations(page, effDecl);
    if (!prepared) throw new CommandExecutionError('Could not verify the edited fields before submission');
    if (prepared.title !== title) throw new CommandExecutionError(`Pre-submit title mismatch: ${JSON.stringify(prepared.title)}`);
    const expN = normalizeForComparison(content), actN = normalizeForComparison(prepared.body);
    if (actN !== expN) throw new CommandExecutionError(`Pre-submit body mismatch (expected ${expN.length} chars, got ${actN.length}; tail expected=${JSON.stringify(expN.slice(-40))}, actual=${JSON.stringify(actN.slice(-40))})`);
    if (!sameTopics(prepared.topics, activeTopics)) throw new CommandExecutionError(`Pre-submit topic mismatch: expected ${activeTopics.join(', ')}, got ${prepared.topics.map((t) => t.name).join(', ')}`);
    if (images.length && prepared.imageCount !== images.length) throw new CommandExecutionError(`Pre-submit image mismatch: expected ${images.length}, got ${prepared.imageCount}`);
    if (video && (!prepared.videoPresent || !prepared.video?.src || prepared.video.src === before.video?.src)) throw new CommandExecutionError('Pre-submit video is absent or not ready');

    const firstStage = video && cover.length ? 'video-and-copy' : (cover.length ? 'cover-and-copy' : 'single');
    emitProgress('prepared', { kind: 'edit', noteId, mediaType: prepared.mediaType, stage: firstStage, ...(coverSel ? { cover: coverSel, preCoverSource: coverSel.preCoverSource } : {}), ...(video && cover.length ? { pendingStages: ['cover-and-copy'] } : {}), nativeTopicCount: prepared.topics.length, resolvedTopics: activeTopics, declarations: declarations.observed, composer: { url: prepared.url, observedAt: new Date().toISOString(), persistence: 'not-confirmed' } });
    if (prepareOnly) return [{ status: 'prepared', submitted: false, noteId, title: prepared.title, body: prepared.body, topics: prepared.topics, resolvedTopics: activeTopics, mediaType: prepared.mediaType, replacement, cover: coverSel, declarations, snapshot: prepared, recovery: { composerObserved: true, persistedDraftVerified: false, ...(video && cover.length ? { coverStage: 'pending-after-video-save', pendingStages: ['cover-and-copy'] } : {}), instruction: 'Inspect this same composer and account before continuing; no submission was invoked.' } }];

    emitProgress('submit_attempted', { kind: 'edit', noteId, stage: firstStage, ...(coverSel ? { cover: coverSel } : {}) });
    const submitMethod = await submitEdit(page), stages = [{ stage: firstStage, submitMethod }];
    emitProgress('platform_accepted', { kind: 'edit', noteId, stage: firstStage, confirmation: 'creator-edit-success-page' });
    if (video && cover.length) {
      await openEditor(page, noteId, 'video');
      const vSaved = await readEditor(page);
      if (!vSaved?.videoPresent || !videoSourceChanged(before.video?.src, vSaved.video?.src)) throw new CommandExecutionError(`The first video edit submission returned for note ${noteId}, but the saved video source did not change`, `Inspect ${editUrl(noteId)} and reconcile this same note before another submission.`);
      const preCover = videoSourceIdentity(vSaved.cover?.url) ? vSaved.cover.url : null;
      if (!preCover) throw new CommandExecutionError(`The saved video stage has no readable cover source for note ${noteId}`, `Inspect ${editUrl(noteId)} before preparing its custom cover.`);
      emitProgress('prepared', { kind: 'edit', noteId, stage: 'cover-and-copy', preCoverSource: preCover, savedVideoSource: vSaved.video.src, cover: { previousSource: preCover, selectionPending: true } });
      coverSel = { ...(await applyCoverRetry(page, cover[0], coverSec * 1000)), preCoverSource: preCover };
      if (vSaved.title !== title) await fillTitle(page, title);
      activeTopics = await syncBodyTopics(page, vSaved, content, activeTopics, requiredTopics);
      declarations = await applyDeclarations(page, effDecl);
      const cp = await readEditor(page);
      if (!cp || cp.title !== title || normalizeForComparison(cp.body) !== expN || !sameTopics(cp.topics, activeTopics)) throw new CommandExecutionError(`The video stage was saved for note ${noteId}, but the cover-stage fields did not match`, `Inspect ${editUrl(noteId)} and reconcile this same note before another submission.`);
      emitProgress('submit_attempted', { kind: 'edit', noteId, stage: 'cover-and-copy', cover: coverSel });
      stages.push({ stage: 'cover-and-copy', submitMethod: await submitEdit(page) });
      emitProgress('platform_accepted', { kind: 'edit', noteId, stage: 'cover-and-copy', confirmation: 'creator-edit-success-page' });
    }
    emitProgress('readback', { noteId });
    await openEditor(page, noteId, editsVideo ? 'video' : 'normal');
    let after = await readEditor(page);
    if (!after) throw new CommandExecutionError('The note editor could not be reopened for readback');
    if (editsVideo) await waitFor(page, async () => { after = await readEditor(page); return after?.videoPresent && Boolean(after.video?.src); }, 15_000, 500, 'saved video metadata');
    else if (live && typeof page.wait === 'function') await page.wait({ time: 0.45 });
    const preC = coverSel?.preCoverSource ?? coverSel?.previousSource ?? null, savedC = videoSourceIdentity(after.cover?.url);
    const cChanged = cover.length && preC && savedC ? videoSourceChanged(preC, after.cover?.url) : !cover.length;
    if (!(after.title === title && normalizeForComparison(after.body) === expN && sameTopics(after.topics, activeTopics) && (!images.length || after.imageCount === images.length) && (!video || (after.videoPresent && Boolean(after.video?.src))) && (!cover.length || video || (savedVidId && savedVidId === videoSourceIdentity(after.video?.src))) && (!cover.length || (cChanged && savedC)))) {
      throw new CommandExecutionError(`Saved note ${noteId}, but readback did not match the requested title/body/topics/media`, `Open ${editUrl(noteId)} and inspect the saved fields.`);
    }
    const afterDecl = await safeReadDecl(page, Object.keys(effDecl).length > 0, { settleMs: live ? 2400 : 0, expected: Object.keys(effDecl).length ? effDecl : null });
    return [{
      status: 'updated', noteId, title: after.title, body: after.body, topicNodes: after.topics, topics: after.topics.map((t) => t.name).join(', '),
      resolvedTopics: activeTopics, images: String(after.imageCount), mediaType: after.mediaType, videoPresent: after.videoPresent, video: after.video,
      cover: coverSel ? { ...coverSel, preCoverSource: preC, savedSource: savedC, savedSourceChanged: Boolean(cChanged), saveVerified: Boolean(cChanged), identityVerifiedAfterSave: Boolean(savedC && savedC === videoSourceIdentity(coverSel.source)), bytesCompared: false } : null,
      declarations, observedNote: toNoteSnapshot(noteId, after, afterDecl),
      replacement: replacement ? { ...replacement, after: after.video, savedSourceChanged: videoSourceChanged(before.video?.src, after.video?.src), bytesCompared: false } : null,
      stages, readback: video && !videoSourceChanged(before.video?.src, after.video?.src) ? 'saved fields match; replacement video version unconfirmed' : `verified observable fields via ${submitMethod}`,
    }];
  }),
});
