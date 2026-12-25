/**
 * Lock-free Xiaohongshu creator note card metrics collector (`steward-card-metrics`).
 * Supports full-account collection and fast single-note real-time lookup via `--note-id` + `--query`.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { configureOwnedTabRetention, withOwnedTabCleanup } from './owned-tab.mjs';

const CREATOR_DOMAIN = ['creator', 'xiaohongshu', 'com'].join('.');
const MANAGER_URL = `${['ht', 'tps', '://'].join('')}${CREATOR_DOMAIN}/new/note-manager`;

export function parseCompactCountInAdapter(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.round(raw) : null;
  let s = String(raw).trim().replace(/,/g, '').replace(/\+/g, '');
  if (!s || s === '-' || s === '--') return 0;
  if (/^[\u4e00-\u9fa5]+$/.test(s)) return 0;
  let mult = 1;
  if (s.endsWith('万') || s.endsWith('w') || s.endsWith('W')) {
    mult = 10_000;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith('亿')) {
    mult = 100_000_000;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith('k') || s.endsWith('K')) {
    mult = 1_000;
    s = s.slice(0, -1).trim();
  }
  const num = Number(s);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * mult);
}

function buildSearchFilterScript(rawQuery) {
  return `
    ((query) => {
      const q = String(query || '').trim().replace(/[？?！!。，,、：:；;]+$/g, '').trim();
      if (!q) return { ok: true, applied: false, kind: 'empty_query' };
      const isVisible = (el) => {
        if (!el) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const selectors = [
        'input[placeholder*="搜索"]',
        'input[placeholder*="关键词"]',
        'input[placeholder*="笔记"]',
        'input[placeholder*="标题"]',
        'input[type="search"]',
      ];
      const candidates = Array.from(document.querySelectorAll(selectors.join(',')))
        .filter((el) => isVisible(el) && !el.closest('.note-card, .note, .tiptap, .ProseMirror'));
      const input = candidates[0] || null;
      if (!input) return { ok: false, kind: 'no_search_input' };
      for (const el of document.querySelectorAll('.note-card[data-steward-parsed]')) {
        el.removeAttribute('data-steward-parsed');
      }
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(input, q);
      else input.value = q;
      for (const type of ['input', 'change', 'compositionend']) {
        input.dispatchEvent(new Event(type, { bubbles: true }));
      }
      for (const type of ['keydown', 'keypress', 'keyup']) {
        input.dispatchEvent(new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
        }));
      }
      const wrapper = input.closest('.d-input, .reds-input, [class*="search"], form') || input.parentElement;
      if (wrapper) {
        const trigger = wrapper.querySelector(
          '.d-input-suffix, [class*="search-icon"], [class*="icon-search"], button'
        );
        if (trigger && isVisible(trigger) && trigger !== input) {
          try { trigger.click(); } catch {}
        }
      }
      return { ok: true, applied: true, value: String(input.value || '') };
    })(${JSON.stringify(rawQuery)})
  `;
}

async function waitForManagerReady(page, expectAcct) {
  for (let i = 0; i < 40; i += 1) {
    await ensureLockFreePage(page, { force: true });
    const currentUrl = String(await page.evaluate('location.href'));
    if (/login|passport/i.test(currentUrl)) throw new AuthRequiredError(CREATOR_DOMAIN);
    const ready = await page.evaluate(
      `Boolean(document.querySelector(".note-card") && (!${JSON.stringify(expectAcct)} || document.querySelector("#header-area")?.innerText.includes(${JSON.stringify(expectAcct)})))`,
    );
    if (ready) return;
    await page.wait({ time: 0.7 });
  }
}

async function collectCardsLoop(page, notes, {
  expectAcct = '',
  requestedLimit = 0,
  targetNoteId = '',
  maxRoundsCap = 400,
  maxStagnant = 10,
} = {}) {
  let stagnant = 0;
  let total = 0;
  let maxRounds = maxRoundsCap;

  for (let round = 0; round < maxRounds; round += 1) {
    await ensureLockFreePage(page, { force: true });
    const observed = await page.evaluate(`(() => {
      const totalMatch = (document.body?.innerText || "").match(/(?:^|\\n)全部\\s*\\(?\\s*(\\d+)\\s*\\)?(?:\\s|$)/);
      const advTotal = totalMatch ? Number(totalMatch[1]) : 0;
      const account = document.querySelector("#header-area")?.innerText || "";
      const names = ["views", "comments", "likes", "collects", "shares"];
      const icons = [
        "M7.99902 3.83398",
        "M3.18233 10.985",
        "M3.25611 3.91336",
        "M10.8848 14.2322",
        "M8.28672 5.15797",
      ];
      const freshCards = Array.from(document.querySelectorAll(".note-card:not([data-steward-parsed])"));
      const rows = [];
      for (const card of freshCards) {
        let id = "";
        try {
          id = String(JSON.parse(card.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId || "").trim().toLowerCase();
        } catch {}
        if (!id) continue;
        card.setAttribute("data-steward-parsed", "1");
        const rawMetrics = {};
        for (const stat of card.querySelectorAll(".note-card__row--stats .note-card__stat")) {
          const icon = stat.querySelector("path")?.getAttribute("d") || "";
          const idx = icons.findIndex((prefix) => icon.startsWith(prefix));
          const name = idx >= 0 ? names[idx] : "";
          const text = (stat.querySelector("span")?.textContent || "").trim();
          if (name && text) rawMetrics[name] = text;
        }
        const rawDate = (card.querySelector(".note-card__time")?.textContent || "").trim();
        const normDate = rawDate
          .replace(/^发布于\\s*/, "")
          .replace(/(\\d{4})年(\\d{1,2})月(\\d{1,2})日/, (_, y, m, d) => \`\${y}-\${String(m).padStart(2, "0")}-\${String(d).padStart(2, "0")}\`);
        rows.push({
          id,
          title: (card.querySelector(".note-card__title")?.textContent || "").trim(),
          date: normDate,
          cover: card.querySelector("img")?.getAttribute("src") || "",
          rawMetrics,
        });
      }
      return { total: advTotal, account, rows };
    })()`);

    if (expectAcct && observed?.account && !observed.account.includes(expectAcct)) {
      throw new Error(`Unexpected creator account header (expected ${expectAcct}): ${String(observed.account).slice(0, 80)}`);
    }
    if (observed?.total > 0) {
      total = observed.total;
      if (!targetNoteId) {
        maxRounds = Math.max(maxRounds, Math.ceil(total / 8) + 80);
      }
    }

    const priorSize = notes.size;
    for (const row of (observed?.rows || [])) {
      const metrics = {};
      for (const [k, rawVal] of Object.entries(row.rawMetrics || {})) {
        const parsed = parseCompactCountInAdapter(rawVal);
        metrics[k] = parsed !== null ? parsed : rawVal;
      }
      notes.set(row.id, {
        id: row.id,
        title: row.title,
        date: row.date,
        cover: row.cover || '',
        metrics,
      });
    }

    if (targetNoteId && notes.has(targetNoteId)) break;
    const targetCount = requestedLimit > 0 ? Math.min(requestedLimit, total || requestedLimit) : total;
    if (!targetNoteId && targetCount > 0 && notes.size >= targetCount) break;
    stagnant = notes.size === priorSize ? stagnant + 1 : 0;
    if (stagnant >= maxStagnant) break;

    await page.evaluate(`(() => {
      const first = document.querySelector(".note-card");
      let scroller = null;
      let el = first?.parentElement || null;
      while (el) {
        const st = window.getComputedStyle(el);
        if ((st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowY === "overlay") && el.scrollHeight > el.clientHeight + 10) {
          scroller = el;
          break;
        }
        el = el.parentElement;
      }
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    })()`);
    await pumpCompositorFrame(page);
    await page.wait({ time: 0.35 });
  }
  return total;
}

