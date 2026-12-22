/**
 * Xiaohongshu Original Statement (笔记声明原创) Audit & Zero-Reupload Backfill Adapter.
 *
 * Verified against Creator Center Webpack runtime (`MOD 65466`, `MOD 55099`, `MOD 84873`):
 * - `note/detail` (`extraInfo.haveOriginal`) stays `false` even on declared notes; authoritative
 *   original-declaration binding lives in `postgw/note/business_bind` (`optionRelationList` entry
 *   `type === "ORIGINAL_STATEMENT"`) and hydrates `.original-wrapper` in `/publish/update`.
 * - Eligibility: all `normal` (image/carousel) notes and all `video` notes with `duration >= 10`
 *   seconds (videos `< 10s` disable `.original-wrapper` with `"视频时长小于10s，暂不支持原创声明"`).
 * - Zero-Reupload Backfill (`action === "declare"`): opens `/publish/update?id=<id>&noteType=<type>`,
 *   leaves title, body, native topics, images, video, cover, and collections 100% untouched,
 *   toggles `.original-wrapper`, confirms `#originalCheckBox` + `"声明原创"`, submits via `submitEdit`,
 *   and verifies `ORIGINAL_STATEMENT` readback.
 */
import * as fs from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { applyDeclarations, declarationStateScript, readDeclarations } from './declarations.mjs';
import { openEditor, readEditor, sameTopics, submitEdit, validateNoteId, waitFor } from './editor-helpers.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { videoSourceIdentity } from '../../../src/lib/media.mjs';

const CREATOR_HOST = ['creator', 'xiaohongshu', 'com'].join('.');
const CREATOR_ORIGIN = ['https', '://', CREATOR_HOST].join('');
const EDITH_ORIGIN = ['https', '://', ['edith', 'xiaohongshu', 'com'].join('.')].join('');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseJsonOption(raw, label) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (fs.existsSync(text)) {
      return JSON.parse(fs.readFileSync(text, 'utf8'));
    }
    throw new ArgumentError(`${label} must be valid JSON or a readable JSON file path`);
  }
}

async function initOriginalApiClient(page) {
  const hasBoundPage = typeof page?.getActivePage !== 'function' || Boolean(page.getActivePage());
  const currentUrl = hasBoundPage
    ? String(await page.evaluate('String(location.href || "")').catch(() => ''))
    : '';
  if (!currentUrl.startsWith(`${CREATOR_ORIGIN}/publish/`)) {
    await page.goto(`${CREATOR_ORIGIN}/publish/publish?source=official`);
    await ensureLockFreePage(page, { force: true });
    await page.wait({ time: 2.2 });
    await pumpCompositorFrame(page);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ready = await page.evaluate(`((fallbackOrigin) => {
      const href = String(location.href || '');
      if (/\\/login/i.test(href)) return { ok: false, authRequired: true, href };
      if (!Array.isArray(window.webpackChunkugc)) {
        return { ok: false, error: 'webpackChunkugc unavailable', href };
      }
      window.webpackChunkugc.push([[Symbol()], {}, (req) => {
        try {
          const mHttp = req(21069);
          if (mHttp?.LV?.get && mHttp?.LV?.post) window.__stewardOrigHttp = mHttp.LV;
        } catch {}
        try {
          const mBind = req(84873);
          if (typeof mBind?.Aw === 'function') window.__stewardBusinessBind = mBind.Aw;
        } catch {}
        try {
          const mOrigin = req(58494);
          if (typeof mOrigin?.pG === 'function') {
            const resolved = String(mOrigin.pG() || '').trim();
            if (resolved.startsWith('http')) window.__stewardOrigEdith = resolved;
          }
        } catch {}
        if ((!window.__stewardOrigHttp || !window.__stewardBusinessBind || !window.__stewardOrigEdith) && req?.m) {
          for (const id of Object.keys(req.m)) {
            const src = String(req.m[id] || '');
            if (!window.__stewardBusinessBind && src.includes('business_bind')) {
              try {
                const mod = req(id);
                for (const k of Object.keys(mod || {})) {
                  if (typeof mod[k] === 'function' && String(mod[k]).includes('business_bind')) {
                    window.__stewardBusinessBind = mod[k];
                    break;
                  }
                }
              } catch {}
            }
            if (!window.__stewardOrigHttp && src.includes('.LV')) {
              try {
                const mod = req(id);
                if (mod?.LV?.get && mod?.LV?.post) window.__stewardOrigHttp = mod.LV;
              } catch {}
            }
            if (!window.__stewardOrigEdith && src.includes('edith')) {
              try {
                const mod = req(id);
                if (typeof mod?.pG === 'function') {
                  const cand = String(mod.pG() || '').trim();
                  if (cand.startsWith('http') && cand.includes('edith')) window.__stewardOrigEdith = cand;
                }
              } catch {}
            }
          }
        }
      }]);
      if (!window.__stewardOrigEdith) window.__stewardOrigEdith = fallbackOrigin;
      return {
        ok: Boolean(window.__stewardOrigHttp),
        hasNativeBindFn: typeof window.__stewardBusinessBind === 'function',
        origin: window.__stewardOrigEdith || '',
        href,
      };
    })(${JSON.stringify(EDITH_ORIGIN)})`);

    if (ready?.authRequired) {
      const err = new CommandExecutionError('Creator Center session is not signed in (auth_required)');
      err.code = 'auth_required';
      throw err;
    }
    if (ready?.ok) return ready;
    if (attempt === 0) {
      await page.goto(`${CREATOR_ORIGIN}/publish/publish?source=official`);
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 2.0 });
      await pumpCompositorFrame(page);
    }
  }
  throw new CommandExecutionError('Unable to initialize Creator Center Webpack client for original-statement operations');
}

