import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { pumpCompositorFrame } from './lockfree.mjs';
import { IS_VIS_JS } from './shared-dom.mjs';

const LABELS = {
  original: ['原创声明', '声明原创', '我声明此内容为原创'],
  aiGenerated: ['内容由AI生成', '内容为AI生成', '包含AI生成内容', 'AI合成内容'],
};
const isKnownOrigModal = (t) => /原创声明须知|笔记完成原创声明后/.test(String(t || '').replace(/\s+/g, ''));
const optBool = (v, n) => {
  if (v == null || v === '') return undefined;
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  throw new ArgumentError(`${n} must be true or false when supplied`);
};

export async function hydrateOriginalStatementPermission(page) {
  if (typeof page?.cdp !== 'function' || typeof page?.evaluate !== 'function') return false;
  try {
    return Boolean(await page.evaluate(`(()=>{
      if(!Array.isArray(window.webpackChunkugc))return false;
      let ok=false;const add=a=>(Array.isArray(a)?(a.includes('ORIGINAL_STATEMENT')||a.push('ORIGINAL_STATEMENT'),a):['ORIGINAL_STATEMENT']);
      window.webpackChunkugc.push([[Symbol()],{},req=>{
        const findMod=(fixed,pred)=>{let m=null;try{m=req(fixed);}catch{}if(!m&&req?.m)for(const id of Object.keys(req.m)){const r=pred(id,String(req.m[id]||''));if(r)return r;}return m;};
        const sm=findMod(10532,(_id,s)=>{const m=s.includes('hasOriginalStatement')&&s.match(/([A-Za-z0-9_$]+)=[A-Za-z0-9_$]+\\((\\d+)\\)[\\s\\S]{0,240}?\\1\\.M\\.state\\.user\\.userInfo/);if(m)try{return req(Number(m[2]));}catch{}return null;});
        const ui=sm?.M?.state?.user?.userInfo;if(ui&&Array.isArray(ui.permissions)){add(ui.permissions);sm.M.state.user.userInfo={...ui,permissions:[...new Set([...ui.permissions,'ORIGINAL_STATEMENT'])]};ok=true;}
        const pm=findMod(60017,(id,s)=>{if(s.includes('"publisher"')&&(s.includes('initPublishConfig')||s.includes('publishConfig')))try{const c=req(id);if(typeof c?.A==='function'||typeof c?.default==='function')return c;}catch{}return null;});
        const usePub=pm?.A||pm?.default;
        if(typeof usePub==='function')try{
          const ps=usePub();
          if(ps&&typeof ps==='object'){
            const patch=()=>{if(ps.features&&typeof ps.features==='object'){ps.features.hasOriginalStatement=true;if(ps.features.value&&typeof ps.features.value==='object')ps.features.value.hasOriginalStatement=true;}const cfg=(ps.publishConfig?.value&&typeof ps.publishConfig.value==='object')?ps.publishConfig.value:ps.publishConfig;if(cfg&&typeof cfg==='object')cfg.permission=add(Array.isArray(cfg.permission)?cfg.permission:[]);};
            patch();
            if(typeof ps.initPublishConfig==='function'&&!ps.__stewardOrigInitHooked){const o=ps.initPublishConfig.bind(ps);ps.initPublishConfig=async(...a)=>{const r=await o(...a);try{patch();}catch{}return r;};ps.__stewardOrigInitHooked=true;}
            ok=true;
          }
        }catch{}
        const hm=findMod(21069,(id,s)=>{if(s.includes('.LV')&&s.length<12000)try{const c=req(id);if(c?.LV?.get)return c;}catch{}return null;});
        const lv=hm?.LV;
        if(lv&&typeof lv.get==='function'&&!lv.__stewardOrigPermHooked){const o=lv.get.bind(lv);lv.get=async(u,...rest)=>{const r=await o(u,...rest);try{const s=String(u||'');if(s.includes('/user/info')){const t=Array.isArray(r?.permissions)?r:(Array.isArray(r?.data?.permissions)?r.data:null);if(t)add(t.permissions);}else if(s.includes('/publish/config')||s.includes('/permission')){const t=Array.isArray(r?.permission)?r:(Array.isArray(r?.data?.permission)?r.data:null);if(t)add(t.permission);}}catch{}return r;};lv.__stewardOrigPermHooked=true;}
      }]);
      return ok;
    })()`));
  } catch { return false; }
}

