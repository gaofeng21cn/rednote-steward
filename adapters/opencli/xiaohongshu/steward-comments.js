import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { WEB_HOST, WEB_ORIGIN, parseJsonOption, unwrapEval } from './shared-dom.mjs';

const NOTIF_URL = `${WEB_ORIGIN}/notification`;
const noteUrlOf = (id, tok) => `${WEB_ORIGIN}/explore/${encodeURIComponent(id)}${tok ? `?xsec_token=${encodeURIComponent(tok)}&xsec_source=pc_notice` : ''}`;
const THREAD_HELPERS_JS = `
  const wait=ms=>new Promise(r=>setTimeout(r,ms)),clean=el=>(el?.textContent||'').replace(/\\s+/g,' ').trim();
  const pageOwner=clean(document.querySelector('.author-container .username,.author-wrapper .username'));
  const isCreator=(sub,auth)=>Boolean((cName&&auth.includes(cName))||(pageOwner&&auth===pageOwner)||clean(sub.querySelector('.tag,.author-tag,[class*="author-tag"]'))==='作者');
  const expandIn=(root,cap)=>Array.from((root||document).querySelectorAll('button,[role="button"],span,div')).filter(n=>{const t=clean(n);return t&&t.length<=22&&/(展开.*回复|更多回复|共\\d+条回复)/.test(t);}).slice(0,cap).map(n=>{try{n.click();return 1;}catch{return 0;}}).reduce((a,b)=>a+b,0);
  const scrollDown=()=>{const sc=document.querySelector('.note-scroller,.container');const b=sc?sc.scrollTop:window.scrollY;sc?sc.scrollBy(0,650):window.scrollBy(0,650);return Math.abs((sc?sc.scrollTop:window.scrollY)-b)>2;};
`;

