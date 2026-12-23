/**
 * Xiaohongshu lock-free, scroll-aware creator-center note deletion adapter.
 *
 * Improvements over upstream built-in `xiaohongshu/delete-note`:
 * 1. Injects `ensureLockFreePage` + `pumpCompositorFrame` so virtual-list scrolling
 *    and Vue modal confirmation succeed in `--window background` even when macOS
 *    `CGSSessionScreenIsLocked = true`.
 * 2. Wraps execution in `withOwnedTabCleanup` so temporary note-manager tabs never leak.
 * 3. Incrementally scrolls the Creator Center virtual note list (`.note-card, .note`)
 *    instead of failing with `EmptyResultError` on notes below the first viewport fold.
 * 4. Preserves strict 24-hex `data-impression.noteTarget.value.noteId` exact matching
 *    and dry-run default (`--execute` required to mutate).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  CliError,
  CommandExecutionError,
  EmptyResultError,
} from '@jackwener/opencli/errors';
import { editUrl, validateNoteId } from './editor-helpers.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { assertCreatorLocation } from './page-check.mjs';

const BASE_EDIT_URL = new URL(editUrl('000000000000000000000000'));
const CREATOR_DOMAIN = BASE_EDIT_URL.hostname;
const NOTE_MANAGER_URL = new URL('/new/note-manager', BASE_EDIT_URL.origin).href;

function unwrapEvaluateResult(payload) {
  if (payload && typeof payload === 'object' && 'session' in payload && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

function normalizeNoteId(input) {
  return validateNoteId(input).toLowerCase();
}

function buildLocateAndMaybeDeleteScript(noteId, shouldClick) {
  return `
    ((cfg) => {
      const { targetId, shouldClick } = cfg;
      const matchesNoteId = (impressionRaw) => {
        if (!impressionRaw) return false;
        try {
          const parsed = JSON.parse(impressionRaw);
          const id = parsed && parsed.noteTarget && parsed.noteTarget.value && parsed.noteTarget.value.noteId;
          return typeof id === 'string' && id.toLowerCase() === targetId;
        } catch {
          return false;
        }
      };
      const cards = Array.from(document.querySelectorAll('.note-card, .note, [data-impression]'));
      for (const rawEl of cards) {
        if (!matchesNoteId(rawEl.getAttribute('data-impression'))) continue;
        const scope = rawEl.closest('.note-card, .note') || rawEl;
        try {
          scope.scrollIntoView({ block: 'center', inline: 'nearest' });
          scope.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          scope.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        } catch {}
        const title = String(
          scope.querySelector('.note-card__title, .title, [class*="title"]')?.textContent || ''
        ).trim();
        const date = String(
          scope.querySelector('.note-card__time, .time')?.textContent || ''
        ).trim();
        let del = scope.querySelector(
          '.note-card__action-btn--del, [class*="action-btn--del"], span.control.data-del, [class*="data-del"], [class*="del-btn"]'
        );
        if (!del) {
          const candidates = Array.from(
            scope.querySelectorAll('span, button, a, [role="button"], div, li')
          );
          del = candidates.find((el) => {
            if (el.children && el.children.length > 4) return false;
            const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, '').trim();
            return txt === '删除';
          });
        }
        if (!del) {
          const compactDom = Array.from(scope.querySelectorAll('*'))
            .map((el) => {
              const cls = typeof el.className === 'string' ? el.className.trim() : '';
              const txt = el.children.length === 0 ? (el.textContent || '').trim().slice(0, 24) : '';
              return \`<\${el.tagName.toLowerCase()}\${cls ? '.' + cls.replace(/\\s+/g, '.') : ''}>\${txt}\`;
            })
            .join(' ');
          return { ok: false, kind: 'no_delete_action', title, date, visibleRows: cards.length, htmlSample: compactDom.slice(0, 1400) };
        }
        if (!shouldClick) {
          return { ok: true, clicked: false, title, date, visibleRows: cards.length };
        }
        del.click();
        return { ok: true, clicked: true, title, date, visibleRows: cards.length };
      }
      return { ok: false, kind: 'not_found', visibleRows: cards.length };
    })(${JSON.stringify({ targetId: noteId, shouldClick })})
  `;
}

function buildApplySearchQueryScript(rawQuery) {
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
      if (!input) {
        return { ok: false, kind: 'no_search_input' };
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
      return {
        ok: true,
        applied: true,
        placeholder: String(input.getAttribute('placeholder') || ''),
        value: String(input.value || ''),
      };
    })(${JSON.stringify(rawQuery)})
  `;
}

function buildIncrementalScrollScript() {
  return `(() => {
    const isScrollableY = (el) => {
      if (!el || el === document.body || el === document.documentElement) return false;
      if (el.scrollHeight <= el.clientHeight + 20) return false;
      const ov = getComputedStyle(el).overflowY;
      return ov === 'auto' || ov === 'scroll' || ov === 'overlay';
    };
    const isSidebarLike = (el) => {
      if (!el) return false;
      const tag = String(el.tagName || '').toLowerCase();
      if (tag === 'aside' || tag === 'nav') return true;
      const cls = String(el.className || '').toLowerCase();
      return /(?:sidebar|side-bar|sider|left-menu|nav-menu)/.test(cls);
    };
    let scroller = null;
    const firstCard = document.querySelector('.note-card, .note');
    let cur = firstCard ? firstCard.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isScrollableY(cur) && !isSidebarLike(cur)) {
        scroller = cur;
        break;
      }
      cur = cur.parentElement;
    }
    if (!scroller) {
      const candidates = Array.from(document.querySelectorAll('*'))
        .filter((el) => isScrollableY(el) && !isSidebarLike(el));
      candidates.sort((a, b) => Number(b.scrollHeight || 0) - Number(a.scrollHeight || 0));
      scroller = candidates[0] || null;
    }
    if (!scroller) {
      const beforeY = Number(window.scrollY || 0);
      window.scrollBy(0, 760);
      const afterY = Number(window.scrollY || 0);
      return {
        found: false,
        moved: afterY > beforeY,
        atBottom: afterY <= beforeY,
        scrollTop: afterY,
        scrollHeight: Number(document.documentElement?.scrollHeight || 0),
      };
    }
    const before = Number(scroller.scrollTop || 0);
    const step = Math.max(700, Math.floor(scroller.clientHeight * 0.95));
    scroller.scrollTop = Math.min(scroller.scrollHeight, before + step);
    const after = Number(scroller.scrollTop || 0);
    return {
      found: true,
      moved: after > before + 1,
      atBottom: after + scroller.clientHeight >= scroller.scrollHeight - 4,
      scrollTop: after,
      scrollHeight: Number(scroller.scrollHeight || 0),
    };
  })()`;
}

function buildConfirmModalScript() {
  return `(() => {
    const isRendered = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const containers = Array.from(
      document.querySelectorAll(
        '.d-modal-footer, .reds-modal-footer, [class*="modal-footer"], [role="dialog"], [class*="modal"], [class*="popconfirm"], [class*="popover"], [class*="dialog"]'
      )
    ).filter((el) => isRendered(el) && !el.closest('.note-card, .note'));
    if (!containers.length) return { ok: false, kind: 'no_modal' };
    for (const container of containers) {
      const buttons = Array.from(container.querySelectorAll('button, [role="button"], span, div')).filter(
        (b) => isRendered(b) && (!b.children || b.children.length <= 2)
      );
      const confirmBtn = buttons.find((b) => {
        const label = (b.innerText || b.textContent || '').replace(/\\s+/g, '').trim();
        return label === '确定' || label === '确认删除' || label === '确认' || label === '删除';
      });
      if (confirmBtn) {
        confirmBtn.click();
        return { ok: true, label: (confirmBtn.innerText || confirmBtn.textContent || '').trim() };
      }
    }
    return { ok: false, kind: 'no_confirm' };
  })()`;
}

function buildVerifyGoneScript(noteId) {
  return `
    ((targetId) => {
      const matchesNoteId = (impressionRaw) => {
        if (!impressionRaw) return false;
        try {
          const parsed = JSON.parse(impressionRaw);
          const id = parsed && parsed.noteTarget && parsed.noteTarget.value && parsed.noteTarget.value.noteId;
          return typeof id === 'string' && id.toLowerCase() === targetId;
        } catch {
          return false;
        }
      };
      const cards = Array.from(document.querySelectorAll('.note-card, .note'));
      return cards.some((n) => matchesNoteId(n.getAttribute('data-impression')));
    })(${JSON.stringify(noteId)})
  `;
}

function buildProbeInReviewScript(noteId) {
  return `
    ((targetId) => {
      const matchesNoteId = (impressionRaw) => {
        if (!impressionRaw) return false;
        try {
          const parsed = JSON.parse(impressionRaw);
          const id = parsed && parsed.noteTarget && parsed.noteTarget.value && parsed.noteTarget.value.noteId;
          return typeof id === 'string' && id.toLowerCase() === targetId;
        } catch {
          return false;
        }
      };
      const cards = Array.from(document.querySelectorAll('.note-card, .note, [data-impression]'));
      for (const rawEl of cards) {
        if (!matchesNoteId(rawEl.getAttribute('data-impression'))) continue;
        const scope = rawEl.closest('.note-card, .note') || rawEl;
        const title = String(
          scope.querySelector('.note-card__title, .title, [class*="title"]')?.textContent || ''
        ).trim();
        return { inReview: true, title };
      }
      return { inReview: false };
    })(${JSON.stringify(noteId)})
  `;
}

cli({
  site: 'xiaohongshu',
  name: 'delete-note',
  access: 'write',
  description: '锁屏无感滚动定位并删除小红书已发布笔记 (creator center UI automation)',
  domain: CREATOR_DOMAIN,
  strategy: Strategy.COOKIE,
  navigateBefore: false,
  browser: true,
  args: [
    {
      name: 'note-id',
      required: true,
      positional: true,
      help: '24-character Xiaohongshu note ID',
    },
    {
      name: 'execute',
      type: 'bool',
      default: false,
      help: 'Actually click delete + confirm. Default is dry-run target verification only.',
    },
    {
      name: 'max-scrolls',
      type: 'int',
      default: 120,
      help: 'Maximum incremental scroll steps across the virtual note manager list (1-500)',
    },
    {
      name: 'query',
      type: 'str',
      default: '',
      help: 'Optional title/keyword filter applied in note-manager search box before matching exact 24-hex note-id',
    },
  ],
  columns: ['status', 'note_id', 'title', 'date', 'message'],
  func: withOwnedTabCleanup(async (page, kwargs) => {
    try {
      const noteId = normalizeNoteId(kwargs['note-id']);
      const execute = kwargs.execute === true || kwargs.execute === 'true';
      const maxScrolls = Math.max(1, Math.min(500, Number(kwargs['max-scrolls'] ?? 120) || 120));
      const query = String(kwargs.query ?? '').trim();

      await page.goto(NOTE_MANAGER_URL);
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 2.4 });

      const currentUrl = String(unwrapEvaluateResult(await page.evaluate('() => location.href')) || '');
      assertCreatorLocation(currentUrl);

      // Activate 已发布 tab so only published notes with delete controls are displayed.
      await page.evaluate(`(() => {
        const candidates = Array.from(document.querySelectorAll('[role="tab"], a, button, span, div'));
        for (const el of candidates) {
          if (el.children && el.children.length > 1) continue;
          const text = (el.innerText || el.textContent || '').trim();
          if (text === '已发布' || /^已发布\\s+\\d+$/.test(text)) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              el.click();
              return true;
            }
          }
        }
        return false;
      })()`);
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 1.8 });

      if (query) {
        const searchRes = unwrapEvaluateResult(await page.evaluate(buildApplySearchQueryScript(query)));
        if (!searchRes?.ok) {
          throw new CommandExecutionError(
            `xiaohongshu/delete-note: failed to apply search query (${searchRes?.kind ?? 'unknown'})`,
          );
        }
        await pumpCompositorFrame(page);
        await page.wait({ time: 2.2 });
      }

      let located = null;
      let stagnantRounds = 0;
      let prevScrollSig = '';

      for (let step = 0; step <= maxScrolls; step += 1) {
        await pumpCompositorFrame(page);
        const probe = unwrapEvaluateResult(
          await page.evaluate(buildLocateAndMaybeDeleteScript(noteId, execute)),
        );
        if (probe && probe.ok) {
          located = probe;
          break;
        }
        if (probe && probe.kind === 'no_delete_action') {
          throw new CommandExecutionError(
            `xiaohongshu/delete-note: note ${noteId} (${probe.title || 'untitled'}) found at step ${step}, but no delete control was exposed. DOM: ${probe.htmlSample || 'n/a'}`,
          );
        }
        if (step === maxScrolls) break;

        const scrollRes = unwrapEvaluateResult(await page.evaluate(buildIncrementalScrollScript()));
        await pumpCompositorFrame(page);
        await page.wait({ time: 0.9 });
        const sig = `${scrollRes?.scrollTop ?? 0}:${scrollRes?.scrollHeight ?? 0}`;
        if (sig === prevScrollSig && scrollRes?.atBottom) {
          stagnantRounds += 1;
        } else {
          stagnantRounds = 0;
          prevScrollSig = sig;
        }
        if (stagnantRounds >= 5) break;
      }

      if (!located) {
        // Lightweight read-only check on the 审核中 tab so edit-to-review transitions
        // are distinguished from truly missing notes and trigger a short retry backoff.
        const reviewTabClicked = Boolean(unwrapEvaluateResult(await page.evaluate(`(() => {
          const candidates = Array.from(document.querySelectorAll('[role="tab"], a, button, span, div'));
          for (const el of candidates) {
            if (el.children && el.children.length > 1) continue;
            const text = (el.innerText || el.textContent || '').trim();
            if (text === '审核中' || /^审核中\\s+\\d+$/.test(text)) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                el.click();
                return true;
              }
            }
          }
          return false;
        })()`)));
        if (reviewTabClicked) {
          await page.wait({ time: 1.8 });
          await pumpCompositorFrame(page);
          const reviewProbe = unwrapEvaluateResult(await page.evaluate(buildProbeInReviewScript(noteId)));
          if (reviewProbe?.inReview) {
            const reviewErr = new CommandExecutionError(
              `note_in_review_retry_later: Note ${noteId} (${reviewProbe.title || 'untitled'}) is currently in 审核中 tab and has no web delete control yet.`,
            );
            reviewErr.code = 'note_in_review_retry_later';
            throw reviewErr;
          }
        }
        throw new EmptyResultError(
          'xiaohongshu/delete-note',
          `Note ${noteId} not found in 已发布 list after ${maxScrolls} scroll steps.`,
        );
      }

      if (!execute) {
        return [
          {
            status: 'dry-run',
            note_id: noteId,
            title: located.title || '',
            date: located.date || '',
            message: 'Target note card and delete control verified. Re-run with --execute to delete.',
          },
        ];
      }

      await ensureLockFreePage(page, { force: true });
      let confirmResult = null;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await page.wait({ time: 0.5 });
        await pumpCompositorFrame(page);
        confirmResult = unwrapEvaluateResult(await page.evaluate(buildConfirmModalScript()));
        if (confirmResult?.ok) break;
      }
      if (!confirmResult?.ok) {
        throw new CommandExecutionError(
          `xiaohongshu/delete-note: confirmation modal step failed (${confirmResult?.kind ?? 'unknown'})`,
        );
      }

      let stillPresent = true;
      for (let i = 0; i < 14; i += 1) {
        await page.wait({ time: 0.85 });
        await pumpCompositorFrame(page);
        const present = Boolean(unwrapEvaluateResult(await page.evaluate(buildVerifyGoneScript(noteId))));
        if (!present) {
          stillPresent = false;
          break;
        }
      }
      if (stillPresent) {
        throw new CommandExecutionError(
          `xiaohongshu/delete-note: note ${noteId} still visible after confirmation click; deletion may not have committed.`,
        );
      }

      return [
        {
          status: 'deleted',
          note_id: noteId,
          title: located.title || '',
          date: located.date || '',
          message: 'Delete confirmed and note card disappeared.',
        },
      ];
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CommandExecutionError(`xiaohongshu/delete-note failed: ${err?.message ?? String(err)}`);
    }
  }),
});

export const __test__ = {
  normalizeNoteId,
  buildApplySearchQueryScript,
  buildIncrementalScrollScript,
  buildLocateAndMaybeDeleteScript,
  buildVerifyGoneScript,
  buildProbeInReviewScript,
};