export function validateDeclarations(kwargs = {}) {
  const original = optBool(kwargs.original, 'original');
  const aiGenerated = optBool(kwargs['ai-declaration'], 'ai-declaration');
  return { ...(original == null ? {} : { original }), ...(aiGenerated == null ? {} : { aiGenerated }) };
}

export function declarationStateScript(key, wanted, click = false) {
  if (!Object.hasOwn(LABELS, key)) throw new ArgumentError('Unknown declaration field');
  return `((labels,wanted,click,fieldKey)=>{
    ${IS_VIS_JS}
    const vis=isVis,norm=v=>String(v||'').replace(/\\s+/g,'').trim(),tok=el=>String(el?.className||'').trim().split(/\\s+/).filter(Boolean);
    const isCtrl=el=>Boolean(el&&el.matches?.('input[type="checkbox"], [role="checkbox"], [role="switch"]'));
    const cands=[],push=e=>{if(e?.control&&!cands.some(x=>x.control===e.control))cands.push(e);};
    for(const l of document.querySelectorAll('label, [role="checkbox"], [role="switch"]')){
      const txt=norm(l.innerText||l.textContent||l.getAttribute?.('aria-label'));
      if(!vis(l)||!labels.includes(txt))continue;
      const c=isCtrl(l)?l:(l.querySelector?.('input[type="checkbox"], [role="checkbox"], [role="switch"]')||(l.getAttribute?.('for')?document.getElementById(l.getAttribute('for')):null));
      if(isCtrl(c)&&vis(c))push({labelText:txt,control:c,clickTarget:c,switchEl:null,simEl:null});
    }
    if(!cands.length){
      const sel=fieldKey==='original'?'.original-wrapper, .custom-switch-card, .custom-switch-wrapper':'.custom-switch-card, .custom-switch-wrapper';
      for(const card of document.querySelectorAll(sel)){
        if(!vis(card))continue;
        const t=norm((card.querySelector?.('.switch-name .has-tips, .switch-name, .title, span')||card)?.innerText||card.textContent||'');
        const lbl=labels.find(x=>t===x||(fieldKey==='original'&&card.matches?.('.original-wrapper')&&norm(card.innerText||'').includes(x)));
        if(!lbl)continue;
        const sw=card.querySelector?.('.d-switch, [role="switch"]')||null,sim=card.querySelector?.('.d-switch-simulator')||null,inp=card.querySelector?.('input[type="checkbox"], [role="switch"], [role="checkbox"]')||sw||sim;
        if(inp&&(vis(sw)||vis(sim)||vis(inp)))push({labelText:lbl,control:inp,clickTarget:sw||sim||inp,switchEl:sw,simEl:sim,cardEl:card});
      }
    }
    if(cands.length!==1)return{capability:cands.length?'ambiguous':'unsupported',matches:cands.length};
    const {labelText,control,clickTarget,switchEl,simEl,cardEl}=cands[0],st=tok(simEl),wt=tok(switchEl);
    const checked=st.includes('checked')?true:(st.includes('unchecked')?Boolean(control?.checked===true):(typeof control.checked==='boolean'?control.checked:(control.getAttribute?.('aria-checked')==='true'?true:(control.getAttribute?.('aria-checked')==='false'?false:(switchEl?.getAttribute?.('aria-checked')==='true'?true:(switchEl?.getAttribute?.('aria-checked')==='false'?false:null))))));
    const disabled=Boolean(control.disabled||control.getAttribute?.('aria-disabled')==='true'||switchEl?.getAttribute?.('aria-disabled')==='true'||wt.includes('disabled')||st.includes('disabled'));
    const disabledReason=disabled&&cardEl?norm(cardEl.innerText||cardEl.textContent||'').slice(0,120):'';
    if(checked==null)return{capability:'unknown',matches:1,label:labelText};
    if(click&&checked!==wanted){if(disabled)return{capability:'disabled',matches:1,checked,disabledReason};(clickTarget||control).click();}
    const dialogs=Array.from(document.querySelectorAll('[role="dialog"], .creator-modal-style, .d-modal, .semi-modal')).filter(vis).map(el=>norm(el.innerText||el.textContent||'')).filter(Boolean);
    return{capability:'supported',matches:1,checked,disabled,disabledReason,label:labelText,dialogs};
  })(${JSON.stringify(LABELS[key])},${JSON.stringify(wanted)},${JSON.stringify(click)},${JSON.stringify(key)})`;
}