function appendJsonl(fp, rec) {
  if (!fp) return;
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const fd = fs.openSync(fp, 'a', 0o600);
  try { fs.writeSync(fd, `${JSON.stringify(rec)}\n`, null, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export async function runMentionsAudit(page, kwargs) {
  const maxPages = Math.min(15, Math.max(1, Number(kwargs?.pages || 5)));
  await page.goto(NOTIF_URL);
  await ensureLockFreePage(page, { force: true });
  await page.wait({ time: 1.6 });
  await pumpCompositorFrame(page);
  return unwrapEval(await page.evaluate(`(async ()=>{
    const wait=ms=>new Promise(r=>setTimeout(r,ms));
    let pinia=null;for(const el of [document.querySelector('#app'),...document.querySelectorAll('*')]){pinia=el?.__vue_app__?.config?.globalProperties?.$pinia??null;if(pinia)break;}
    const store=pinia?._s?.get('notification');if(!store)return{error:pinia?'no_notification_store':'no_pinia'};
    const tab=Array.from(document.querySelectorAll('div,span,a,button')).find(el=>/^(评论和@|评论|Mentions)$/.test((el.textContent||'').trim()));
    if(tab){try{tab.click();}catch{}await wait(900);}
    if(typeof store.getNotification==='function'){try{await store.getNotification('mentions');}catch{}await wait(900);}
    const readArr=()=>{const t=store.notificationMap?.mentions;return(Array.isArray(t?.messageList)&&t.messageList.length?t.messageList:Array.isArray(t?.messages)&&t.messages.length?t.messages:Array.isArray(t)&&t.length?t:Array.isArray(store.activeTabMessageList)?store.activeTabMessageList:[]);};
    for(let p=1;p<${maxPages};p++){
      const before=readArr().length;window.scrollTo(0,document.body.scrollHeight);
      try{if(store.loadMore)await store.loadMore('mentions');else if(store.getMoreNotification)await store.getMoreNotification('mentions');else if(store.getNotification)await store.getNotification('mentions',true);}catch{}
      await wait(1000);if(readArr().length<=before)break;
    }
    const raw=readArr(),items=[];
    for(const it of raw){
      const action=String(it?.title||it?.actionTitle||'');if(!action.includes('笔记'))continue;
      const u=it?.user_info||it?.userInfo||{},c=it?.comment_info||it?.commentInfo||{},im=it?.item_info||it?.itemInfo||{};
      items.push({notification_id:String(it?.id||''),action,timestamp:Number(it?.time||it?.timestamp||0),user_id:String(u.userid||u.id||''),user_nickname:String(u.nickname||''),comment_id:String(c.id||''),comment_content:String(c.content||''),target_comment:String(c.target_comment?.content||c.targetComment?.content||''),note_id:String(im.id||''),note_title:String(im.content||'').split('\\n')[0].slice(0,60),note_xsec_token:String(im.xsec_token||im.xsecToken||it?.xsec_token||'')});
    }
    return{captured_at:new Date().toISOString(),raw_mentions_loaded:raw.length,owned_note_comments_count:items.length,items};
  })()`));
}

export async function runVerifyThreads(page, kwargs) {
  const parsed = parseJsonOption(kwargs['targets-file'] || kwargs.targets, '--targets-file', { required: true });
  const targets = Array.isArray(parsed) ? parsed : (parsed.targets || parsed.items || []);
  const creatorName = String(kwargs['creator-name'] || '').trim();
  const out = [];
  for (const t of targets) {
    try {
      await page.goto(noteUrlOf(t.note_id, t.xsec_token));
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 1.2 });
      await pumpCompositorFrame(page);
      let res = null;
      for (let r = 0; r < 10; r++) {
        res = unwrapEval(await page.evaluate(`(async ()=>{
          const cName=${JSON.stringify(creatorName)},wanted=${JSON.stringify(Array.isArray(t.comment_ids) ? t.comment_ids : [])};
          ${THREAD_HELPERS_JS}
          for(let w=0;w<6&&!document.querySelector('.parent-comment')&&!/暂无评论|这是一片荒地|还没有评论/.test(document.body?.innerText||'');w++)await wait(200);
          const foundStatuses={};let allFound=true;
          for(const cid of wanted){
            const el=document.getElementById('comment-'+cid);if(!el){allFound=false;continue;}
            const blk=el.closest('.parent-comment')||el.parentElement;
            if(expandIn(blk,3))await wait(280);
            const author=clean(el.querySelector('.author-wrapper .name,.name,.user-name')),text=clean(el.querySelector('.content,.note-text')),time=clean(el.querySelector('.date,.time'));
            const replies=Array.from((blk||document).querySelectorAll('.comment-item-sub,.sub-comment-list .comment-item')).map(s=>({el:s,author:clean(s.querySelector('.name,.user-name')),text:clean(s.querySelector('.content,.note-text'))})).filter(s=>isCreator(s.el,s.author));
            const replied=replies.some(s=>!el.classList.contains('comment-item-sub')?(!s.text.startsWith('回复 ')||s.text.startsWith('回复 '+author+' :')):s.text.startsWith('回复 '+author+' :'));
            foundStatuses[cid]={live:true,author,text,time,creator_replied:replied};
          }
          const empty=/暂无评论|这是一片荒地|还没有评论/.test(document.body?.innerText||''),sec=/安全限制|访问链接异常|验证码/.test(document.body?.innerText||'');
          if(allFound||empty||sec)return{done:true,securityBlock:sec,foundStatuses};
          return{done:!expandIn(document,6)&&!scrollDown(),securityBlock:false,foundStatuses};
        })()`));
        if (res?.done) break;
        await pumpCompositorFrame(page);
        await page.wait({ time: 0.5 });
      }
      out.push({ note_id: t.note_id, note_title: t.note_title, security_block: Boolean(res?.securityBlock), comments: res?.foundStatuses || {} });
    } catch (err) {
      out.push({ note_id: t.note_id, note_title: t.note_title, error: String(err?.message || err), comments: {} });
    }
  }
  return out;
}

export async function runPostReplies(page, kwargs) {
  const planDoc = parseJsonOption(kwargs['plan-file'] || kwargs.plan, '--plan-file', { required: true });
  const outPath = kwargs['out-file'] ? path.resolve(String(kwargs['out-file'])) : '';
  const creatorName = String(kwargs['creator-name'] || '').trim(), onlyLabel = String(kwargs['only-label'] || '').trim();
  const keyOf = (it) => it.label || `${it.note_id}:${it.comment_id}`;
  const completed = new Set();
  if (outPath && fs.existsSync(outPath)) for (const ln of fs.readFileSync(outPath, 'utf8').split('\n')) {
    if (!ln.trim()) continue;
    try { const r = JSON.parse(ln); if (r.status === 'verified' || r.status === 'already_replied') completed.add(keyOf(r)); } catch {}
  }
  const items = (Array.isArray(planDoc) ? planDoc : (planDoc.items || [])).filter((it) => (!onlyLabel || it.label === onlyLabel) && !completed.has(keyOf(it)));
  const results = []; let currentNoteId = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i], label = keyOf(it);
    if (!it.note_id || !it.comment_id || !String(it.reply_text || '').trim() || !String(it.expected_snippet || '').trim()) {
      throw new ArgumentError(`Reply item "${label}" requires note_id, comment_id, expected_snippet, and reply_text`);
    }
    let receipt;
    try {
      if (currentNoteId !== it.note_id) {
        await page.goto(noteUrlOf(it.note_id, it.xsec_token));
        await ensureLockFreePage(page, { force: true });
        await page.wait({ time: 1.5 });
        await pumpCompositorFrame(page);
        currentNoteId = it.note_id;
      }
      let loc = null;
      for (let r = 0; r < 14; r++) {
        await ensureLockFreePage(page, { force: true });
        loc = unwrapEval(await page.evaluate(`(async ()=>{
          const cid=${JSON.stringify(it.comment_id)},cName=${JSON.stringify(creatorName)},prefix=${JSON.stringify(it.reply_text.slice(0, 16))};
          ${THREAD_HELPERS_JS}
          const target=document.getElementById('comment-'+cid);
          if(target){
            const blk=target.closest('.parent-comment')||target.parentElement;
            if(expandIn(blk,3))await wait(320);
            const already=Array.from((blk||document).querySelectorAll('.comment-item,.comment-item-sub')).some(el=>isCreator(el,clean(el.querySelector('.author-wrapper .name,.name,.user-name')))&&clean(el.querySelector('.content,.note-text')).includes(prefix));
            return{found:true,already,targetAuthor:clean(target.querySelector('.author-wrapper .name,.name,.user-name'))};
          }
          expandIn(document,6);scrollDown();
          return{found:false,securityBlock:/安全限制|访问链接异常|验证码/.test(document.body?.innerText||'')};
        })()`));
        if (loc?.found || loc?.securityBlock) break;
        await pumpCompositorFrame(page); await page.wait({ time: 0.6 });
      }
      if (!loc?.found) {
        receipt = { label, note_id: it.note_id, note_title: it.note_title, comment_id: it.comment_id, status: loc?.securityBlock ? 'security_block' : 'comment_not_found', at: new Date().toISOString() };
      } else if (loc.already) {
        receipt = { label, note_id: it.note_id, note_title: it.note_title, comment_id: it.comment_id, target_author: loc.targetAuthor, status: 'already_replied', at: new Date().toISOString() };
      } else {
        const postRes = unwrapEval(await page.evaluate(`(async ()=>{
          const cid=${JSON.stringify(it.comment_id)},cName=${JSON.stringify(creatorName)},expected=${JSON.stringify(it.expected_snippet)},replyText=${JSON.stringify(it.reply_text)},prefix=replyText.slice(0,16);
          ${THREAD_HELPERS_JS}
          const target=document.getElementById('comment-'+cid);if(!target)return{ok:false,reason:'target_disappeared'};
          target.scrollIntoView({block:'center',behavior:'instant'});await wait(240);
          const replyBtn=target.querySelector('.reply.icon-container,.reply')||Array.from(target.querySelectorAll('span,div,button')).find(el=>clean(el)==='回复');
          if(!replyBtn)return{ok:false,reason:'no_reply_button'};
          replyBtn.click();await wait(400);
          const bar=document.querySelector('.engage-bar.active,.engage-bar-container');if(!bar)return{ok:false,reason:'no_active_engage_bar'};
          const quotedHeader=clean(bar.querySelector('.reply-content .reply')),quotedBody=clean(bar.querySelector('.reply-content .content'));
          if(!quotedBody.replace(/\\s+/g,'').includes(expected.replace(/\\s+/g,''))){try{Array.from(bar.querySelectorAll('button,span,div')).find(el=>clean(el)==='取消')?.click();}catch{}return{ok:false,reason:'target_quote_mismatch',quotedHeader,quotedBody};}
          const input=bar.querySelector('#content-textarea,[contenteditable="true"]');if(!input)return{ok:false,reason:'no_contenteditable_input'};
          input.focus();document.execCommand('selectAll',false,null);document.execCommand('delete',false,null);
          if(!document.execCommand('insertText',false,replyText)||clean(input)!==replyText.replace(/\\s+/g,' ').trim()){input.textContent=replyText;input.dispatchEvent(new InputEvent('input',{bubbles:true,data:replyText,inputType:'insertText'}));}
          await wait(360);
          const btn=Array.from(bar.querySelectorAll('button,.submit')).find(el=>clean(el)==='发送');
          if(!btn)return{ok:false,reason:'no_submit_button'};if(btn.disabled||btn.classList.contains('disabled'))return{ok:false,reason:'submit_disabled'};
          let apiRes=null;const rec=raw=>{try{const p=JSON.parse(String(raw||''));if(p&&typeof p==='object'&&('code' in p||'success' in p))apiRes=p;}catch{}};
          const oFetch=window.fetch,oOpen=XMLHttpRequest.prototype.open,oSend=XMLHttpRequest.prototype.send;
          window.fetch=async(...a)=>{const r=await oFetch(...a);try{if(String(a[0]?.url||a[0]||'').includes('/comment/post'))rec(await r.clone().text());}catch{}return r;};
          XMLHttpRequest.prototype.open=function(m,u,...rest){this.__cu=String(u||'');return oOpen.call(this,m,u,...rest);};
          XMLHttpRequest.prototype.send=function(...rest){if((this.__cu||'').includes('/comment/post'))this.addEventListener('load',()=>rec(this.responseText));return oSend.apply(this,rest);};
          const toast=()=>Array.from(document.querySelectorAll('.reds-toast,[class*="toast"],.d-toast,.el-message,[role="alert"]')).map(clean).find(t=>t&&t.length<=160)||'';
          try{
            btn.click();const blk=target.closest('.parent-comment')||document;
            for(let k=0;k<16;k++){
              await wait(450);
              if(apiRes&&(apiRes.success===false||(typeof apiRes.code==='number'&&apiRes.code!==0))){const apiMsg=String(apiRes.msg||'').trim();return{ok:false,reason:(apiRes.code===10001||/禁言|限制评论|处罚|违反社区规范/.test(apiMsg))?'comment_muted':'api_rejected',apiCode:apiRes.code??null,apiMsg,toastText:toast(),quotedHeader};}
              const hit=Array.from(blk.querySelectorAll('.comment-item,.comment-item-sub')).map(el=>({el,id:el.id||'',author:clean(el.querySelector('.author-wrapper .name,.name,.user-name')),text:clean(el.querySelector('.content,.note-text'))})).find(r=>isCreator(r.el,r.author)&&r.text.includes(prefix));
              if(hit)return{ok:true,quotedHeader,replyCommentId:hit.id,readbackAuthor:hit.author,readbackPreview:hit.text.slice(0,36)};
            }
            return{ok:false,reason:'readback_timeout_after_click',toastText:toast(),quotedHeader};
          }finally{window.fetch=oFetch;XMLHttpRequest.prototype.open=oOpen;XMLHttpRequest.prototype.send=oSend;}
        })()`));
        await pumpCompositorFrame(page);
        receipt = { label, note_id: it.note_id, note_title: it.note_title, comment_id: it.comment_id, target_author: loc.targetAuthor, status: postRes?.ok ? 'verified' : (postRes?.reason === 'comment_muted' ? 'comment_muted' : 'failed'), detail: postRes, at: new Date().toISOString() };
      }
    } catch (err) {
      receipt = { label, note_id: it.note_id, note_title: it.note_title, comment_id: it.comment_id, status: 'failed', error: String(err?.message || err), at: new Date().toISOString() };
    }
    appendJsonl(outPath, receipt); results.push(receipt);
    if (receipt.status === 'security_block' || receipt.status === 'comment_muted' || String(receipt.detail?.reason || '').includes('security')) break;
    if (i + 1 < items.length) await page.wait({ time: 4.5 + Math.random() * 2.5 });
  }
  return results;
}