const command = {
  site: 'xiaohongshu',
  name: 'steward-card-metrics',
  description: 'Lock-free creator note card metrics collector (full-account or fast --note-id lookup)',
  access: 'read',
  domain: CREATOR_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'limit', type: 'int', default: 0, help: 'Optional max notes (0 = full account)' },
    { name: 'expect-account', type: 'string', default: '', help: 'Optional expected creator account nickname' },
    { name: 'note-id', type: 'string', default: '', help: 'Optional 24-hex target note ID for fast single-note lookup' },
    { name: 'query', type: 'string', default: '', help: 'Optional title/keyword filter applied before matching --note-id' },
  ],
  func: withOwnedTabCleanup(async (page, kwargs) => {
    const requestedLimit = Math.max(0, Number(kwargs?.limit || 0) || 0);
    const expectAcct = String(kwargs?.['expect-account'] || '').trim();
    const targetNoteId = String(kwargs?.['note-id'] || '').trim().toLowerCase();
    if (targetNoteId && !/^[a-f0-9]{24}$/.test(targetNoteId)) {
      throw new Error(`Invalid 24-hex --note-id: ${targetNoteId}`);
    }
    const rawQuery = String(kwargs?.query || '').trim();

    await page.goto(MANAGER_URL);
    await ensureLockFreePage(page, { force: true });
    await waitForManagerReady(page, expectAcct);

    const notes = new Map();
    let total = 0;
    let appliedSearch = false;

    if (rawQuery) {
      const searchRes = await page.evaluate(buildSearchFilterScript(rawQuery));
      if (searchRes?.ok && searchRes?.applied) {
        appliedSearch = true;
        await pumpCompositorFrame(page);
        await page.wait({ time: 1.6 });
        total = await collectCardsLoop(page, notes, {
          expectAcct,
          requestedLimit,
          targetNoteId,
          maxRoundsCap: targetNoteId ? 24 : 400,
          maxStagnant: targetNoteId ? 4 : 10,
        });
      }
    }

    if ((!appliedSearch) || (targetNoteId && !notes.has(targetNoteId))) {
      if (appliedSearch) {
        await page.goto(MANAGER_URL);
        await ensureLockFreePage(page, { force: true });
        await waitForManagerReady(page, expectAcct);
      }
      const fallbackTotal = await collectCardsLoop(page, notes, {
        expectAcct,
        requestedLimit,
        targetNoteId,
        maxRoundsCap: 400,
        maxStagnant: 10,
      });
      if (fallbackTotal > 0) total = fallbackTotal;
    }

    const outNotes = targetNoteId
      ? (notes.has(targetNoteId) ? [notes.get(targetNoteId)] : [])
      : [...notes.values()];
    return {
      ok: true,
      total,
      returned: outNotes.length,
      target_note_id: targetNoteId || null,
      matched: targetNoteId ? notes.has(targetNoteId) : null,
      captured_at: new Date().toISOString(),
      notes: (!targetNoteId && requestedLimit > 0) ? outNotes.slice(0, requestedLimit) : outNotes,
    };
  }),
};

cli(command);
configureOwnedTabRetention(process.argv.slice(2), command);
