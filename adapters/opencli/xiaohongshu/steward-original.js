import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { applyDeclarations, declarationStateScript, readDeclarations } from './declarations.mjs';
import { openEditor, readEditor, sameTopics, submitEdit, validateNoteId, waitFor } from './editor-helpers.mjs';
import { pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN, EDITH_ORIGIN, csvList, parseJsonOption, pickOut, sleep, waitForWebpack } from './shared-dom.mjs';
import { videoSourceIdentity } from '../../../src/lib/media.mjs';

const initOrig = (page) => waitForWebpack(page, {
  url: `${CREATOR_ORIGIN}/publish/publish?source=official`, chunkGlobal: 'webpackChunkugc',
  label: 'Creator Center Webpack client for original-statement operations', waitSec: 1.8, ensureCreator: true,
  initExpr: `window.webpackChunkugc.push([[Symbol()],{},req=>{
    try{const h=req(21069);if(h?.LV?.get&&h?.LV?.post)window.__stewardOrigHttp=h.LV;}catch{}
    try{const b=req(84873);if(typeof b?.Aw==='function')window.__stewardBusinessBind=b.Aw;}catch{}
    try{const o=req(58494);if(typeof o?.pG==='function'){const u=String(o.pG()||'').trim();if(u.startsWith('http'))window.__stewardOrigEdith=u;}}catch{}
    if((!window.__stewardOrigHttp||!window.__stewardBusinessBind||!window.__stewardOrigEdith)&&req?.m)for(const id of Object.keys(req.m)){
      const src=String(req.m[id]||'');
      if(!window.__stewardBusinessBind&&src.includes('business_bind'))try{const m=req(id);for(const k of Object.keys(m||{}))if(typeof m[k]==='function'&&String(m[k]).includes('business_bind')){window.__stewardBusinessBind=m[k];break;}}catch{}
      if(!window.__stewardOrigHttp&&src.includes('.LV'))try{const m=req(id);if(m?.LV?.get&&m?.LV?.post)window.__stewardOrigHttp=m.LV;}catch{}
      if(!window.__stewardOrigEdith&&src.includes('edith'))try{const m=req(id);if(typeof m?.pG==='function'){const u=String(m.pG()||'').trim();if(u.startsWith('http')&&u.includes('edith'))window.__stewardOrigEdith=u;}}catch{}
    }
  }]);if(!window.__stewardOrigEdith)window.__stewardOrigEdith=${JSON.stringify(EDITH_ORIGIN)};return{ok:Boolean(window.__stewardOrigHttp),hasNativeBindFn:typeof window.__stewardBusinessBind==='function',origin:window.__stewardOrigEdith||'',href};`,
});