export async function runStewardComments(page, kwargs) {
  const action = String(kwargs.action || 'mentions').trim().toLowerCase();
  if (action === 'mentions') return [await runMentionsAudit(page, kwargs)];
  if (action === 'verify') return [{ action: 'verify', notes: await runVerifyThreads(page, kwargs) }];
  if (action === 'reply') {
    const receipts = await runPostReplies(page, kwargs);
    const okSet = (r) => ['verified', 'already_replied'].includes(r.status);
    return [{ action: 'reply', ok: receipts.every(okSet), total: receipts.length, verified: receipts.filter((r) => r.status === 'verified').length, alreadyReplied: receipts.filter((r) => r.status === 'already_replied').length, failed: receipts.filter((r) => !okSet(r)).length, receipts }];
  }
  throw new ArgumentError(`Unsupported steward-comments action "${action}"; expected mentions, verify or reply`);
}

const register = (name, desc, access, args, func, columns) => cli({ site: 'xiaohongshu', name, description: desc, access, domain: WEB_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false, args, ...(columns ? { columns } : {}), func: withOwnedTabCleanup(func) });
register('steward-comments', 'Audit incoming comment notifications, verify live comment threads, and post 2-factor guarded replies', 'write', [
  { name: 'action', positional: true, default: 'mentions', help: 'Action: mentions, verify, or reply' },
  { name: 'pages', type: 'int', default: 5, help: 'Pagination scroll rounds for mentions (1-15)' },
  { name: 'targets-file', default: '', help: 'JSON or file path of candidate notes/comments for verify' },
  { name: 'plan-file', default: '', help: 'JSON or file path of validated reply plan for reply' },
  { name: 'out-file', default: '', help: 'Optional JSONL receipts path for reply' },
  { name: 'creator-name', default: '', help: 'Optional creator display name substring for reply attribution' },
  { name: 'only-label', default: '', help: 'Optional single item label filter for reply' },
], runStewardComments, ['action', 'ok', 'captured_at', 'raw_mentions_loaded', 'owned_note_comments_count', 'items', 'notes', 'total', 'verified', 'alreadyReplied', 'failed', 'receipts']);
register('steward-mentions-audit', 'Read-only audit of incoming comment notifications on owned notes', 'read', [{ name: 'pages', type: 'int', default: 5, help: 'Pagination scroll rounds (1-15)' }], runMentionsAudit);
register('steward-verify-threads', 'Read-only batch live DOM verification of candidate comments and creator reply state', 'read', [{ name: 'targets-file', type: 'string', required: true, help: 'Path to JSON list of candidate notes/comments' }, { name: 'creator-name', type: 'string', default: '', help: 'Optional creator nickname substring' }], runVerifyThreads);
register('steward-post-replies', 'Guarded, idempotent comment reply dispatcher with 2-factor target check and live DOM readback', 'write', [{ name: 'plan-file', type: 'string', required: true, help: 'Validated reply plan JSON' }, { name: 'out-file', type: 'string', required: true, help: 'JSONL receipts output path' }, { name: 'creator-name', type: 'string', default: '', help: 'Optional creator nickname substring' }, { name: 'only-label', type: 'string', default: '', help: 'Optional single item label filter' }], runPostReplies);
