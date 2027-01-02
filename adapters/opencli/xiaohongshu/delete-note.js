import { cli, Strategy } from '@jackwener/opencli/registry';
import { CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { editUrl, validateNoteId } from './editor-helpers.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { assertCreatorLocation } from './page-check.mjs';
import { IS_VIS_JS, NOTE_ID_IMPRESSION_JS, buildClickTabScript, buildScrollNotesScript, buildSearchFilterScript, unwrapEval } from './shared-dom.mjs';

const BASE_EDIT_URL = new URL(editUrl('000000000000000000000000'));
const CREATOR_DOMAIN = BASE_EDIT_URL.hostname;
const NOTE_MANAGER_URL = new URL('/new/note-manager', BASE_EDIT_URL.origin).href;

const normalizeNoteId = (input) => validateNoteId(input).toLowerCase();
const buildApplySearchQueryScript = (q) => buildSearchFilterScript(q);
const buildIncrementalScrollScript = () => buildScrollNotesScript({ incremental: true });

const buildLocateAndMaybeDeleteScript = (noteId, shouldClick) => `((cfg)=>{
  ${NOTE_ID_IMPRESSION_JS}
  const cards=Array.from(document.querySelectorAll('.note-card,.note,[data-impression]'));
  for(const raw of cards){
    if(noteIdOf(raw.getAttribute('data-impression'))!==cfg.targetId)continue;
    const scope=raw.closest('.note-card,.note')||raw;
    try{scope.scrollIntoView({block:'center',inline:'nearest'});scope.dispatchEvent(new MouseEvent('mouseenter',{bubbles:true}));scope.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));}catch{}
    const title=String(scope.querySelector('.note-card__title,.title,[class*="title"]')?.textContent||'').trim();
    const date=String(scope.querySelector('.note-card__time,.time')?.textContent||'').trim();
    const del=scope.querySelector('.note-card__action-btn--del,[class*="action-btn--del"],span.control.data-del,[class*="data-del"],[class*="del-btn"]')
      ||Array.from(scope.querySelectorAll('span,button,a,[role="button"],div,li')).find(el=>(!el.children||el.children.length<=4)&&(el.innerText||el.textContent||'').replace(/\\s+/g,'').trim()==='删除');
    if(!del){
      const sample=Array.from(scope.querySelectorAll('*')).map(el=>\`<\${el.tagName.toLowerCase()}\${typeof el.className==='string'&&el.className.trim()?'.'+el.className.trim().replace(/\\s+/g,'.'):''}>\${el.children.length===0?(el.textContent||'').trim().slice(0,24):''}\`).join(' ');
      return{ok:false,kind:'no_delete_action',title,date,visibleRows:cards.length,htmlSample:sample.slice(0,1400)};
    }
    if(cfg.shouldClick)del.click();
    return{ok:true,clicked:cfg.shouldClick,title,date,visibleRows:cards.length};
  }
  return{ok:false,kind:'not_found',visibleRows:cards.length};
})(${JSON.stringify({ targetId: noteId, shouldClick })})`;

const buildConfirmModalScript = () => `(()=>{
  ${IS_VIS_JS}
  const boxes=Array.from(document.querySelectorAll('.d-modal-footer,.reds-modal-footer,[class*="modal-footer"],[role="dialog"],[class*="modal"],[class*="popconfirm"],[class*="popover"],[class*="dialog"]')).filter(el=>isVis(el)&&!el.closest('.note-card,.note'));
  if(!boxes.length)return{ok:false,kind:'no_modal'};
  for(const box of boxes){
    const btn=Array.from(box.querySelectorAll('button,[role="button"],span,div')).find(b=>isVis(b)&&(!b.children||b.children.length<=2)&&/^(确定|确认删除|确认|删除)$/.test((b.innerText||b.textContent||'').replace(/\\s+/g,'').trim()));
    if(btn){btn.click();return{ok:true,label:(btn.innerText||btn.textContent||'').trim()};}
  }
  return{ok:false,kind:'no_confirm'};
})()`;

const buildVerifyGoneScript = (noteId) => `((id)=>{${NOTE_ID_IMPRESSION_JS}return Array.from(document.querySelectorAll('.note-card,.note')).some(n=>noteIdOf(n.getAttribute('data-impression'))===id);})(${JSON.stringify(noteId)})`;
const buildProbeInReviewScript = (noteId) => `((id)=>{${NOTE_ID_IMPRESSION_JS}for(const raw of document.querySelectorAll('.note-card,.note,[data-impression]')){if(noteIdOf(raw.getAttribute('data-impression'))!==id)continue;const s=raw.closest('.note-card,.note')||raw;return{inReview:true,title:String(s.querySelector('.note-card__title,.title,[class*="title"]')?.textContent||'').trim()};}return{inReview:false};})(${JSON.stringify(noteId)})`;

cli({
  site: 'xiaohongshu', name: 'delete-note', access: 'write', description: '锁屏无感滚动定位并删除小红书已发布笔记 (creator center UI automation)',
  domain: CREATOR_DOMAIN, strategy: Strategy.COOKIE, navigateBefore: false, browser: true,
  args: [
    { name: 'note-id', required: true, positional: true, help: '24-character Xiaohongshu note ID' },
    { name: 'execute', type: 'bool', default: false, help: 'Actually click delete + confirm. Default is dry-run target verification only.' },
    { name: 'max-scrolls', type: 'int', default: 120, help: 'Maximum incremental scroll steps across the virtual note manager list (1-500)' },
    { name: 'query', type: 'str', default: '', help: 'Optional title/keyword filter applied in note-manager search box before matching exact 24-hex note-id' },
  ],
  columns: ['status', 'note_id', 'title', 'date', 'message'],
  func: withOwnedTabCleanup(async (page, kwargs) => {
    try {
      const noteId = normalizeNoteId(kwargs['note-id']), execute = kwargs.execute === true || kwargs.execute === 'true';
      const maxScrolls = Math.max(1, Math.min(500, Number(kwargs['max-scrolls'] ?? 120) || 120)), query = String(kwargs.query ?? '').trim();
      await page.goto(NOTE_MANAGER_URL); await ensureLockFreePage(page, { force: true }); await page.wait({ time: 1.8 });
      assertCreatorLocation(String(unwrapEval(await page.evaluate('() => location.href')) || ''));
      await page.evaluate(buildClickTabScript('已发布')); await ensureLockFreePage(page, { force: true }); await page.wait({ time: 1.4 });
      if (query) {
        const sr = unwrapEval(await page.evaluate(buildApplySearchQueryScript(query)));
        if (!sr?.ok) throw new CommandExecutionError(`xiaohongshu/delete-note: failed to apply search query (${sr?.kind ?? 'unknown'})`);
        await pumpCompositorFrame(page); await page.wait({ time: 1.5 });
      }
      let located = null, stagnant = 0, prevSig = '';
      for (let step = 0; step <= maxScrolls; step += 1) {
        await pumpCompositorFrame(page);
        const probe = unwrapEval(await page.evaluate(buildLocateAndMaybeDeleteScript(noteId, execute)));
        if (probe?.ok) { located = probe; break; }
        if (probe?.kind === 'no_delete_action') throw new CommandExecutionError(`xiaohongshu/delete-note: note ${noteId} (${probe.title || 'untitled'}) found at step ${step}, but no delete control was exposed. DOM: ${probe.htmlSample || 'n/a'}`);
        if (step === maxScrolls) break;
        const sc = unwrapEval(await page.evaluate(buildIncrementalScrollScript()));
        await pumpCompositorFrame(page); await page.wait({ time: 0.7 });
        const sig = `${sc?.scrollTop ?? 0}:${sc?.scrollHeight ?? 0}`;
        stagnant = (sig === prevSig && sc?.atBottom) ? stagnant + 1 : 0; prevSig = sig;
        if (stagnant >= 5) break;
      }
      if (!located) {
        if (unwrapEval(await page.evaluate(buildClickTabScript('审核中')))) {
          await page.wait({ time: 1.4 }); await pumpCompositorFrame(page);
          const rp = unwrapEval(await page.evaluate(buildProbeInReviewScript(noteId)));
          if (rp?.inReview) { const e = new CommandExecutionError(`note_in_review_retry_later: Note ${noteId} (${rp.title || 'untitled'}) is currently in 审核中 tab and has no web delete control yet.`); e.code = 'note_in_review_retry_later'; throw e; }
        }
        throw new EmptyResultError('xiaohongshu/delete-note', `Note ${noteId} not found in 已发布 list after ${maxScrolls} scroll steps.`);
      }
      if (!execute) return [{ status: 'dry-run', note_id: noteId, title: located.title || '', date: located.date || '', message: 'Target note card and delete control verified. Re-run with --execute to delete.' }];
      await ensureLockFreePage(page, { force: true });
      let confirmed = null;
      for (let i = 0; i < 6 && !confirmed?.ok; i += 1) { await page.wait({ time: 0.45 }); await pumpCompositorFrame(page); confirmed = unwrapEval(await page.evaluate(buildConfirmModalScript())); }
      if (!confirmed?.ok) throw new CommandExecutionError(`xiaohongshu/delete-note: confirmation modal step failed (${confirmed?.kind ?? 'unknown'})`);
      let present = true;
      for (let i = 0; i < 14 && present; i += 1) { await page.wait({ time: 0.7 }); await pumpCompositorFrame(page); present = Boolean(unwrapEval(await page.evaluate(buildVerifyGoneScript(noteId)))); }
      if (present) throw new CommandExecutionError(`xiaohongshu/delete-note: note ${noteId} still visible after confirmation click; deletion may not have committed.`);
      return [{ status: 'deleted', note_id: noteId, title: located.title || '', date: located.date || '', message: 'Delete confirmed and note card disappeared.' }];
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CommandExecutionError(`xiaohongshu/delete-note failed: ${err?.message ?? String(err)}`);
    }
  }),
});

export const __test__ = { normalizeNoteId, buildApplySearchQueryScript, buildIncrementalScrollScript, buildLocateAndMaybeDeleteScript, buildVerifyGoneScript, buildProbeInReviewScript };