export const originalAgreementModalScript = (action = 'inspect') => `((mode)=>{
  ${IS_VIS_JS}
  const norm=v=>String(v||'').replace(/\\s+/g,'').trim();
  const modals=Array.from(document.querySelectorAll('.creator-modal-style, .d-modal, .semi-modal, [role="dialog"]')).filter(isVis);
  if(!modals.length)return{open:false,recognized:false};
  const modal=modals.find(el=>/原创声明须知|笔记完成原创声明后/.test(norm(el.innerText||el.textContent||'')));
  if(!modal)return{open:true,recognized:false,count:modals.length};
  const host=modal.querySelector?.('#originalCheckBox')||null;
  const cbIn=host?.querySelector?.('input[type="checkbox"]')||(host?.matches?.('input[type="checkbox"]')?host:null)||modal.querySelector?.('input[type="checkbox"]')||null;
  const cbSim=host?.querySelector?.('.d-checkbox-simulator, .d-checkbox')||modal.querySelector?.('.d-checkbox-simulator, .d-checkbox')||host;
  const btn=Array.from(modal.querySelectorAll?.('button, [role="button"]')||[]).find(b=>isVis(b)&&norm(b.innerText||b.textContent||'')==='声明原创')||null;
  if((!cbIn&&!cbSim)||!btn)return{open:true,recognized:false,partial:true};
  const cbChecked=Boolean(cbIn?.checked||String(cbSim?.className||'').split(/\\s+/).includes('checked'));
  const btnDisabled=Boolean(btn.disabled||btn.getAttribute?.('aria-disabled')==='true'||String(btn.className||'').split(/\\s+/).includes('disabled'));
  if(mode==='check_agreement'&&!cbChecked){(cbIn||cbSim).click();return{open:true,recognized:true,action:'checked_agreement'};}
  if(mode==='click_confirm'&&cbChecked&&!btnDisabled){btn.click();return{open:true,recognized:true,action:'clicked_confirm',cbChecked:true,btnDisabled:false};}
  return{open:true,recognized:true,cbChecked,btnDisabled};
})(${JSON.stringify(action)})`;

async function resolveOrigModal(page) {
  let probe = await page.evaluate(originalAgreementModalScript('inspect'));
  if (!probe?.open && typeof page.wait === 'function') {
    for (let i = 0; i < 6; i += 1) {
      await page.wait({ time: 0.15 });
      const st = await page.evaluate(declarationStateScript('original', true));
      if (st?.capability === 'supported' && st.checked === true && !st.dialogs?.length) return true;
      probe = await page.evaluate(originalAgreementModalScript('inspect'));
      if (probe?.open) break;
    }
  }
  if (!probe?.open || !probe?.recognized) return false;
  if (!probe.cbChecked) { await page.evaluate(originalAgreementModalScript('check_agreement')); await page.wait?.({ time: 0.2 }); }
  let clicked = false;
  for (let i = 0; i < 10; i += 1) {
    const step = await page.evaluate(originalAgreementModalScript('click_confirm'));
    if (step?.action === 'clicked_confirm') { clicked = true; break; }
    if (!step?.open) break;
    if (!step?.cbChecked) await page.evaluate(originalAgreementModalScript('check_agreement'));
    if (typeof page.wait !== 'function') break;
    await page.wait({ time: 0.2 });
  }
  if (!clicked) return false;
  for (let i = 0; i < 15 && typeof page.wait === 'function'; i += 1) {
    await pumpCompositorFrame(page); await page.wait({ time: 0.2 });
    const after = await page.evaluate(declarationStateScript('original', true));
    if (after?.capability === 'supported' && after.checked === true && !after.dialogs?.length) return true;
  }
  return true;
}