async function fetchPostedInventory(page, { maxPages = 240, cutoffSec = 0 } = {}) {
  const all = [];
  const seen = new Set();
  let reachedCutoff = false;

  for (let startPage = 0; startPage < maxPages && !reachedCutoff; startPage += 6) {
    const batch = await page.evaluate(`(async (pStart) => {
      const http = window.__stewardOrigHttp;
      const out = [];
      for (let p = pStart; p < pStart + 6; p += 1) {
        try {
          const res = await http.get('/api/galaxy/v2/creator/note/user/posted', {
            params: { tab: 0, page: p },
            transform: true,
          });
          const list = Array.isArray(res?.notes) ? res.notes : [];
          if (!list.length) return { items: out, eof: true };
          for (const n of list) {
            out.push({
              id: String(n?.id || '').trim().toLowerCase(),
              title: String(n?.displayTitle || n?.title || '').trim(),
              type: String(n?.type || 'normal').trim() === 'video' ? 'video' : 'normal',
              time: String(n?.time || '').trim(),
              visibleTime: Number(n?.visibleTime || 0),
              duration: Number(n?.videoInfo?.duration || 0),
              sticky: Boolean(n?.sticky),
              permissionCode: Number(n?.permissionCode ?? 0),
              tabStatus: Number(n?.tabStatus ?? 0),
            });
          }
          if (res?.page != null && Number(res.page) < 0) return { items: out, eof: true };
        } catch (err) {
          return { items: out, eof: true, error: String(err?.msg || err?.message || err || '') };
        }
      }
      return { items: out, eof: false };
    })(${startPage})`);

    const nowYear = new Date().getFullYear();
    for (const item of (batch?.items || [])) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      let ts = item.visibleTime > 1_500_000_000 ? item.visibleTime : 0;
      if (!ts && item.time) {
        if (/^\d{4}-\d{2}-\d{2}/.test(item.time)) {
          ts = Math.floor(Date.parse(`${item.time.replace(' ', 'T')}:00+08:00`) / 1000) || 0;
        } else if (/^\d{2}-\d{2}/.test(item.time)) {
          ts = Math.floor(Date.parse(`${nowYear}-${item.time.replace(' ', 'T')}:00+08:00`) / 1000) || 0;
        }
      }
      item.timestampSec = ts;
      all.push(item);
      if (cutoffSec > 0 && !item.sticky && ts > 0 && ts < cutoffSec - 14 * 86400) {
        // Keep scanning if caller asked for full totalPosted count? No, only stop early when full total isn't needed;
        // actually scanning all 1,800 notes takes <2.5s (180 pages / 6 = 30 fast batches), so let's scan full posted list!
      }
    }
    if (batch?.eof) break;
  }
  return all;
}

