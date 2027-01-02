import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN, EDITH_ORIGIN, csvList, isRateLimited, parseJsonOption, sleep, unicodeLen, waitForWebpack } from './shared-dom.mjs';

const API = '/api/sns/v1/note/collection/pc';
const validateMeta = (title, desc) => {
  if (!title) throw new ArgumentError('Collection title is required');
  if (unicodeLen(title) > 20) throw new ArgumentError(`Collection title "${title}" exceeds 20 characters (${unicodeLen(title)})`);
  if (desc && unicodeLen(desc) > 50) throw new ArgumentError(`Collection description for "${title}" exceeds 50 characters (${unicodeLen(desc)})`);
};

const initCollectionApi = (page) => waitForWebpack(page, {
  url: `${CREATOR_ORIGIN}/publish/publish?source=official`, chunkGlobal: 'webpackChunkugc',
  label: 'Xiaohongshu Creator Collection web client', waitSec: 1.8,
  initExpr: `window.webpackChunkugc.push([[Symbol()],{},req=>{
    try{const h=req(21069);if(h?.LV?.get&&h?.LV?.post)window.__stewardCollectionHttp=h.LV;}catch{}
    try{const o=req(58494);if(typeof o?.pG==='function'){const u=String(o.pG()||'').trim();if(u.startsWith('http'))window.__stewardCollectionOrigin=u;}}catch{}
    if((!window.__stewardCollectionHttp||!window.__stewardCollectionOrigin)&&req?.m)for(const id of Object.keys(req.m))try{
      const m=req(id);
      if(!window.__stewardCollectionHttp&&m?.LV?.get&&m?.LV?.post)window.__stewardCollectionHttp=m.LV;
      if(!window.__stewardCollectionOrigin&&typeof m?.pG==='function'){const u=String(m.pG()||'').trim();if(u.startsWith('http')&&u.includes('edith'))window.__stewardCollectionOrigin=u;}
      if(window.__stewardCollectionHttp&&window.__stewardCollectionOrigin)break;
    }catch{}
  }]);if(!window.__stewardCollectionOrigin)window.__stewardCollectionOrigin=${JSON.stringify(EDITH_ORIGIN)};return{ok:Boolean(window.__stewardCollectionHttp),origin:window.__stewardCollectionOrigin||'',href};`,
});

const postCol = (page, ep, body) => page.evaluate(`(async (p)=>{return await window.__stewardCollectionHttp.post(window.__stewardCollectionOrigin+'${API}/'+p.ep,p.body,{transform:true});})(${JSON.stringify({ ep, body })})`);

const fetchCollectionNotes = async (page, cid) => {
  const res = await page.evaluate(`(async (id)=>{
    const http=window.__stewardCollectionHttp,o=window.__stewardCollectionOrigin,items=[],noteIds=[],seen=new Set();let cursor='';
    for(let r=0;r<60;r+=1){
      const d=await http.get(o+'${API}/list_note_v2',{params:cursor?{collectionId:id,cursor}:{collectionId:id},transform:true});
      const list=Array.isArray(d?.items)?d.items:[];let add=0;
      for(const n of list){const nid=String(n?.id||n?.noteId||'').trim();if(!nid||seen.has(nid))continue;seen.add(nid);noteIds.push(nid);items.push({id:nid,title:String(n?.title||'').trim(),type:String(n?.type||'').trim(),time:n?.time??null});add+=1;}
      const down=String(d?.downCursor||'').trim();if(!down||down===cursor||!list.length||!add)break;cursor=down;
    }
    return{items,noteIds};
  })(${JSON.stringify(cid)})`);
  return { items: Array.isArray(res?.items) ? res.items : [], noteIds: Array.isArray(res?.noteIds) ? res.noteIds : [] };
};

