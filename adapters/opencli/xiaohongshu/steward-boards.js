/**
 * Xiaohongshu Public & Private Profile Boards (专辑 / Albums) OpenCLI Adapter.
 *
 * Manages profile boards cleanly through the logged-in web session with
 * lock-screen immunity (`lockfree.mjs`) and deterministic tab cleanup (`owned-tab.mjs`).
 */
import * as fs from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

const WEB_HOST = ['www', 'xiaohongshu', 'com'].join('.');
const WEB_ORIGIN = ['https', '://', WEB_HOST].join('');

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

async function initBoardApi(page, userId) {
  const profileUrl = `${WEB_ORIGIN}/user/profile/${encodeURIComponent(userId)}?tab=fav&subTab=board`;
  await page.goto(profileUrl);
  await ensureLockFreePage(page, { force: true });
  await page.wait({ time: 2.0 });
  await pumpCompositorFrame(page);
  const ready = await page.evaluate(`(() => {
    if (!Array.isArray(window.webpackChunkxhs_pc_web)) return { ok: false, error: 'webpackChunkxhs_pc_web unavailable' };
    window.webpackChunkxhs_pc_web.push([[Symbol()], {}, (req) => {
      try { window.__stewardBoardApi = req(25717); } catch {}
      if (!window.__stewardBoardApi && req && req.m) {
        for (const id of Object.keys(req.m)) {
          try {
            const mod = req(id);
            if (mod && typeof mod.yC === 'function' && typeof mod.AM === 'function' && typeof mod.d0 === 'function') {
              window.__stewardBoardApi = mod;
              break;
            }
          } catch {}
        }
      }
    }]);
    return { ok: Boolean(window.__stewardBoardApi) };
  })()`);
  if (!ready?.ok) {
    throw new CommandExecutionError('Unable to initialize Xiaohongshu profile board web module; confirm the web profile session is signed in');
  }
}

async function fetchAllBoards(page, userId) {
  const boards = await page.evaluate(`(async (uid) => {
    const api = window.__stewardBoardApi;
    const all = [];
    for (let p = 1; p <= 8; p += 1) {
      const res = await api.yC({ params: { userId: uid, page: p, num: 30 } });
      const list = res?.boards || [];
      for (const b of list) {
        if (!all.some(x => x.id === b.id)) all.push(b);
      }
      if (list.length < 30 || all.length >= Number(res?.boardCount || 0)) break;
    }
    return all.map(b => ({
      id: String(b.id || ''),
      name: String(b.name || ''),
      desc: String(b.desc || ''),
      privacy: Number(b.privacy || 0),
      visibility: Number(b.privacy || 0) === 1 ? 'private' : 'public',
      total: Number(b.total || 0),
      covers: Array.isArray(b.images) ? b.images.length : 0,
    }));
  })(${JSON.stringify(userId)})`);
  return Array.isArray(boards) ? boards : [];
}

async function fetchBoardNoteIds(page, boardId) {
  const ids = await page.evaluate(`(async (bid) => {
    const api = window.__stewardBoardApi;
    const out = [];
    let cursor = '';
    for (let round = 0; round < 50; round += 1) {
      const res = await api.Ks({
        params: { boardId: bid, num: 30, cursor, imageFormats: 'jpg,webp,avif' },
      });
      const notes = res?.notes || [];
      for (const n of notes) {
        const nid = String(n?.noteId || n?.id || '').trim();
        if (nid) out.push(nid);
      }
      if (!res?.hasMore || !res?.cursor || notes.length === 0) break;
      cursor = String(res.cursor);
    }
    return out;
  })(${JSON.stringify(boardId)})`);
  return Array.isArray(ids) ? ids : [];
}

async function assignNoteToBoardOnPage(page, noteId, boardId) {
  return await page.evaluate(`(async (item) => {
    const api = window.__stewardBoardApi;
    try {
      await api.B1({ noteId: item.noteId });
    } catch (ce) {
      const cmsg = String(ce?.msg || ce?.message || ce || '');
      const ccode = Number(ce?.code || 0);
      if (ccode === 300012 || ccode === -9100 || /频繁|限制|风控|稍后/.test(cmsg)) {
        return { ok: false, rateLimited: { stage: 'collect', noteId: item.noteId, code: ccode, message: cmsg } };
      }
    }
    try {
      await api.d0({ targetBoardId: item.boardId, notesId: item.noteId });
      return { ok: true, noteId: item.noteId, boardId: item.boardId };
    } catch (me) {
      const mmsg = String(me?.msg || me?.message || me || '');
      const mcode = Number(me?.code || 0);
      if (mcode === 300012 || mcode === -9100 || /频繁|限制|风控|稍后/.test(mmsg)) {
        return { ok: false, rateLimited: { stage: 'move', noteId: item.noteId, code: mcode, message: mmsg } };
      }
      return { ok: false, skippedUnavailable: true, noteId: item.noteId, error: mmsg.slice(0, 140) };
    }
  })(${JSON.stringify({ noteId, boardId })})`);
}