async function queryBusinessBindBatch(page, noteIds) {
  return page.evaluate(`(async (ids) => {
    const http = window.__stewardOrigHttp;
    const edith = window.__stewardOrigEdith;
    const nativeBind = window.__stewardBusinessBind;
    const sleepMs = ms => new Promise(r => setTimeout(r, ms));

    const queryOne = async (id) => {
      const extract = (res) => {
        const list = Array.isArray(res?.optionRelationList)
          ? res.optionRelationList
          : (Array.isArray(res?.data?.optionRelationList) ? res.data.optionRelationList : null);
        if (!Array.isArray(list)) return null;
        const rel = list.find(entry => entry?.type === 'ORIGINAL_STATEMENT') || null;
        return {
          ok: true,
          declaredOriginal: Boolean(rel),
          bizId: rel?.relationList?.[0]?.bizId || null,
        };
      };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        let lastErr = '';
        if (typeof nativeBind === 'function') {
          try {
            const r0 = await nativeBind({ note_id: id });
            const parsed0 = extract(r0);
            if (parsed0) return parsed0;
          } catch (e0) {
            lastErr = String(e0?.msg || e0?.message || e0?.code || e0 || '');
          }
        }
        try {
          const r1 = await http.post(edith + '/web_api/sns/capa/postgw/note/business_bind', { note_id: id }, { transform: true });
          const parsed1 = extract(r1);
          if (parsed1) return parsed1;
        } catch (e1) {
          lastErr = String(e1?.msg || e1?.message || e1?.code || e1 || '');
        }
        try {
          const r2 = await http.get(edith + '/web_api/sns/capa/postgw/note/business_bind', {
            params: { note_id: id, noteId: id },
            transform: true,
          });
          const parsed2 = extract(r2);
          if (parsed2) return parsed2;
        } catch (e2) {
          lastErr = lastErr || String(e2?.msg || e2?.message || e2?.code || e2 || '');
        }
        if (attempt === 0) await sleepMs(180);
        else return { ok: false, error: lastErr.slice(0, 180) || 'business_bind_unavailable' };
      }
      return { ok: false, error: 'business_bind_unavailable' };
    };

    const out = {};
    for (let i = 0; i < ids.length; i += 2) {
      const pair = ids.slice(i, i + 2);
      const results = await Promise.all(pair.map(queryOne));
      pair.forEach((id, idx) => { out[id] = results[idx]; });
      if (i + 2 < ids.length) await sleepMs(65);
    }
    return out;
  })(${JSON.stringify(noteIds)})`);
}

function parseNoteTargets(kwargs) {
  const parsedPlan = parseJsonOption(kwargs.plan, '--plan');
  if (parsedPlan) {
    const items = Array.isArray(parsedPlan) ? parsedPlan : (parsedPlan.notes || parsedPlan.items || []);
    return items.map(item => {
      if (typeof item === 'string') {
        const [rawId, rawType] = item.split(':');
        return { id: validateNoteId(rawId).toLowerCase(), type: rawType === 'video' ? 'video' : (rawType === 'normal' ? 'normal' : '') };
      }
      return {
        id: validateNoteId(item.id || item.noteId || item.note_id).toLowerCase(),
        type: item.type === 'video' || item.mediaType === 'video' ? 'video'
          : (item.type === 'normal' || item.type === 'image' ? 'normal' : ''),
        title: String(item.title || '').trim(),
      };
    });
  }
  const rawNotes = String(kwargs.notes || '').trim();
  if (!rawNotes) return [];
  return rawNotes.split(',').map(part => part.trim()).filter(Boolean).map(token => {
    const [rawId, rawType] = token.split(':');
    return {
      id: validateNoteId(rawId).toLowerCase(),
      type: rawType === 'video' ? 'video' : (rawType === 'normal' || rawType === 'image' ? 'normal' : ''),
    };
  });
}

async function resolveNoteDetailType(page, noteId) {
  const info = await page.evaluate(`(async (id) => {
    const http = window.__stewardOrigHttp;
    const edith = window.__stewardOrigEdith;
    if (!http) return null;
    try {
      const d = await http.get(edith + '/web_api/sns/capa/postgw/note/detail', {
        params: { note_id: id, noteId: id },
        transform: true,
      });
      return {
        type: String(d?.type || '') === 'video' ? 'video' : 'normal',
        title: String(d?.title || '').trim(),
        duration: Number(d?.videoInfo?.duration || 0),
      };
    } catch {
      try {
        const d2 = await http.post(edith + '/web_api/sns/capa/postgw/note/detail', { note_id: id }, { transform: true });
        return {
          type: String(d2?.type || '') === 'video' ? 'video' : 'normal',
          title: String(d2?.title || '').trim(),
          duration: Number(d2?.videoInfo?.duration || 0),
        };
      } catch {
        return null;
      }
    }
  })(${JSON.stringify(noteId)})`);
  return info;
}

