import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { WEB_HOST, WEB_ORIGIN, csvList, isRateLimited, parseJsonOption, sleep, waitForWebpack } from './shared-dom.mjs';

const initBoardApi = (page, userId) => waitForWebpack(page, {
  url: `${WEB_ORIGIN}/user/profile/${encodeURIComponent(userId)}?tab=fav&subTab=board`,
  chunkGlobal: 'webpackChunkxhs_pc_web', label: 'Xiaohongshu profile board web module', waitSec: 1.5,
  initExpr: `window.webpackChunkxhs_pc_web.push([[Symbol()],{},req=>{try{window.__stewardBoardApi=req(25717);}catch{}if(!window.__stewardBoardApi&&req?.m)for(const id of Object.keys(req.m))try{const m=req(id);if(m&&typeof m.yC==='function'&&typeof m.AM==='function'&&typeof m.d0==='function'){window.__stewardBoardApi=m;break;}}catch{}}]);return{ok:Boolean(window.__stewardBoardApi)};`,
});

const fetchAllBoards = async (page, userId) => {
  const res = await page.evaluate(`(async (uid)=>{
    const api=window.__stewardBoardApi,all=[];
    for(let p=1;p<=8;p+=1){const r=await api.yC({params:{userId:uid,page:p,num:30}}),list=r?.boards||[];for(const b of list)if(!all.some(x=>x.id===b.id))all.push(b);if(list.length<30||all.length>=Number(r?.boardCount||0))break;}
    return all.map(b=>({id:String(b.id||''),name:String(b.name||''),desc:String(b.desc||''),privacy:Number(b.privacy||0),visibility:Number(b.privacy||0)===1?'private':'public',total:Number(b.total||0),covers:Array.isArray(b.images)?b.images.length:0}));
  })(${JSON.stringify(userId)})`);
  return Array.isArray(res) ? res : [];
};

const fetchBoardNoteIds = async (page, boardId) => {
  const ids = await page.evaluate(`(async (bid)=>{
    const api=window.__stewardBoardApi,out=[];let cursor='';
    for(let r=0;r<50;r+=1){const res=await api.Ks({params:{boardId:bid,num:30,cursor,imageFormats:'jpg,webp,avif'}}),notes=res?.notes||[];for(const n of notes){const nid=String(n?.noteId||n?.id||'').trim();if(nid)out.push(nid);}if(!res?.hasMore||!res?.cursor||!notes.length)break;cursor=String(res.cursor);}
    return out;
  })(${JSON.stringify(boardId)})`);
  return Array.isArray(ids) ? ids : [];
};

const updateBoard = (page, b, title = b.name, desc = b.desc === '暂无简介' ? '' : b.desc, privacy = b.privacy) =>
  page.evaluate(`(async (p)=>{await window.__stewardBoardApi.AM({boardid:p.id,name:p.title,desc:p.desc,privacy:p.privacy});return true;})(${JSON.stringify({ id: b.id, title, desc, privacy })})`);