export async function runStewardBoards(page, kwargs) {
  const action = String(kwargs.action || 'list').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!userId) throw new ArgumentError('--user-id is required for steward-boards');
  if (!['list', 'ensure', 'assign', 'reorder', 'notes'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-boards action "${action}"; expected list, notes, ensure, assign or reorder`);
  }

  await initBoardApi(page, userId);
  let liveBoards = await fetchAllBoards(page, userId);

  if (action === 'list') {
    return [{
      action: 'list',
      userId,
      totalBoards: liveBoards.length,
      publicBoards: liveBoards.filter(b => b.privacy === 0),
      privateBoards: liveBoards.filter(b => b.privacy === 1),
      boards: liveBoards,
    }];
  }

  if (action === 'notes') {
    const target = String(kwargs.board || '').trim();
    if (!target) throw new ArgumentError('--board <boardIdOrTitle> is required for action=notes');
    const found = liveBoards.find(b => b.id === target || b.name === target);
    if (!found) throw new CommandExecutionError(`Board not found: ${target}`);
    const noteIds = await fetchBoardNoteIds(page, found.id);
    return [{ action: 'notes', userId, board: found, noteIds, count: noteIds.length }];
  }

  if (action === 'ensure') {
    let specs = [];
    const parsedSpecs = parseJsonOption(kwargs.specs, '--specs');
    if (Array.isArray(parsedSpecs)) {
      specs = parsedSpecs;
    } else if (parsedSpecs && Array.isArray(parsedSpecs.boards)) {
      specs = parsedSpecs.boards;
    } else if (kwargs.title) {
      specs = [{
        title: String(kwargs.title).trim(),
        desc: String(kwargs.desc ?? '').trim(),
        privacy: String(kwargs.privacy || 'public').trim().toLowerCase() === 'private' ? 1 : 0,
        order: 1,
      }];
    }
    if (!specs.length) throw new ArgumentError('ensure requires --title or --specs JSON');

    const normalized = specs.map((item, idx) => ({
      key: String(item.key || item.id || item.domainId || item.title || item.name || `board_${idx + 1}`).trim(),
      boardId: item.boardId ? String(item.boardId).trim() : '',
      title: String(item.title || item.name || '').trim(),
      desc: String(item.desc || item.description || '').trim(),
      privacy: item.privacy === 1 || item.privacy === 'private' || item.visibility === 'private' ? 1 : 0,
      order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx + 1,
    }));
    if (normalized.some(item => !item.title)) throw new ArgumentError('Every board spec requires a nonempty title');

    const matchedIds = new Set();
    const resolved = [];
    const orderedReverse = [...normalized].sort((a, b) => b.order - a.order);

    for (const spec of orderedReverse) {
      let existing = spec.boardId ? liveBoards.find(b => b.id === spec.boardId) : null;
      if (!existing) {
        existing = liveBoards.find(b => b.name === spec.title && !matchedIds.has(b.id));
      }
      if (existing) {
        matchedIds.add(existing.id);
        if (existing.name !== spec.title || existing.desc !== spec.desc || existing.privacy !== spec.privacy) {
          await page.evaluate(`(async (p) => {
            await window.__stewardBoardApi.AM({
              boardid: p.id,
              name: p.title,
              desc: p.desc,
              privacy: p.privacy,
            });
            return true;
          })(${JSON.stringify({ id: existing.id, title: spec.title, desc: spec.desc, privacy: spec.privacy })})`);
          await sleep(360);
        }
        resolved.push({ ...spec, boardId: existing.id, created: false });
      } else {
        const created = await page.evaluate(`(async (p) => {
          return await window.__stewardBoardApi.xh({
            name: p.title,
            desc: p.desc,
            privacy: p.privacy,
          });
        })(${JSON.stringify({ title: spec.title, desc: spec.desc, privacy: spec.privacy })})`);
        await sleep(420);
        let newId = String(created?.id || created?.board_id || '').trim();
        if (!newId) {
          liveBoards = await fetchAllBoards(page, userId);
          newId = liveBoards.find(b => b.name === spec.title && !matchedIds.has(b.id))?.id || '';
        }
        if (!newId) throw new CommandExecutionError(`Failed to resolve board ID after creating "${spec.title}"`);
        matchedIds.add(newId);
        resolved.push({ ...spec, boardId: newId, created: true });
      }
    }

    const privatizeUnlisted = kwargs['privatize-unlisted'] === true || kwargs['privatize-unlisted'] === 'true';
    const deleteEmptyUnlisted = kwargs['delete-empty-unlisted'] === true || kwargs['delete-empty-unlisted'] === 'true';
    const unlistedActions = [];
    if (privatizeUnlisted || deleteEmptyUnlisted) {
      liveBoards = await fetchAllBoards(page, userId);
      const wantedTitles = new Set(normalized.map(s => s.title));
      for (const b of liveBoards) {
        if (matchedIds.has(b.id) || wantedTitles.has(b.name)) continue;
        if (deleteEmptyUnlisted && b.total === 0) {
          await page.evaluate(`(async (bid) => { await window.__stewardBoardApi.dV({ params: { boardId: bid } }); return true; })(${JSON.stringify(b.id)})`);
          await sleep(320);
          unlistedActions.push({ id: b.id, name: b.name, action: 'deleted_empty' });
        } else if (privatizeUnlisted && b.privacy === 0) {
          await page.evaluate(`(async (p) => {
            await window.__stewardBoardApi.AM({ boardid: p.id, name: p.name, desc: p.desc === '暂无简介' ? '' : p.desc, privacy: 1 });
            return true;
          })(${JSON.stringify(b)})`);
          await sleep(320);
          unlistedActions.push({ id: b.id, name: b.name, action: 'privatized' });
        }
      }
    }

    const finalBoards = await fetchAllBoards(page, userId);
    resolved.sort((a, b) => a.order - b.order);
    return [{
      action: 'ensure',
      userId,
      ensured: resolved,
      unlistedActions,
      boards: finalBoards,
    }];
  }

  if (action === 'assign') {
    const target = String(kwargs.board || '').trim();
    if (!target) throw new ArgumentError('--board <boardIdOrTitle> is required for action=assign');
    const found = liveBoards.find(b => b.id === target || b.name === target);
    if (!found) throw new CommandExecutionError(`Target board not found: ${target}`);
    const noteIds = String(kwargs.notes || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!noteIds.length) throw new ArgumentError('--notes <noteId,...> is required for action=assign');
    const delayMs = Math.max(250, Number(kwargs['delay-ms'] ?? 1000) || 1000);

    const assigned = [];
    const skipped = [];
    let rateLimited = null;
    for (let idx = 0; idx < noteIds.length; idx += 1) {
      const nid = noteIds[idx];
      const step = await assignNoteToBoardOnPage(page, nid, found.id);
      if (step?.rateLimited) {
        rateLimited = step.rateLimited;
        break;
      }
      if (step?.skippedUnavailable) {
        skipped.push({ noteId: nid, error: step.error });
      } else {
        assigned.push(nid);
      }
      if (idx + 1 < noteIds.length) {
        await sleep(delayMs + Math.floor(Math.random() * 240));
      }
    }
    return [{
      action: 'assign',
      ok: !rateLimited,
      userId,
      boardId: found.id,
      boardTitle: found.name,
      assigned,
      skipped,
      rateLimited,
    }];
  }

  // action === 'reorder'
  const rawOrder = String(kwargs.order || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!rawOrder.length) throw new ArgumentError('--order <boardIdOrTitle,...> is required for action=reorder');
  const resolvedBoards = rawOrder.map(token => {
    const hit = liveBoards.find(b => b.id === token || b.name === token);
    if (!hit) throw new CommandExecutionError(`Board not found in reorder list: ${token}`);
    return hit;
  });
  for (const b of [...resolvedBoards].reverse()) {
    await page.evaluate(`(async (p) => {
      await window.__stewardBoardApi.AM({
        boardid: p.id,
        name: p.name,
        desc: p.desc === '暂无简介' ? '' : p.desc,
        privacy: p.privacy,
      });
      return true;
    })(${JSON.stringify(b)})`);
    await sleep(350);
  }
  const finalBoards = await fetchAllBoards(page, userId);
  return [{
    action: 'reorder',
    userId,
    reordered: resolvedBoards.map(b => ({ id: b.id, name: b.name })),
    boards: finalBoards,
  }];
}

cli({
  site: 'xiaohongshu',
  name: 'steward-boards',
  description: 'List, create/update, assign notes to, and reorder Xiaohongshu profile boards (albums)',
  access: 'write',
  domain: WEB_HOST,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'action', positional: true, default: 'list', help: 'Action: list, notes, ensure, assign, or reorder' },
    { name: 'user-id', required: true, help: 'Platform user ID of the bound account' },
    { name: 'board', default: '', help: 'Board ID or exact board title (for notes/assign)' },
    { name: 'title', default: '', help: 'Board title (for single-board ensure)' },
    { name: 'desc', default: '', help: 'Board description (for single-board ensure)' },
    { name: 'privacy', default: 'public', help: 'public or private (for single-board ensure)' },
    { name: 'specs', default: '', help: 'JSON array or file path of board specs (for batch ensure)' },
    { name: 'privatize-unlisted', type: 'bool', default: false, help: 'Switch unlisted public boards to private during ensure' },
    { name: 'delete-empty-unlisted', type: 'bool', default: false, help: 'Delete empty unlisted boards during ensure' },
    { name: 'notes', default: '', help: 'Comma-separated 24-char note IDs to assign' },
    { name: 'order', default: '', help: 'Comma-separated board IDs or titles in top-to-bottom order' },
    { name: 'delay-ms', type: 'int', default: 1000, help: 'Inter-note pacing delay in milliseconds for batch assign' },
  ],
  columns: ['action', 'ok', 'userId', 'totalBoards', 'publicBoards', 'privateBoards', 'boards', 'ensured', 'assigned', 'skipped', 'rateLimited', 'reordered', 'noteIds', 'count'],
  func: withOwnedTabCleanup(runStewardBoards),
});