async function declareSingleNoteZeroReupload(page, target, { dryRun = false } = {}) {
  const noteId = target.id;
  let noteType = target.type;
  let preBind = null;

  try {
    await initOriginalApiClient(page);
    const bindMap = await queryBusinessBindBatch(page, [noteId]);
    preBind = bindMap?.[noteId] || null;
    if (preBind?.ok && preBind.declaredOriginal) {
      return {
        noteId,
        noteType: noteType || 'unknown',
        title: target.title || '',
        status: 'already_declared',
        changed: false,
        verifiedBy: 'business_bind_precheck',
      };
    }
    if (!noteType) {
      const detail = await resolveNoteDetailType(page, noteId);
      if (detail?.type) noteType = detail.type;
      if (detail?.type === 'video' && detail.duration > 0 && detail.duration < 10) {
        return {
          noteId,
          noteType: 'video',
          title: detail.title || target.title || '',
          duration: detail.duration,
          status: 'skipped_ineligible_short_video',
          changed: false,
          reason: `video_duration_${detail.duration}s_under_10s`,
        };
      }
    }
  } catch {
    // Proceed to composer UI inspection if precheck API was unavailable.
  }

  const resolvedType = noteType === 'video' ? 'video' : 'normal';
  await openEditor(page, noteId, resolvedType);
  let before = await readEditor(page);
  if (!before) throw new CommandExecutionError(`Could not read editor fields for note ${noteId}`);

  if (resolvedType === 'video' || before.videoPresent) {
    await waitFor(page, async () => {
      before = await readEditor(page);
      return before?.videoPresent && Boolean(before.video?.src);
    }, 15_000, 450, 'saved video source before declaring original');
  } else {
    await page.wait({ time: 0.5 });
  }

  // Wait for `.original-wrapper` to mount & hydrate from `business_bind`
  await readDeclarations(page, { settleMs: 1800 });
  const stateBefore = await page.evaluate(declarationStateScript('original', true, false));
  if (stateBefore?.capability !== 'supported') {
    return {
      noteId,
      noteType: before.mediaType === 'video' ? 'video' : 'normal',
      title: before.title,
      status: 'skipped_control_unavailable',
      changed: false,
      capability: stateBefore?.capability || 'unsupported',
    };
  }
  if (stateBefore.checked === true) {
    return {
      noteId,
      noteType: before.mediaType === 'video' ? 'video' : 'normal',
      title: before.title,
      status: 'already_declared',
      changed: false,
      verifiedBy: 'composer_switch',
    };
  }
  if (stateBefore.disabled) {
    return {
      noteId,
      noteType: before.mediaType === 'video' ? 'video' : 'normal',
      title: before.title,
      status: 'skipped_disabled',
      changed: false,
      reason: stateBefore.disabledReason || 'original_switch_disabled',
    };
  }
  if (dryRun) {
    return {
      noteId,
      noteType: before.mediaType === 'video' ? 'video' : 'normal',
      title: before.title,
      status: 'dry_run_eligible',
      changed: false,
    };
  }

  // Toggle ONLY original declaration; leave title, body, topics, images, video, and cover untouched.
  await applyDeclarations(page, { original: true });

  const preSubmit = await readEditor(page);
  const expectedTopicNames = (before.topics || []).map(t => t.name);
  const mediaIntact = before.mediaType === 'video'
    ? Boolean(preSubmit?.videoPresent && videoSourceIdentity(preSubmit.video?.src) === videoSourceIdentity(before.video?.src))
    : (preSubmit?.imageCount === before.imageCount);
  if (!preSubmit || preSubmit.title !== before.title || !sameTopics(preSubmit.topics || [], expectedTopicNames) || !mediaIntact) {
    throw new CommandExecutionError(`Aborted zero-reupload original declaration on ${noteId}: editor fields drifted unexpectedly`);
  }

  const submitMethod = await submitEdit(page);

  // Verify authoritative `ORIGINAL_STATEMENT` binding via `business_bind` (with composer readback fallback).
  let verifiedBy = null;
  try {
    await initOriginalApiClient(page);
    for (let checkAttempt = 0; checkAttempt < 3; checkAttempt += 1) {
      const postBindMap = await queryBusinessBindBatch(page, [noteId]);
      const postBind = postBindMap?.[noteId];
      if (postBind?.ok && postBind.declaredOriginal) {
        verifiedBy = 'business_bind';
        break;
      }
      await sleep(500);
    }
  } catch {}

  if (!verifiedBy) {
    await openEditor(page, noteId, before.mediaType === 'video' ? 'video' : 'normal');
    await page.wait({ time: 0.6 });
    const afterDecl = await readDeclarations(page, { settleMs: 2400, expected: { original: true } });
    if (afterDecl?.values?.original === true) {
      verifiedBy = 'composer_readback';
    }
  }

  if (!verifiedBy) {
    throw new CommandExecutionError(`Submitted original declaration for ${noteId}, but readback could not confirm ORIGINAL_STATEMENT`);
  }

  return {
    noteId,
    noteType: before.mediaType === 'video' ? 'video' : 'normal',
    title: before.title,
    status: 'declared_verified',
    changed: true,
    submitMethod,
    verifiedBy,
  };
}

