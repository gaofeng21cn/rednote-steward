import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { configureOwnedTabRetention, withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN, NOTE_ID_IMPRESSION_JS, buildScrollNotesScript, buildSearchFilterScript, parseCompactCount } from './shared-dom.mjs';

export const parseCompactCountInAdapter = parseCompactCount;
const MANAGER_URL = `${CREATOR_ORIGIN}/new/note-manager`;

async function waitForManagerReady(page, expectAcct) {
  for (let i = 0; i < 40; i += 1) {
    await ensureLockFreePage(page, { force: true });
    if (/login|passport/i.test(String(await page.evaluate('location.href')))) throw new AuthRequiredError(CREATOR_HOST);
    if (await page.evaluate(`Boolean(document.querySelector(".note-card")&&(!${JSON.stringify(expectAcct)}||document.querySelector("#header-area")?.innerText.includes(${JSON.stringify(expectAcct)})))`)) return;
    await page.wait({ time: 0.7 });
  }
}

async function collectCardsLoop(page, notes, { expectAcct = '', requestedLimit = 0, targetNoteId = '', maxRoundsCap = 400, maxStagnant = 10 } = {}) {
  let stagnant = 0, total = 0, maxRounds = maxRoundsCap;
  for (let round = 0; round < maxRounds; round += 1) {
    await ensureLockFreePage(page, { force: true });
    const observed = await page.evaluate(`(()=>{
      ${NOTE_ID_IMPRESSION_JS}
      const tm=(document.body?.innerText||'').match(/(?:^|\\n)全部\\s*\\(?\\s*(\\d+)\\s*\\)?(?:\\s|$)/);
      const names=['views','comments','likes','collects','shares'],icons=['M7.99902 3.83398','M3.18233 10.985','M3.25611 3.91336','M10.8848 14.2322','M8.28672 5.15797'];
      const rows=[];
      for(const c of document.querySelectorAll('.note-card:not([data-steward-parsed])')){
        const id=noteIdOf(c.getAttribute('data-impression'));if(!id)continue;
        c.setAttribute('data-steward-parsed','1');
        const rawMetrics={};
        for(const s of c.querySelectorAll('.note-card__row--stats .note-card__stat')){
          const d=s.querySelector('path')?.getAttribute('d')||'',idx=icons.findIndex(p=>d.startsWith(p)),txt=(s.querySelector('span')?.textContent||'').trim();
          if(idx>=0&&txt)rawMetrics[names[idx]]=txt;
        }
        const date=(c.querySelector('.note-card__time')?.textContent||'').trim().replace(/^发布于\\s*/,'').replace(/(\\d{4})年(\\d{1,2})月(\\d{1,2})日/,(_,y,m,d)=>\`\${y}-\${String(m).padStart(2,'0')}-\${String(d).padStart(2,'0')}\`);
        rows.push({id,title:(c.querySelector('.note-card__title')?.textContent||'').trim(),date,cover:c.querySelector('img')?.getAttribute('src')||'',rawMetrics});
      }
      return{total:tm?Number(tm[1]):0,account:document.querySelector('#header-area')?.innerText||'',rows};
    })()`);
    if (expectAcct && observed?.account && !observed.account.includes(expectAcct)) throw new Error(`Unexpected creator account header (expected ${expectAcct}): ${String(observed.account).slice(0, 80)}`);
    if (observed?.total > 0) { total = observed.total; if (!targetNoteId) maxRounds = Math.max(maxRounds, Math.ceil(total / 8) + 80); }
    const prior = notes.size;
    for (const row of observed?.rows || []) {
      const metrics = Object.fromEntries(Object.entries(row.rawMetrics || {}).map(([k, v]) => [k, parseCompactCount(v) ?? v]));
      notes.set(row.id, { id: row.id, title: row.title, date: row.date, cover: row.cover || '', metrics });
    }
    if ((targetNoteId && notes.has(targetNoteId)) || (!targetNoteId && (requestedLimit > 0 ? Math.min(requestedLimit, total || requestedLimit) : total) > 0 && notes.size >= (requestedLimit > 0 ? Math.min(requestedLimit, total || requestedLimit) : total))) break;
    stagnant = notes.size === prior ? stagnant + 1 : 0;
    if (stagnant >= maxStagnant) break;
    await page.evaluate(buildScrollNotesScript({ toBottom: true }));
    await pumpCompositorFrame(page);
    await page.wait({ time: 0.35 });
  }
  return total;
}

const command = {
  site: 'xiaohongshu', name: 'steward-card-metrics', description: 'Lock-free creator note card metrics collector (full-account or fast --note-id lookup)',
  access: 'read', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
  args: [
    { name: 'limit', type: 'int', default: 0, help: 'Optional max notes (0 = full account)' },
    { name: 'expect-account', type: 'string', default: '', help: 'Optional expected creator account nickname' },
    { name: 'note-id', type: 'string', default: '', help: 'Optional 24-hex target note ID for fast single-note lookup' },
    { name: 'query', type: 'string', default: '', help: 'Optional title/keyword filter applied before matching --note-id' },
  ],
  func: withOwnedTabCleanup(async (page, kw) => {
    const requestedLimit = Math.max(0, Number(kw?.limit || 0) || 0);
    const expectAcct = String(kw?.['expect-account'] || '').trim();
    const targetNoteId = String(kw?.['note-id'] || '').trim().toLowerCase();
    if (targetNoteId && !/^[a-f0-9]{24}$/.test(targetNoteId)) throw new Error(`Invalid 24-hex --note-id: ${targetNoteId}`);
    const rawQuery = String(kw?.query || '').trim();
    const open = async () => { await page.goto(MANAGER_URL); await ensureLockFreePage(page, { force: true }); await waitForManagerReady(page, expectAcct); };
    await open();
    const notes = new Map();
    let total = 0, appliedSearch = false;
    if (rawQuery) {
      const sr = await page.evaluate(buildSearchFilterScript(rawQuery, { clearParsed: true }));
      if (sr?.ok && sr?.applied) {
        appliedSearch = true;
        await pumpCompositorFrame(page);
        await page.wait({ time: 1.2 });
        total = await collectCardsLoop(page, notes, { expectAcct, requestedLimit, targetNoteId, maxRoundsCap: targetNoteId ? 24 : 400, maxStagnant: targetNoteId ? 4 : 10 });
      }
    }
    if (!appliedSearch || (targetNoteId && !notes.has(targetNoteId))) {
      if (appliedSearch) await open();
      total = (await collectCardsLoop(page, notes, { expectAcct, requestedLimit, targetNoteId })) || total;
    }
    const out = targetNoteId ? (notes.has(targetNoteId) ? [notes.get(targetNoteId)] : []) : [...notes.values()];
    return { ok: true, total, returned: out.length, target_note_id: targetNoteId || null, matched: targetNoteId ? notes.has(targetNoteId) : null, captured_at: new Date().toISOString(), notes: (!targetNoteId && requestedLimit > 0) ? out.slice(0, requestedLimit) : out };
  }),
};

cli(command);
configureOwnedTabRetention(process.argv.slice(2), command);