export async function applyDeclarations(page, requested = {}) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) throw new ArgumentError('Declarations must be an object');
  for (const [k, v] of Object.entries(requested)) if (!Object.hasOwn(LABELS, k) || typeof v !== 'boolean') throw new ArgumentError('Declarations support explicit original and aiGenerated booleans');
  const observed = {}, capabilities = { original: 'unknown', aiGenerated: 'unknown' };
  for (const [key, wanted] of Object.entries(requested)) {
    let before = await page.evaluate(declarationStateScript(key, wanted));
    if (before?.capability === 'unsupported' && typeof page.cdp === 'function' && typeof page.wait === 'function') {
      for (let r = 0; r < 8 && before?.capability === 'unsupported'; r += 1) {
        if (key === 'original') await hydrateOriginalStatementPermission(page);
        await page.wait({ time: 0.25 }); before = await page.evaluate(declarationStateScript(key, wanted));
      }
    }
    capabilities[key] = before?.capability || 'unknown';
    if (before?.capability !== 'supported') throw new CommandExecutionError(`Requested ${key} declaration control is ${capabilities[key]}; the note remains unsubmitted`);
    if (before.checked === wanted) { observed[key] = before.checked; continue; }
    let modalConfirmed = false;
    if (key === 'original' && wanted === true && before.dialogs?.length && before.dialogs.every(isKnownOrigModal)) {
      modalConfirmed = await resolveOrigModal(page);
      before = await page.evaluate(declarationStateScript(key, wanted));
      if (before?.capability === 'supported' && before.checked === wanted) { observed[key] = before.checked; continue; }
    }
    if (before.dialogs?.length) throw new CommandExecutionError(`Resolve the current declaration dialog before setting ${key}; the note remains unsubmitted`);
    if (before.checked !== wanted) {
      if (before.disabled) throw new CommandExecutionError(`Requested ${key} declaration is disabled${before.disabledReason ? ` (${before.disabledReason})` : ''}; the note remains unsubmitted`);
      await page.evaluate(declarationStateScript(key, wanted, true));
      await page.wait?.({ time: 0.15 });
      if (key === 'original' && wanted === true) modalConfirmed = await resolveOrigModal(page);
    }
    const after = await page.evaluate(declarationStateScript(key, wanted));
    const blocking = (after?.dialogs || []).filter((d) => !(key === 'original' && wanted === true && modalConfirmed && after?.checked === true && isKnownOrigModal(d)));
    if (after?.capability !== 'supported' || after.checked !== wanted || blocking.length) throw new CommandExecutionError(`Could not confirm requested ${key} declaration in the composer; the note remains unsubmitted`);
    observed[key] = after.checked;
  }
  return { requested: { ...requested }, observed, confirmed: true, capabilities, verification: 'composer-controls-only; saved declaration fields require platform readback' };
}

export async function readDeclarations(page, { settleMs = 0, expected = null } = {}) {
  const deadline = settleMs > 0 && typeof page.cdp === 'function' && typeof page.wait === 'function' ? Date.now() + settleMs : 0;
  let values = {}, capabilities = {};
  for (;;) {
    values = {}; capabilities = {};
    for (const key of Object.keys(LABELS)) {
      const st = await page.evaluate(declarationStateScript(key, false));
      const cap = st?.capability || 'unknown';
      capabilities[key] = cap === 'unsupported' ? 'unavailable' : cap;
      if (cap === 'supported' && typeof st.checked === 'boolean') values[key] = st.checked;
    }
    if (!deadline || Date.now() >= deadline) break;
    const mismatch = expected && Object.entries(expected).some(([k, v]) => typeof v === 'boolean' && values[k] !== v);
    if (capabilities.original !== 'unavailable' && !mismatch) break;
    await page.wait({ time: 0.25 });
  }
  return { values, capabilities, verification: 'saved-composer-controls' };
}