export async function runStewardBoards(page, kwargs) {
  const action = String(kwargs.action || 'list').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!userId) throw new ArgumentError('--user-id is required for steward-boards');
  if (!['list', 'ensure', 'assign', 'reorder', 'notes'].includes(action)) throw new ArgumentError(`Unsupported steward-boards action "${action}"; expected list, notes, ensure, assign or reorder`);
  await initBoardApi(page, userId);
  let live = await fetchAllBoards(page, userId);
  const find = (tok, msg = `Board not found: ${tok}`) => { const h = live.find((b) => b.id === tok || b.name === tok); if (!h) throw new CommandExecutionError(msg); return h; };

  if (action === 'list') return [{ action: 'list', userId, totalBoards: live.length, publicBoards: live.filter((b) => b.privacy === 0), privateBoards: live.filter((b) => b.privacy === 1), boards: live }];
  if (action === 'notes') {
    const target = String(kwargs.board || '').trim();
    if (!target) throw new ArgumentError('--board <boardIdOrTitle> is required for action=notes');
    const found = find(target), noteIds = await fetchBoardNoteIds(page, found.id);
    return [{ action: 'notes', userId, board: found, noteIds, count: noteIds.length }];
  }
  if (action === 'ensure') {
    const parsed = parseJsonOption(kwargs.specs, '--specs');
    const specs = Array.isArray(parsed) ? parsed : (parsed?.boards || (kwargs.title ? [{ title: String(kwargs.title).trim(), desc: String(kwargs.desc ?? '').trim(), privacy: String(kwargs.privacy || 'public').trim().toLowerCase() === 'private' ? 1 : 0, order: 1 }] : []));
    if (!specs.length) throw new ArgumentError('ensure requires --title or --specs JSON');
    const norm = specs.map((it, i) => ({
      key: String(it.key || it.id || it.domainId || it.title || it.name || `board_${i + 1}`).trim(),
      boardId: it.boardId ? String(it.boardId).trim() : '',
      title: String(it.title || it.name || '').trim(),
      desc: String(it.desc || it.description || '').trim(),
      privacy: it.privacy === 1 || it.privacy === 'private' || it.visibility === 'private' ? 1 : 0,
      order: Number.isFinite(Number(it.order)) ? Number(it.order) : i + 1,
    }));
    if (norm.some((it) => !it.title)) throw new ArgumentError('Every board spec requires a nonempty title');
    const matched = new Set(), resolved = [];
    for (const spec of [...norm].sort((a, b) => b.order - a.order)) {
      const ex = (spec.boardId ? live.find((b) => b.id === spec.boardId) : null) || live.find((b) => b.name === spec.title && !matched.has(b.id));
      if (ex) {
        matched.add(ex.id);
        if (ex.name !== spec.title || ex.desc !== spec.desc || ex.privacy !== spec.privacy) { await updateBoard(page, ex, spec.title, spec.desc, spec.privacy); await sleep(360); }
        resolved.push({ ...spec, boardId: ex.id, created: false });
      } else {
        const cr = await page.evaluate(`(async (p)=>await window.__stewardBoardApi.xh({name:p.title,desc:p.desc,privacy:p.privacy}))(${JSON.stringify({ title: spec.title, desc: spec.desc, privacy: spec.privacy })})`);
        await sleep(420);
        let newId = String(cr?.id || cr?.board_id || '').trim();
        if (!newId) { live = await fetchAllBoards(page, userId); newId = live.find((b) => b.name === spec.title && !matched.has(b.id))?.id || ''; }
        if (!newId) throw new CommandExecutionError(`Failed to resolve board ID after creating "${spec.title}"`);
        matched.add(newId); resolved.push({ ...spec, boardId: newId, created: true });
      }
    }
    const privUnl = kwargs['privatize-unlisted'] === true || kwargs['privatize-unlisted'] === 'true';
    const delUnl = kwargs['delete-empty-unlisted'] === true || kwargs['delete-empty-unlisted'] === 'true';
    const unlistedActions = [];
    if (privUnl || delUnl) {
      live = await fetchAllBoards(page, userId);
      const wanted = new Set(norm.map((s) => s.title));
      for (const b of live) {
        if (matched.has(b.id) || wanted.has(b.name)) continue;
        if (delUnl && b.total === 0) {
          await page.evaluate(`(async (bid)=>{await window.__stewardBoardApi.dV({params:{boardId:bid}});return true;})(${JSON.stringify(b.id)})`);
          await sleep(320); unlistedActions.push({ id: b.id, name: b.name, action: 'deleted_empty' });
        } else if (privUnl && b.privacy === 0) {
          await updateBoard(page, b, b.name, b.desc === '暂无简介' ? '' : b.desc, 1);
          await sleep(320); unlistedActions.push({ id: b.id, name: b.name, action: 'privatized' });
        }
      }
    }
    resolved.sort((a, b) => a.order - b.order);
    return [{ action: 'ensure', userId, ensured: resolved, unlistedActions, boards: await fetchAllBoards(page, userId) }];
  }
  if (action === 'assign') {
    const target = String(kwargs.board || '').trim();
    if (!target) throw new ArgumentError('--board <boardIdOrTitle> is required for action=assign');
    const found = find(target, `Target board not found: ${target}`);
    const noteIds = csvList(kwargs.notes);
    if (!noteIds.length) throw new ArgumentError('--notes <noteId,...> is required for action=assign');
    const delayMs = Math.max(250, Number(kwargs['delay-ms'] ?? 1000) || 1000);
    const assigned = [], skipped = []; let rateLimited = null;
    for (let i = 0; i < noteIds.length; i += 1) {
      const nid = noteIds[i];
      const step = await page.evaluate(`(async (it)=>{
        const api=window.__stewardBoardApi,rl=${isRateLimited.toString()};
        try{await api.B1({noteId:it.noteId});}catch(e){const m=String(e?.msg||e?.message||e||''),c=Number(e?.code||0);if(rl(c,m))return{ok:false,rateLimited:{stage:'collect',noteId:it.noteId,code:c,message:m}};}
        try{await api.d0({targetBoardId:it.boardId,notesId:it.noteId});return{ok:true};}catch(e){const m=String(e?.msg||e?.message||e||''),c=Number(e?.code||0);if(rl(c,m))return{ok:false,rateLimited:{stage:'move',noteId:it.noteId,code:c,message:m}};return{ok:false,skippedUnavailable:true,error:m.slice(0,140)};}
      })(${JSON.stringify({ noteId: nid, boardId: found.id })})`);
      if (step?.rateLimited) { rateLimited = step.rateLimited; break; }
      step?.skippedUnavailable ? skipped.push({ noteId: nid, error: step.error }) : assigned.push(nid);
      if (i + 1 < noteIds.length) await sleep(delayMs + Math.floor(Math.random() * 240));
    }
    return [{ action: 'assign', ok: !rateLimited, userId, boardId: found.id, boardTitle: found.name, assigned, skipped, rateLimited }];
  }
  const rawOrder = csvList(kwargs.order);
  if (!rawOrder.length) throw new ArgumentError('--order <boardIdOrTitle,...> is required for action=reorder');
  const resolvedBoards = rawOrder.map((t) => find(t, `Board not found in reorder list: ${t}`));
  for (const b of [...resolvedBoards].reverse()) { await updateBoard(page, b); await sleep(350); }
  return [{ action: 'reorder', userId, reordered: resolvedBoards.map((b) => ({ id: b.id, name: b.name })), boards: await fetchAllBoards(page, userId) }];
}

cli({
  site: 'xiaohongshu', name: 'steward-boards', description: 'List, create/update, assign notes to, and reorder Xiaohongshu profile boards (albums)',
  access: 'write', domain: WEB_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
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