async function fetchPostedInventory(page, maxPages = 240) {
  const all = [], seen = new Set(), nowYear = new Date().getFullYear();
  for (let start = 0; start < maxPages; start += 6) {
    const batch = await page.evaluate(`(async (p0)=>{
      const out=[];
      for(let p=p0;p<p0+6;p+=1){
        try{
          const res=await window.__stewardOrigHttp.get('/api/galaxy/v2/creator/note/user/posted',{params:{tab:0,page:p},transform:true}),list=Array.isArray(res?.notes)?res.notes:[];
          if(!list.length)return{items:out,eof:true};
          for(const n of list)out.push({id:String(n?.id||'').trim().toLowerCase(),title:String(n?.displayTitle||n?.title||'').trim(),type:String(n?.type||'normal').trim()==='video'?'video':'normal',time:String(n?.time||'').trim(),visibleTime:Number(n?.visibleTime||0),duration:Number(n?.videoInfo?.duration||0),sticky:Boolean(n?.sticky),permissionCode:Number(n?.permissionCode??0),tabStatus:Number(n?.tabStatus??0)});
          if(res?.page!=null&&Number(res.page)<0)return{items:out,eof:true};
        }catch{return{items:out,eof:true};}
      }
      return{items:out,eof:false};
    })(${start})`);
    for (const it of batch?.items || []) {
      if (!it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      it.timestampSec = it.visibleTime > 1_500_000_000 ? it.visibleTime
        : (/^\d{4}-\d{2}-\d{2}/.test(it.time) ? Math.floor(Date.parse(`${it.time.replace(' ', 'T')}:00+08:00`) / 1000) || 0
          : (/^\d{2}-\d{2}/.test(it.time) ? Math.floor(Date.parse(`${nowYear}-${it.time.replace(' ', 'T')}:00+08:00`) / 1000) || 0 : 0));
      all.push(it);
    }
    if (batch?.eof) break;
  }
  return all;
}

const queryBindBatch = (page, ids) => page.evaluate(`(async (noteIds)=>{
  const http=window.__stewardOrigHttp,edith=window.__stewardOrigEdith,nb=window.__stewardBusinessBind,sl=ms=>new Promise(r=>setTimeout(r,ms));
  const ext=r=>{const l=Array.isArray(r?.optionRelationList)?r.optionRelationList:(Array.isArray(r?.data?.optionRelationList)?r.data.optionRelationList:null);if(!l)return null;const rel=l.find(e=>e?.type==='ORIGINAL_STATEMENT')||null;return{ok:true,declaredOriginal:Boolean(rel),bizId:rel?.relationList?.[0]?.bizId||null};};
  const one=async id=>{
    for(let a=0;a<2;a++){
      let err='';
      for(const fn of [
        nb?()=>nb({note_id:id}):null,
        ()=>http.post(edith+'/web_api/sns/capa/postgw/note/business_bind',{note_id:id},{transform:true}),
        ()=>http.get(edith+'/web_api/sns/capa/postgw/note/business_bind',{params:{note_id:id,noteId:id},transform:true}),
      ].filter(Boolean))try{const p=ext(await fn());if(p)return p;}catch(e){err=err||String(e?.msg||e?.message||e?.code||e||'');}
      if(!a)await sl(180);else return{ok:false,error:err.slice(0,180)||'business_bind_unavailable'};
    }
    return{ok:false,error:'business_bind_unavailable'};
  };
  const out={};for(let i=0;i<noteIds.length;i+=2){const pair=noteIds.slice(i,i+2),rs=await Promise.all(pair.map(one));pair.forEach((id,k)=>out[id]=rs[k]);if(i+2<noteIds.length)await sl(65);}return out;
})(${JSON.stringify(ids)})`);

const parseTargets = (kw) => {
  const plan = parseJsonOption(kw.plan, '--plan');
  const raw = plan ? (Array.isArray(plan) ? plan : (plan.notes || plan.items || [])) : csvList(kw.notes);
  return raw.map((it) => {
    if (typeof it === 'string') { const [id, t] = it.split(':'); return { id: validateNoteId(id).toLowerCase(), type: t === 'video' ? 'video' : ((t === 'normal' || t === 'image') ? 'normal' : ''), title: '' }; }
    return { id: validateNoteId(it.id || it.noteId || it.note_id).toLowerCase(), type: (it.type === 'video' || it.mediaType === 'video') ? 'video' : ((it.type === 'normal' || it.type === 'image') ? 'normal' : ''), title: String(it.title || '').trim() };
  });
};

async function declareOne(page, target, dryRun) {
  let noteType = target.type;
  try {
    await initOrig(page);
    if ((await queryBindBatch(page, [target.id]))?.[target.id]?.declaredOriginal) return { noteId: target.id, noteType: noteType || 'unknown', title: target.title || '', status: 'already_declared', changed: false, verifiedBy: 'business_bind_precheck' };
    if (!noteType) {
      const d = await page.evaluate(`(async (id)=>{const h=window.__stewardOrigHttp,e=window.__stewardOrigEdith;if(!h)return null;for(const fn of [()=>h.get(e+'/web_api/sns/capa/postgw/note/detail',{params:{note_id:id,noteId:id},transform:true}),()=>h.post(e+'/web_api/sns/capa/postgw/note/detail',{note_id:id},{transform:true})])try{const x=await fn();return{type:String(x?.type||'')==='video'?'video':'normal',title:String(x?.title||'').trim(),duration:Number(x?.videoInfo?.duration||0)};}catch{}return null;})(${JSON.stringify(target.id)})`);
      if (d?.type) noteType = d.type;
      if (d?.type === 'video' && d.duration > 0 && d.duration < 10) return { noteId: target.id, noteType: 'video', title: d.title || target.title || '', duration: d.duration, status: 'skipped_ineligible_short_video', changed: false, reason: `video_duration_${d.duration}s_under_10s` };
    }
  } catch {}
  const resolved = noteType === 'video' ? 'video' : 'normal';
  await openEditor(page, target.id, resolved);
  let before = await readEditor(page);
  if (!before) throw new CommandExecutionError(`Could not read editor fields for note ${target.id}`);
  if (resolved === 'video' || before.videoPresent) await waitFor(page, async () => { before = await readEditor(page); return before?.videoPresent && Boolean(before.video?.src); }, 15_000, 450, 'saved video source before declaring original');
  else await page.wait({ time: 0.5 });
  await readDeclarations(page, { settleMs: 1800 });
  const st = await page.evaluate(declarationStateScript('original', true, false));
  const nt = before.mediaType === 'video' ? 'video' : 'normal';
  if (st?.capability !== 'supported') return { noteId: target.id, noteType: nt, title: before.title, status: 'skipped_control_unavailable', changed: false, capability: st?.capability || 'unsupported' };
  if (st.checked === true) return { noteId: target.id, noteType: nt, title: before.title, status: 'already_declared', changed: false, verifiedBy: 'composer_switch' };
  if (st.disabled) return { noteId: target.id, noteType: nt, title: before.title, status: 'skipped_disabled', changed: false, reason: st.disabledReason || 'original_switch_disabled' };
  if (dryRun) return { noteId: target.id, noteType: nt, title: before.title, status: 'dry_run_eligible', changed: false };
  await applyDeclarations(page, { original: true });
  const pre = await readEditor(page);
  const intact = nt === 'video' ? Boolean(pre?.videoPresent && videoSourceIdentity(pre.video?.src) === videoSourceIdentity(before.video?.src)) : pre?.imageCount === before.imageCount;
  if (!pre || pre.title !== before.title || !sameTopics(pre.topics || [], (before.topics || []).map((t) => t.name)) || !intact) throw new CommandExecutionError(`Aborted zero-reupload original declaration on ${target.id}: editor fields drifted unexpectedly`);
  const submitMethod = await submitEdit(page);
  let verifiedBy = null;
  try {
    await initOrig(page);
    for (let i = 0; i < 3; i++) { if ((await queryBindBatch(page, [target.id]))?.[target.id]?.declaredOriginal) { verifiedBy = 'business_bind'; break; } await sleep(500); }
  } catch {}
  if (!verifiedBy) {
    await openEditor(page, target.id, nt); await page.wait({ time: 0.6 });
    if ((await readDeclarations(page, { settleMs: 2400, expected: { original: true } }))?.values?.original === true) verifiedBy = 'composer_readback';
  }
  if (!verifiedBy) throw new CommandExecutionError(`Submitted original declaration for ${target.id}, but readback could not confirm ORIGINAL_STATEMENT`);
  return { noteId: target.id, noteType: nt, title: before.title, status: 'declared_verified', changed: true, submitMethod, verifiedBy };
}

export async function runStewardOriginal(page, kwargs) {
  const action = String(kwargs.action || 'audit').trim().toLowerCase();
  const userId = String(kwargs['user-id'] || '').trim();
  if (!['audit', 'declare'].includes(action)) throw new ArgumentError(`Unsupported steward-original action "${action}"; expected audit or declare`);
  if (action === 'audit') {
    const info = await initOrig(page), days = Number(kwargs.days ?? 180), all = kwargs.all === true || kwargs.all === 'true' || days <= 0;
    const cutoff = all ? 0 : (Math.floor(Date.now() / 1000) - Math.max(1, days) * 86400), explicit = parseTargets(kwargs);
    const posted = explicit.length ? [] : await fetchPostedInventory(page), byId = new Map(posted.map((x) => [x.id, x]));
    const scope = explicit.length ? explicit.map((t) => byId.get(t.id) || { id: t.id, title: t.title || '', type: t.type || 'normal', time: '', visibleTime: 0, duration: 15, timestampSec: 0 }) : (all ? posted : posted.filter((n) => n.timestampSec >= cutoff));
    const declaredNotes = [], eligibleNotes = [], ineligibleNotes = [], errorNotes = [];
    for (let off = 0; off < scope.length; off += 24) {
      const slice = scope.slice(off, off + 24), bm = await queryBindBatch(page, slice.map((n) => n.id));
      for (const n of slice) {
        const b = bm?.[n.id];
        if (!b?.ok) errorNotes.push({ id: n.id, title: n.title, type: n.type, time: n.time, error: b?.error || 'unknown' });
        else if (b.declaredOriginal) declaredNotes.push({ id: n.id, title: n.title, type: n.type, time: n.time, duration: n.duration });
        else if (n.type === 'video' && n.duration > 0 && n.duration < 10) ineligibleNotes.push({ id: n.id, title: n.title, type: n.type, time: n.time, duration: n.duration, reason: 'video_under_10s' });
        else eligibleNotes.push({ id: n.id, title: n.title, type: n.type, time: n.time, duration: n.duration, timestampSec: n.timestampSec });
      }
      await pumpCompositorFrame(page);
    }
    return [pickOut(kwargs['out-file'], { action: 'audit', ok: !errorNotes.length, userId, hasNativeBindFn: Boolean(info?.hasNativeBindFn), scope: explicit.length ? 'explicit_notes' : (all ? 'all_history' : `last_${days}_days`), days: all ? 0 : days, totalPostedOnPlatform: posted.length, inScopeCount: scope.length, olderOutOfScopeCount: Math.max(0, posted.length - scope.length), declaredCount: declaredNotes.length, undeclaredCount: eligibleNotes.length + ineligibleNotes.length, eligibleBackfillCount: eligibleNotes.length, ineligibleShortVideoCount: ineligibleNotes.length, bindErrorCount: errorNotes.length, declaredNotes, eligibleNotes, ineligibleNotes, ...(errorNotes.length ? { errorSample: errorNotes.slice(0, 10) } : {}) })];
  }
  const targets = parseTargets(kwargs);
  if (!targets.length) throw new ArgumentError('steward-original declare requires --notes id[:type],... or --plan JSON_OR_FILE');
  const delayMs = Math.max(400, Number(kwargs['delay-ms'] ?? 2200) || 2200), dryRun = kwargs['dry-run'] === true || kwargs['dry-run'] === 'true';
  const results = []; let stoppedByBreakpoint = null;
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    try { results.push(await declareOne(page, t, dryRun)); } catch (err) {
      const code = String(err?.code || ''), msg = String(err?.message || err || '');
      if (code === 'deleted_manuscript_requires_republish' || /笔记不存在|已删除|原稿不存在/.test(msg)) { results.push({ noteId: t.id, noteType: t.type || 'unknown', title: t.title || '', status: 'skipped_deleted_on_platform', changed: false, error: msg.slice(0, 220) }); continue; }
      if (['daily_quota_exceeded', 'verification_required', 'auth_required'].includes(code) || /频繁|风控|验证码|安全验证|登录/.test(msg)) {
        stoppedByBreakpoint = { noteId: t.id, code: code || 'platform_guard', message: msg.slice(0, 240) };
        results.push({ noteId: t.id, noteType: t.type || 'unknown', title: t.title || '', status: 'stopped_breakpoint', changed: false, code: stoppedByBreakpoint.code, error: stoppedByBreakpoint.message });
        break;
      }
      results.push({ noteId: t.id, noteType: t.type || 'unknown', title: t.title || '', status: 'failed', changed: false, error: msg.slice(0, 260) });
    }
    if (i + 1 < targets.length && !dryRun) await sleep(delayMs + Math.floor(Math.random() * 450));
  }
  const summary = results.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  return [pickOut(kwargs['out-file'], { action: 'declare', ok: !stoppedByBreakpoint && !results.some((r) => r.status === 'failed'), userId, dryRun, requestedCount: targets.length, processedCount: results.length, declaredVerifiedCount: summary.declared_verified || 0, alreadyDeclaredCount: summary.already_declared || 0, summary, ...(stoppedByBreakpoint ? { stoppedByBreakpoint } : {}), results })];
}

cli({
  site: 'xiaohongshu', name: 'steward-original', description: 'Audit and zero-reupload backfill Xiaohongshu original declarations (笔记声明原创)',
  access: 'write', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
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
  columns: ['action', 'ok', 'userId', 'scope', 'days', 'totalPostedOnPlatform', 'inScopeCount', 'declaredCount', 'undeclaredCount', 'eligibleBackfillCount', 'ineligibleShortVideoCount', 'bindErrorCount', 'requestedCount', 'processedCount', 'declaredVerifiedCount', 'alreadyDeclaredCount', 'summary', 'stoppedByBreakpoint', 'results', 'declaredNotes', 'eligibleNotes'],
  func: withOwnedTabCleanup(runStewardOriginal),
});