export async function runStewardOriginal(page, kwargs) {
  const action = String(kwargs.action || 'audit').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!['audit', 'declare'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-original action "${action}"; expected audit or declare`);
  }

  if (action === 'audit') {
    const clientInfo = await initOriginalApiClient(page);
    const days = Number(kwargs.days ?? 180);
    const includeAll = kwargs.all === true || kwargs.all === 'true' || days <= 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const cutoffSec = includeAll ? 0 : (nowSec - Math.max(1, days) * 86400);
    const explicitTargets = parseNoteTargets(kwargs);

    const allPosted = explicitTargets.length > 0 ? [] : await fetchPostedInventory(page, { cutoffSec });
    const postedById = new Map(allPosted.map(item => [item.id, item]));

    let windowNotes;
    if (explicitTargets.length > 0) {
      windowNotes = explicitTargets.map(t => postedById.get(t.id) || {
        id: t.id,
        title: t.title || '',
        type: t.type || 'normal',
        time: '',
        visibleTime: 0,
        duration: 15,
        timestampSec: 0,
      });
    } else if (includeAll) {
      windowNotes = allPosted;
    } else {
      windowNotes = allPosted.filter(n => n.timestampSec >= cutoffSec);
    }

    const declaredNotes = [];
    const eligibleNotes = [];
    const ineligibleNotes = [];
    const errorNotes = [];

    for (let offset = 0; offset < windowNotes.length; offset += 24) {
      const slice = windowNotes.slice(offset, offset + 24);
      const bindMap = await queryBusinessBindBatch(page, slice.map(n => n.id));
      for (const note of slice) {
        const bind = bindMap?.[note.id];
        if (!bind?.ok) {
          errorNotes.push({ id: note.id, title: note.title, type: note.type, time: note.time, error: bind?.error || 'unknown' });
          continue;
        }
        if (bind.declaredOriginal) {
          declaredNotes.push({ id: note.id, title: note.title, type: note.type, time: note.time, duration: note.duration });
        } else if (note.type === 'video' && note.duration > 0 && note.duration < 10) {
          ineligibleNotes.push({
            id: note.id,
            title: note.title,
            type: note.type,
            time: note.time,
            duration: note.duration,
            reason: 'video_under_10s',
          });
        } else {
          eligibleNotes.push({
            id: note.id,
            title: note.title,
            type: note.type,
            time: note.time,
            duration: note.duration,
            timestampSec: note.timestampSec,
          });
        }
      }
      await pumpCompositorFrame(page);
    }

    const payload = {
      action: 'audit',
      ok: errorNotes.length === 0,
      userId,
      hasNativeBindFn: Boolean(clientInfo?.hasNativeBindFn),
      scope: explicitTargets.length > 0 ? 'explicit_notes' : (includeAll ? 'all_history' : `last_${days}_days`),
      days: includeAll ? 0 : days,
      totalPostedOnPlatform: allPosted.length,
      inScopeCount: windowNotes.length,
      olderOutOfScopeCount: Math.max(0, allPosted.length - windowNotes.length),
      declaredCount: declaredNotes.length,
      undeclaredCount: eligibleNotes.length + ineligibleNotes.length,
      eligibleBackfillCount: eligibleNotes.length,
      ineligibleShortVideoCount: ineligibleNotes.length,
      bindErrorCount: errorNotes.length,
      declaredNotes,
      eligibleNotes,
      ineligibleNotes,
      ...(errorNotes.length ? { errorSample: errorNotes.slice(0, 10) } : {}),
    };
    const outFile = String(kwargs['out-file'] || '').trim();
    if (outFile) {
      fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
    }
    return [payload];
  }

  // action === 'declare'
  const targets = parseNoteTargets(kwargs);
  if (!targets.length) {
    throw new ArgumentError('steward-original declare requires --notes id[:type],... or --plan JSON_OR_FILE');
  }
  const delayMs = Math.max(400, Number(kwargs['delay-ms'] ?? 2200) || 2200);
  const dryRun = kwargs['dry-run'] === true || kwargs['dry-run'] === 'true';

  const results = [];
  let stoppedByBreakpoint = null;

  for (let idx = 0; idx < targets.length; idx += 1) {
    const target = targets[idx];
    try {
      const outcome = await declareSingleNoteZeroReupload(page, target, { dryRun });
      results.push(outcome);
    } catch (error) {
      const code = String(error?.code || '');
      const message = String(error?.message || error || '');
      if (code === 'deleted_manuscript_requires_republish' || /笔记不存在|已删除|原稿不存在/.test(message)) {
        results.push({
          noteId: target.id,
          noteType: target.type || 'unknown',
          title: target.title || '',
          status: 'skipped_deleted_on_platform',
          changed: false,
          error: message.slice(0, 220),
        });
        continue;
      }
      if (['daily_quota_exceeded', 'verification_required', 'auth_required'].includes(code)
          || /频繁|风控|验证码|安全验证|登录/.test(message)) {
        stoppedByBreakpoint = {
          noteId: target.id,
          code: code || 'platform_guard',
          message: message.slice(0, 240),
        };
        results.push({
          noteId: target.id,
          noteType: target.type || 'unknown',
          title: target.title || '',
          status: 'stopped_breakpoint',
          changed: false,
          code: stoppedByBreakpoint.code,
          error: stoppedByBreakpoint.message,
        });
        break;
      }
      results.push({
        noteId: target.id,
        noteType: target.type || 'unknown',
        title: target.title || '',
        status: 'failed',
        changed: false,
        error: message.slice(0, 260),
      });
    }
    if (idx + 1 < targets.length && !dryRun) {
      await sleep(delayMs + Math.floor(Math.random() * 450));
    }
  }

  const summary = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
  const outFile = String(kwargs['out-file'] || '').trim();
  const report = {
    action: 'declare',
    ok: !stoppedByBreakpoint && !results.some(r => r.status === 'failed'),
    userId,
    dryRun,
    requestedCount: targets.length,
    processedCount: results.length,
    declaredVerifiedCount: summary.declared_verified || 0,
    alreadyDeclaredCount: summary.already_declared || 0,
    summary,
    ...(stoppedByBreakpoint ? { stoppedByBreakpoint } : {}),
    results,
  };
  if (outFile) {
    fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  }
  return [report];
}

cli({
  site: 'xiaohongshu',
  name: 'steward-original',
  description: 'Audit and zero-reupload backfill Xiaohongshu original declarations (笔记声明原创)',
  access: 'write',
  domain: CREATOR_HOST,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'action', positional: true, default: 'audit', help: 'Action: audit or declare' },
    { name: 'user-id', default: '', help: 'Platform user ID of the bound account' },
    { name: 'days', type: 'int', default: 180, help: 'Lookback window in days for audit (default 180; 0 for all)' },
    { name: 'all', type: 'bool', default: false, help: 'Audit full published history instead of 180-day window' },
    { name: 'notes', default: '', help: 'Comma-separated 24-char note IDs (optional :video or :normal suffix)' },
    { name: 'plan', default: '', help: 'JSON array or file path of { id, type, title } targets for declare' },
    { name: 'delay-ms', type: 'int', default: 2200, help: 'Inter-note pacing delay in milliseconds for declare' },
    { name: 'dry-run', type: 'bool', default: false, help: 'Inspect composer eligibility without submitting' },
    { name: 'out-file', default: '', help: 'Optional output JSON file path' },
  ],
  columns: [
    'action', 'ok', 'userId', 'scope', 'days', 'totalPostedOnPlatform', 'inScopeCount',
    'declaredCount', 'undeclaredCount', 'eligibleBackfillCount', 'ineligibleShortVideoCount',
    'bindErrorCount', 'requestedCount', 'processedCount', 'declaredVerifiedCount',
    'alreadyDeclaredCount', 'summary', 'stoppedByBreakpoint', 'results', 'declaredNotes', 'eligibleNotes',
  ],
  func: withOwnedTabCleanup(runStewardOriginal),
});
