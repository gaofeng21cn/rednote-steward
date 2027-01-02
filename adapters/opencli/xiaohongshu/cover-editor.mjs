import * as os from 'node:os';
import * as path from 'node:path';
import { copyFile, readFile, rm } from 'node:fs/promises';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { compareCoverImages } from '../../../src/lib/cover-evidence.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { IS_VIS_JS, waitFor } from './shared-dom.mjs';

const DIALOG_SELECTOR = '[role="dialog"], .d-modal, .d-drawer, [class*="cover-dialog"], [class*="cover-modal"]';
const INPUT_SELECTOR = 'input[data-rednote-cover-input="true"]';
const ACTIVE_DIALOG_SELECTOR = '[data-rednote-cover-dialog="true"]';
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.webm': 'video/webm' };

const HELPERS_JS = `${IS_VIS_JS}
const inCoverPreview=el=>{const a=el?.closest?.('.cover-plugin-preview');return Boolean(a&&(a.classList?.contains?.('cover-plugin-preview')||String(a.className||'').split(/\\s+/).includes('cover-plugin-preview')));};
const findVisibleCoverDialogs=s=>Array.from(document.querySelectorAll(s)).filter(el=>isVis(el)&&!inCoverPreview(el));
const findDlgIn=s=>{const ins=[...new Set(findVisibleCoverDialogs(s).flatMap(el=>Array.from(el.querySelectorAll('input[type="file"]'))))].filter(el=>/image|\\.jpg|\\.png/i.test(el.accept||'')&&!inCoverPreview(el));if(ins.length>1)return{ambiguous:true,count:ins.length};if(ins.length===1){const d=ins[0].closest?.(s);if(d&&isVis(d)&&!inCoverPreview(d))return{dialog:d,input:ins[0],count:1};}return null;};`;

const PREVIEW_SRC_JS = `()=>{const preview = document.querySelector('.cover-plugin-preview .default[style*="background-image"], .cover-plugin-preview [style*="background-image"]');const m=String(preview?.style?.backgroundImage||'').match(/^url\\((['"]?)(.*?)\\1\\)$/);const img=Array.from(document.querySelectorAll('.cover-plugin-preview img')).find(i=>/^(https?:|blob:)/.test(i.currentSrc||i.src||''));return m?.[2]||img?.currentSrc||img?.src||'';}`;
const ENTRY_VIS_JS = `(()=>{${HELPERS_JS}const entries = Array.from(document.querySelectorAll('.cover-plugin-preview .cover-edit-entry'));const visible=entries.map(isVis);return { count: entries.length, visible };})()`;
const isFileBlocked = (err) => /Not allowed/i.test(String(err?.message || err || '')) || String(err?.message || err || '').includes('-32000');

