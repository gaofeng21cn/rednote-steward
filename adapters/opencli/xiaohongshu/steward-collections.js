/**
 * Xiaohongshu Creator Note Collections (创作者合集) OpenCLI Adapter.
 *
 * Manages profile-homepage creator collections (`/api/sns/v1/note/collection/pc/*`)
 * through the logged-in Creator Center web session with lock-screen immunity
 * (`lockfree.mjs`) and deterministic tab cleanup (`owned-tab.mjs`).
 *
 * Platform constraints verified against Creator Center Webpack runtime:
 * - Regular note collections (`type: 0`) accept both `normal` (carousel) and `video` notes,
 *   render directly on the creator profile homepage (`笔记` tab top bar), and have no
 *   private/hide visibility toggle.
 * - `name` <= 20 Unicode characters; `desc` <= 50 Unicode characters (`type: 0`).
 * - `add_note`, `remove_note`, and `sorting_note` accept comma-separated `noteIds`.
 */
import * as fs from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

const CREATOR_HOST = ['creator', 'xiaohongshu', 'com'].join('.');
const CREATOR_ORIGIN = ['https', '://', CREATOR_HOST].join('');
const EDITH_ORIGIN = ['https', '://', ['edith', 'xiaohongshu', 'com'].join('.')].join('');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function unicodeLength(value) {
  return [...String(value ?? '')].length;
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

function validateCollectionMeta(title, desc) {
  if (!title) throw new ArgumentError('Collection title is required');
  if (unicodeLength(title) > 20) {
    throw new ArgumentError(`Collection title "${title}" exceeds 20 characters (${unicodeLength(title)})`);
  }
  if (desc && unicodeLength(desc) > 50) {
    throw new ArgumentError(`Collection description for "${title}" exceeds 50 characters (${unicodeLength(desc)})`);
  }
}

async function initCollectionApi(page) {
  const publishUrl = `${CREATOR_ORIGIN}/publish/publish?source=official`;
  await page.goto(publishUrl);
  await ensureLockFreePage(page, { force: true });
  await page.wait({ time: 2.2 });
  await pumpCompositorFrame(page);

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
          if (mHttp && mHttp.LV && typeof mHttp.LV.get === 'function' && typeof mHttp.LV.post === 'function') {
            window.__stewardCollectionHttp = mHttp.LV;
          }
        } catch {}
        try {
          const mOrigin = req(58494);
          if (mOrigin && typeof mOrigin.pG === 'function') {
            const resolved = String(mOrigin.pG() || '').trim();
            if (resolved.startsWith('http')) window.__stewardCollectionOrigin = resolved;
          }
        } catch {}
        if ((!window.__stewardCollectionHttp || !window.__stewardCollectionOrigin) && req && req.m) {
          for (const id of Object.keys(req.m)) {
            try {
              const mod = req(id);
              if (!window.__stewardCollectionHttp && mod && mod.LV && typeof mod.LV.get === 'function' && typeof mod.LV.post === 'function') {
                window.__stewardCollectionHttp = mod.LV;
              }
              if (!window.__stewardCollectionOrigin && mod && typeof mod.pG === 'function') {
                const cand = String(mod.pG() || '').trim();
                if (cand.startsWith('http') && cand.includes('edith')) {
                  window.__stewardCollectionOrigin = cand;
                }
              }
              if (window.__stewardCollectionHttp && window.__stewardCollectionOrigin) break;
            } catch {}
          }
        }
      }]);
      if (!window.__stewardCollectionOrigin) window.__stewardCollectionOrigin = fallbackOrigin;
      return {
        ok: Boolean(window.__stewardCollectionHttp),
        origin: window.__stewardCollectionOrigin || '',
        href,
      };
    })(${JSON.stringify(EDITH_ORIGIN)})`);

    if (ready?.authRequired) {
      throw new CommandExecutionError('Creator Center session is not signed in (auth_required)');
    }
    if (ready?.ok) return;
    if (attempt === 0) {
      await page.wait({ time: 1.8 });
      await pumpCompositorFrame(page);
    }
  }
  throw new CommandExecutionError('Unable to initialize Xiaohongshu Creator Collection web client; confirm Creator Center is signed in');
}

async function fetchAllCollections(page, { includeDetails = true, withNotes = false } = {}) {
  const collections = await page.evaluate(`(async (opts) => {
    const http = window.__stewardCollectionHttp;
    const origin = window.__stewardCollectionOrigin;
    const rawList = [];
    const seen = new Set();
    let cursor = '';
    for (let round = 0; round < 15; round += 1) {
      const params = cursor ? { cursor: String(cursor) } : {};
      const res = await http.get(origin + '/api/sns/v1/note/collection/pc/list', { params, transform: true });
      const arr = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
      if (!arr.length) break;
      let added = 0;
      for (const item of arr) {
        const cid = String(item?.id || item?.collectionId || '').trim();
        if (!cid || cid === 'create_collection' || seen.has(cid)) continue;
        seen.add(cid);
        rawList.push(item);
        added += 1;
      }
      const nextCursor = String(arr[arr.length - 1]?.cursor || '').trim();
      if (!nextCursor || nextCursor === cursor || added === 0) break;
      cursor = nextCursor;
    }

    const detailed = rawList.map((item) => ({
      id: String(item?.id || item?.collectionId || '').trim(),
      name: String(item?.name || '').trim(),
      desc: String(item?.desc || '').trim(),
      noteNum: Number(item?.noteNum || 0),
      viewNum: Number(item?.viewNum || 0),
      type: Number(item?.type || 0),
      paid: Number(item?.paid || 0),
      shareLink: String(item?.shareInfo?.shareLink || '').trim(),
    }));

    if (opts.includeDetails) {
      for (let i = 0; i < detailed.length; i += 4) {
        const slice = detailed.slice(i, i + 4);
        await Promise.all(slice.map(async (entry) => {
          try {
            const info = await http.get(origin + '/api/sns/v1/note/collection/pc/info', {
              params: { collectionId: entry.id },
              transform: true,
            });
            if (info && typeof info === 'object') {
              entry.name = String(info.name ?? entry.name).trim();
              entry.desc = String(info.desc ?? entry.desc).trim();
              entry.noteNum = Number(info.noteNum ?? entry.noteNum ?? 0);
              entry.viewNum = Number(info.viewNum ?? entry.viewNum ?? 0);
              entry.type = Number(info.type ?? entry.type ?? 0);
              entry.paid = Number(info.paid ?? entry.paid ?? 0);
              entry.shareLink = String(info.shareInfo?.shareLink || entry.shareLink || '').trim();
            }
          } catch {}
        }));
      }
    }

    if (opts.withNotes) {
      for (let i = 0; i < detailed.length; i += 3) {
        const slice = detailed.slice(i, i + 3);
        await Promise.all(slice.map(async (entry) => {
          const items = [];
          const noteIds = [];
          const noteSeen = new Set();
          let nCursor = '';
          for (let pageIdx = 0; pageIdx < 60; pageIdx += 1) {
            const params = nCursor ? { collectionId: entry.id, cursor: nCursor } : { collectionId: entry.id };
            const nRes = await http.get(origin + '/api/sns/v1/note/collection/pc/list_note_v2', {
              params,
              transform: true,
            });
            const list = Array.isArray(nRes?.items) ? nRes.items : [];
            let pageAdded = 0;
            for (const n of list) {
              const nid = String(n?.id || n?.noteId || '').trim();
              if (!nid || noteSeen.has(nid)) continue;
              noteSeen.add(nid);
              noteIds.push(nid);
              items.push({
                id: nid,
                title: String(n?.title || '').trim(),
                type: String(n?.type || '').trim(),
                time: n?.time ?? null,
              });
              pageAdded += 1;
            }
            const down = String(nRes?.downCursor || '').trim();
            if (!down || down === nCursor || list.length === 0 || pageAdded === 0) break;
            nCursor = down;
          }
          entry.noteIds = noteIds;
          entry.items = items;
          entry.noteNum = noteIds.length;
        }));
      }
    }

    return detailed;
  })(${JSON.stringify({ includeDetails, withNotes })})`);
  return Array.isArray(collections) ? collections : [];
}

async function fetchCollectionNotes(page, collectionId) {
  const res = await page.evaluate(`(async (cid) => {
    const http = window.__stewardCollectionHttp;
    const origin = window.__stewardCollectionOrigin;
    const items = [];
    const noteIds = [];
    const seen = new Set();
    let cursor = '';
    for (let round = 0; round < 60; round += 1) {
      const params = cursor ? { collectionId: cid, cursor } : { collectionId: cid };
      const data = await http.get(origin + '/api/sns/v1/note/collection/pc/list_note_v2', {
        params,
        transform: true,
      });
      const list = Array.isArray(data?.items) ? data.items : [];
      let added = 0;
      for (const n of list) {
        const nid = String(n?.id || n?.noteId || '').trim();
        if (!nid || seen.has(nid)) continue;
        seen.add(nid);
        noteIds.push(nid);
        items.push({
          id: nid,
          title: String(n?.title || '').trim(),
          type: String(n?.type || '').trim(),
          time: n?.time ?? null,
        });
        added += 1;
      }
      const down = String(data?.downCursor || '').trim();
      if (!down || down === cursor || list.length === 0 || added === 0) break;
      cursor = down;
    }
    return { items, noteIds };
  })(${JSON.stringify(collectionId)})`);
  return {
    items: Array.isArray(res?.items) ? res.items : [],
    noteIds: Array.isArray(res?.noteIds) ? res.noteIds : [],
  };
}

async function mutateCollectionNotesBatch(page, endpoint, collectionId, noteIdsBatch) {
  return await page.evaluate(`(async (payload) => {
    const http = window.__stewardCollectionHttp;
    const origin = window.__stewardCollectionOrigin;
    try {
      await http.post(origin + '/api/sns/v1/note/collection/pc/' + payload.endpoint, {
        collectionId: payload.collectionId,
        noteIds: payload.noteIds.join(','),
      }, { transform: true });
      return { ok: true };
    } catch (err) {
      const msg = String(err?.msg || err?.message || err || '');
      const code = Number(err?.code || 0);
      if (code === 300012 || code === -9100 || /频繁|限制|风控|稍后/.test(msg)) {
        return { ok: false, rateLimited: { stage: payload.endpoint, collectionId: payload.collectionId, code, message: msg } };
      }
      return { ok: false, code, error: msg.slice(0, 180) };
    }
  })(${JSON.stringify({ endpoint, collectionId, noteIds: noteIdsBatch })})`);
}

async function runBatchedNoteMutation(page, { endpoint, collectionId, noteIds, batchSize = 20, delayMs = 600 }) {
  const succeeded = [];
  const skipped = [];
  let rateLimited = null;
  const size = Math.max(1, Math.min(50, Number(batchSize) || 20));

  for (let offset = 0; offset < noteIds.length; offset += size) {
    const chunk = noteIds.slice(offset, offset + size);
    const step = await mutateCollectionNotesBatch(page, endpoint, collectionId, chunk);
    if (step?.rateLimited) {
      rateLimited = step.rateLimited;
      break;
    }
    if (step?.ok) {
      succeeded.push(...chunk);
    } else if (chunk.length === 1) {
      skipped.push({ noteId: chunk[0], code: step?.code || 0, error: step?.error || 'mutation_failed' });
    } else {
      for (const nid of chunk) {
        const single = await mutateCollectionNotesBatch(page, endpoint, collectionId, [nid]);
        if (single?.rateLimited) {
          rateLimited = single.rateLimited;
          break;
        }
        if (single?.ok) succeeded.push(nid);
        else skipped.push({ noteId: nid, code: single?.code || 0, error: single?.error || 'mutation_failed' });
        await sleep(220);
      }
      if (rateLimited) break;
    }
    if (offset + size < noteIds.length) {
      await sleep(Math.max(200, Number(delayMs) || 600) + Math.floor(Math.random() * 180));
    }
  }
  return { succeeded, skipped, rateLimited };
}

export async function runStewardCollections(page, kwargs) {
  const action = String(kwargs.action || 'list').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!userId) throw new ArgumentError('--user-id is required for steward-collections');
  if (!['list', 'notes', 'ensure', 'assign', 'remove', 'delete', 'sort'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-collections action "${action}"; expected list, notes, ensure, assign, remove, delete or sort`);
  }

  await initCollectionApi(page);
  const withNotes = kwargs['with-notes'] === true || kwargs['with-notes'] === 'true';
  let liveCollections = await fetchAllCollections(page, {
    includeDetails: true,
    withNotes: action === 'list' && withNotes,
  });

  if (action === 'list') {
    return [{
      action: 'list',
      ok: true,
      userId,
      totalCollections: liveCollections.length,
      collections: liveCollections,
    }];
  }

  if (action === 'notes') {
    const target = String(kwargs.collection || '').trim();
    if (!target) throw new ArgumentError('--collection <collectionIdOrTitle> is required for action=notes');
    const found = liveCollections.find(c => c.id === target || c.name === target);
    if (!found) throw new CommandExecutionError(`Collection not found: ${target}`);
    const { items, noteIds } = await fetchCollectionNotes(page, found.id);
    return [{
      action: 'notes',
      ok: true,
      userId,
      collection: { ...found, noteNum: noteIds.length },
      items,
      noteIds,
      count: noteIds.length,
    }];
  }

  if (action === 'ensure') {
    let specs = [];
    const parsedSpecs = parseJsonOption(kwargs.specs, '--specs');
    if (Array.isArray(parsedSpecs)) {
      specs = parsedSpecs;
    } else if (parsedSpecs && Array.isArray(parsedSpecs.collections)) {
      specs = parsedSpecs.collections;
    } else if (kwargs.title) {
      specs = [{
        collectionId: String(kwargs['collection-id'] || '').trim(),
        legacyCollectionId: String(kwargs['legacy-collection-id'] || '').trim(),
        title: String(kwargs.title).trim(),
        desc: String(kwargs.desc ?? '').trim(),
        order: 1,
      }];
    }
    if (!specs.length) throw new ArgumentError('ensure requires --title or --specs JSON');

    const normalized = specs.map((item, idx) => {
      const title = String(item.title || item.name || '').trim();
      const desc = String(item.desc || item.description || '').trim();
      validateCollectionMeta(title, desc);
      return {
        key: String(item.key || item.id || item.domainId || title || `collection_${idx + 1}`).trim(),
        collectionId: item.collectionId ? String(item.collectionId).trim() : '',
        legacyCollectionId: item.legacyCollectionId ? String(item.legacyCollectionId).trim() : '',
        title,
        desc,
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx + 1,
      };
    });

    const matchedIds = new Set();
    const resolved = [];
    const orderedReverse = [...normalized].sort((a, b) => b.order - a.order);

    for (const spec of orderedReverse) {
      let existing = spec.collectionId
        ? liveCollections.find(c => c.id === spec.collectionId && !matchedIds.has(c.id))
        : null;
      if (!existing) {
        existing = liveCollections.find(c => c.name === spec.title && !matchedIds.has(c.id)) || null;
      }
      if (!existing && spec.legacyCollectionId) {
        existing = liveCollections.find(c => c.id === spec.legacyCollectionId && !matchedIds.has(c.id)) || null;
      }

      if (existing) {
        matchedIds.add(existing.id);
        const previousTitle = existing.name;
        const upgradedFromLegacy = Boolean(spec.legacyCollectionId && existing.id === spec.legacyCollectionId && previousTitle !== spec.title);
        const updated = existing.name !== spec.title || existing.desc !== spec.desc;
        if (updated) {
          await page.evaluate(`(async (p) => {
            await window.__stewardCollectionHttp.post(
              window.__stewardCollectionOrigin + '/api/sns/v1/note/collection/pc/update',
              { collectionId: p.id, name: p.title, desc: p.desc },
              { transform: true }
            );
            return true;
          })(${JSON.stringify({ id: existing.id, title: spec.title, desc: spec.desc })})`);
          await sleep(380);
        }
        resolved.push({
          ...spec,
          collectionId: existing.id,
          created: false,
          updated,
          upgradedFromLegacy,
          previousTitle,
        });
      } else {
        const created = await page.evaluate(`(async (p) => {
          return await window.__stewardCollectionHttp.post(
            window.__stewardCollectionOrigin + '/api/sns/v1/note/collection/pc/create',
            { name: p.title, desc: p.desc, type: 0 },
            { transform: true }
          );
        })(${JSON.stringify({ title: spec.title, desc: spec.desc })})`);
        await sleep(450);
        let newId = String(created?.collectionId || created?.collection_id || created?.id || '').trim();
        if (!newId) {
          liveCollections = await fetchAllCollections(page, { includeDetails: false });
          newId = liveCollections.find(c => c.name === spec.title && !matchedIds.has(c.id))?.id || '';
        }
        if (!newId) throw new CommandExecutionError(`Failed to resolve collection ID after creating "${spec.title}"`);
        matchedIds.add(newId);
        resolved.push({
          ...spec,
          collectionId: newId,
          created: true,
          updated: false,
          upgradedFromLegacy: false,
          previousTitle: '',
        });
      }
    }

    const deleteEmptyUnlisted = kwargs['delete-empty-unlisted'] === true || kwargs['delete-empty-unlisted'] === 'true';
    const unlistedActions = [];
    if (deleteEmptyUnlisted) {
      liveCollections = await fetchAllCollections(page, { includeDetails: true });
      const wantedTitles = new Set(normalized.map(s => s.title));
      for (const c of liveCollections) {
        if (matchedIds.has(c.id) || wantedTitles.has(c.name)) continue;
        if (Number(c.paid || 0) === 1) {
          unlistedActions.push({ id: c.id, name: c.name, action: 'preserved_paid' });
          continue;
        }
        if (Number(c.noteNum || 0) === 0) {
          const check = await fetchCollectionNotes(page, c.id);
          if (check.noteIds.length === 0) {
            await page.evaluate(`(async (cid) => {
              await window.__stewardCollectionHttp.post(
                window.__stewardCollectionOrigin + '/api/sns/v1/note/collection/pc/delete',
                { collectionId: cid },
                { transform: true }
              );
              return true;
            })(${JSON.stringify(c.id)})`);
            await sleep(340);
            unlistedActions.push({ id: c.id, name: c.name, action: 'deleted_empty' });
          } else {
            unlistedActions.push({ id: c.id, name: c.name, action: 'preserved_non_empty', noteCount: check.noteIds.length });
          }
        }
      }
    }

    const finalCollections = await fetchAllCollections(page, { includeDetails: true });
    resolved.sort((a, b) => a.order - b.order);
    return [{
      action: 'ensure',
      ok: true,
      userId,
      ensured: resolved,
      unlistedActions,
      collections: finalCollections,
    }];
  }

  if (action === 'assign' || action === 'remove') {
    const endpoint = action === 'assign' ? 'add_note' : 'remove_note';
    const batchSize = Math.max(1, Math.min(50, Number(kwargs['batch-size'] ?? 20) || 20));
    const delayMs = Math.max(200, Number(kwargs['delay-ms'] ?? 600) || 600);
    const parsedPlan = parseJsonOption(kwargs.plan, '--plan');

    if (parsedPlan) {
      const steps = Array.isArray(parsedPlan) ? parsedPlan : (parsedPlan.steps || parsedPlan.items || []);
      if (!steps.length) throw new ArgumentError('--plan must contain at least one { collection, notes } item');
      const results = [];
      let rateLimited = null;
      for (const stepSpec of steps) {
        const token = String(stepSpec.collection || stepSpec.collectionId || '').trim();
        const found = liveCollections.find(c => c.id === token || c.name === token);
        if (!found) throw new CommandExecutionError(`Target collection not found in plan: ${token}`);
        const noteList = (Array.isArray(stepSpec.notes) ? stepSpec.notes : String(stepSpec.notes || '').split(','))
          .map(s => String(s).trim())
          .filter(Boolean);
        if (!noteList.length) continue;
        const outcome = await runBatchedNoteMutation(page, {
          endpoint,
          collectionId: found.id,
          noteIds: noteList,
          batchSize,
          delayMs,
        });
        results.push({
          collectionId: found.id,
          collectionTitle: found.name,
          ...(action === 'assign' ? { assigned: outcome.succeeded } : { removed: outcome.succeeded }),
          skipped: outcome.skipped,
          rateLimited: outcome.rateLimited,
        });
        if (outcome.rateLimited) {
          rateLimited = outcome.rateLimited;
          break;
        }
        await sleep(Math.min(delayMs, 450));
      }
      return [{
        action,
        ok: !rateLimited,
        userId,
        results,
        rateLimited,
      }];
    }

    const target = String(kwargs.collection || '').trim();
    if (!target) throw new ArgumentError(`--collection <collectionIdOrTitle> is required for action=${action}`);
    const found = liveCollections.find(c => c.id === target || c.name === target);
    if (!found) throw new CommandExecutionError(`Target collection not found: ${target}`);
    const noteIds = String(kwargs.notes || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!noteIds.length) throw new ArgumentError(`--notes <noteId,...> is required for action=${action}`);

    const outcome = await runBatchedNoteMutation(page, {
      endpoint,
      collectionId: found.id,
      noteIds,
      batchSize,
      delayMs,
    });
    return [{
      action,
      ok: !outcome.rateLimited,
      userId,
      collectionId: found.id,
      collectionTitle: found.name,
      ...(action === 'assign' ? { assigned: outcome.succeeded } : { removed: outcome.succeeded }),
      skipped: outcome.skipped,
      rateLimited: outcome.rateLimited,
    }];
  }

  if (action === 'delete') {
    const rawTargets = String(kwargs.collection || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!rawTargets.length) throw new ArgumentError('--collection <collectionIdOrTitle,...> is required for action=delete');
    const force = kwargs.force === true || kwargs.force === 'true';
    const deleted = [];
    const refusedNonEmpty = [];
    const notFound = [];

    for (const token of rawTargets) {
      const hit = liveCollections.find(c => c.id === token || c.name === token);
      if (!hit) {
        notFound.push(token);
        continue;
      }
      if (Number(hit.paid || 0) === 1) {
        refusedNonEmpty.push({ id: hit.id, name: hit.name, reason: 'paid_collection_protected' });
        continue;
      }
      const check = await fetchCollectionNotes(page, hit.id);
      if (check.noteIds.length > 0 && !force) {
        refusedNonEmpty.push({ id: hit.id, name: hit.name, noteCount: check.noteIds.length, reason: 'collection_not_empty' });
        continue;
      }
      await page.evaluate(`(async (cid) => {
        await window.__stewardCollectionHttp.post(
          window.__stewardCollectionOrigin + '/api/sns/v1/note/collection/pc/delete',
          { collectionId: cid },
          { transform: true }
        );
        return true;
      })(${JSON.stringify(hit.id)})`);
      deleted.push({ id: hit.id, name: hit.name, previousNoteCount: check.noteIds.length });
      await sleep(340);
    }

    const finalCollections = await fetchAllCollections(page, { includeDetails: true });
    return [{
      action: 'delete',
      ok: refusedNonEmpty.length === 0,
      userId,
      deleted,
      refusedNonEmpty,
      notFound,
      collections: finalCollections,
    }];
  }

  // action === 'sort'
  const target = String(kwargs.collection || '').trim();
  if (!target) throw new ArgumentError('--collection <collectionIdOrTitle> is required for action=sort');
  const found = liveCollections.find(c => c.id === target || c.name === target);
  if (!found) throw new CommandExecutionError(`Target collection not found: ${target}`);
  const noteIds = String(kwargs.notes || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (!noteIds.length) throw new ArgumentError('--notes <noteId,...> is required for action=sort');

  await page.evaluate(`(async (p) => {
    await window.__stewardCollectionHttp.post(
      window.__stewardCollectionOrigin + '/api/sns/v1/note/collection/pc/sorting_note',
      { collectionId: p.collectionId, noteIds: p.noteIds.join(',') },
      { transform: true }
    );
    return true;
  })(${JSON.stringify({ collectionId: found.id, noteIds })})`);

  return [{
    action: 'sort',
    ok: true,
    userId,
    collectionId: found.id,
    collectionTitle: found.name,
    noteIds,
    count: noteIds.length,
  }];
}

