import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { emitProgress } from '../../../src/lib/progress.mjs';
import { SEMANTIC_BODY_SELECTOR, SEMANTIC_TITLE_SELECTOR, captureDomDriftSnapshot } from '../../../src/lib/resilience.mjs';
import { hydrateOriginalStatementPermission } from './declarations.mjs';
import { attachFiles, attachFilesViaDataTransfer } from './cover-editor.mjs';
import { ensureLockFreePage } from './lockfree.mjs';
import { assertCreatorLocation, detectSecurityRateLimitUrl } from './page-check.mjs';
import { CREATOR_ORIGIN, DELETED_NOTE_TOAST_SOURCE, IS_VIS_JS, NOTE_EDIT_CAP_100024_SOURCE, SECURITY_RATE_LIMIT_TEXT_SOURCE, waitFor } from './shared-dom.mjs';

const EDIT_PATH = '/publish/update', SUCCESS_PATH = '/publish/editSuccess';
const TITLE_SELECTOR = SEMANTIC_TITLE_SELECTOR, BODY_SELECTOR = SEMANTIC_BODY_SELECTOR;
const IMAGE_INPUT_SELECTOR = ['image', '.jpg', '.jpeg', '.png', '.webp'].map((x) => `input[type="file"][accept*="${x}"]`).join(',');
const IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']), VID_EXTS = new Set(['.mp4', '.mov', '.m4v']);
const PUBLISH_METHODS = ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish'];