export async function attachFilesViaDataTransfer(page, files, selector) {
  if (!Array.isArray(files) || !files.length) throw new CommandExecutionError('No files were provided for DataTransfer upload');
  await page.evaluate('window.__stewardUploadFiles = []; window.__stewardUploadParts = []; true');
  try {
    for (const fp of files) {
      const bytes = await readFile(fp), name = path.basename(fp), mimeType = MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream';
      await page.evaluate('window.__stewardUploadParts = []; true');
      for (let off = 0; off < bytes.length; off += 512 * 1024) {
        const chunk = bytes.subarray(off, off + 512 * 1024);
        const got = await page.evaluate(`(e=>{const b=atob(e),u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);window.__stewardUploadParts.push(u);return u.byteLength;})(${JSON.stringify(chunk.toString('base64'))})`);
        if (Number(got) !== chunk.length) throw new CommandExecutionError(`Incomplete chunk transfer for ${name}`);
      }
      const st = await page.evaluate(`(m=>{const p=window.__stewardUploadParts;if(!Array.isArray(p))return{ok:false,error:'Missing file parts'};const f=new File(p,m.name,{type:m.mimeType,lastModified:Date.now()});window.__stewardUploadParts=[];window.__stewardUploadFiles.push(f);return{ok:true,size:f.size};})(${JSON.stringify({ name, mimeType })})`);
      if (!st?.ok || Number(st.size) !== bytes.length) throw new CommandExecutionError(`Failed to reconstruct ${name} in browser memory`);
    }
    const res = await page.evaluate(`((sel,n)=>{const cs=Array.from(document.querySelectorAll(sel)),inp=cs.find(e=>e.offsetParent!==null)||cs[0];if(!inp)return{ok:false,error:'No matching file input found'};const stagedFiles = window.__stewardUploadFiles;if(!Array.isArray(stagedFiles)||stagedFiles.length!==n)return{ok:false,error:'Staged file count mismatch'};const dt=new DataTransfer();for(const f of stagedFiles)dt.items.add(f);delete window.__stewardUploadFiles;delete window.__stewardUploadParts;try{inp.files=dt.files;}catch{Object.defineProperty(inp,'files',{configurable:true,value:dt.files});}inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true,count:inp.files?.length??0};})(${JSON.stringify(selector)},${files.length})`);
    if (!res?.ok || Number(res.count) !== files.length) throw new CommandExecutionError(`The media file input did not accept DataTransfer files: ${res?.error ?? 'unknown error'}`);
  } finally {
    await page.evaluate('delete window.__stewardUploadFiles;delete window.__stewardUploadParts;true').catch(() => {});
  }
}

export async function attachFiles(page, files, selector, { direct = false, forceDataTransfer = false } = {}) {
  if (forceDataTransfer) return attachFilesViaDataTransfer(page, files, selector);
  try {
    if (typeof page.setFileInput === 'function' && direct) return await page.setFileInput(files, selector);
    if (typeof page.uploadFiles === 'function') {
      const r = await page.uploadFiles(selector, files);
      if (r?.uploaded !== true || Number(r?.files) !== files.length) throw new CommandExecutionError('The media file input did not confirm the upload');
      return;
    }
    if (typeof page.setFileInput !== 'function') {
      if (typeof page.evaluate === 'function') return await attachFilesViaDataTransfer(page, files, selector);
      throw new CommandExecutionError('Update OpenCLI Browser Bridge: local file upload is unavailable');
    }
    await page.setFileInput(files, selector);
  } catch (err) {
    if (!isFileBlocked(err) || typeof page.evaluate !== 'function') throw err;
    await attachFilesViaDataTransfer(page, files, selector);
  }
}

const selStateJs = (filename, prevSrcs, action = 'read') => `(()=>{
  ${HELPERS_JS}
  const dlg=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});if(!isVis(dlg))return null;
  const inp=document.querySelector(${JSON.stringify(INPUT_SELECTOR)});
  if(inp&&(!dlg.contains(inp)||(inp.files?.length>0&&inp.files[0]?.name!==${JSON.stringify(filename)})))return null;
  const fresh=Array.from(dlg.querySelectorAll('img')).find(i=>{const s=i.currentSrc||i.src||'';return s.startsWith('blob:')&&i.complete&&i.naturalWidth>0&&!${JSON.stringify(prevSrcs)}.includes(s);});
  const btns=Array.from(dlg.querySelectorAll('button, [role="button"]'));
  const clr=btns.find(e=>isVis(e)&&e.getAttribute?.('aria-label')==='清除已上传封面')||(dlg.querySelector?(()=>{const e=dlg.querySelector('[aria-label="清除已上传封面"]');return isVis(e)?e:null;})():null);
  if(!fresh&&!clr)return null;
  const ok=btns.filter(e=>isVis(e)&&!e.disabled&&!e.hasAttribute?.('disabled')&&e.getAttribute?.('aria-disabled')!=='true'&&/^(确定|完成|保存)$/.test((e.innerText||'').trim()));
  if(ok.length!==1)return null;
  ${action === 'confirm' ? 'ok[0].click();' : (action === 'locate-confirm' ? "ok[0].setAttribute?.('data-steward-cover-confirm','true');" : '')}
  return{filename:${JSON.stringify(filename)},hasThumbnail:Boolean(fresh),editorMode:'mojito',thumbnailSource:fresh?(fresh.currentSrc||fresh.src):'mojito-canvas-uploaded',fileSelectionEvidence:inp?'file-input':(clr?'mojito-clear-button-and-ready':'attachment-acknowledged-and-fresh-thumbnail'),thumbnailSelected:true,confirmationClicked:${action === 'confirm'}};
})()`;

