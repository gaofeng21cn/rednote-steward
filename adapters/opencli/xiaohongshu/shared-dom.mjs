import * as fs from 'node:fs';
import { ArgumentError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';

export const CREATOR_HOST = ['creator', 'xiaohongshu', 'com'].join('.');
export const WEB_HOST = ['www', 'xiaohongshu', 'com'].join('.');
export const CREATOR_ORIGIN = `https://${CREATOR_HOST}`;
export const WEB_ORIGIN = `https://${WEB_HOST}`;
export const EDITH_ORIGIN = `https://${['edith', 'xiaohongshu', 'com'].join('.')}`;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const unwrapEval = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) && 'session' in raw && 'data' in raw ? raw.data : raw);
export const unicodeLen = (v) => [...String(v ?? '')].length;
export const isRateLimited = (code, msg) => code === 300012 || code === -9100 || /频繁|限制|风控|稍后/.test(String(msg || ''));
export const csvList = (raw) => String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function parseJsonOption(raw, label, { required = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) {
    if (required) throw new ArgumentError(`${label} is required`);
    return null;
  }
  try { return JSON.parse(text); } catch {
    if (fs.existsSync(text)) return JSON.parse(fs.readFileSync(text, 'utf8'));
    throw new ArgumentError(`${label} must be valid JSON or a readable JSON file path`);
  }
}

export function parseCompactCount(raw) {
  if (raw == null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.round(raw) : null;
  let s = String(raw).trim().replace(/[,+]/g, '');
  if (!s || s === '-' || s === '--' || /^[\u4e00-\u9fa5]+$/.test(s)) return 0;
  const mults = { 万: 1e4, w: 1e4, W: 1e4, 亿: 1e8, k: 1e3, K: 1e3 };
  const last = s.slice(-1);
  const mult = mults[last] || 1;
  if (mult !== 1) s = s.slice(0, -1).trim();
  const num = Number(s);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * mult) : null;
}

export async function waitFor(page, predicate, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pumpCompositorFrame(page);
    await page.wait({ time: intervalMs / 1000 });
  }
  throw new TimeoutError(label, Math.ceil(timeoutMs / 1000));
}

export const IS_VIS_JS = `const isVis=el=>{if(!el)return false;if(typeof getComputedStyle==='function'){const cs=getComputedStyle(el);if(!cs||cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0')return false;if(typeof el.getBoundingClientRect==='function'){const r=el.getBoundingClientRect();return r.width>0&&r.height>0;}return true;}if(el.offsetParent===null)return false;if(typeof el.getBoundingClientRect==='function'){const r=el.getBoundingClientRect();return r.width>0&&r.height>0;}return true;};`;

export const NOTE_ID_IMPRESSION_JS = `const noteIdOf=raw=>{if(!raw)return'';try{return String(JSON.parse(raw)?.noteTarget?.value?.noteId||'').trim().toLowerCase();}catch{return'';}};`;

export const TOAST_SELECTOR = '[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], .d-message, .d-toast';
export const DELETED_NOTE_TOAST_SOURCE = '此笔记原稿不存在|笔记原稿不存在|原稿不存在.{0,12}必须重新发布|原稿已不存在|原稿已删除|此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|原笔记.{0,8}不可用.{0,12}重新创建|code=-9129|原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|笔记不存在(?:或已删除)?|(?:该|此)笔记不存在';
export const SECURITY_RATE_LIMIT_TEXT_SOURCE = 'error_code=300013|(?<![0-9])300013(?![0-9])|由于安全限制|安全限制|检测到异常访问|访问频次异常';
export const NOTE_EDIT_CAP_100024_SOURCE = 'code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改';

export const buildSearchFilterScript = (rawQuery, { clearParsed = false } = {}) => `((q)=>{
  const query=String(q||'').trim().replace(/[？?！!。，,、：:；;]+$/g,'').trim();
  if(!query)return{ok:true,applied:false,kind:'empty_query'};
  ${IS_VIS_JS}
  const input=Array.from(document.querySelectorAll('input[placeholder*="搜索"],input[placeholder*="关键词"],input[placeholder*="笔记"],input[placeholder*="标题"],input[type="search"]')).find(el=>isVis(el)&&!el.closest('.note-card,.note,.tiptap,.ProseMirror'));
  if(!input)return{ok:false,kind:'no_search_input'};
  ${clearParsed ? "document.querySelectorAll('.note-card[data-steward-parsed]').forEach(el=>el.removeAttribute('data-steward-parsed'));" : ''}
  input.focus();
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
  setter?setter.call(input,query):input.value=query;
  for(const t of ['input','change','compositionend'])input.dispatchEvent(new Event(t,{bubbles:true}));
  for(const t of ['keydown','keypress','keyup'])input.dispatchEvent(new KeyboardEvent(t,{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));
  const btn=(input.closest('.d-input,.reds-input,[class*="search"],form')||input.parentElement)?.querySelector('.d-input-suffix,[class*="search-icon"],[class*="icon-search"],button');
  if(btn&&isVis(btn)&&btn!==input)try{btn.click();}catch{}
  return{ok:true,applied:true,placeholder:String(input.getAttribute('placeholder')||''),value:String(input.value||'')};
})(${JSON.stringify(rawQuery)})`;

