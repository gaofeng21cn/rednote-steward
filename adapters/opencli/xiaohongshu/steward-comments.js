/**
 * Xiaohongshu Creator Comment Inspection, Live Thread Verification & 2-Factor Guarded Reply Adapter.
 *
 * Uses `owned-tab.mjs` for deterministic tab cleanup and `lockfree.mjs` for macOS lock-screen
 * immunity, enforcing a 2-factor target quote check before typing into `.engage-bar` and live
 * DOM readback before marking any reply receipt as `verified`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

const WEB_DOMAIN = ['www', 'xiaohongshu', 'com'].join('.');
const WEB_ORIGIN = ['https', '://', WEB_DOMAIN].join('');
const NOTIF_URL = `${WEB_ORIGIN}/notification`;

function unwrap(raw) {
  return raw && typeof raw === 'object' && 'data' in raw && 'session' in raw ? raw.data : raw;
}

function parseJsonOrFile(raw, label) {
  const text = String(raw ?? '').trim();
  if (!text) throw new ArgumentError(`${label} is required`);
  try {
    return JSON.parse(text);
  } catch {
    const resolved = path.resolve(text);
    if (fs.existsSync(resolved)) {
      return JSON.parse(fs.readFileSync(resolved, 'utf8'));
    }
    throw new ArgumentError(`${label} must be valid JSON or a readable JSON file path`);
  }
}

function atomicAppendJsonl(filePath, record) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(record)}\n`, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export async function runMentionsAudit(page, kwargs) {
  const maxPages = Math.min(15, Math.max(1, Number(kwargs?.pages || 5)));
  await page.goto(NOTIF_URL);
  await ensureLockFreePage(page, { force: true });
  await page.wait({ time: 2.2 });
  await pumpCompositorFrame(page);

  const payload = unwrap(
    await page.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let pinia = null;
      const probe = (el) => el?.__vue_app__?.config?.globalProperties?.$pinia ?? null;
      for (const el of [document.querySelector("#app"), ...document.querySelectorAll("*")]) {
        pinia = probe(el);
        if (pinia) break;
      }
      if (!pinia || !pinia._s) return { error: "no_pinia" };
      const store = pinia._s.get("notification");
      if (!store) return { error: "no_notification_store" };

      const tabs = Array.from(document.querySelectorAll("div, span, a, button")).filter(
        (el) => /^(评论和@|评论|Mentions)$/.test((el.textContent || "").trim())
      );
      if (tabs[0]) {
        try { tabs[0].click(); } catch {}
        await wait(1100);
      }
      if (typeof store.getNotification === "function") {
        try { await store.getNotification("mentions"); } catch {}
        await wait(1100);
      }

      const readArr = () => {
        const tab = store.notificationMap?.mentions;
        if (Array.isArray(tab?.messageList) && tab.messageList.length) return tab.messageList;
        if (Array.isArray(tab?.messages) && tab.messages.length) return tab.messages;
        if (Array.isArray(tab) && tab.length) return tab;
        if (Array.isArray(store.activeTabMessageList)) return store.activeTabMessageList;
        return [];
      };

      for (let p = 1; p < ${maxPages}; p++) {
        const before = readArr().length;
        window.scrollTo(0, document.body.scrollHeight);
        if (typeof store.loadMore === "function") {
          try { await store.loadMore("mentions"); } catch {}
        } else if (typeof store.getMoreNotification === "function") {
          try { await store.getMoreNotification("mentions"); } catch {}
        } else if (typeof store.getNotification === "function") {
          try { await store.getNotification("mentions", true); } catch {}
        }
        await wait(1200);
        if (readArr().length <= before) break;
      }

      const rawItems = readArr();
      const ownedNoteComments = [];
      for (const it of rawItems) {
        const actionTitle = String(it?.title || it?.actionTitle || "");
        if (!actionTitle.includes("笔记")) continue;
        ownedNoteComments.push({
          notification_id: String(it?.id || ""),
          action: actionTitle,
          timestamp: Number(it?.time || it?.timestamp || 0),
          user_id: String(it?.user_info?.userid || it?.user_info?.id || it?.userInfo?.userid || ""),
          user_nickname: String(it?.user_info?.nickname || it?.userInfo?.nickname || ""),
          comment_id: String(it?.comment_info?.id || it?.commentInfo?.id || ""),
          comment_content: String(it?.comment_info?.content || it?.commentInfo?.content || ""),
          target_comment: String(
            it?.comment_info?.target_comment?.content || it?.commentInfo?.targetComment?.content || ""
          ),
          note_id: String(it?.item_info?.id || it?.itemInfo?.id || ""),
          note_title: String(it?.item_info?.content || it?.itemInfo?.content || "").split("\\n")[0].slice(0, 60),
          note_xsec_token: String(it?.item_info?.xsec_token || it?.itemInfo?.xsecToken || it?.xsec_token || ""),
        });
      }
      return {
        captured_at: new Date().toISOString(),
        raw_mentions_loaded: rawItems.length,
        owned_note_comments_count: ownedNoteComments.length,
        items: ownedNoteComments,
      };
    })()`),
  );
  return payload;
}

export async function runVerifyThreads(page, kwargs) {
  const rawTargets = kwargs['targets-file'] || kwargs.targets;
  const parsed = parseJsonOrFile(rawTargets, '--targets-file');
  const targets = Array.isArray(parsed) ? parsed : (parsed.targets || parsed.items || []);
  const creatorName = String(kwargs['creator-name'] || '').trim();
  const out = [];

  for (const t of targets) {
    const tokenPart = t.xsec_token ? `?xsec_token=${encodeURIComponent(t.xsec_token)}&xsec_source=pc_notice` : '';
    const noteUrl = `${WEB_ORIGIN}/explore/${encodeURIComponent(t.note_id)}${tokenPart}`;
    try {
      await page.goto(noteUrl);
      await ensureLockFreePage(page, { force: true });
      await page.wait({ time: 1.5 });
      await pumpCompositorFrame(page);

      const wantedIds = Array.isArray(t.comment_ids) ? t.comment_ids : [];
      let inspected = null;
      for (let round = 0; round < 10; round++) {
        inspected = unwrap(
          await page.evaluate(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const clean = (el) => (el?.textContent || "").replace(/\\s+/g, " ").trim();
            const cName = ${JSON.stringify(creatorName)};
            const wanted = ${JSON.stringify(wantedIds)};
            const pageOwner = clean(document.querySelector(".author-container .username, .author-wrapper .username"));

            for (let w = 0; w < 6; w++) {
              if (
                document.querySelector(".parent-comment") ||
                /暂无评论|这是一片荒地|还没有评论/.test(document.body?.innerText || "")
              ) break;
              await wait(200);
            }

            const isCreatorSub = (subEl, authorText) => {
              if (cName && authorText.includes(cName)) return true;
              if (pageOwner && authorText === pageOwner) return true;
              const badge = clean(subEl.querySelector(".tag, .author-tag, [class*='author-tag']"));
              return badge === "作者";
            };

            const foundStatuses = {};
            let allFound = true;
            for (const cid of wanted) {
              const el = document.getElementById("comment-" + cid);
              if (!el) {
                allFound = false;
                continue;
              }
              const parentBlock = el.closest(".parent-comment") || el.parentElement;
              const localEx = Array.from(
                (parentBlock || document).querySelectorAll("button, [role='button'], span, div")
              ).filter((node) => {
                const tx = clean(node);
                return tx && tx.length <= 22 && /(展开.*回复|更多回复|共\\d+条回复)/.test(tx);
              });
              for (const ex of localEx.slice(0, 3)) {
                try { ex.click(); } catch {}
              }
              if (localEx.length) await wait(280);

              const targetAuthor = clean(el.querySelector(".author-wrapper .name, .name, .user-name"));
              const targetText = clean(el.querySelector(".content, .note-text"));
              const targetTime = clean(el.querySelector(".date, .time"));

              const subEls = Array.from(
                (parentBlock || document).querySelectorAll(".comment-item-sub, .sub-comment-list .comment-item")
              );
              const creatorReplies = subEls
                .map((sub) => ({
                  el: sub,
                  author: clean(sub.querySelector(".name, .user-name")),
                  text: clean(sub.querySelector(".content, .note-text")),
                }))
                .filter((s) => isCreatorSub(s.el, s.author));
              const repliedToTarget = creatorReplies.some(
                (s) =>
                  !el.classList.contains("comment-item-sub")
                    ? !s.text.startsWith("回复 ") || s.text.startsWith("回复 " + targetAuthor + " :")
                    : s.text.startsWith("回复 " + targetAuthor + " :")
              );
              foundStatuses[cid] = {
                live: true,
                author: targetAuthor,
                text: targetText,
                time: targetTime,
                creator_replied: repliedToTarget,
              };
            }

            const emptyNote = /暂无评论|这是一片荒地|还没有评论/.test(document.body?.innerText || "");
            const securityBlock = /安全限制|访问链接异常|验证码/.test(document.body?.innerText || "");
            if (allFound || emptyNote || securityBlock) {
              return { done: true, securityBlock, foundStatuses };
            }

            const expanders = Array.from(document.querySelectorAll("button, [role='button'], span, div")).filter(
              (node) => {
                const tx = clean(node);
                return tx && tx.length <= 22 && /(展开.*回复|更多回复|共\\d+条回复)/.test(tx);
              }
            );
            let clickedCount = 0;
            for (const ex of expanders.slice(0, 6)) {
              try { ex.click(); clickedCount += 1; } catch {}
            }
            const scroller = document.querySelector(".note-scroller") || document.querySelector(".container");
            let moved = false;
            if (scroller) {
              const before = scroller.scrollTop;
              scroller.scrollBy(0, 650);
              moved = Math.abs(scroller.scrollTop - before) > 2;
            } else {
              const before = window.scrollY;
              window.scrollBy(0, 650);
              moved = Math.abs(window.scrollY - before) > 2;
            }
            return { done: clickedCount === 0 && !moved, securityBlock: false, foundStatuses };
          })()`),
        );
        if (inspected?.done) break;
        await pumpCompositorFrame(page);
        await page.wait({ time: 0.55 });
      }

      out.push({
        note_id: t.note_id,
        note_title: t.note_title,
        security_block: Boolean(inspected?.securityBlock),
        comments: inspected?.foundStatuses || {},
      });
    } catch (err) {
      out.push({
        note_id: t.note_id,
        note_title: t.note_title,
        error: String(err?.message || err),
        comments: {},
      });
    }
  }
  return out;
}

export async function runPostReplies(page, kwargs) {
  const rawPlan = kwargs['plan-file'] || kwargs.plan;
  const planDoc = parseJsonOrFile(rawPlan, '--plan-file');
  const outPath = kwargs['out-file'] ? path.resolve(String(kwargs['out-file'])) : '';
  const creatorName = String(kwargs['creator-name'] || '').trim();
  const onlyLabel = String(kwargs['only-label'] || '').trim();
  const allItems = Array.isArray(planDoc) ? planDoc : (planDoc.items || []);

  const completed = new Set();
  if (outPath && fs.existsSync(outPath)) {
    for (const line of fs.readFileSync(outPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.status === 'verified' || rec.status === 'already_replied') {
          completed.add(rec.label || `${rec.note_id}:${rec.comment_id}`);
        }
      } catch {}
    }
  }

  const keyOf = it => it.label || `${it.note_id}:${it.comment_id}`;
  const items = allItems.filter(it => (!onlyLabel || it.label === onlyLabel) && !completed.has(keyOf(it)));
  const results = [];
  let currentNoteId = null;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const label = keyOf(item);
    if (!item.note_id || !item.comment_id || !String(item.reply_text || '').trim() || !String(item.expected_snippet || '').trim()) {
      throw new ArgumentError(`Reply item "${label}" requires note_id, comment_id, expected_snippet, and reply_text`);
    }
    let receipt;
    try {
      if (currentNoteId !== item.note_id) {
        const tokenPart = item.xsec_token ? `?xsec_token=${encodeURIComponent(item.xsec_token)}&xsec_source=pc_notice` : '';
        const noteUrl = `${WEB_ORIGIN}/explore/${encodeURIComponent(item.note_id)}${tokenPart}`;
        await page.goto(noteUrl);
        await ensureLockFreePage(page, { force: true });
        await page.wait({ time: 2.0 });
        await pumpCompositorFrame(page);
        currentNoteId = item.note_id;
      }

      let locate = null;
      for (let round = 0; round < 14; round++) {
        await ensureLockFreePage(page, { force: true });
        locate = unwrap(
          await page.evaluate(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const clean = (el) => (el?.textContent || "").replace(/\\s+/g, " ").trim();
            const cid = ${JSON.stringify(item.comment_id)};
            const cName = ${JSON.stringify(creatorName)};
            const prefix = ${JSON.stringify(item.reply_text.slice(0, 16))};
            const pageOwner = clean(document.querySelector(".author-container .username, .author-wrapper .username"));
            const isCreator = (subEl, authorText) => {
              if (cName && authorText.includes(cName)) return true;
              if (pageOwner && authorText === pageOwner) return true;
              return clean(subEl.querySelector(".tag, .author-tag, [class*='author-tag']")) === "作者";
            };
            const target = document.getElementById("comment-" + cid);
            if (target) {
              const parentBlock = target.closest(".parent-comment") || target.parentElement;
              const localExpanders = Array.from(
                (parentBlock || document).querySelectorAll("button, [role='button'], span, div")
              ).filter((el) => {
                const t = clean(el);
                return t && t.length <= 22 && /(展开.*回复|更多回复|共\\d+条回复)/.test(t);
              });
              for (const ex of localExpanders.slice(0, 3)) {
                try { ex.click(); } catch {}
              }
              if (localExpanders.length) await wait(360);

              const existingReplies = Array.from(
                (parentBlock || document).querySelectorAll(".comment-item, .comment-item-sub")
              ).map((el) => ({
                el,
                author: clean(el.querySelector(".author-wrapper .name, .name, .user-name")),
                text: clean(el.querySelector(".content, .note-text")),
              }));
              const already = existingReplies.find((r) => isCreator(r.el, r.author) && r.text.includes(prefix));
              const targetAuthor = clean(target.querySelector(".author-wrapper .name, .name, .user-name"));
              return { found: true, already: Boolean(already), targetAuthor };
            }

            const expanders = Array.from(document.querySelectorAll("button, [role='button'], span, div")).filter(
              (el) => {
                const t = clean(el);
                return t && t.length <= 22 && /(展开.*回复|更多回复|共\\d+条回复)/.test(t);
              }
            );
            for (const ex of expanders.slice(0, 6)) {
              try { ex.click(); } catch {}
            }
            const scroller = document.querySelector(".note-scroller") || document.querySelector(".container");
            if (scroller) scroller.scrollBy(0, 650);
            else window.scrollBy(0, 650);
            return {
              found: false,
              securityBlock: /安全限制|访问链接异常|验证码/.test(document.body?.innerText || ""),
            };
          })()`),
        );
        if (locate?.found || locate?.securityBlock) break;
        await pumpCompositorFrame(page);
        await page.wait({ time: 0.65 });
      }

      if (!locate?.found) {
        receipt = {
          label,
          note_id: item.note_id,
          note_title: item.note_title,
          comment_id: item.comment_id,
          status: locate?.securityBlock ? 'security_block' : 'comment_not_found',
          at: new Date().toISOString(),
        };
        atomicAppendJsonl(outPath, receipt);
        results.push(receipt);
        if (locate?.securityBlock) break;
        continue;
      }

      if (locate.already) {
        receipt = {
          label,
          note_id: item.note_id,
          note_title: item.note_title,
          comment_id: item.comment_id,
          target_author: locate.targetAuthor,
          status: 'already_replied',
          at: new Date().toISOString(),
        };
        atomicAppendJsonl(outPath, receipt);
        results.push(receipt);
        continue;
      }

      const postRes = unwrap(
        await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const clean = (el) => (el?.textContent || "").replace(/\\s+/g, " ").trim();
          const cid = ${JSON.stringify(item.comment_id)};
          const cName = ${JSON.stringify(creatorName)};
          const expectedSnippet = ${JSON.stringify(item.expected_snippet)};
          const replyText = ${JSON.stringify(item.reply_text)};
          const prefix = replyText.slice(0, 16);
          const pageOwner = clean(document.querySelector(".author-container .username, .author-wrapper .username"));
          const isCreator = (subEl, authorText) => {
            if (cName && authorText.includes(cName)) return true;
            if (pageOwner && authorText === pageOwner) return true;
            return clean(subEl.querySelector(".tag, .author-tag, [class*='author-tag']")) === "作者";
          };

          const target = document.getElementById("comment-" + cid);
          if (!target) return { ok: false, reason: "target_disappeared" };
          target.scrollIntoView({ block: "center", behavior: "instant" });
          await wait(240);

          const replyBtn =
            target.querySelector(".reply.icon-container, .reply") ||
            Array.from(target.querySelectorAll("span, div, button")).find((el) => clean(el) === "回复");
          if (!replyBtn) return { ok: false, reason: "no_reply_button" };
          replyBtn.click();
          await wait(450);

          const activeBar =
            document.querySelector(".engage-bar.active") || document.querySelector(".engage-bar-container");
          if (!activeBar) return { ok: false, reason: "no_active_engage_bar" };
          const quotedHeader = clean(activeBar.querySelector(".reply-content .reply"));
          const quotedBody = clean(activeBar.querySelector(".reply-content .content"));
          if (!quotedBody.replace(/\\s+/g, "").includes(expectedSnippet.replace(/\\s+/g, ""))) {
            const cancelBtn = Array.from(activeBar.querySelectorAll("button, span, div")).find(
              (el) => clean(el) === "取消"
            );
            if (cancelBtn) try { cancelBtn.click(); } catch {}
            return { ok: false, reason: "target_quote_mismatch", quotedHeader, quotedBody };
          }

          const input = activeBar.querySelector("#content-textarea, [contenteditable='true']");
          if (!input) return { ok: false, reason: "no_contenteditable_input" };
          input.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("delete", false, null);
          const inserted = document.execCommand("insertText", false, replyText);
          if (!inserted || clean(input) !== replyText.replace(/\\s+/g, " ").trim()) {
            input.textContent = replyText;
            input.dispatchEvent(
              new InputEvent("input", { bubbles: true, data: replyText, inputType: "insertText" })
            );
          }
          await wait(420);

          const submitBtn = Array.from(activeBar.querySelectorAll("button, .submit")).find(
            (el) => clean(el) === "发送"
          );
          if (!submitBtn) return { ok: false, reason: "no_submit_button" };
          if (submitBtn.disabled || submitBtn.classList.contains("disabled")) {
            return { ok: false, reason: "submit_disabled" };
          }

          let commentApiResponse = null;
          const recordApiPayload = (rawBody) => {
            try {
              const parsed = JSON.parse(String(rawBody || ""));
              if (parsed && typeof parsed === "object" && ("code" in parsed || "success" in parsed)) {
                commentApiResponse = parsed;
              }
            } catch {}
          };
          const origFetch = window.fetch;
          const origXhrOpen = XMLHttpRequest.prototype.open;
          const origXhrSend = XMLHttpRequest.prototype.send;
          window.fetch = async (...args) => {
            const res = await origFetch(...args);
            try {
              const u = String(args[0]?.url || args[0] || "");
              if (u.includes("/comment/post")) {
                recordApiPayload(await res.clone().text());
              }
            } catch {}
            return res;
          };
          XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this.__stewardCommentUrl = String(url || "");
            return origXhrOpen.call(this, method, url, ...rest);
          };
          XMLHttpRequest.prototype.send = function(...rest) {
            if ((this.__stewardCommentUrl || "").includes("/comment/post")) {
              this.addEventListener("load", () => recordApiPayload(this.responseText));
            }
            return origXhrSend.apply(this, rest);
          };

          const collectToasts = () =>
            Array.from(
              document.querySelectorAll(
                ".reds-toast, [class*='toast'], .d-toast, .el-message, [role='alert']"
              )
            )
              .map((el) => clean(el))
              .filter((t) => t && t.length <= 160);

          try {
            submitBtn.click();

            const parentBlock = target.closest(".parent-comment") || document;
            for (let i = 0; i < 16; i++) {
              await wait(480);
              if (
                commentApiResponse &&
                (commentApiResponse.success === false ||
                  (typeof commentApiResponse.code === "number" && commentApiResponse.code !== 0))
              ) {
                const apiCode = commentApiResponse.code ?? null;
                const apiMsg = String(commentApiResponse.msg || "").trim();
                const toasts = collectToasts();
                const muted =
                  apiCode === 10001 || /禁言|限制评论|处罚|违反社区规范/.test(apiMsg);
                return {
                  ok: false,
                  reason: muted ? "comment_muted" : "api_rejected",
                  apiCode,
                  apiMsg,
                  toastText: toasts[0] || "",
                  quotedHeader,
                };
              }
              const replies = Array.from(parentBlock.querySelectorAll(".comment-item, .comment-item-sub")).map(
                (el) => ({
                  el,
                  id: el.id || "",
                  author: clean(el.querySelector(".author-wrapper .name, .name, .user-name")),
                  text: clean(el.querySelector(".content, .note-text")),
                })
              );
              const hit = replies.find((r) => isCreator(r.el, r.author) && r.text.includes(prefix));
              if (hit) {
                return {
                  ok: true,
                  quotedHeader,
                  replyCommentId: hit.id,
                  readbackAuthor: hit.author,
                  readbackPreview: hit.text.slice(0, 36),
                };
              }
            }
            const toasts = collectToasts();
            return {
              ok: false,
              reason: "readback_timeout_after_click",
              toastText: toasts[0] || "",
              quotedHeader,
            };
          } finally {
            window.fetch = origFetch;
            XMLHttpRequest.prototype.open = origXhrOpen;
            XMLHttpRequest.prototype.send = origXhrSend;
          }
        })()`),
      );

      await pumpCompositorFrame(page);
      const receiptStatus = postRes?.ok
        ? 'verified'
        : (postRes?.reason === 'comment_muted' ? 'comment_muted' : 'failed');
      receipt = {
        label,
        note_id: item.note_id,
        note_title: item.note_title,
        comment_id: item.comment_id,
        target_author: locate.targetAuthor,
        status: receiptStatus,
        detail: postRes,
        at: new Date().toISOString(),
      };
    } catch (err) {
      receipt = {
        label,
        note_id: item.note_id,
        note_title: item.note_title,
        comment_id: item.comment_id,
        status: 'failed',
        error: String(err?.message || err),
        at: new Date().toISOString(),
      };
    }

    atomicAppendJsonl(outPath, receipt);
    results.push(receipt);

    if (
      receipt.status === 'security_block' ||
      receipt.status === 'comment_muted' ||
      String(receipt.detail?.reason || '').includes('security')
    ) {
      break;
    }

    if (idx + 1 < items.length) {
      await page.wait({ time: 4.5 + Math.random() * 2.5 });
    }
  }
  return results;
}

export async function runStewardComments(page, kwargs) {
  const action = String(kwargs.action || 'mentions').trim().toLowerCase();
  if (action === 'mentions') return [await runMentionsAudit(page, kwargs)];
  if (action === 'verify') return [{ action: 'verify', notes: await runVerifyThreads(page, kwargs) }];
  if (action === 'reply') {
    const receipts = await runPostReplies(page, kwargs);
    return [{
      action: 'reply',
      ok: receipts.every(r => ['verified', 'already_replied'].includes(r.status)),
      total: receipts.length,
      verified: receipts.filter(r => r.status === 'verified').length,
      alreadyReplied: receipts.filter(r => r.status === 'already_replied').length,
      failed: receipts.filter(r => !['verified', 'already_replied'].includes(r.status)).length,
      receipts,
    }];
  }
  throw new ArgumentError(`Unsupported steward-comments action "${action}"; expected mentions, verify or reply`);
}

cli({
  site: 'xiaohongshu',
  name: 'steward-comments',
  description: 'Audit incoming comment notifications, verify live comment threads, and post 2-factor guarded replies',
  access: 'write',
  domain: WEB_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'action', positional: true, default: 'mentions', help: 'Action: mentions, verify, or reply' },
    { name: 'pages', type: 'int', default: 5, help: 'Pagination scroll rounds for mentions (1-15)' },
    { name: 'targets-file', default: '', help: 'JSON or file path of candidate notes/comments for verify' },
    { name: 'plan-file', default: '', help: 'JSON or file path of validated reply plan for reply' },
    { name: 'out-file', default: '', help: 'Optional JSONL receipts path for reply' },
    { name: 'creator-name', default: '', help: 'Optional creator display name substring for reply attribution' },
    { name: 'only-label', default: '', help: 'Optional single item label filter for reply' },
  ],
  columns: ['action', 'ok', 'captured_at', 'raw_mentions_loaded', 'owned_note_comments_count', 'items', 'notes', 'total', 'verified', 'alreadyReplied', 'failed', 'receipts'],
  func: withOwnedTabCleanup(runStewardComments),
});

cli({
  site: 'xiaohongshu',
  name: 'steward-mentions-audit',
  description: 'Read-only audit of incoming comment notifications on owned notes',
  access: 'read',
  domain: WEB_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [{ name: 'pages', type: 'int', default: 5, help: 'Pagination scroll rounds (1-15)' }],
  func: withOwnedTabCleanup(runMentionsAudit),
});

cli({
  site: 'xiaohongshu',
  name: 'steward-verify-threads',
  description: 'Read-only batch live DOM verification of candidate comments and creator reply state',
  access: 'read',
  domain: WEB_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'targets-file', type: 'string', required: true, help: 'Path to JSON list of candidate notes/comments' },
    { name: 'creator-name', type: 'string', default: '', help: 'Optional creator nickname substring' },
  ],
  func: withOwnedTabCleanup(runVerifyThreads),
});

cli({
  site: 'xiaohongshu',
  name: 'steward-post-replies',
  description: 'Guarded, idempotent comment reply dispatcher with 2-factor target check and live DOM readback',
  access: 'write',
  domain: WEB_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'plan-file', type: 'string', required: true, help: 'Validated reply plan JSON' },
    { name: 'out-file', type: 'string', required: true, help: 'JSONL receipts output path' },
    { name: 'creator-name', type: 'string', default: '', help: 'Optional creator nickname substring' },
    { name: 'only-label', type: 'string', default: '', help: 'Optional single item label filter' },
  ],
  func: withOwnedTabCleanup(runPostReplies),
});