const normalizeText = (v) => String(v ?? '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n\n');
const normalizeForComparison = (v) => normalizeText(v).replace(/\s+/g, '');
const parseList = (v) => String(v ?? '').split(',').map((i) => i.trim().replace(/^#/, '')).filter(Boolean);
function parseImagePaths(value) {
  const t = String(value ?? '').trim();
  if (!t.startsWith('[')) return parseList(t);
  try {
    const p = JSON.parse(t);
    if (!Array.isArray(p) || p.some((x) => typeof x !== 'string')) throw new Error('image paths must be a JSON string array');
    return p.map((x) => x.trim()).filter(Boolean);
  } catch (e) { throw new ArgumentError(`images must be a JSON string array or comma-separated paths: ${e.message}`); }
}
const validateNoteId = (v) => { const id = String(v ?? '').trim(); if (!/^[a-f0-9]{24}$/i.test(id)) throw new ArgumentError('note-id must be the 24-character Xiaohongshu note ID'); return id; };
const validateTitle = (v) => { const t = String(v ?? '').trim(); if (!t) throw new ArgumentError('title is required'); if ([...t].length > 20) throw new ArgumentError(`title is ${[...t].length} characters; maximum is 20`); return t; };
const validateBody = (v) => { const b = String(v ?? '').trim(); if ([...b].length > 1000) throw new ArgumentError(`content is ${[...b].length} characters; maximum is 1000`); return b; };
const validateTopics = (v) => { const ts = [...new Set(parseList(v))]; if (ts.length > 10) throw new ArgumentError('at most 10 topics are supported'); return ts; };
function validateImages(v) {
  const imgs = parseImagePaths(v).map((i) => path.resolve(i));
  if (imgs.length > 18) throw new ArgumentError('at most 18 images are supported');
  for (const img of imgs) {
    if (!fs.existsSync(img)) throw new ArgumentError(`image not found: ${img}`);
    if (!IMG_EXTS.has(path.extname(img).toLowerCase())) throw new ArgumentError(`unsupported image format: ${img}`);
  }
  return imgs;
}
function validateVideo(v) {
  if (!v) return null;
  const vp = path.resolve(String(v));
  if (!fs.existsSync(vp) || !fs.statSync(vp).isFile() || !fs.statSync(vp).size) throw new ArgumentError(`video not found or empty: ${vp}`);
  if (!VID_EXTS.has(path.extname(vp).toLowerCase())) throw new ArgumentError(`unsupported video format: ${vp}`);
  return vp;
}
const editUrl = (id, noteType = 'normal') => `${CREATOR_ORIGIN}${EDIT_PATH}?id=${encodeURIComponent(id)}&noteType=${encodeURIComponent(noteType)}`;
const throwRateLimit = (msg) => { throw new CliError('SECURITY_RATE_LIMIT_300013', `security_rate_limit_300013: ${msg}`, 'Pause this account for security cooldown before retrying.', 78); };
const checkRateLimitUrl = (href) => { const rl = detectSecurityRateLimitUrl(href); if (rl) throwRateLimit(`Xiaohongshu security rate-limit (code=${rl.code}${rl.errorMsg ? `, ${rl.errorMsg}` : ''}) at ${new URL(rl.url).origin}${new URL(rl.url).pathname}`); };
const readHrefSafe = (page) => Promise.resolve().then(() => page.evaluate('String(location.href || "")')).then(String, () => '');
const deletedErr = (msg) => { const e = new CommandExecutionError(`deleted_manuscript_requires_republish: ${msg} — Original note or backing manuscript was deleted on Xiaohongshu; publish a fresh replacement note (kind: "publish", replacesNoteId) and run catalog consolidate`); e.code = 'deleted_manuscript_requires_republish'; return e; };
const codedErr = (code, msg) => { const e = new CommandExecutionError(msg); e.code = code; return e; };

async function waitForEditor(page) {
  await ensureLockFreePage(page);
  try {
    await waitFor(page, async () => {
      const p = await page.evaluate(`((tSel,delSrc,secSrc)=>{
        const href=typeof location!=='undefined'?String(location.href||''):'';
        if(/website-login\\/error/i.test(href)||/[?&]error_code=300013(?:&|$)/i.test(href))return{secUrl:href};
        const title=Array.from(document.querySelectorAll(tSel)).find(el=>el.offsetParent!==null);if(title)return title ? 'ready' : '';
        const texts=[],walk=r=>{if(!r?.querySelectorAll)return;for(const el of r.querySelectorAll('[role="alert"],[class*="toast"],[class*="message"],[class*="notice"],[class*="error"],[class*="empty"],.d-message,.d-toast')){if(el.closest?.('.tiptap,.ProseMirror'))continue;const t=String(el.innerText||el.textContent||'').trim();if(t&&t.length<160)texts.push(t);}for(const h of r.querySelectorAll('*'))if(h.shadowRoot)walk(h.shadowRoot);};
        if(typeof document!=='undefined'){walk(document);if(typeof document.body?.innerText==='string'){const ed=new Set(Array.from(document.body.querySelectorAll?.('.tiptap,.ProseMirror,[contenteditable="true"]')||[]).flatMap(e=>String(e.innerText||e.textContent||'').split(String.fromCharCode(10))).map(s=>s.trim()).filter(Boolean));for(const l of document.body.innerText.split(String.fromCharCode(10))){const t=l.trim();if(t&&t.length<160&&!ed.has(t))texts.push(t);}}}
        const sec=texts.find(t=>new RegExp(secSrc).test(t));if(sec)return{secTxt:sec};
        const del=texts.find(t=>new RegExp(delSrc).test(t));if(del)return{delTxt:del};
        try{if(href&&/(?:^|\\/)(captcha|verify|verification|risk-control|security-check)(?:\\/|$)/i.test(new URL(href).pathname))return{verifyUrl:href};}catch{}
        return'';
      })(${JSON.stringify(TITLE_SELECTOR)},${JSON.stringify(DELETED_NOTE_TOAST_SOURCE)},${JSON.stringify(SECURITY_RATE_LIMIT_TEXT_SOURCE)})`);
      if (p?.secUrl) { checkRateLimitUrl(p.secUrl); throwRateLimit(`Xiaohongshu redirected to security rate-limit (${p.secUrl})`); }
      if (p?.secTxt) throwRateLimit(p.secTxt);
      if (p?.verifyUrl) throw new CliError('VERIFICATION_REQUIRED', `Xiaohongshu requires account verification: ${p.verifyUrl}`, 'Complete the visible platform verification, then inspect the current task before continuing.', 77);
      if (p?.delTxt) throw deletedErr(p.delTxt);
      return Boolean(p);
    }, 60_000, 500, 'Xiaohongshu note editor');
  } catch (err) {
    if (!['deleted_manuscript_requires_republish', 'SECURITY_RATE_LIMIT_300013', 'VERIFICATION_REQUIRED', 'AUTH_REQUIRED'].includes(err?.code)) {
      await captureDomDriftSnapshot(page, { workspaceDir: process.env.REDNOTE_STEWARD_WORKSPACE || null, reason: 'waitForEditor_timeout' });
    }
    throw err;
  }
}

async function openEditor(page, noteId, noteType = 'normal') {
  const targetUrl = editUrl(noteId, noteType);
  let spa = false;
  if (typeof page?.cdp === 'function') {
    try {
      const origin = new URL(targetUrl).origin, hasPage = typeof page?.getActivePage !== 'function' || Boolean(page.getActivePage());
      const cur = hasPage ? await readHrefSafe(page) : ''; checkRateLimitUrl(cur);
      if (!cur.startsWith(origin)) { await page.goto(`${origin}/publish/publish?source=official`); await ensureLockFreePage(page); await page.wait({ time: 1.5 }); checkRateLimitUrl(await readHrefSafe(page)); }
      await hydrateOriginalStatementPermission(page); checkRateLimitUrl(await readHrefSafe(page));
      const same = Boolean(await page.evaluate(`(()=>{try{const u=new URL(location.href);return u.pathname===${JSON.stringify(EDIT_PATH)}&&u.searchParams.get('id')===${JSON.stringify(noteId)};}catch{return false;}})()`).catch(() => false));
      if (same) { await page.evaluate(`(async()=>{const r=(document.querySelector('#app,#web')||document.body?.firstElementChild)?.__vue_app__?.config?.globalProperties?.$router;if(r?.replace)await r.replace({path:'/publish/publish',query:{source:'official'}});return true;})()`).catch(() => {}); await page.wait({ time: 0.25 }); }
      const pushed = Boolean(await page.evaluate(`(async (p,id,nt)=>{const r=(document.querySelector('#app,#web')||document.body?.firstElementChild)?.__vue_app__?.config?.globalProperties?.$router;if(!r?.push)return false;await r.push({path:p,query:{id,noteType:nt}});return true;})(${JSON.stringify(EDIT_PATH)},${JSON.stringify(noteId)},${JSON.stringify(noteType)})`));
      if (pushed) { await page.wait({ time: 0.25 }); const ah = await readHrefSafe(page); checkRateLimitUrl(ah); try { const u = new URL(ah); spa = u.origin === origin && u.pathname === EDIT_PATH && u.searchParams.get('id') === noteId; } catch {} }
    } catch (e) { if (e?.code === 'SECURITY_RATE_LIMIT_300013') throw e; }
  }
  if (!spa) { await page.goto(targetUrl); checkRateLimitUrl(await readHrefSafe(page)); }
  await ensureLockFreePage(page); await waitForEditor(page);
  const url = String(await page.evaluate('location.href')); assertCreatorLocation(url);
  if (!url.includes(noteId)) throw new CommandExecutionError(`The creator center did not open note ${noteId}`, 'Confirm the note exists, is visible to this account, and the Chrome login session is current.');
}

const readEditor = (page) => page.evaluate(`((tSel,bSel)=>{
  const tEl=Array.from(document.querySelectorAll(tSel)).find(el=>el.offsetParent!==null);
  const bEl=Array.from(document.querySelectorAll(bSel)).find(el=>el.offsetParent!==null);
  if(!tEl||!bEl)return null;
  const paras=Array.from(bEl.querySelectorAll(':scope > p')).map(p=>{const c=p.cloneNode(true);c.querySelectorAll('a.tiptap-topic').forEach(t=>t.remove());return(c.innerText||c.textContent||'').replace(/\\u00a0/g,' ').trim();}).filter(Boolean);
  const topics=Array.from(bEl.querySelectorAll('a.tiptap-topic')).map(t=>{try{const p=JSON.parse(t.getAttribute('data-topic')||'');return p?.name?{id:String(p.id||''),name:String(p.name)}:null;}catch{return null;}}).filter(Boolean);
  const v=document.querySelector('video'),vSrc=String(v?.currentSrc||v?.src||v?.querySelector('source')?.src||'');
  const prev=document.querySelector('.cover-plugin-preview .default[style*="background-image"], .cover-plugin-preview [style*="background-image"]');
  const cm=String(prev?.style?.backgroundImage||'').match(/^url\\(["']?(.*?)["']?\\)$/);
  const cImg=Array.from(document.querySelectorAll('.cover-plugin-preview img')).find(i=>!String(i.src||'').startsWith('data:'));
  const imgs=Array.from(document.querySelectorAll('.img-container'));
  return{url:String(location.href),title:String(tEl.value||tEl.innerText||tEl.textContent||''),body:paras.join('\\n\\n'),topics,imageCount:imgs.length,images:imgs.map((c,i)=>({order:i+1,url:String(c.querySelector('img')?.currentSrc||c.querySelector('img')?.src||'')})),videoPresent:Boolean(vSrc),mediaType:vSrc?'video':(imgs.length?'image':'unknown'),video:v?{src:vSrc,duration:Number.isFinite(v.duration)?v.duration:null}:null,cover:cm?.[1]?{url:cm[1]}:(cImg?{url:String(cImg.currentSrc||cImg.src||'')}:null)};
})(${JSON.stringify(TITLE_SELECTOR)},${JSON.stringify(BODY_SELECTOR)})`);

async function fillTitle(page, title) {
  const r = await page.fillText(TITLE_SELECTOR, title);
  if (!r?.filled || !r?.verified || r.actual !== title) throw new CommandExecutionError(`Could not set the title (expected ${JSON.stringify(title)}, got ${JSON.stringify(r?.actual ?? '')})`);
}

async function fillBody(page, body) {
  if (!await page.evaluate(`(s=>{const editor=Array.from(document.querySelectorAll(s)).find(e=>e.offsetParent!==null);return editor ? 'found' : '';})(${JSON.stringify(BODY_SELECTOR)})`)) throw new CommandExecutionError('Could not focus the note body editor');
  const r = await page.fillText(BODY_SELECTOR, body);
  if (!r?.filled) throw new CommandExecutionError('The body editor did not accept the replacement text');
  if (normalizeForComparison(r.actual ?? '') !== normalizeForComparison(body)) throw new CommandExecutionError(`Could not set the body. Expected ${normalizeForComparison(body).length} characters, got ${normalizeForComparison(r.actual ?? '').length}. `);
}

async function focusBodyEnd(page, { reuseTrailingEmpty = false } = {}) {
  const f = await page.evaluate(`((sel,reuse)=>{
    const ed=Array.from(document.querySelectorAll(sel)).find(e=>e.offsetParent!==null);if(!ed)return false;
    const ps=ed.querySelectorAll(':scope > p'),selObj=window.getSelection(),range=document.createRange();
    if(reuse&&ps.length){const lp=ps[ps.length-1];if(!String(lp.textContent||'').replace(/[\\u200b-\\u200d\\ufeff\\u00a0\\s]+/g,'')&&!lp.querySelector?.('a.tiptap-topic')){ed.focus();range.selectNodeContents(lp);range.collapse(false);selObj?.removeAllRanges();selObj?.addRange(range);return{paragraphCount:Math.max(0,ps.length-1),reusedEmpty:true};}}
    ed.focus();range.selectNodeContents(ed);range.collapse(false);selObj?.removeAllRanges();selObj?.addRange(range);return ps.length;
  })(${JSON.stringify(BODY_SELECTOR)},${Boolean(reuseTrailingEmpty)})`);
  if (f && typeof f === 'object' && Number.isInteger(f.paragraphCount)) return f;
  if (!Number.isInteger(f)) throw new CommandExecutionError('Could not focus the end of the note body');
  return { paragraphCount: f, reusedEmpty: false };
}

const TOPIC_CLEAN_JS = `const stripInvis=s=>String(s||'').replace(/[\\u200b-\\u200d\\ufeff\\u00a0]/g,''),escR=s=>String(s||'').replace(/[.*+?^\${}()|[\\]\\\\]/g,'\\\\$&'),INV='[\\\\u200b-\\\\u200d\\\\ufeff\\\\u00a0\\\\s]*';
const isChip=n=>Boolean(n&&n.nodeType===1&&(n.matches?.('a.tiptap-topic')||(String(n.tagName||'').toUpperCase()==='A'&&String(n.className||'').includes('tiptap-topic'))));
const hasChip=el=>Boolean(el?.querySelector?.('a.tiptap-topic'));
const emitDel=ed=>{try{ed.dispatchEvent?.(new InputEvent('input',{bubbles:true,inputType:'deleteContentBackward'}));}catch{}};
const tailOf=p=>{const ks=p.childNodes?Array.from(p.childNodes):[];for(let i=ks.length-1;i>=0;i--){const n=ks[i];if(!n||(n.nodeType===1&&String(n.tagName||'').toUpperCase()==='BR')||(n.nodeType===3&&!stripInvis(n.nodeValue??'').trim())||(n.nodeType===1&&!isChip(n)&&!hasChip(n)&&!stripInvis(n.textContent||'').trim()))continue;return n;}return null;};
const rmNode=(n,s,e,whole,fb)=>{if(whole){if(n.remove)n.remove();else if(n.parentNode?.removeChild)n.parentNode.removeChild(n);else if(n.nodeType===3)n.nodeValue='';else n.textContent='';}else if(n.nodeType===3){n.deleteData?n.deleteData(s,e-s):n.nodeValue=String(n.nodeValue??'').slice(0,s);}if(fb)emitDel(n);};`;

async function discardTopicQuery(page, paragraphCount, topic) {
  await page.pressKey('Escape');
  const scriptFor = (fb) => `((sel, paragraphCount, topic, fb)=>{
    const ed=Array.from(document.querySelectorAll(sel)).find(e=>e.offsetParent!==null);if(!ed)return'unknown';
    const ps=ed.querySelectorAll(':scope > p');${TOPIC_CLEAN_JS}
    const nt=stripInvis(topic).replace(/^#/,'').replace(/\\s+/g,''),tRe=nt?new RegExp('#'+INV+nt.split('').map(escR).join(INV)+INV+'$'):null,hRe=new RegExp('#'+INV+'$');
    const mSuf=s=>{const m=tRe?.exec(String(s||''));return m?m.index:(hRe.exec(String(s||''))?.index??-1);};
    const isWhole=s=>{const c=stripInvis(s).replace(/\\s+/g,'');return!c||c==='#'||(nt&&(c==='#'+nt||c===nt));};
    const execDel=()=>{try{return Boolean(document.execCommand?.('delete',false,null));}catch{return false;}};
    const delRange=(node,s,e,whole)=>{ed.focus();const so=window.getSelection();if(!so)return'unknown';const range=document.createRange();!whole&&range.setStart&&range.setEnd?(range.setStart(node,s),range.setEnd(node,e)):(whole&&range.selectNode?range.selectNode(node):range.selectNodeContents(node));so.removeAllRanges();so.addRange(range);if(execDel()&&(node.isConnected===false||(whole&&!stripInvis(node.textContent||'').trim())||(!whole&&node.nodeType===3&&String(node.nodeValue??'').length<=s)))return'empty';if(fb){rmNode(node,s,e,whole,false);emitDel(ed);return'empty';}return'selected';};
    const nonChipTail=el=>{if(!el?.childNodes)return String(el?.textContent||'');const ks=Array.from(el.childNodes),out=[];for(let i=ks.length-1;i>=0;i--){const n=ks[i];if(!n)continue;if(isChip(n)||n.querySelector?.('a.tiptap-topic'))break;out.unshift(String(n.nodeType===3?(n.nodeValue??''):(n.textContent||'')));}return out.join('');};
    const scrub=p=>{
      if(!p.childNodes){if(hasChip(p))return'empty';const f=String(p.textContent||''),idx=mSuf(f);if(idx<0)return'empty';if(fb){p.textContent=f.slice(0,idx);emitDel(ed);return'empty';}ed.focus();const so=window.getSelection();if(!so)return'unknown';const range=document.createRange();range.selectNodeContents(p);so.removeAllRanges();so.addRange(range);return'selected';}
      for(let c=p;c;){
        const t=tailOf(c);if(!t||isChip(t))return'empty';
        if(t.nodeType===3){const v=String(t.nodeValue??''),idx=mSuf(v);if(idx<0)return'empty';const st=delRange(t,idx,v.length,false);return st==='empty'&&mSuf(nonChipTail(p))>=0?(fb?'empty':'selected'):st;}
        if(hasChip(t)){c=t;continue;}
        const tx=String(t.textContent||'');if(isWhole(tx)){const st=delRange(t,0,0,true);return st==='empty'&&mSuf(nonChipTail(p))>=0?(fb?'empty':'selected'):st;}
        if(mSuf(tx)>=0){c=t;continue;}return'empty';
      }
      return'empty';
    };
    if(ps.length>paragraphCount){
      let unk=false;
      for(let i=ps.length-1;i>=paragraphCount;i--){
        const p=ps[i];if(!p)continue;if(hasChip(p)){unk=true;continue;}
        const raw=String(p.textContent||''),cl=stripInvis(raw).replace(/^#/,'').trim();if(!cl)continue;
        if(isWhole(raw)||(nt&&cl===nt)){ed.focus();const so=window.getSelection();if(!so)return'unknown';const range=document.createRange();range.selectNodeContents(p);so.removeAllRanges();so.addRange(range);if(execDel()&&(p.isConnected===false||!stripInvis(p.textContent||'').trim()))continue;if(fb){p.textContent='';emitDel(ed);continue;}return'selected';}
        if(mSuf(raw)>=0){const st=scrub(p);if(st!=='empty')return st;continue;}
        if(i===paragraphCount&&ps.length===paragraphCount+1&&p!==ed.lastElementChild)return'unknown';unk=true;
      }
      return unk?'unknown':'empty';
    }
    return ps.length===paragraphCount?(paragraphCount>0&&ps[paragraphCount-1]?scrub(ps[paragraphCount-1]):'empty'):'unknown';
  })(${JSON.stringify(BODY_SELECTOR)},${paragraphCount},${JSON.stringify(topic)},${fb})`;
  let last = 'unknown';
  for (let i = 0; i < 3; i += 1) {
    last = await page.evaluate(scriptFor(i >= 1));
    if (last === 'empty') return;
    if (last === 'selected') { await page.pressKey('Backspace'); continue; }
    break;
  }
  if (last !== 'empty') throw new CommandExecutionError('Could not isolate the temporary topic query');
}

async function scrubOrphanTopicTails(page, skippedTopics) {
  const targets = (Array.isArray(skippedTopics) ? skippedTopics : []).map((t) => String(t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, '').replace(/^#/, '').replace(/\s+/g, '').trim()).filter(Boolean);
  if (!targets.length) return 0;
  return Number(await page.evaluate(`((sel,ts)=>{
    const ed=Array.from(document.querySelectorAll(sel)).find(e=>e?.offsetParent!==null);if(!ed?.querySelectorAll)return 0;${TOPIC_CLEAN_JS}
    const res=ts.map(t=>new RegExp('#'+INV+t.split('').map(escR).join(INV)+INV+'$')),mAny=s=>{for(const r of res){const m=r.exec(String(s||''));if(m)return m.index;}return -1;};
    let rm=0;
    for(let i=ed.querySelectorAll(':scope > p').length-1;i>=0;i--){
      const p=ed.querySelectorAll(':scope > p')[i];if(!p)continue;let go=true,hit=false;
      while(go){
        go=false;
        if(!p.childNodes){if(hasChip(p))break;const f=String(p.textContent||''),idx=mAny(f);if(idx>=0){p.textContent=f.slice(0,idx);rm++;go=hit=true;}continue;}
        const t=tailOf(p);if(!t||isChip(t))break;
        if(t.nodeType===3){const v=String(t.nodeValue??''),idx=mAny(v);if(idx>=0){rmNode(t,idx,v.length,false,false);rm++;go=hit=true;}}
        else if(!hasChip(t)){const raw=String(t.textContent||''),cl=stripInvis(raw).replace(/\\s+/g,'');if(ts.some(x=>cl==='#'+x||cl===x)){rmNode(t,0,0,true,false);rm++;go=hit=true;}else if(mAny(raw)>=0){const sub=t.childNodes?Array.from(t.childNodes).at(-1):null;if(sub?.nodeType===3){const sv=String(sub.nodeValue??''),si=mAny(sv);if(si>=0){rmNode(sub,si,sv.length,false,false);rm++;go=hit=true;}}}}
      }
      const rem=stripInvis(p.textContent||'').trim();if((!hit&&rem&&!hasChip(p))||rem)break;
    }
    if(rm>0)emitDel(ed);return rm;
  })(${JSON.stringify(BODY_SELECTOR)},${JSON.stringify(targets)})`).catch(() => 0));
}

async function addTopic(page, topic, { allowFallback = false, selectedNames = null } = {}) {
  if (typeof page.insertText !== 'function') throw new CommandExecutionError('Native text insertion is unavailable in this Browser Bridge version');
  const taken = selectedNames instanceof Set ? selectedNames : new Set(), maxAttempts = allowFallback ? 1 : 3, pollMs = allowFallback ? 5000 : 15000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const fi = await focusBodyEnd(page, { reuseTrailingEmpty: true });
    if (!fi.reusedEmpty) await page.pressKey('Enter');
    let choice, suggestions = [];
    try {
      await page.wait({ time: 0.3 });
      if (!await page.evaluate(`(()=>{const t=Array.from(document.querySelectorAll('button')).find(b=>(b.innerText||'').includes('话题'));if(!t)return false;t.click();return true;})()`)) throw new CommandExecutionError('Could not open the Xiaohongshu topic picker');
      await page.wait({ time: 0.3 }); await page.insertText(topic); await page.wait({ time: 0.8 });
      const t0 = Date.now(), dl = t0 + pollMs;
      while (Date.now() < dl) {
        const fuzzy = allowFallback && (Date.now() - t0 >= 1600);
        choice = await page.evaluate(`((wanted,fuzzy,taken)=>{
          const norm=v=>String(v||'').replace(/^#/,'').replace(/\\s+/g,'').trim(),c=document.querySelector('#creator-editor-topic-container');
          if(!c)return{ok:false,items:[]};
          const items=Array.from(c.querySelectorAll('.item')),labels=items.map(i=>(i.querySelector('.name')?.textContent||i.textContent||'').trim());
          const ts=new Set(Array.isArray(taken)?taken.map(norm):[]),wn=norm(wanted);
          let idx=labels.findIndex(l=>norm(l)===wn),fb=false;
          if(idx<0&&fuzzy&&labels.length){
            const promo=/^(?:AI|howto)|(?:流量|涨粉|打卡|活动|挑战|抽奖|官方|创作|薯条|助手|激励)/i,wCjk=new Set(wn.match(/[\\u4e00-\\u9fff]/g)||[]),wl=wn.toLowerCase();
            let best=-1,bs=0;
            labels.forEach((raw,i)=>{const cd=norm(raw);if(!cd||ts.has(cd)||[...cd].length>16||promo.test(cd))return;let ov=[...new Set(cd.match(/[\\u4e00-\\u9fff]/g)||[])].filter(ch=>wCjk.has(ch)).length;if(wl.length>=3&&(cd.toLowerCase().includes(wl)||wl.includes(cd.toLowerCase())))ov=Math.max(ov,3);if(ov>=2&&ov>bs){bs=ov;best=i;}});
            if(best>=0){idx=best;fb=true;}
          }
          if(idx>=0)items[idx].click();
          return{ok:idx>=0,index:idx,selected:idx>=0,chosenName:idx>=0?norm(labels[idx]):'',fallbackUsed:fb,items:labels.slice(0,12)};
        })(${JSON.stringify(topic)},${fuzzy},${JSON.stringify([...taken])})`);
        if (choice?.ok) break;
        if (choice?.items?.length) { suggestions = choice.items; if (fuzzy) break; }
        await page.wait({ time: 0.45 });
      }
    } catch (e) { await discardTopicQuery(page, fi.paragraphCount, topic); throw e; }
    if (choice?.ok) {
      await page.wait({ time: 0.6 });
      const resolved = String(choice.chosenName || topic).replace(/^#/, '').trim();
      if (choice.fallbackUsed) emitProgress('selected', { kind: 'topic_secondary_fallback', requested: topic, selected: resolved });
      return resolved;
    }
    await discardTopicQuery(page, fi.paragraphCount, topic);
    if (allowFallback) { emitProgress('selected', { kind: 'topic_secondary_skipped', requested: topic, suggestions: suggestions.slice(0, 6) }); return null; }
    if (suggestions.length || attempt === maxAttempts) throw new CommandExecutionError(`Topic "${topic}" was not found exactly. Visible suggestions: ${suggestions.join(' | ') || 'none'}`);
    emitProgress('selected', { kind: 'topic_candidate_empty_retry', topic, attempt, maxAttempts });
  }
  return null;
}

async function replaceTopics(page, topics, { requiredTopics = null } = {}) {
  const resolved = [], skipped = [], taken = new Set();
  const reqSet = Array.isArray(requiredTopics) ? new Set(requiredTopics.map((t) => String(t || '').replace(/^#/, '').replace(/\s+/g, '').trim()).filter(Boolean)) : null;
  for (const [idx, topic] of topics.entries()) {
    const nw = String(topic || '').replace(/^#/, '').replace(/\s+/g, '').trim();
    if (!nw || taken.has(nw)) continue;
    const chosen = await addTopic(page, topic, { allowFallback: !(reqSet !== null ? reqSet.has(nw) : idx === 0), selectedNames: taken });
    if (chosen && !taken.has(chosen)) { taken.add(chosen); resolved.push(chosen); } else if (!chosen) skipped.push(topic);
  }
  if (skipped.length) await scrubOrphanTopicTails(page, skipped);
  return resolved;
}

async function removeLeadingImageTiles(page, count, start) {
  const live = typeof page.cdp === 'function';
  for (let g = 0, exp = start; g < count; g += 1) {
    exp -= 1;
    if (live) {
      let obs = Number(await page.evaluate(`(()=>{const btn = document.querySelector('.img-container .close-btn');btn?.click();return document.querySelectorAll('.img-container').length;})()`));
      if (obs > exp) { await page.wait({ time: 0.12 }); obs = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)); }
      if (obs > exp) { await page.hover('.img-container', { nth: 0, firstOnMulti: true }); await page.click('.img-container .close-btn', { nth: 0, firstOnMulti: true }); await page.wait({ time: 0.2 }); }
    } else {
      await page.hover('.img-container', { nth: 0, firstOnMulti: true }); await page.click('.img-container .close-btn', { nth: 0, firstOnMulti: true }); await page.wait({ time: 0.4 });
      for (let a = 0; a < 3 && Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) > exp; a += 1) {
        await page.evaluate(`(()=>{const b=document.querySelector('.img-container .close-btn');if(!b)return false;b.click();return true;})()`);
        await page.wait({ time: 0.35 });
      }
    }
  }
}

async function replaceImages(page, images) {
  if (!images.length) return;
  let orig = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
  if (orig > 1 && orig + images.length > 18) {
    const trim = Math.min(orig - 1, orig + images.length - 18);
    await removeLeadingImageTiles(page, trim, orig); orig -= trim;
    await waitFor(page, async () => Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) === orig, 45_000, 500, `Xiaohongshu pre-upload image trim (${orig} remaining)`);
  }
  if (!await page.evaluate(`(sel => Boolean(document.querySelector(sel)))(${JSON.stringify(IMAGE_INPUT_SELECTOR)})`)) {
    await page.hover('.img-container', { nth: 0, firstOnMulti: true });
    await page.evaluate(`(()=>{if(typeof HTMLInputElement!=='undefined'&&!window.__stewardOrigInputClick){window.__stewardOrigInputClick = HTMLInputElement.prototype.click;HTMLInputElement.prototype.click=function(...a){if(this?.type==='file')return undefined;return window.__stewardOrigInputClick.apply(this,a);};}if(typeof window!=='undefined'&&!window.__stewardBlockFileDialog){window.__stewardBlockFileDialog=e=>{if(e?.target?.tagName==='INPUT'&&e.target.type==='file'){e.preventDefault();e.stopImmediatePropagation();}};window.addEventListener('click',window.__stewardBlockFileDialog,true);}return true;})()`);
    try { await page.click('.img-upload-area .entry', { nth: 0, firstOnMulti: true }); await page.wait({ time: 0.3 }); }
    finally { await page.evaluate(`(()=>{if(window.__stewardOrigInputClick){HTMLInputElement.prototype.click=window.__stewardOrigInputClick;delete window.__stewardOrigInputClick;}if(window.__stewardBlockFileDialog){window.removeEventListener('click',window.__stewardBlockFileDialog,true);delete window.__stewardBlockFileDialog;}return true;})()`).catch(() => {}); }
  }
  const waitCnt = (n, ms, iv, lbl) => waitFor(page, async () => Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) === n, ms, iv, lbl);
  const uploadOne = async (batch, idx, exp, ms, iv, lbl) => { emitProgress('uploading', { mediaType: 'image', index: idx + 1, batchCount: batch.length, total: images.length }); await attachFiles(page, batch, IMAGE_INPUT_SELECTOR, { direct: true }); emitProgress('processing', { mediaType: 'image', index: idx + batch.length, total: images.length }); await waitCnt(exp, ms, iv, lbl); };
  if (typeof page.cdp === 'function') {
    if (orig > 0 && orig + images.length > 18) {
      await uploadOne([images[0]], 0, orig + 1, 60_000, 250, 'Xiaohongshu batch image upload (1 slides)');
      await removeLeadingImageTiles(page, orig, orig + 1); orig = 0; await waitCnt(1, 30_000, 200, 'Xiaohongshu post-first-upload anchor trim');
      if (images.length > 1) await uploadOne(images.slice(1), 1, images.length, 60_000, 250, `Xiaohongshu batch image upload (${images.length - 1} slides)`);
    } else {
      await uploadOne(images, 0, orig + images.length, 60_000, 250, `Xiaohongshu batch image upload (${images.length} slides)`);
      if (orig > 0) await removeLeadingImageTiles(page, orig, orig + images.length);
    }
  } else {
    for (const [i, fp] of images.entries()) {
      await uploadOne([fp], i, orig + i + 1, 45_000, 1000, `Xiaohongshu image upload ${i + 1}/${images.length}`);
      if (i === 0 && orig > 0 && orig + images.length > 18) { await removeLeadingImageTiles(page, orig, orig + 1); orig = 0; await waitCnt(1, 45_000, 500, 'Xiaohongshu post-first-upload anchor trim'); }
    }
    await waitCnt(orig + images.length, 45_000, 1000, 'Xiaohongshu image upload');
    if (orig > 0) await removeLeadingImageTiles(page, orig, orig + images.length);
  }
  const rem = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
  if (rem !== images.length) throw new CommandExecutionError(`Expected ${images.length} replacement images after removing originals; ${rem} remain`);
}

const ARM_UPLOAD_JS = `(()=>{
  if(typeof window==='undefined')return{active:false};
  const isUp=(m,u,b)=>{if(!/^(POST|PUT|PATCH)$/i.test(String(m||'')))return false;if(/apm|buried|beacon|sentry|metric|stat|track|heartbeat|ping|collect/i.test(String(u||'')))return false;if((typeof Blob!=='undefined'&&b instanceof Blob)||(typeof FormData!=='undefined'&&b instanceof FormData)||(typeof ArrayBuffer!=='undefined'&&(b instanceof ArrayBuffer||ArrayBuffer.isView(b)))||(typeof b==='string'&&b.length>65536))return true;return/upload|ros|cos|oss|vod|video|media|file|xhscdn|myqcloud|aliyuncs/i.test(String(u||''));};
  if(!window.__stewardReplaceNetInstalled){
    window.__stewardReplaceNetInstalled=true;const st=window.__stewardReplaceNet={epoch:0,armedAt:0,started:0,inFlight:0,completed:0,lastActivityAt:0};
    if(typeof XMLHttpRequest==='function'){const oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.open=function(m,u,...r){this.__stewardUploadMeta={m,u};return oo.call(this,m,u,...r);};XMLHttpRequest.prototype.send=function(b){const mt=this.__stewardUploadMeta;if(st.epoch>0&&mt&&isUp(mt.m,mt.u,b)){const ep=st.epoch;st.started++;st.inFlight++;st.lastActivityAt=Date.now();try{this.upload?.addEventListener?.('progress',()=>{if(st.epoch===ep)st.lastActivityAt=Date.now();});this.addEventListener('loadend',()=>{if(st.epoch===ep){st.inFlight=Math.max(0,st.inFlight-1);st.completed++;st.lastActivityAt=Date.now();}},{once:true});}catch{st.inFlight=Math.max(0,st.inFlight-1);}}return os.call(this,b);};}
    if(typeof window.fetch==='function'){const of=window.fetch.bind(window);window.fetch=function(inp,init){const m=init?.method||(inp instanceof Request?inp.method:'GET'),u=typeof inp==='string'?inp:(inp?.url||'');if(st.epoch>0&&isUp(m,u,init?.body??null)){const ep=st.epoch;st.started++;st.inFlight++;st.lastActivityAt=Date.now();return of(inp,init).finally(()=>{if(st.epoch===ep){st.inFlight=Math.max(0,st.inFlight-1);st.completed++;st.lastActivityAt=Date.now();}});}return of(inp,init);};}
  }
  const now=Date.now();Object.assign(window.__stewardReplaceNet,{epoch:window.__stewardReplaceNet.epoch+1,armedAt:now,started:0,inFlight:0,completed:0,lastActivityAt:now});return{active:true,epoch:window.__stewardReplaceNet.epoch};
})()`;

const replaceStateJs = (fn) => `(filename=>{
  ${IS_VIS_JS}
  const qsa=s=>{try{return Array.from(document.querySelectorAll(s));}catch{return[];}};
  const domErr=qsa('[class*="upload"][class*="error"],[class*="upload"] [class*="error"]').filter(isVis).map(e=>String(e.innerText||'').trim()).filter(Boolean);
  const errors=[...new Set([...domErr,...(String(document.body?.innerText||'').match(/(?:视频)?(?:上传|转码|处理)(?:失败|错误)/g)||[])])];
  const pEls=qsa('[class*="uploading"],[class*="upload"][class*="progress"],[class*="transcoding"],[class*="progress-bar"],[role="progressbar"]').filter(isVis);
  const pLbl=qsa('span,div,p,button').filter(e=>isVis(e)&&(e.childElementCount??0)<=2&&!e.closest?.('.tiptap,.ProseMirror')).map(e=>String(e.innerText||'').trim()).filter(t=>/^(?:上传中|正在上传|视频上传中|转码中|视频转码中|处理中|视频处理中|解析中|取消上传|暂停上传|\\d{1,3}(?:\\.\\d+)?%)$/.test(t)||/(?:视频上传中|正在上传|视频转码中|视频处理中|取消上传)/.test(t));
  const publishBusy=qsa('xhs-publish-btn').filter(isVis).some(h=>{const inn=h.shadowRoot?.querySelector?.('button,[role="button"]');return Boolean(h.disabled||h.loading||h.hasAttribute?.('disabled')||h.getAttribute?.('aria-disabled')==='true'||inn?.disabled||inn?.hasAttribute?.('disabled')||inn?.getAttribute?.('aria-disabled')==='true'||/\\b(?:disabled|is-disabled|loading|is-loading)\\b/i.test(String(h.className||'')+' '+String(inn?.className||'')));});
  const net=typeof window!=='undefined'?window.__stewardReplaceNet:null,now=Date.now();
  const netActive=Boolean(net&&net.epoch>0&&now-net.armedAt<180000&&(net.inFlight>0||(net.started>0&&now-net.lastActivityAt<1800)||(net.started===0&&now-net.armedAt<2500)));
  if(!pEls.length&&!pLbl.length&&typeof HTMLMediaElement!=='undefined'){const v=qsa('video').find(x=>String(x.currentSrc||x.src||x.querySelector?.('source')?.src||'').startsWith('blob:')&&x.readyState===0&&!x.error&&!x.dataset?.stewardMetadataRequested);if(v)try{if(v.dataset)v.dataset.stewardMetadataRequested='1';v.preload='metadata';if(v.networkState<=HTMLMediaElement.NETWORK_IDLE)v.load();}catch{}}
  return{errors,pending:pEls.length>0||pLbl.length>0||publishBusy||netActive,progressCount:pEls.length+pLbl.length,publishBusy,netActive,netStarted:net?.started??0,netInFlight:net?.inFlight??0,netCompleted:net?.completed??0};
})(${JSON.stringify(fn)})`;

async function replaceVideo(page, video, timeoutMs = 600000, { beforeSnapshot = null, onUploadStarted = null } = {}) {
  if (!video) return null;
  const before = beforeSnapshot || await readEditor(page);
  if (!before?.videoPresent) throw new CommandExecutionError('The edit target is not a video note');
  const inp = await page.evaluate(`(()=>{const is=Array.from(document.querySelectorAll('input[type="file"]')).filter(e=>/video|\\.mp4|\\.mov|\\.m4v/i.test(e.accept));if(is.length!==1)return'';is[0].setAttribute('data-steward-video-replacement','true');return'input[data-steward-video-replacement="true"]';})()`);
  if (!inp) throw new CommandExecutionError('The video replacement input is unavailable; the note remains unsubmitted');
  if (typeof page.setFileInput !== 'function') throw new CommandExecutionError('Update OpenCLI Browser Bridge: local video upload is unavailable');
  const live = typeof page.cdp === 'function';
  if (live) await page.evaluate(ARM_UPLOAD_JS).catch(() => {});
  emitProgress('uploading', { mediaType: 'video', replacement: true });
  try { await page.setFileInput([video], inp); } catch (e) {
    if (!(/Not allowed/i.test(String(e?.message || e)) || String(e?.message || e).includes('-32000')) || typeof page.evaluate !== 'function') throw e;
    await attachFilesViaDataTransfer(page, [video], inp);
  }
  emitProgress('processing', { mediaType: 'video', replacement: true });
  const sel = await page.evaluate(`(s=>{const f=document.querySelector(s)?.files;return f?.length===1?{name:f[0].name,bytes:f[0].size}:null;})(${JSON.stringify(inp)})`);
  const fn = path.basename(video);
  if (sel?.name !== fn || sel?.bytes !== fs.statSync(video).size) throw new CommandExecutionError('The replacement video selection could not be confirmed; inspect the current composer');
  if (typeof onUploadStarted === 'function') await onUploadStarted(); else if (live) await page.wait({ time: 0.25 });
  let streak = 0, lastLog = '';
  await waitFor(page, async () => {
    const st = await readEditor(page), pr = await page.evaluate(replaceStateJs(fn));
    if (live) { const s = JSON.stringify({ videoPresent: Boolean(st?.videoPresent), changed: Boolean(st?.video?.src && st.video.src !== before.video?.src), ...pr }); if (s !== lastLog) { lastLog = s; console.error('Replacement media:', s); } }
    streak = (st?.videoPresent && st.video?.src && st.video.src !== before.video?.src && !pr?.errors?.length && !pr?.pending) ? streak + 1 : 0;
    return streak >= (live ? 2 : 1);
  }, timeoutMs, live ? 450 : 1000, 'Xiaohongshu video upload and processing');
  if (live) await page.wait({ time: 0.25 });
  return { selectedFile: sel, before: before.video, prepared: (await readEditor(page)).video };
}

const ARM_SUBMIT_JS = `(()=>{
  if(typeof window==='undefined')return{armed:false};
  const push=(a,v,c)=>{const t=String(v||'').replace(/\\s+/g,' ').trim();if(t&&t.length<=240&&!a.includes(t)){if(a.length>=c)a.shift();a.push(t);}};
  const isApi=u=>Boolean(u)&&!/apm|buried|beacon|sentry|metric|stat|track|heartbeat|ping|collect|upload|ros|cos|oss|vod|xhscdn|myqcloud|aliyuncs/i.test(String(u))&&/note|publish|update|edit|galaxy|creator|web_api|edith/i.test(String(u));
  const check=(st,ep,txt)=>{if(st.epoch!==ep||!txt||txt.length>65536||txt[0]!=='{')return;try{const d=JSON.parse(txt);if(d?.success===false||(typeof d?.code==='number'&&d.code!==0)||(typeof d?.result==='number'&&d.result!==0)){const m=d?.msg||d?.message||d?.error_msg||d?.data?.msg||d?.data?.message||'',c=d?.code??d?.result??'';if(m)push(st.apiErrors,c!==''?\`\${m} (code=\${c})\`:String(m),16);}}catch{}};
  const harvest=(st,n)=>{if(!n||n.nodeType!==1||n.closest?.('.tiptap,.ProseMirror,[contenteditable="true"]'))return;const ck=el=>{if(!el||el.closest?.('.tiptap,.ProseMirror,[contenteditable="true"]'))return;if(el.getAttribute?.('role')==='alert'||/toast|message/i.test(el.tagName||'')||/toast|message|notice|error|alert|snack|notification/i.test(el.className||'')){const t=String(el.innerText||el.textContent||'').trim();if(t&&t.length<180)push(st.latchedToasts,t,24);}if(el.shadowRoot)for(const c of el.shadowRoot.querySelectorAll('*'))ck(c);};ck(n);for(const d of n.querySelectorAll?.('[role="alert"],[class*="toast"],[class*="message"],[class*="notice"],[class*="error"],.d-message,.d-toast')||[])ck(d);};
  if(!window.__stewardSubmitWatchInstalled){
    window.__stewardSubmitWatchInstalled=true;const st=window.__stewardSubmitWatch={epoch:0,armedAt:0,latchedToasts:[],apiErrors:[]};
    if(typeof MutationObserver==='function'&&document.documentElement)try{new MutationObserver(ms=>{if(st.epoch>0)for(const m of ms){if(m.type==='childList')for(const a of m.addedNodes||[])harvest(st,a);else if(m.type==='characterData'&&m.target?.parentElement)harvest(st,m.target.parentElement);}}).observe(document.documentElement,{childList:true,subtree:true,characterData:true});}catch{}
    if(typeof XMLHttpRequest==='function'){const oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.open=function(m,u,...r){this.__stewardSubmitMeta={m:String(m||'GET').toUpperCase(),u:String(u||'')};return oo.call(this,m,u,...r);};XMLHttpRequest.prototype.send=function(b){const mt=this.__stewardSubmitMeta;if(st.epoch>0&&mt&&/^(POST|PUT|PATCH)$/.test(mt.m)&&isApi(mt.u)){const ep=st.epoch;try{this.addEventListener('loadend',()=>{try{if(typeof this.responseText==='string')check(st,ep,this.responseText.trim());}catch{}},{once:true});}catch{}}return os.call(this,b);};}
    if(typeof window.fetch==='function'){const of=window.fetch.bind(window);window.fetch=function(inp,init){const m=String(init?.method||(inp instanceof Request?inp.method:'GET')).toUpperCase(),u=typeof inp==='string'?inp:(inp?.url||''),ep=st.epoch,p=of(inp,init);if(ep>0&&/^(POST|PUT|PATCH)$/.test(m)&&isApi(u))p?.then?.(r=>r?.clone?.().text().then(t=>check(st,ep,String(t||'').trim())).catch(()=>{})).catch(()=>{});return p;};}
  }
  Object.assign(window.__stewardSubmitWatch,{epoch:window.__stewardSubmitWatch.epoch+1,armedAt:Date.now(),latchedToasts:[],apiErrors:[]});return{armed:true,epoch:window.__stewardSubmitWatch.epoch};
})()`;

async function submitEdit(page) {
  const live = typeof page.cdp === 'function';
  if (live) await page.evaluate(ARM_SUBMIT_JS).catch(() => {});
  const invoke = () => page.evaluate(`(ms=>{try{document.activeElement?.blur?.();}catch{}const hs=Array.from(document.querySelectorAll('xhs-publish-btn')).filter(e=>e?.offsetParent!==null&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0),en=hs.filter(h=>!h.disabled&&!h.hasAttribute?.('disabled')&&h.getAttribute?.('aria-disabled')!=='true');for(const h of (en.length?en:hs))for(const m of ms)if(typeof h[m]==='function'){try{h[m]();return{ok:true,via:'component-method',name:m};}catch(e){throw new Error('Submit handler threw after invocation; reconcile the note before another attempt: '+String(e));}}return{ok:false,hosts:hs.length};})(${JSON.stringify(PUBLISH_METHODS)})`);
  const invoked = await invoke();
  if (!invoked?.ok) throw new CommandExecutionError(`Could not submit the edit (visible xhs-publish-btn hosts: ${invoked?.hosts ?? 0})`);
  let idlePolls = 0, retries = 0;
  try {
    await waitFor(page, async () => {
      const r = await page.evaluate(`((deletedSource,secS,capS)=>{
        const url=String(location.href);if(url.includes(${JSON.stringify(SUCCESS_PATH)}))return{url,ok:true};
        ${IS_VIS_JS}
        const qsa=(s,root=document)=>{try{return Array.from(root.querySelectorAll(s));}catch{return[];}};
        const toasts=[],walk=root=>{if(!root?.querySelectorAll)return;for(const el of qsa('[role="alert"],[class*="toast"],[class*="message"],[class*="notice"],[class*="error"],[class*="snack"],[class*="notification"],.d-message,.d-toast',root)){if(el.closest?.('.tiptap,.ProseMirror,[contenteditable="true"]')||!isVis(el))continue;const t=String(el.innerText||el.textContent||'').trim();if(t&&t.length<200)toasts.push(t);}for(const h of qsa('*',root))if(h.shadowRoot)walk(h.shadowRoot);};
        if(typeof document!=='undefined'&&typeof getComputedStyle==='function')walk(document);
        const w=typeof window!=='undefined'?window.__stewardSubmitWatch:null,lt=Array.isArray(w?.latchedToasts)?w.latchedToasts:[],ae=Array.isArray(w?.apiErrors)?w.apiErrors:[];
        for(const t of toasts)if(w&&Array.isArray(w.latchedToasts)&&!w.latchedToasts.includes(t)){if(w.latchedToasts.length>=24)w.latchedToasts.shift();w.latchedToasts.push(t);}
        let lines=[];if(typeof document!=='undefined'&&document.body){const eds=qsa('.tiptap,.ProseMirror,[contenteditable="true"]'),et=new Set(eds.flatMap(e=>String(e.innerText||e.textContent||'').split(String.fromCharCode(10))).map(s=>s.trim()).filter(Boolean));lines=String(document.body.innerText||'').split(String.fromCharCode(10)).map(s=>s.trim()).filter(s=>s&&s.length<160&&!et.has(s));}
        const pool=[...toasts,...lt,...ae,...lines];
        const find=re=>pool.find(t=>re.test(t))||'';
        const cnt=[...toasts,...lt,...qsa('[class*="count"],[class*="limit"],[class*="error"],[class*="length"]').filter(isVis).map(e=>(e.innerText||'').trim()).filter(Boolean)];
        let bodyLen='';for(const t of cnt){const m=t.match(/(?:^|\\D)(\\d{4,5})\\s*\\/\\s*1000(?:\\D|$)/);if(m&&Number(m[1])>1000){bodyLen=m[1]+'/1000';break;}}
        const net=typeof window!=='undefined'?window.__stewardReplaceNet:null,nb=Boolean(net&&net.epoch>0&&(net.inFlight>0||(net.started>0&&Date.now()-net.lastActivityAt<1800)));
        const hs=qsa('xhs-'+'publish-btn').filter(isVis),btnIdle=hs.length>0&&hs.every(h=>{const inn=h.shadowRoot?.querySelector?.('button,[role="button"]');return!h.disabled&&!h.loading&&!h.hasAttribute?.('disabled')&&h.getAttribute?.('aria-disabled')!=='true'&&!inn?.disabled&&inn?.getAttribute?.('aria-disabled')!=='true'&&!/\\b(?:disabled|is-disabled|loading|is-loading)\\b/i.test(String(h.className||'')+' '+String(inn?.className||''))&&!/(?:发布中|保存中|提交中|处理中)/.test(String(inn?.innerText||h.innerText||'').trim());});
        return{url,quotaToast:find(/今日发布数达到上限|发布数达到上限|发布次数已达上限|明天再试|-14000/),verifyToast:find(/验证码|人机验证|安全验证|滑块验证/),missingManuscriptToast:find(new RegExp(deletedSource)),securityRateLimitToast:find(new RegExp(secS)),noteEditCapToast:find(new RegExp(capS)),bodyLengthToast:bodyLen,hasToastError:[...toasts,...lt,...ae].some(t=>/失败|错误|异常|限制|频繁|原稿不存在|必须重新发布|已删除|不存在|不可编辑|无法|修改次数已达上限|不可继续修改|100024|300013/.test(t)),onEditPage:url.includes(${JSON.stringify(EDIT_PATH)}),uploadPending:qsa('[class*="uploading"],[class*="upload"][class*="progress"],[class*="transcoding"],[class*="progress-bar"],[role="progressbar"]').filter(isVis).length>0||nb,btnIdle};
      })(${JSON.stringify(DELETED_NOTE_TOAST_SOURCE)},${JSON.stringify(SECURITY_RATE_LIMIT_TEXT_SOURCE)},${JSON.stringify(NOTE_EDIT_CAP_100024_SOURCE)})`);
      const url = typeof r === 'string' ? r : String(r?.url || '');
      if (detectSecurityRateLimitUrl(url) || r?.securityRateLimitToast) throwRateLimit(r?.securityRateLimitToast || url);
      if (r?.noteEditCapToast) throw codedErr('note_edit_cap_100024', `note_edit_cap_100024: ${r.noteEditCapToast}`);
      if (r?.bodyLengthToast) throw codedErr('body_length_exceeded', `body_length_exceeded: Xiaohongshu editor counter reports ${r.bodyLengthToast}`);
      if (r?.quotaToast) throw codedErr('daily_quota_exceeded', `daily_quota_exceeded (-14000): ${r.quotaToast}`);
      if (r?.verifyToast || /captcha|x-verify/i.test(url)) throw codedErr('verification_required', `verification_required: ${r?.verifyToast || url}`);
      if (r?.missingManuscriptToast) throw deletedErr(r.missingManuscriptToast);
      if (r?.ok || url.includes(SUCCESS_PATH)) return true;
      if (live && r?.onEditPage && !r?.uploadPending && r?.btnIdle && !r?.hasToastError) {
        if ((idlePolls += 1) >= 20 && retries < 2) { idlePolls = 0; retries += 1; await invoke(); }
      } else idlePolls = 0;
      return false;
    }, 90_000, 500, 'Xiaohongshu edit confirmation');
  } catch (err) {
    if (!['daily_quota_exceeded', 'verification_required', 'deleted_manuscript_requires_republish', 'SECURITY_RATE_LIMIT_300013', 'note_edit_cap_100024', 'body_length_exceeded'].includes(err?.code)) {
      console.error('Edit submit timeout:', err.message);
    }
    throw err;
  }
  return invoked.name;
}

const sameTopics = (actual, expected) => actual.length === expected.length && expected.every((t, i) => actual[i]?.name === t && Boolean(actual[i]?.id));

export { normalizeText, normalizeForComparison, parseImagePaths, validateNoteId, validateTitle, validateBody, validateTopics, validateImages, validateVideo, editUrl, waitFor, waitForEditor, openEditor, readEditor, fillTitle, fillBody, addTopic, replaceTopics, replaceImages, replaceVideo, submitEdit, sameTopics, IMAGE_INPUT_SELECTOR };