const fetchAllCollections = async (page, { includeDetails = true, withNotes = false } = {}) => {
  const res = await page.evaluate(`(async (opts)=>{
    const http=window.__stewardCollectionHttp,o=window.__stewardCollectionOrigin,raw=[],seen=new Set();let cursor='';
    for(let r=0;r<15;r+=1){
      const d=await http.get(o+'${API}/list',{params:cursor?{cursor}:{},transform:true});
      const arr=Array.isArray(d)?d:(Array.isArray(d?.items)?d.items:[]);if(!arr.length)break;let add=0;
      for(const it of arr){const cid=String(it?.id||it?.collectionId||'').trim();if(!cid||cid==='create_collection'||seen.has(cid))continue;seen.add(cid);raw.push(it);add+=1;}
      const nc=String(arr[arr.length-1]?.cursor||'').trim();if(!nc||nc===cursor||!add)break;cursor=nc;
    }
    const list=raw.map(it=>({id:String(it?.id||it?.collectionId||'').trim(),name:String(it?.name||'').trim(),desc:String(it?.desc||'').trim(),noteNum:Number(it?.noteNum||0),viewNum:Number(it?.viewNum||0),type:Number(it?.type||0),paid:Number(it?.paid||0),shareLink:String(it?.shareInfo?.shareLink||'').trim()}));
    if(opts.includeDetails)for(let i=0;i<list.length;i+=4)await Promise.all(list.slice(i,i+4).map(async e=>{try{const inf=await http.get(o+'${API}/info',{params:{collectionId:e.id},transform:true});if(inf&&typeof inf==='object'){e.name=String(inf.name??e.name).trim();e.desc=String(inf.desc??e.desc).trim();e.noteNum=Number(inf.noteNum??e.noteNum??0);e.viewNum=Number(inf.viewNum??e.viewNum??0);e.type=Number(inf.type??e.type??0);e.paid=Number(inf.paid??e.paid??0);e.shareLink=String(inf.shareInfo?.shareLink||e.shareLink||'').trim();}}catch{}}));
    if(opts.withNotes)for(let i=0;i<list.length;i+=3)await Promise.all(list.slice(i,i+3).map(async e=>{
      const items=[],noteIds=[],ns=new Set();let c='';
      for(let p=0;p<60;p+=1){const d=await http.get(o+'${API}/list_note_v2',{params:c?{collectionId:e.id,cursor:c}:{collectionId:e.id},transform:true});const ls=Array.isArray(d?.items)?d.items:[];let add=0;for(const n of ls){const nid=String(n?.id||n?.noteId||'').trim();if(!nid||ns.has(nid))continue;ns.add(nid);noteIds.push(nid);items.push({id:nid,title:String(n?.title||'').trim(),type:String(n?.type||'').trim(),time:n?.time??null});add+=1;}const down=String(d?.downCursor||'').trim();if(!down||down===c||!ls.length||!add)break;c=down;}
      e.noteIds=noteIds;e.items=items;e.noteNum=noteIds.length;
    }));
    return list;
  })(${JSON.stringify({ includeDetails, withNotes })})`);
  return Array.isArray(res) ? res : [];
};

const mutateNotes = (page, endpoint, collectionId, noteIds) => page.evaluate(`(async (p)=>{
  const rl=${isRateLimited.toString()};
  try{await window.__stewardCollectionHttp.post(window.__stewardCollectionOrigin+'${API}/'+p.endpoint,{collectionId:p.collectionId,noteIds:p.noteIds.join(',')},{transform:true});return{ok:true};}
  catch(e){const m=String(e?.msg||e?.message||e||''),c=Number(e?.code||0);return rl(c,m)?{ok:false,rateLimited:{stage:p.endpoint,collectionId:p.collectionId,code:c,message:m}}:{ok:false,code:c,error:m.slice(0,180)};}
})(${JSON.stringify({ endpoint, collectionId, noteIds })})`);

async function runBatched(page, { endpoint, collectionId, noteIds, batchSize = 20, delayMs = 600 }) {
  const succeeded = [], skipped = []; let rateLimited = null;
  const size = Math.max(1, Math.min(50, Number(batchSize) || 20));
  for (let off = 0; off < noteIds.length; off += size) {
    const chunk = noteIds.slice(off, off + size);
    const step = await mutateNotes(page, endpoint, collectionId, chunk);
    if (step?.rateLimited) { rateLimited = step.rateLimited; break; }
    if (step?.ok) succeeded.push(...chunk);
    else if (chunk.length === 1) skipped.push({ noteId: chunk[0], code: step?.code || 0, error: step?.error || 'mutation_failed' });
    else {
      for (const nid of chunk) {
        const s = await mutateNotes(page, endpoint, collectionId, [nid]);
        if (s?.rateLimited) { rateLimited = s.rateLimited; break; }
        s?.ok ? succeeded.push(nid) : skipped.push({ noteId: nid, code: s?.code || 0, error: s?.error || 'mutation_failed' });
        await sleep(220);
      }
      if (rateLimited) break;
    }
    if (off + size < noteIds.length) await sleep(Math.max(200, Number(delayMs) || 600) + Math.floor(Math.random() * 180));
  }
  return { succeeded, skipped, rateLimited };
}