cli({
  site: 'xiaohongshu',
  name: 'steward-collections',
  description: 'List, create/rename, migrate notes across, sort, and prune Xiaohongshu creator note collections',
  access: 'write',
  domain: CREATOR_HOST,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'action', positional: true, default: 'list', help: 'Action: list, notes, ensure, assign, remove, delete, or sort' },
    { name: 'user-id', required: true, help: 'Platform user ID of the bound account' },
    { name: 'collection', default: '', help: 'Collection ID or exact title (comma-separated allowed for delete)' },
    { name: 'collection-id', default: '', help: 'Explicit target collection ID (for single-collection ensure)' },
    { name: 'legacy-collection-id', default: '', help: 'Legacy collection ID to rename in-place (for single-collection ensure)' },
    { name: 'title', default: '', help: 'Collection title, max 20 chars (for single-collection ensure)' },
    { name: 'desc', default: '', help: 'Collection description, max 50 chars (for single-collection ensure)' },
    { name: 'specs', default: '', help: 'JSON array or file path of collection specs (for batch ensure)' },
    { name: 'plan', default: '', help: 'JSON array or file path of { collection, notes } steps (for multi-collection assign/remove)' },
    { name: 'with-notes', type: 'bool', default: false, help: 'Include member noteIds for every collection during list' },
    { name: 'delete-empty-unlisted', type: 'bool', default: false, help: 'Delete verified 0-note unlisted collections during ensure' },
    { name: 'force', type: 'bool', default: false, help: 'Allow deleting non-empty non-paid collections during delete' },
    { name: 'notes', default: '', help: 'Comma-separated 24-char note IDs for assign, remove, or sort' },
    { name: 'batch-size', type: 'int', default: 20, help: 'Comma-separated batch size per API call (1-50)' },
    { name: 'delay-ms', type: 'int', default: 600, help: 'Inter-batch pacing delay in milliseconds' },
  ],
  columns: [
    'action', 'ok', 'userId', 'totalCollections', 'collections', 'collection',
    'ensured', 'unlistedActions', 'assigned', 'removed', 'deleted', 'refusedNonEmpty',
    'notFound', 'results', 'skipped', 'rateLimited', 'items', 'noteIds', 'count',
  ],
  func: withOwnedTabCleanup(runStewardCollections),
});
