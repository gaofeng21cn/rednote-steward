import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { WEB_HOST, WEB_ORIGIN, unwrapEval } from './shared-dom.mjs';

export async function runStewardProfile(page, kwargs) {
  const action = String(kwargs.action || 'show').trim().toLowerCase();
  if (!['show', 'read'].includes(action)) throw new ArgumentError(`Unsupported steward-profile action "${action}"; expected show`);
  const targetUserId = String(kwargs['target-user-id'] ?? '').trim();
  await page.goto(`${WEB_ORIGIN}/explore`);
  await ensureLockFreePage(page, { force: true });
  await pumpCompositorFrame(page);
  const auth = unwrapEval(await page.evaluate(`(()=>{const u=window.__INITIAL_STATE__?.user,lv=u?(u.loggedIn?._value??u.loggedIn):undefined,b=document.body?.innerText||'';if(location.pathname.startsWith('/login')||lv===false||/登录后|请先登录|登录后查看/.test(b))return{blocked:true};const i=u?.userInfo?._value??u?.userInfo??{};return{uid:String(i.user_id||i.userId||i.userID||'').trim()};})()`));
  if (auth?.blocked || !auth?.uid) throw new AuthRequiredError(WEB_HOST, 'Xiaohongshu profile inspection requires login.');

  const result = unwrapEval(await page.evaluate(`(async (qUid)=>{
    if(!Array.isArray(window.webpackChunkxhs_pc_web))return{ok:false,error:'webpackChunkxhs_pc_web unavailable on page'};
    let mod=null;
    window.webpackChunkxhs_pc_web.push([[Symbol()],{},req=>{try{mod=req(25717);}catch{}if(!mod&&req?.m)for(const id of Object.keys(req.m))try{const m=req(id);if(m&&typeof m.gB==='function'&&typeof m.fs==='function'){mod=m;break;}}catch{}}]);
    if(!mod?.gB||!mod?.fs)return{ok:false,error:'Unable to locate signed Xiaohongshu user profile module'};
    const pick=(src,fb={})=>({nickname:String(src?.nickname??fb?.nickname??''),redId:String(src?.redId??fb?.redId??''),desc:String(src?.desc??fb?.desc??''),gender:Number(src?.gender??fb?.gender??0),avatar:String(src?.imageb||src?.images||fb?.imageb||'')});
    if(qUid&&typeof mod.fg==='function')return{ok:true,view:'external_visitor',profile:{userId:qUid,...pick((await mod.fg({targetUserId:qUid}))?.basicInfo)}};
    const selfData=await mod.gB(),meData=await mod.fs(),uid=String(meData?.userId||'');
    const profile={userId:uid,...pick(selfData?.basicInfo,meData)};
    let publicProfile=null;
    if(uid&&typeof mod.fg==='function')try{const o=await mod.fg({targetUserId:uid});const p=pick(o?.basicInfo);publicProfile={nickname:p.nickname,redId:p.redId,desc:p.desc,avatar:p.avatar};}catch{}
    return{ok:true,view:'self_and_public',profile,publicProfile,moderationPendingOrDiverged:Boolean(publicProfile&&(publicProfile.nickname!==profile.nickname||publicProfile.desc!==profile.desc))};
  })(${JSON.stringify(targetUserId)})`));
  if (!result || result.ok === false) throw new CommandExecutionError(result?.error || 'steward-profile read failed');
  return [{ userId: auth.uid, ...result }];
}

cli({
  site: 'xiaohongshu', name: 'steward-profile', description: 'Read Xiaohongshu self and external-visitor profile state',
  access: 'read', strategy: Strategy.COOKIE, navigateBefore: false, browser: true,
  args: [{ name: 'action', positional: true, default: 'show', help: 'Action: show' }, { name: 'target-user-id', default: '', help: 'Optional target userId to inspect from external visitor view' }],
  columns: ['ok', 'userId', 'view', 'profile', 'publicProfile', 'moderationPendingOrDiverged'],
  func: withOwnedTabCleanup(runStewardProfile),
});