export const buildScrollNotesScript = ({ incremental = false, toBottom = false } = {}) => `(()=>{
  const isScr=el=>el&&el!==document.body&&el!==document.documentElement&&el.scrollHeight>el.clientHeight+(${toBottom ? 10 : 20})&&/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY);
  const isSide=el=>el&&(/^(aside|nav)$/i.test(el.tagName||'')||/(?:sidebar|side-bar|sider|left-menu|nav-menu)/i.test(el.className||''));
  let sc=null;for(let el=document.querySelector('.note-card,.note')?.parentElement;el&&el!==document.body&&el!==document.documentElement;el=el.parentElement){if(isScr(el)&&!isSide(el)){sc=el;break;}}
  if(!sc)sc=Array.from(document.querySelectorAll('*')).filter(el=>isScr(el)&&!isSide(el)).sort((a,b)=>b.scrollHeight-a.scrollHeight)[0]||null;
  if(!sc){const y0=Number(window.scrollY||0);${incremental ? 'window.scrollBy(0,760);' : ''}const y1=Number(window.scrollY||0);return{found:false,moved:y1>y0,atBottom:y1<=y0,count:0,scrollTop:y1,scrollHeight:Number(document.documentElement?.scrollHeight||0)};}
  const b=Number(sc.scrollTop||0);
  sc.scrollTop=${incremental ? 'Math.min(sc.scrollHeight,b+Math.max(700,Math.floor(sc.clientHeight*0.95)))' : 'sc.scrollHeight'};
  if(typeof Event==='function'&&sc.dispatchEvent)sc.dispatchEvent(new Event('scroll',{bubbles:true}));
  const a=Number(sc.scrollTop||0);
  return{found:true,moved:a>b+1,atBottom:a+sc.clientHeight>=sc.scrollHeight-4,count:document.querySelectorAll('.note-card').length,scrollTop:a,scrollHeight:Number(sc.scrollHeight||0)};
})()`;

export const buildClickTabScript = (label) => `(()=>{
  const re=new RegExp('^'+${JSON.stringify(label)}+'(?:\\\\s+\\\\d+)?$');
  for(const el of document.querySelectorAll('[role="tab"],a,button,span,div')){
    if(el.children&&el.children.length>1)continue;
    if(re.test((el.innerText||el.textContent||'').trim())){const r=el.getBoundingClientRect();if(r.width>0&&r.height>0){el.click();return true;}}
  }
  return false;
})()`;

export async function waitForWebpack(page, { url, chunkGlobal, initExpr, label, waitSec = 1.6, ensureCreator = false }) {
  const hasPage = typeof page?.getActivePage !== 'function' || Boolean(page.getActivePage());
  const cur = hasPage ? String(await page.evaluate('String(location.href||"")').catch(() => '')) : '';
  if (!url || !cur.startsWith(url.split('?')[0])) {
    await page.goto(url);
    await ensureLockFreePage(page, { force: true });
    await page.wait({ time: waitSec });
    await pumpCompositorFrame(page);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ready = await page.evaluate(`(() => {
      const href = String(location.href || '');
      if (/\\/login/i.test(href)) return { ok: false, authRequired: true, href };
      if (!Array.isArray(window.${chunkGlobal})) return { ok: false, error: '${chunkGlobal} unavailable', href };
      ${initExpr}
    })()`);
    if (ready?.authRequired) {
      const err = new CommandExecutionError(`${label}: session is not signed in (auth_required)`);
      if (ensureCreator) err.code = 'auth_required';
      throw err;
    }
    if (ready?.ok) return ready;
    if (attempt === 0) {
      if (ensureCreator) await page.goto(url);
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 1.5 });
      await pumpCompositorFrame(page);
    }
  }
  throw new CommandExecutionError(`Unable to initialize ${label}; confirm session is signed in`);
}

export const toNoteSnapshot = (noteId, row, declarations) => ({
  noteId, ...row, declarations, mediaType: row.mediaType,
  verification: { title: true, body: true, nativeTopics: true, imageCount: true, imageOrder: 'urls-only', videoBytes: false, coverIdentity: false },
});

export function pickOut(outFile, payload) {
  const target = String(outFile || '').trim();
  if (target) fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}
