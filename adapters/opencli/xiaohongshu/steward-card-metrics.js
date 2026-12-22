/**
 * Lock-free full-account Xiaohongshu creator note card metrics collector (`steward-card-metrics`).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { configureOwnedTabRetention, withOwnedTabCleanup } from './owned-tab.mjs';

const CREATOR_DOMAIN = ['creator', 'xiaohongshu', 'com'].join('.');
const MANAGER_URL = `${['ht', 'tps', '://'].join('')}${CREATOR_DOMAIN}/new/note-manager`;

function parseCompactCountInAdapter(raw) {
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

const command = {
  site: 'xiaohongshu',
  name: 'steward-card-metrics',
  description: 'Lock-free full-account creator note card metrics collector',
  access: 'read',
  domain: CREATOR_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'limit', type: 'int', default: 0, help: 'Optional max notes (0 = full account)' },
    { name: 'expect-account', type: 'string', default: '', help: 'Optional expected creator account nickname' },
  ],
  func: withOwnedTabCleanup(async (page, kwargs) => {
    const requestedLimit = Math.max(0, Number(kwargs?.limit || 0) || 0);
    const expectAcct = String(kwargs?.['expect-account'] || '').trim();

    await page.goto(MANAGER_URL);
    await ensureLockFreePage(page, { force: true });

    for (let i = 0; i < 40; i += 1) {
      await ensureLockFreePage(page, { force: true });
      const currentUrl = String(await page.evaluate('location.href'));
      if (/login|passport/i.test(currentUrl)) throw new AuthRequiredError(CREATOR_DOMAIN);
      const ready = await page.evaluate(
        `Boolean(document.querySelector(".note-card") && (!${JSON.stringify(expectAcct)} || document.querySelector("#header-area")?.innerText.includes(${JSON.stringify(expectAcct)})))`,
      );
      if (ready) break;
      await page.wait({ time: 0.7 });
    }

    const notes = new Map();
    let stagnant = 0;
    let total = 0;
    let maxRounds = 400;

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
            id = String(JSON.parse(card.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId || "");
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
        maxRounds = Math.max(maxRounds, Math.ceil(total / 8) + 80);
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

      const targetCount = requestedLimit > 0 ? Math.min(requestedLimit, total || requestedLimit) : total;
      if (targetCount > 0 && notes.size >= targetCount) break;
      stagnant = notes.size === priorSize ? stagnant + 1 : 0;
      if (stagnant >= 10) break;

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

    const outNotes = [...notes.values()];
    return {
      ok: true,
      total,
      returned: outNotes.length,
      captured_at: new Date().toISOString(),
      notes: requestedLimit > 0 ? outNotes.slice(0, requestedLimit) : outNotes,
    };
  }),
};

cli(command);
configureOwnedTabRetention(process.argv.slice(2), command);
