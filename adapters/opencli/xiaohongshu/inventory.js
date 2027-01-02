import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN, NOTE_ID_IMPRESSION_JS, buildScrollNotesScript } from './shared-dom.mjs';

const MANAGER_URL = `${CREATOR_ORIGIN}/new/note-manager`;
const extractCardsJs = `(()=>{${NOTE_ID_IMPRESSION_JS}return Array.from(document.querySelectorAll('.note-card')).map(c=>{const id=noteIdOf(c.getAttribute('data-impression'));if(!id)return null;const t=c.innerText||'';const s=Array.from(c.querySelectorAll('[class*="status"],[class*="audit"]')).find(e=>(e.innerText||'').trim())?.innerText?.trim()||(t.includes('审核中')?'审核中':t.includes('未通过')?'未通过':'unknown');return{id,title:String(c.querySelector('.note-card__title')?.textContent||'').trim(),date:String(c.querySelector('.note-card__time')?.textContent||'').trim(),cover:String(c.querySelector('.note-card__cover img')?.getAttribute('src')||''),status:s};}).filter(Boolean);})()`;
const totalJs = `(()=>{const m=(document.body?.innerText||'').match(/(?:^|\\n)全部\\s+(\\d+)(?:\\s|$)/);const n=m?Number(m[1]):NaN;return Number.isSafeInteger(n)&&n>=0?n:null;})()`;

export const emptyStateScript = () => `(()=>{const p=/暂无笔记|还没有.*笔记|没有发布.*笔记|没有找到相关笔记/;return Array.from(document.querySelectorAll('[class*="empty"]')).some(e=>e.offsetParent!==null&&p.test(e.innerText||''))||(/笔记管理/.test(document.body?.innerText||'')&&p.test(document.body?.innerText||''));})()`;

cli({
  site: 'xiaohongshu', name: 'inventory', description: '只读加载小红书创作者笔记清单，供分批巡检与自动优化使用',
  access: 'read', example: 'opencli xiaohongshu inventory --limit 50 -f json', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
  args: [
    { name: 'limit', type: 'int', default: 50, help: 'Maximum unique notes to return (1-1000)' },
    { name: 'include-meta', type: 'bool', default: false, help: 'Return total, complete and truncated coverage metadata' },
  ],
  columns: ['rank', 'id', 'title', 'date', 'status', 'cover'],
  func: withOwnedTabCleanup(async (page, kwargs) => {
    const limit = Number(kwargs.limit ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ArgumentError('limit must be an integer between 1 and 1000');
    await page.goto(MANAGER_URL);
    await page.wait({ time: 2 });
    const readOnce = async () => {
      if (/login|passport/i.test(String(await page.evaluate('location.href')))) throw new AuthRequiredError(CREATOR_HOST);
      const adv = await page.evaluate(totalJs);
      const total = Number.isSafeInteger(adv) && adv >= 0 ? adv : null;
      const notes = new Map();
      let stagnant = 0;
      for (let r = 0; r < 160 && notes.size < limit; r += 1) {
        const batch = await page.evaluate(extractCardsJs);
        if (!Array.isArray(batch)) throw new CommandExecutionError('Creator note manager returned an unexpected card list');
        const prev = notes.size;
        for (const n of batch) { if (!notes.has(n.id)) notes.set(n.id, n); if (notes.size >= limit) break; }
        stagnant = notes.size > prev ? 0 : stagnant + 1;
        if (stagnant >= 4 || (total != null && notes.size >= total)) break;
        const sc = await page.evaluate(buildScrollNotesScript());
        if (!sc?.found) break;
        await page.wait({ time: 0.9 });
      }
      return { total, notes, empty: notes.size === 0 && Boolean(await page.evaluate(emptyStateScript())) };
    };
    let { total, notes, empty } = await readOnce();
    for (const deadline = Date.now() + 40_000; Date.now() < deadline && !notes.size && total === null && !empty;) {
      await page.wait({ time: 0.5 });
      ({ total, notes, empty } = await readOnce());
    }
    if (!notes.size) {
      if (empty && (total === 0 || total === null)) return kwargs['include-meta'] ? { notes: [], total: 0, returned: 0, complete: true, truncated: false, requestedLimit: limit } : [];
      throw new CommandExecutionError('No creator note cards loaded', 'Confirm the account is logged in and the note manager is available.');
    }
    const result = [...notes.values()].slice(0, limit).map((n, i) => ({ rank: i + 1, ...n }));
    if (!kwargs['include-meta']) return result;
    return { notes: result, total, returned: result.length, complete: total != null && result.length >= total, truncated: total == null || result.length < total, requestedLimit: limit };
  }),
});