export const readCoverPreviewSource = async (page) => String(await page.evaluate(PREVIEW_SRC_JS) || '');

export async function verifyCoverPreview(coverPath, previewUrl, { fetchPreview = null, compare = compareCoverImages, strict = process.env.XHS_OPS_STRICT_COVER_PREVIEW === '1' } = {}) {
  let bytes;
  if (typeof fetchPreview === 'function') bytes = Buffer.from(await fetchPreview(previewUrl));
  else {
    let u; try { u = new URL(String(previewUrl || '')); } catch { return null; }
    if (u.protocol !== 'https:' || !u.hostname.endsWith('.xhscdn.com')) return null;
    const r = await fetch(u, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!r.ok) throw new CommandExecutionError(`The selected cover preview could not be read (${r.status})`);
    bytes = Buffer.from(await r.arrayBuffer());
  }
  const comparison = await compare(await readFile(coverPath), bytes);
  if (comparison.matched || (comparison.reason === 'comparison-unavailable' && !strict)) {
    if (!comparison.matched) console.error('Cover preview verification skipped: comparison tool unavailable');
    return comparison;
  }
  const err = new CommandExecutionError(`The selected cover preview differs from the approved image (score=${comparison.score ?? 'null'}, method=${comparison.method})`);
  err.code = 'cover_preview_mismatch'; err.detail = { comparison, previewUrl };
  throw err;
}