export async function runStewardCollections(page, kwargs) {
  const action = String(kwargs.action || 'list').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!userId) throw new ArgumentError('--user-id is required for steward-collections');
  if (!['list', 'notes', 'ensure', 'assign', 'remove', 'delete', 'sort'].includes(action)) throw new ArgumentError(`Unsupported steward-collections action "${action}"; expected list, notes, ensure, assign, remove, delete or sort`);
  await initCollectionApi(page);
  let live = await fetchAllCollections(page, { includeDetails: true, withNotes: action === 'list' && (kwargs['with-notes'] === true || kwargs['with-notes'] === 'true') });
  const find = (tok, msg = `Target collection not found: ${tok}`) => { const h = live.find((c) => c.id === tok || c.name === tok); if (!h) throw new CommandExecutionError(msg); return h; };

  if (action === 'list') return [{ action: 'list', ok: true, userId, totalCollections: live.length, collections: live }];
  if (action === 'notes') {
    const t = String(kwargs.collection || '').trim();
    if (!t) throw new ArgumentError('--collection <collectionIdOrTitle> is required for action=notes');
    const found = find(t, `Collection not found: ${t}`), { items, noteIds } = await fetchCollectionNotes(page, found.id);
    return [{ action: 'notes', ok: true, userId, collection: { ...found, noteNum: noteIds.length }, items, noteIds, count: noteIds.length }];
  }
  if (action === 'ensure') {
    const parsed = parseJsonOption(kwargs.specs, '--specs');
    const specs = Array.isArray(parsed) ? parsed : (parsed?.collections || (kwargs.title ? [{ collectionId: String(kwargs['collection-id'] || '').trim(), legacyCollectionId: String(kwargs['legacy-collection-id'] || '').trim(), title: String(kwargs.title).trim(), desc: String(kwargs.desc ?? '').trim(), order: 1 }] : []));
    if (!specs.length) throw new ArgumentError('ensure requires --title or --specs JSON');
    const norm = specs.map((it, i) => {
      const title = String(it.title || it.name || '').trim(), desc = String(it.desc || it.description || '').trim();
      validateMeta(title, desc);
      return { key: String(it.key || it.id || it.domainId || title || `collection_${i + 1}`).trim(), collectionId: it.collectionId ? String(it.collectionId).trim() : '', legacyCollectionId: it.legacyCollectionId ? String(it.legacyCollectionId).trim() : '', title, desc, order: Number.isFinite(Number(it.order)) ? Number(it.order) : i + 1 };
    });
    const matched = new Set(), resolved = [];
    for (const s of [...norm].sort((a, b) => b.order - a.order)) {
      const ex = (s.collectionId ? live.find((c) => c.id === s.collectionId && !matched.has(c.id)) : null)
        || live.find((c) => c.name === s.title && !matched.has(c.id))
        || (s.legacyCollectionId ? live.find((c) => c.id === s.legacyCollectionId && !matched.has(c.id)) : null);
      if (ex) {
        matched.add(ex.id);
        const updated = ex.name !== s.title || ex.desc !== s.desc;
        if (updated) { await postCol(page, 'update', { collectionId: ex.id, name: s.title, desc: s.desc }); await sleep(380); }
        resolved.push({ ...s, collectionId: ex.id, created: false, updated, upgradedFromLegacy: Boolean(s.legacyCollectionId && ex.id === s.legacyCollectionId && ex.name !== s.title), previousTitle: ex.name });
      } else {
        const cr = await postCol(page, 'create', { name: s.title, desc: s.desc, type: 0 }); await sleep(450);
        let newId = String(cr?.collectionId || cr?.collection_id || cr?.id || '').trim();
        if (!newId) { live = await fetchAllCollections(page, { includeDetails: false }); newId = live.find((c) => c.name === s.title && !matched.has(c.id))?.id || ''; }
        if (!newId) throw new CommandExecutionError(`Failed to resolve collection ID after creating "${s.title}"`);
        matched.add(newId); resolved.push({ ...s, collectionId: newId, created: true, updated: false, upgradedFromLegacy: false, previousTitle: '' });
      }
    }
    const unlistedActions = [];
    if (kwargs['delete-empty-unlisted'] === true || kwargs['delete-empty-unlisted'] === 'true') {
      live = await fetchAllCollections(page, { includeDetails: true });
      const wanted = new Set(norm.map((s) => s.title));
      for (const c of live) {
        if (matched.has(c.id) || wanted.has(c.name)) continue;
        if (Number(c.paid || 0) === 1) { unlistedActions.push({ id: c.id, name: c.name, action: 'preserved_paid' }); continue; }
        if (Number(c.noteNum || 0) === 0) {
          const chk = await fetchCollectionNotes(page, c.id);
          if (!chk.noteIds.length) { await postCol(page, 'delete', { collectionId: c.id }); await sleep(340); unlistedActions.push({ id: c.id, name: c.name, action: 'deleted_empty' }); }
          else unlistedActions.push({ id: c.id, name: c.name, action: 'preserved_non_empty', noteCount: chk.noteIds.length });
        }
      }
    }
    resolved.sort((a, b) => a.order - b.order);
    return [{ action: 'ensure', ok: true, userId, ensured: resolved, unlistedActions, collections: await fetchAllCollections(page, { includeDetails: true }) }];
  }
  if (action === 'assign' || action === 'remove') {
    const endpoint = action === 'assign' ? 'add_note' : 'remove_note', key = action === 'assign' ? 'assigned' : 'removed';
    const batchSize = Math.max(1, Math.min(50, Number(kwargs['batch-size'] ?? 20) || 20)), delayMs = Math.max(200, Number(kwargs['delay-ms'] ?? 600) || 600);
    const plan = parseJsonOption(kwargs.plan, '--plan');
    if (plan) {
      const steps = Array.isArray(plan) ? plan : (plan.steps || plan.items || []);
      if (!steps.length) throw new ArgumentError('--plan must contain at least one { collection, notes } item');
      const results = []; let rateLimited = null;
      for (const sp of steps) {
        const found = find(String(sp.collection || sp.collectionId || '').trim(), `Target collection not found in plan: ${sp.collection || sp.collectionId}`);
        const noteIds = (Array.isArray(sp.notes) ? sp.notes : csvList(sp.notes)).map((s) => String(s).trim()).filter(Boolean);
        if (!noteIds.length) continue;
        const out = await runBatched(page, { endpoint, collectionId: found.id, noteIds, batchSize, delayMs });
        results.push({ collectionId: found.id, collectionTitle: found.name, [key]: out.succeeded, skipped: out.skipped, rateLimited: out.rateLimited });
        if (out.rateLimited) { rateLimited = out.rateLimited; break; }
        await sleep(Math.min(delayMs, 450));
      }
      return [{ action, ok: !rateLimited, userId, results, rateLimited }];
    }
    const target = String(kwargs.collection || '').trim(), noteIds = csvList(kwargs.notes);
    if (!target) throw new ArgumentError(`--collection <collectionIdOrTitle> is required for action=${action}`);
    if (!noteIds.length) throw new ArgumentError(`--notes <noteId,...> is required for action=${action}`);
    const found = find(target), out = await runBatched(page, { endpoint, collectionId: found.id, noteIds, batchSize, delayMs });
    return [{ action, ok: !out.rateLimited, userId, collectionId: found.id, collectionTitle: found.name, [key]: out.succeeded, skipped: out.skipped, rateLimited: out.rateLimited }];
  }
  if (action === 'delete') {
    const targets = csvList(kwargs.collection);
    if (!targets.length) throw new ArgumentError('--collection <collectionIdOrTitle,...> is required for action=delete');
    const force = kwargs.force === true || kwargs.force === 'true', deleted = [], refusedNonEmpty = [], notFound = [];
    for (const tok of targets) {
      const hit = live.find((c) => c.id === tok || c.name === tok);
      if (!hit) { notFound.push(tok); continue; }
      if (Number(hit.paid || 0) === 1) { refusedNonEmpty.push({ id: hit.id, name: hit.name, reason: 'paid_collection_protected' }); continue; }
      const chk = await fetchCollectionNotes(page, hit.id);
      if (chk.noteIds.length && !force) { refusedNonEmpty.push({ id: hit.id, name: hit.name, noteCount: chk.noteIds.length, reason: 'collection_not_empty' }); continue; }
      await postCol(page, 'delete', { collectionId: hit.id });
      deleted.push({ id: hit.id, name: hit.name, previousNoteCount: chk.noteIds.length });
      await sleep(340);
    }
    return [{ action: 'delete', ok: !refusedNonEmpty.length, userId, deleted, refusedNonEmpty, notFound, collections: await fetchAllCollections(page, { includeDetails: true }) }];
  }
  const target = String(kwargs.collection || '').trim(), noteIds = csvList(kwargs.notes);
  if (!target) throw new ArgumentError('--collection <collectionIdOrTitle> is required for action=sort');
  if (!noteIds.length) throw new ArgumentError('--notes <noteId,...> is required for action=sort');
  const found = find(target);
  await postCol(page, 'sorting_note', { collectionId: found.id, noteIds: noteIds.join(',') });
  return [{ action: 'sort', ok: true, userId, collectionId: found.id, collectionTitle: found.name, noteIds, count: noteIds.length }];
}

cli({
  site: 'xiaohongshu', name: 'steward-collections', description: 'List, create/rename, migrate notes across, sort, and prune Xiaohongshu creator note collections',
  access: 'write', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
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
  columns: ['action', 'ok', 'userId', 'totalCollections', 'collections', 'collection', 'ensured', 'unlistedActions', 'assigned', 'removed', 'deleted', 'refusedNonEmpty', 'notFound', 'results', 'skipped', 'rateLimited', 'items', 'noteIds', 'count'],
  func: withOwnedTabCleanup(runStewardCollections),
});