export async function applyCover(page, cover, { previewTimeoutMs = 120_000, verifyPreview = true, fetchPreview = null, compare = compareCoverImages } = {}) {
  let eff = cover, tmp = null;
  if (typeof cover === 'string' && /[^\x00-\x7F]/.test(cover)) {
    const cand = path.join(os.tmpdir(), `xhs-cover-${process.pid}-${Date.now()}${path.extname(cover).toLowerCase() || '.jpg'}`);
    try { await copyFile(cover, cand); tmp = cand; eff = cand; } catch {}
  }
  const filename = path.basename(eff);
  try {
    await ensureLockFreePage(page);
    const before = await page.evaluate(PREVIEW_SRC_JS);
    const previewSel = await page.evaluate(`()=>{${HELPERS_JS}document.querySelectorAll('[data-steward-cover-preview], [data-rednote-cover-input], [data-rednote-cover-dialog], [data-steward-cover-choice], [data-steward-cover-confirm]').forEach(el=>['data-steward-cover-preview','data-rednote-cover-input','data-rednote-cover-dialog','data-steward-cover-choice','data-steward-cover-confirm'].forEach(a=>el.removeAttribute(a)));const cs=Array.from(document.querySelectorAll('.cover-plugin-preview .default, [class*="cover-preview"]'));const p=cs.find(el=>isVis(el)&&el.classList?.contains?.('default'))||cs.find(el=>isVis(el)&&!el.closest?.('.pk-cover-list'));if(!p)return'';p.setAttribute('data-steward-cover-preview','true');return'[data-steward-cover-preview="true"]';}`);
    if (!previewSel) throw new CommandExecutionError('The custom cover preview is unavailable; the cover stage remains unsubmitted');
    await page.evaluate(`(()=>{const c=document.querySelector('[data-steward-cover-preview="true"]');c?.scrollIntoView?.({block:'center',behavior:'instant'});return Boolean(c);})()`).catch(() => {});
    const synthHover = () => page.evaluate(`(()=>{const c=document.querySelector('[data-steward-cover-preview="true"]');if(!c)return false;c.scrollIntoView?.({block:'center',behavior:'instant'});for(const t of ['pointerover','pointerenter','mouseover','mouseenter'])c.dispatchEvent(new (t.startsWith('pointer')&&typeof PointerEvent==='function'?PointerEvent:MouseEvent)(t,{bubbles:true,view:window}));const entry=document.querySelector('.cover-plugin-preview .cover-edit-entry');if(entry?.style){entry.style.display='flex';entry.style.visibility='visible';entry.style.opacity='1';}let anc = entry?.parentElement;for(let d=0;anc&&d<6&&anc!==c&&!anc.classList?.contains?.('cover-plugin-preview');anc=anc.parentElement,d++){const cs=typeof getComputedStyle==='function'?getComputedStyle(anc):null;if(cs&&anc.style&&(cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0')){if(cs.display==='none')anc.style.display='block';anc.style.visibility='visible';anc.style.opacity='1';}}return true;})()`).catch(() => {});
    try { await page.hover(previewSel, { nth: 0, firstOnMulti: false }); } catch (e) { console.error('Cover hover transport:', e.message); await synthHover(); }
    let retries = 0, lastAt = 0;
    try {
      await waitFor(page, async () => {
        const e = await page.evaluate(ENTRY_VIS_JS);
        if (e?.count === 1 && e.visible?.[0] === true) return true;
        if (e?.count === 1 && retries < 3 && (!retries || Date.now() - lastAt >= 2000)) {
          retries += 1; lastAt = Date.now();
          try { await page.hover(previewSel, { nth: 0, firstOnMulti: false }); } catch {}
          await synthHover();
          const e2 = await page.evaluate(ENTRY_VIS_JS);
          return e2?.count === 1 && e2.visible?.[0] === true;
        }
        return false;
      }, 12_000, 400, 'visible custom cover control');
    } catch { throw new CommandExecutionError(`The custom cover control is unavailable; the cover stage remains unsubmitted (${JSON.stringify(await page.evaluate(ENTRY_VIS_JS))})`); }
    const opened = await page.evaluate(`(()=>{const e=document.querySelector('.cover-plugin-preview .cover-edit-entry');if(!e)return{clicked:false};const t=e.querySelector('.cover-edit-entry-text')||e,r=t.getBoundingClientRect(),o={bubbles:true,cancelable:true,view:window,button:0,clientX:r.left+Math.max(1,r.width/2),clientY:r.top+Math.max(1,r.height/2)};for(const ev of ['pointerdown','mousedown','pointerup','mouseup','click'])t.dispatchEvent(new MouseEvent(ev,o));return{clicked:true};})()`);
    if (!opened?.clicked) throw new CommandExecutionError('The custom cover control is unavailable; the cover stage remains unsubmitted');
    let hasDlg = false;
    try { await waitFor(page, async () => Boolean(await page.evaluate(`()=>{${HELPERS_JS}return Boolean(findDlgIn(${JSON.stringify(DIALOG_SELECTOR)})||findVisibleCoverDialogs(${JSON.stringify(DIALOG_SELECTOR)}).length>0);}`)), 2500, 300, 'custom cover dialog container'); hasDlg = true; } catch {}
    if (!hasDlg && typeof page.click === 'function') {
      try { await page.hover(previewSel, { nth: 0, firstOnMulti: false }); } catch {}
      try { await page.click('.cover-plugin-preview .cover-edit-entry'); } catch { try { await page.click('.cover-plugin-preview .cover-edit-entry-text'); } catch {} }
    }
    let sw = 0, lastSw = 0;
    try {
      await waitFor(page, async () => {
        const allow = sw < 2 && Date.now() - lastSw >= 1500;
        const r = await page.evaluate(`(()=>{${HELPERS_JS}if(findDlgIn(${JSON.stringify(DIALOG_SELECTOR)}))return{ready:true};if(!${allow})return{ready:false};for(const d of findVisibleCoverDialogs(${JSON.stringify(DIALOG_SELECTOR)})){const ms=Array.from(d.querySelectorAll('*')).filter(el=>isVis(el)&&(el.innerText||el.textContent||'').trim()==='上传封面');const leaf=ms.find(el=>!ms.some(o=>o!==el&&el.contains?.(o)));if(leaf){const rc=leaf.getBoundingClientRect?.()||{left:0,top:0,width:10,height:10},o={bubbles:true,cancelable:true,view:window,button:0,clientX:rc.left+rc.width/2,clientY:rc.top+rc.height/2};for(const t of ['pointerdown','mousedown','pointerup','mouseup','click'])leaf.dispatchEvent(new MouseEvent(t,o));leaf.click?.();return{switched:true};}}return{ready:false};})()`);
        if (r?.switched) { sw += 1; lastSw = Date.now(); }
        return Boolean(r?.ready);
      }, 20_000, 400, 'custom cover editor');
    } catch (error) { console.error('Cover dialog timeout:', error.message); throw error; }
    const sel = await page.evaluate(`()=>{${HELPERS_JS}const f=findDlgIn(${JSON.stringify(DIALOG_SELECTOR)});if(!f||f.ambiguous||!f.input||!f.dialog)return'';f.input.setAttribute('data-rednote-cover-input','true');f.dialog.setAttribute('data-rednote-cover-dialog','true');return ${JSON.stringify(INPUT_SELECTOR)};}`);
    if (!sel) throw new CommandExecutionError('A unique custom cover file input was not exposed; the cover stage remains unsubmitted');
    const prevSrcs = await page.evaluate(`(()=>{const dialog=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});return Array.from(dialog?.querySelectorAll('img')||[]).map(i=>i.currentSrc||i.src||'');})()`);
    await attachFiles(page, [eff], sel, { direct: process.env.XHS_HANDOFF_DIRECT_COVER === '1' });
    await ensureLockFreePage(page);
    const waitStart = Date.now(); let dtTried = false;
    await waitFor(page, async () => {
      if (await page.evaluate(selStateJs(filename, prevSrcs))) return true;
      if (!dtTried && typeof page.cdp === 'function' && Date.now() - waitStart >= 6000) {
        const idle = await page.evaluate(`(()=>{${HELPERS_JS}const d=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)}),i=document.querySelector(${JSON.stringify(INPUT_SELECTOR)});if(!isVis(d)||!i||!d.contains(i)||(i.files?.length||0)>0)return false;if(Array.from(d.querySelectorAll('[class*="loading"], [class*="uploading"], .d-spin')).some(isVis))return false;if(Array.from(d.querySelectorAll('img')).some(m=>String(m.currentSrc||m.src||'').startsWith('blob:')&&m.naturalWidth>0))return false;return!Array.from(d.querySelectorAll('button, [role="button"]')).some(b=>isVis(b)&&b.getAttribute?.('aria-label')==='清除已上传封面');})()`);
        if (idle) { dtTried = true; await attachFilesViaDataTransfer(page, [eff], sel); await ensureLockFreePage(page); }
      }
      return Boolean(await page.evaluate(selStateJs(filename, prevSrcs)));
    }, previewTimeoutMs, 500, 'custom cover preview');

    let selected;
    const native = process.env.XHS_OPS_NATIVE_COVER !== '0' && process.env.XHS_HANDOFF_NATIVE_COVER !== '0' && typeof page.click === 'function';
    if (process.env.XHS_HANDOFF_COVER_REVIEW === '1') {
      const choice = await page.evaluate(selStateJs(filename, prevSrcs));
      await waitFor(page, async () => Boolean(!(await page.evaluate(`()=>{${HELPERS_JS}const dialog=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});return isVis(dialog);}`)) && (await page.evaluate(PREVIEW_SRC_JS)) !== before), 240_000, 500, 'operator cover choice');
      selected = { ...choice, confirmationClicked: true, selectionMode: 'operator-review' };
    } else if (native) {
      const choice = await page.evaluate(selStateJs(filename, prevSrcs));
      if (!choice) throw new CommandExecutionError('The uploaded cover choice is unavailable');
      if (typeof page.cdp === 'function') { await pumpCompositorFrame(page); await page.wait({ time: 0.6 }); await pumpCompositorFrame(page); }
      await waitFor(page, async () => Boolean(await page.evaluate(selStateJs(filename, prevSrcs, 'locate-confirm'))), 12_000, 400, 'uploaded cover confirmation');
      await page.click('[data-steward-cover-confirm="true"]');
      await pumpCompositorFrame(page);
      selected = { ...choice, thumbnailSelected: true, confirmationClicked: true, selectionMode: 'cdp-native' };
    } else {
      if (typeof page.cdp === 'function') { await pumpCompositorFrame(page); await page.wait({ time: 0.6 }); await pumpCompositorFrame(page); }
      await waitFor(page, async () => { selected = await page.evaluate(selStateJs(filename, prevSrcs, 'confirm')); return selected?.confirmationClicked === true; }, 12_000, 400, 'confirming the uploaded cover');
      await pumpCompositorFrame(page);
      selected = { ...selected, thumbnailSelected: true, selectionMode: 'dom-fallback' };
    }
    if (!selected?.confirmationClicked || selected.filename !== filename) throw new CommandExecutionError('Custom cover selection could not be confirmed; the cover stage remains unsubmitted');
    let after = before, confirmRetries = 0; const t0 = Date.now();
    await waitFor(page, async () => {
      await pumpCompositorFrame(page);
      after = await page.evaluate(PREVIEW_SRC_JS);
      const vis = await page.evaluate(`()=>{${HELPERS_JS}const dialog=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});return isVis(dialog);}`);
      if (!vis && after && after !== before) return true;
      if (vis && typeof page.cdp === 'function' && confirmRetries < 2 && Date.now() - t0 >= (confirmRetries === 0 ? 2500 : 6000)) {
        const busy = await page.evaluate(`(()=>{${HELPERS_JS}const d=document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});return!isVis(d)||Array.from(d.querySelectorAll('[class*="loading"], [class*="uploading"], .d-spin')).some(isVis);})()`);
        if (!busy) {
          confirmRetries += 1; await ensureLockFreePage(page);
          const ready = await page.evaluate(selStateJs(filename, prevSrcs, confirmRetries === 1 && native ? 'locate-confirm' : 'confirm'));
          if (ready && confirmRetries === 1 && native) try { await page.click('[data-steward-cover-confirm="true"]'); } catch {}
          await pumpCompositorFrame(page);
        }
      }
      return false;
    }, Math.min(previewTimeoutMs, 60_000), 400, 'confirmed cover and closed editor');
    await page.wait({ time: typeof page.cdp === 'function' ? 0.25 : 1 });
    const skipFetch = process.env.XHS_OPS_FAST_COVER_VERIFY !== '0' && !fetchPreview && Boolean(after && after !== before);
    const previewComparison = (verifyPreview && !skipFetch) ? await verifyCoverPreview(cover, after, { fetchPreview, compare }) : null;
    return { ...selected, previousSource: before, source: after, selectionVerified: true, identityVerifiedAfterSave: false, bytesCompared: Boolean(previewComparison && previewComparison.reason !== 'comparison-unavailable'), ...(previewComparison ? { previewComparison } : {}) };
  } finally {
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
  }
}
