/**
 * Xiaohongshu published-note editor.
 *
 * Strategy note:
 * - Strategy: UI_SELECTOR
 * - Contract: visible-ui
 * - Auth: existing Chrome session on creator.xiaohongshu.com
 * - Evidence: the edit page exposes title/body/topic/image controls and the
 *   platform's xhs-publish-btn component performs the update.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { emitProgress } from '../../../src/lib/progress.mjs';
import {
  SEMANTIC_BODY_SELECTOR,
  SEMANTIC_TITLE_SELECTOR,
  captureDomDriftSnapshot,
} from '../../../src/lib/resilience.mjs';
import { hydrateOriginalStatementPermission } from './declarations.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { assertCreatorLocation, detectSecurityRateLimitUrl } from './page-check.mjs';
import {
  ArgumentError,
  CliError,
  CommandExecutionError,
  TimeoutError,
} from '@jackwener/opencli/errors';

const CREATOR_ORIGIN = 'https://creator.xiaohongshu.com';
const EDIT_PATH = '/publish/update';
const SUCCESS_PATH = '/publish/editSuccess';
const TITLE_SELECTOR = SEMANTIC_TITLE_SELECTOR;
const BODY_SELECTOR = SEMANTIC_BODY_SELECTOR;
const IMAGE_INPUT_SELECTOR = [
  'input[type="file"][accept*="image"]',
  'input[type="file"][accept*=".jpg"]',
  'input[type="file"][accept*=".jpeg"]',
  'input[type="file"][accept*=".png"]',
  'input[type="file"][accept*=".webp"]',
].join(',');
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);
const IMAGE_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};
const PUBLISH_METHOD_NAMES = ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish'];

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

function normalizeForComparison(value) {
  return normalizeText(value).replace(/\s+/g, '');
}

function parseList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim().replace(/^#/, ''))
    .filter(Boolean);
}

function parseImagePaths(value) {
  const text = String(value ?? '').trim();
  if (!text.startsWith('[')) return parseList(text);
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
      throw new Error('image paths must be a JSON string array');
    }
    return parsed.map(item => item.trim()).filter(Boolean);
  } catch (error) {
    throw new ArgumentError(`images must be a JSON string array or comma-separated paths: ${error.message}`);
  }
}

function validateNoteId(value) {
  const noteId = String(value ?? '').trim();
  if (!/^[a-f0-9]{24}$/i.test(noteId)) {
    throw new ArgumentError('note-id must be the 24-character Xiaohongshu note ID');
  }
  return noteId;
}

function validateTitle(value) {
  const title = String(value ?? '').trim();
  if (!title) throw new ArgumentError('title is required');
  if ([...title].length > 20) {
    throw new ArgumentError(`title is ${[...title].length} characters; maximum is 20`);
  }
  return title;
}

function validateBody(value) {
  const body = String(value ?? '').trim();
  // Existing photo notes can have a title and topics without a prose caption.
  if ([...body].length > 1000) {
    throw new ArgumentError(`content is ${[...body].length} characters; maximum is 1000`);
  }
  return body;
}

function validateTopics(value) {
  const topics = [...new Set(parseList(value))];
  if (topics.length > 10) throw new ArgumentError('at most 10 topics are supported');
  return topics;
}

function validateImages(value) {
  const images = parseImagePaths(value).map((item) => path.resolve(item));
  if (images.length > 18) throw new ArgumentError('at most 18 images are supported');
  for (const image of images) {
    if (!fs.existsSync(image)) throw new ArgumentError(`image not found: ${image}`);
    if (!IMAGE_EXTENSIONS.has(path.extname(image).toLowerCase())) {
      throw new ArgumentError(`unsupported image format: ${image}`);
    }
  }
  return images;
}

function validateVideo(value) {
  if (!value) return null;
  const video = path.resolve(String(value));
  if (!fs.existsSync(video) || !fs.statSync(video).isFile() || !fs.statSync(video).size) {
    throw new ArgumentError(`video not found or empty: ${video}`);
  }
  if (!VIDEO_EXTENSIONS.has(path.extname(video).toLowerCase())) {
    throw new ArgumentError(`unsupported video format: ${video}`);
  }
  return video;
}

function editUrl(noteId, noteType = 'normal') {
  return `${CREATOR_ORIGIN}${EDIT_PATH}?id=${encodeURIComponent(noteId)}&noteType=${encodeURIComponent(noteType)}`;
}

async function waitFor(page, predicate, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pumpCompositorFrame(page);
    await page.wait({ time: intervalMs / 1000 });
  }
  throw new TimeoutError(label, Math.ceil(timeoutMs / 1000));
}

const DELETED_NOTE_TOAST_SOURCE =
  '此笔记原稿不存在|笔记原稿不存在|原稿不存在.{0,12}必须重新发布|原稿已不存在|原稿已删除|' +
  '此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|原笔记.{0,8}不可用.{0,12}重新创建|code=-9129|' +
  '原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|' +
  '笔记不存在(?:或已删除)?|(?:该|此)笔记不存在';
const SECURITY_RATE_LIMIT_TEXT_SOURCE =
  'error_code=300013|(?<![0-9])300013(?![0-9])|由于安全限制|安全限制|检测到异常访问|访问频次异常';
const NOTE_EDIT_CAP_100024_SOURCE =
  'code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改';

function throwIfSecurityRateLimitUrl(href) {
  const rateLimit = detectSecurityRateLimitUrl(href);
  if (!rateLimit) return;
  throw new CliError(
    'SECURITY_RATE_LIMIT_300013',
    `security_rate_limit_300013: Xiaohongshu security rate-limit (code=${rateLimit.code}${rateLimit.errorMsg ? `, ${rateLimit.errorMsg}` : ''}) at ${new URL(rateLimit.url).origin}${new URL(rateLimit.url).pathname}`,
    'Pause this account for security cooldown before retrying.',
    78,
  );
}

async function waitForEditor(page) {
  await ensureLockFreePage(page);
  try {
    await waitFor(
      page,
      async () => {
        const probe = await page.evaluate(
          `((titleSelector, deletedSource, securitySource) => {
            const curHref = typeof location !== 'undefined' ? String(location.href || '') : '';
            if (/website-login\\/error/i.test(curHref) || /(?:[?&])error_code=300013(?:&|$)/i.test(curHref)) {
              return { securityRateLimitUrl: curHref };
            }
            const title = Array.from(document.querySelectorAll(titleSelector)).find((el) => el.offsetParent !== null);
            if (title) return title ? 'ready' : '';
            const deletedRe = new RegExp(deletedSource);
            const securityRe = new RegExp(securitySource);
            const collectTexts = (root, out) => {
              if (!root || typeof root.querySelectorAll !== 'function') return;
              for (const el of Array.from(root.querySelectorAll('[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], [class*="empty"], .d-message, .d-toast'))) {
                if (el.closest?.('.tiptap, .ProseMirror')) continue;
                const t = String(el.innerText || el.textContent || '').trim();
                if (t && t.length < 160) out.push(t);
              }
              for (const host of Array.from(root.querySelectorAll('*'))) {
                if (host.shadowRoot) collectTexts(host.shadowRoot, out);
              }
            };
            const texts = [];
            if (typeof document !== 'undefined') {
              collectTexts(document, texts);
              if (document.body && typeof document.body.innerText === 'string') {
                const editorTexts = new Set(
                  Array.from(typeof document.body.querySelectorAll === 'function' ? document.body.querySelectorAll('.tiptap, .ProseMirror, [contenteditable="true"]') : [])
                    .flatMap((ed) => String(ed.innerText || ed.textContent || '').split(String.fromCharCode(10)))
                    .map((s) => s.trim())
                    .filter(Boolean),
                );
                for (const line of document.body.innerText.split(String.fromCharCode(10))) {
                  const t = line.trim();
                  if (t && t.length < 160 && !editorTexts.has(t)) texts.push(t);
                }
              }
            }
            const secHit = texts.find((t) => securityRe.test(t));
            if (secHit) return { securityRateLimitText: secHit, url: curHref };
            const hit = texts.find((t) => deletedRe.test(t));
            if (hit) return { deletedToast: hit };
            if (curHref) {
              try {
                const parsed = new URL(curHref);
                if (/(?:^|\\/)(captcha|verify|verification|risk-control|security-check)(?:\\/|$)/i.test(parsed.pathname)) {
                  return { verificationUrl: curHref };
                }
              } catch {}
            }
            return '';
          })(${JSON.stringify(TITLE_SELECTOR)}, ${JSON.stringify(DELETED_NOTE_TOAST_SOURCE)}, ${JSON.stringify(SECURITY_RATE_LIMIT_TEXT_SOURCE)})`,
        );
        if (probe && typeof probe === 'object' && probe.securityRateLimitUrl) {
          throwIfSecurityRateLimitUrl(probe.securityRateLimitUrl);
          throw new CliError(
            'SECURITY_RATE_LIMIT_300013',
            `security_rate_limit_300013: Xiaohongshu redirected to security rate-limit (${probe.securityRateLimitUrl})`,
            'Pause this account for security cooldown before retrying.',
            78,
          );
        }
        if (probe && typeof probe === 'object' && probe.securityRateLimitText) {
          throw new CliError(
            'SECURITY_RATE_LIMIT_300013',
            `security_rate_limit_300013: ${probe.securityRateLimitText}`,
            'Pause this account for security cooldown before retrying.',
            78,
          );
        }
        if (probe && typeof probe === 'object' && probe.verificationUrl) {
          throw new CliError(
            'VERIFICATION_REQUIRED',
            `Xiaohongshu requires account verification: ${probe.verificationUrl}`,
            'Complete the visible platform verification, then inspect the current task before continuing.',
            77,
          );
        }
        if (probe && typeof probe === 'object' && probe.deletedToast) {
          const err = new CommandExecutionError(
            `deleted_manuscript_requires_republish: ${probe.deletedToast} — Original note or backing manuscript was deleted on Xiaohongshu; publish a fresh replacement note (kind: "publish", replacesNoteId) and run catalog consolidate`,
          );
          err.code = 'deleted_manuscript_requires_republish';
          throw err;
        }
        return Boolean(probe);
      },
      60000,
      500,
      'Xiaohongshu note editor',
    );
  } catch (error) {
    if (!['deleted_manuscript_requires_republish', 'SECURITY_RATE_LIMIT_300013', 'VERIFICATION_REQUIRED', 'AUTH_REQUIRED'].includes(error?.code)) {
      await captureDomDriftSnapshot(page, {
        workspaceDir: process.env.REDNOTE_STEWARD_WORKSPACE || null,
        reason: 'waitForEditor_timeout',
      });
    }
    throw error;
  }
}

function readHrefSafe(page) {
  return Promise.resolve().then(() => page.evaluate('String(location.href || "")')).then(String, () => '');
}

async function openEditor(page, noteId, noteType = 'normal') {
  const targetUrl = editUrl(noteId, noteType);
  let spaRouted = false;
  if (typeof page?.cdp === 'function') {
    try {
      const origin = new URL(targetUrl).origin;
      const hasBoundPage = typeof page?.getActivePage !== 'function' || Boolean(page.getActivePage());
      const curHref = hasBoundPage ? await readHrefSafe(page) : '';
      throwIfSecurityRateLimitUrl(curHref);
      if (!curHref.startsWith(origin)) {
        await page.goto(`${origin}/publish/publish?source=official`);
        await ensureLockFreePage(page);
        await page.wait({ time: 2.0 });
        throwIfSecurityRateLimitUrl(await readHrefSafe(page));
      }
      await hydrateOriginalStatementPermission(page);
      throwIfSecurityRateLimitUrl(await readHrefSafe(page));
      const sameTarget = Boolean(await page.evaluate(`((editPath, id) => {
        try {
          const u = new URL(String(location.href || ''));
          return u.pathname === editPath && u.searchParams.get('id') === id;
        } catch {
          return false;
        }
      })(${JSON.stringify(EDIT_PATH)}, ${JSON.stringify(noteId)})`).catch(() => false));
      if (sameTarget) {
        await page.evaluate(`(async () => {
          const appEl = document.querySelector('#app') || document.querySelector('#web') || document.body?.firstElementChild;
          const router = appEl?.__vue_app__?.config?.globalProperties?.$router;
          if (router && typeof router.replace === 'function') {
            await router.replace({ path: '/publish/publish', query: { source: 'official' } });
          }
          return true;
        })()`).catch(() => {});
        await page.wait({ time: 0.25 });
      }
      const pushed = Boolean(await page.evaluate(`(async (editPath, id, nType) => {
        const appEl = document.querySelector('#app') || document.querySelector('#web') || document.body?.firstElementChild;
        const router = appEl?.__vue_app__?.config?.globalProperties?.$router;
        if (!router || typeof router.push !== 'function') return false;
        await router.push({ path: editPath, query: { id, noteType: nType } });
        return true;
      })(${JSON.stringify(EDIT_PATH)}, ${JSON.stringify(noteId)}, ${JSON.stringify(noteType)})`));
      if (pushed) {
        await page.wait({ time: 0.25 });
        const afterHref = await readHrefSafe(page);
        throwIfSecurityRateLimitUrl(afterHref);
        try {
          const u = new URL(afterHref);
          spaRouted = u.origin === origin && u.pathname === EDIT_PATH && u.searchParams.get('id') === noteId;
        } catch {
          spaRouted = false;
        }
      }
    } catch (error) {
      if (error?.code === 'SECURITY_RATE_LIMIT_300013') throw error;
      spaRouted = false;
    }
  }
  if (!spaRouted) {
    await page.goto(targetUrl);
    throwIfSecurityRateLimitUrl(await readHrefSafe(page));
  }
  await ensureLockFreePage(page);
  await waitForEditor(page);
  const currentUrl = String(await page.evaluate('location.href'));
  assertCreatorLocation(currentUrl);
  if (!currentUrl.includes(noteId)) {
    throw new CommandExecutionError(
      `The creator center did not open note ${noteId}`,
      'Confirm the note exists, is visible to this account, and the Chrome login session is current.',
    );
  }
}

async function readEditor(page) {
  return await page.evaluate(
    `((titleSelector, bodySelector) => {
      const titleEl = Array.from(document.querySelectorAll(titleSelector)).find((el) => el.offsetParent !== null);
      const bodyEl = Array.from(document.querySelectorAll(bodySelector)).find((el) => el.offsetParent !== null);
      if (!titleEl || !bodyEl) return null;

      const paragraphs = Array.from(bodyEl.querySelectorAll(':scope > p'))
        .map((paragraph) => {
          const copy = paragraph.cloneNode(true);
          copy.querySelectorAll('a.tiptap-topic').forEach((topic) => topic.remove());
          return (copy.innerText || copy.textContent || '').replace(/\u00a0/g, ' ').trim();
        })
        .filter(Boolean);

      const topics = Array.from(bodyEl.querySelectorAll('a.tiptap-topic'))
        .map((topic) => {
          const raw = topic.getAttribute('data-topic');
          if (!raw) return null;
          try {
            const parsed = JSON.parse(raw);
            return { id: parsed.id || '', name: parsed.name || '' };
          } catch {
            return null;
          }
        })
        .filter((topic) => topic && topic.name);

      return {
        url: String(location.href),
        title: String(titleEl.value || titleEl.innerText || titleEl.textContent || ''),
        body: String(paragraphs.join('\\n\\n')),
        topics: topics.map((topic) => ({ id: String(topic.id), name: String(topic.name) })),
        imageCount: Number(document.querySelectorAll('.img-container').length),
        images: Array.from(document.querySelectorAll('.img-container')).map((container, index) => ({
          order: index + 1,
          url: String(container.querySelector('img')?.currentSrc || container.querySelector('img')?.src || ''),
        })),
        videoPresent: Boolean((() => {
          const element = document.querySelector('video');
          return element?.currentSrc || element?.src || element?.querySelector('source')?.src || '';
        })()),
        mediaType: (() => {
          const element = document.querySelector('video');
          if (element?.currentSrc || element?.src || element?.querySelector('source')?.src) return 'video';
          return document.querySelector('.img-container') ? 'image' : 'unknown';
        })(),
        video: (() => {
          const element = document.querySelector('video');
          if (!element) return null;
          return { src: String(element.currentSrc || element.src || element.querySelector('source')?.src || ''),
            duration: Number.isFinite(element.duration) ? element.duration : null };
        })(),
        cover: (() => {
          const preview = document.querySelector(
            '.cover-plugin-preview .default[style*="background-image"], ' +
            '.cover-plugin-preview [style*="background-image"]'
          );
          const match = String(preview?.style?.backgroundImage || '')
            .match(/^url\\(["']?(.*?)["']?\\)$/);
          if (match?.[1]) return { url: match[1] };
          const element = Array.from(document.querySelectorAll('.cover-plugin-preview img'))
            .find(img => !String(img.src || '').startsWith('data:'));
          return element ? { url: String(element.currentSrc || element.src || '') } : null;
        })(),
      };
    })(${JSON.stringify(TITLE_SELECTOR)}, ${JSON.stringify(BODY_SELECTOR)})`,
  );
}

async function fillTitle(page, title) {
  const result = await page.fillText(TITLE_SELECTOR, title);
  if (!result?.filled || !result?.verified || result.actual !== title) {
    throw new CommandExecutionError(
      `Could not set the title (expected ${JSON.stringify(title)}, got ${JSON.stringify(result?.actual ?? '')})`,
    );
  }
}

async function fillBody(page, body) {
  const prepared = await page.evaluate(
    `(selector => {
      const editor = Array.from(document.querySelectorAll(selector)).find((el) => el.offsetParent !== null);
      return editor ? 'found' : '';
    })(${JSON.stringify(BODY_SELECTOR)})`,
  );
  if (!prepared) throw new CommandExecutionError('Could not focus the note body editor');
  const filled = await page.fillText(BODY_SELECTOR, body);
  if (!filled?.filled) {
    throw new CommandExecutionError('The body editor did not accept the replacement text');
  }
  const actual = String(filled.actual ?? '');
  if (normalizeForComparison(actual) !== normalizeForComparison(body)) {

    throw new CommandExecutionError(
      `Could not set the body. Expected ${normalizeForComparison(body).length} characters, got ${normalizeForComparison(actual).length}. `,
    );
  }
}

async function focusBodyEnd(page, { reuseTrailingEmpty = false } = {}) {
  const focused = await page.evaluate(
    `((selector, reuseTrailingEmpty) => {
      const editor = Array.from(document.querySelectorAll(selector)).find((el) => el.offsetParent !== null);
      if (!editor) return false;
      const paragraphs = editor.querySelectorAll(':scope > p');
      if (reuseTrailingEmpty && paragraphs.length > 0) {
        const lastP = paragraphs[paragraphs.length - 1];
        const cleanText = String(lastP.textContent || '').replace(/[\\u200b-\\u200d\\ufeff\\u00a0\\s]+/g, '');
        const hasChip = typeof lastP.querySelector === 'function' && Boolean(lastP.querySelector('a.tiptap-topic'));
        if (!cleanText && !hasChip) {
          editor.focus();
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(lastP);
          range.collapse(false);
          selection?.removeAllRanges();
          selection?.addRange(range);
          return { paragraphCount: Math.max(0, paragraphs.length - 1), reusedEmpty: true };
        }
      }
      editor.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      return paragraphs.length;
    })(${JSON.stringify(BODY_SELECTOR)}, ${JSON.stringify(Boolean(reuseTrailingEmpty))})`,
  );
  if (focused && typeof focused === 'object' && Number.isInteger(focused.paragraphCount)) {
    return focused;
  }
  if (!Number.isInteger(focused)) throw new CommandExecutionError('Could not focus the end of the note body');
  return { paragraphCount: focused, reusedEmpty: false };
}

async function discardTopicQuery(page, paragraphCount, topic) {
  await page.pressKey('Escape');
  const scriptFor = (allowDomFallback) => `((selector, paragraphCount, topic, allowDomFallback) => {
    const editor = Array.from(document.querySelectorAll(selector))
      .find((element) => element.offsetParent !== null);
    if (!editor) return 'unknown';
    const paragraphs = editor.querySelectorAll(':scope > p');
    const stripInvis = (s) => String(s || '').replace(/[\\u200b-\\u200d\\ufeff\\u00a0]/g, '');
    const escapeRe = (s) => String(s || '').replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    const INVIS = '[\\\\u200b-\\\\u200d\\\\ufeff\\\\u00a0\\\\s]*';
    const normTopic = stripInvis(topic).replace(/^#/, '').replace(/\\s+/g, '');
    const topicSuffixRe = normTopic
      ? new RegExp('#' + INVIS + normTopic.split('').map(escapeRe).join(INVIS) + INVIS + '$')
      : null;
    const hashSuffixRe = new RegExp('#' + INVIS + '$');
    const matchSuffix = (str) => {
      const s = String(str || '');
      if (topicSuffixRe) {
        const m = topicSuffixRe.exec(s);
        if (m) return m.index;
      }
      const h = hashSuffixRe.exec(s);
      return h ? h.index : -1;
    };
    const matchWholeQuery = (str) => {
      const cleaned = stripInvis(str).replace(/\\s+/g, '');
      if (!cleaned) return true;
      if (cleaned === '#') return true;
      if (normTopic && (cleaned === '#' + normTopic || cleaned === normTopic)) return true;
      return false;
    };
    const isTopicChip = (node) => Boolean(
      node && node.nodeType === 1 && (
        (typeof node.matches === 'function' && node.matches('a.tiptap-topic'))
        || (String(node.tagName || '').toUpperCase() === 'A' && String(node.className || '').includes('tiptap-topic'))
      )
    );
    const hasTopicChip = (el) => Boolean(
      el && typeof el.querySelector === 'function' && el.querySelector('a.tiptap-topic')
    );
    const dispatchDeleteInput = () => {
      if (typeof editor.dispatchEvent === 'function' && typeof InputEvent === 'function') {
        try {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        } catch {}
      }
    };
    const tryExecDelete = () => {
      if (typeof document.execCommand !== 'function') return false;
      try {
        return Boolean(document.execCommand('delete', false, null));
      } catch {
        return false;
      }
    };
    const trailingNonChipText = (el) => {
      if (!el) return '';
      if (!el.childNodes) return String(el.textContent || '');
      const kids = Array.from(el.childNodes);
      const parts = [];
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const n = kids[i];
        if (!n) continue;
        if (isTopicChip(n)) break;
        if (n.nodeType === 1 && typeof n.querySelector === 'function' && n.querySelector('a.tiptap-topic')) break;
        parts.unshift(String(n.nodeType === 3 ? (n.nodeValue ?? '') : (n.textContent || '')));
      }
      return parts.join('');
    };
    const selectAndDeleteNode = (targetNode, startOffset, endOffset, isWholeNode) => {
      editor.focus();
      const selection = window.getSelection();
      if (!selection) return 'unknown';
      const range = document.createRange();
      if (!isWholeNode && typeof range.setStart === 'function' && typeof range.setEnd === 'function') {
        range.setStart(targetNode, startOffset);
        range.setEnd(targetNode, endOffset);
      } else if (isWholeNode && typeof range.selectNode === 'function') {
        range.selectNode(targetNode);
      } else {
        range.selectNodeContents(targetNode);
      }
      selection.removeAllRanges();
      selection.addRange(range);
      if (tryExecDelete()) {
        if (targetNode.isConnected === false) return 'empty';
        if (isWholeNode && !stripInvis(targetNode.textContent || '').trim()) return 'empty';
        if (!isWholeNode && targetNode.nodeType === 3 && String(targetNode.nodeValue ?? '').length <= startOffset) return 'empty';
      }
      if (allowDomFallback) {
        if (isWholeNode) {
          if (typeof targetNode.remove === 'function') {
            targetNode.remove();
          } else if (targetNode.parentNode && typeof targetNode.parentNode.removeChild === 'function') {
            targetNode.parentNode.removeChild(targetNode);
          } else if (targetNode.nodeType === 3) {
            targetNode.nodeValue = '';
          } else {
            targetNode.textContent = '';
          }
        } else if (targetNode.nodeType === 3) {
          if (typeof targetNode.deleteData === 'function') {
            targetNode.deleteData(startOffset, endOffset - startOffset);
          } else {
            targetNode.nodeValue = String(targetNode.nodeValue ?? '').slice(0, startOffset);
          }
        }
        dispatchDeleteInput();
        return 'empty';
      }
      return 'selected';
    };
    const scrubParagraphTail = (targetP) => {
      const children = targetP.childNodes ? Array.from(targetP.childNodes) : null;
      if (!children) {
        if (hasTopicChip(targetP)) return 'empty';
        const full = String(targetP.textContent || '');
        const idx = matchSuffix(full);
        if (idx < 0) return 'empty';
        if (allowDomFallback) {
          targetP.textContent = full.slice(0, idx);
          dispatchDeleteInput();
          return 'empty';
        }
        editor.focus();
        const selection = window.getSelection();
        if (!selection) return 'unknown';
        const range = document.createRange();
        range.selectNodeContents(targetP);
        selection.removeAllRanges();
        selection.addRange(range);
        return 'selected';
      }
      let container = targetP;
      while (container) {
        const kids = container.childNodes ? Array.from(container.childNodes) : [];
        let tailNode = null;
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          const node = kids[i];
          if (!node) continue;
          if (node.nodeType === 1 && String(node.tagName || '').toUpperCase() === 'BR') continue;
          if (node.nodeType === 3 && !stripInvis(node.nodeValue ?? '').trim()) continue;
          if (node.nodeType === 1 && !isTopicChip(node) && !hasTopicChip(node) && !stripInvis(node.textContent || '').trim()) continue;
          tailNode = node;
          break;
        }
        if (!tailNode || isTopicChip(tailNode)) return 'empty';
        if (tailNode.nodeType === 3) {
          const textVal = String(tailNode.nodeValue ?? '');
          const matchStart = matchSuffix(textVal);
          if (matchStart < 0) return 'empty';
          const status = selectAndDeleteNode(tailNode, matchStart, textVal.length, false);
          if (status === 'empty' && matchSuffix(trailingNonChipText(targetP)) >= 0) {
            return allowDomFallback ? 'empty' : 'selected';
          }
          return status;
        }
        if (tailNode.nodeType === 1) {
          if (hasTopicChip(tailNode)) {
            container = tailNode;
            continue;
          }
          const rawElText = String(tailNode.textContent || '');
          if (matchWholeQuery(rawElText)) {
            const status = selectAndDeleteNode(tailNode, 0, 0, true);
            if (status === 'empty' && matchSuffix(trailingNonChipText(targetP)) >= 0) {
              return allowDomFallback ? 'empty' : 'selected';
            }
            return status;
          }
          if (matchSuffix(rawElText) >= 0) {
            container = tailNode;
            continue;
          }
        }
        return 'empty';
      }
      return 'empty';
    };

    if (paragraphs.length > paragraphCount) {
      const extraStart = paragraphs.length === paragraphCount + 1 ? paragraphCount : paragraphCount;
      let sawUnknown = false;
      for (let i = paragraphs.length - 1; i >= extraStart; i -= 1) {
        const paragraph = paragraphs[i];
        if (!paragraph) continue;
        if (hasTopicChip(paragraph)) {
          sawUnknown = true;
          continue;
        }
        const rawTxt = String(paragraph.textContent || '');
        const cleaned = stripInvis(rawTxt).replace(/^#/, '').trim();
        if (!cleaned) continue;
        if (matchWholeQuery(rawTxt) || (normTopic && cleaned === normTopic)) {
          editor.focus();
          const selection = window.getSelection();
          if (!selection) return 'unknown';
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          selection.removeAllRanges();
          selection.addRange(range);
          if (tryExecDelete()) {
            const remaining = stripInvis(paragraph.textContent || '').trim();
            if (paragraph.isConnected === false || !remaining) continue;
          }
          if (allowDomFallback) {
            paragraph.textContent = '';
            dispatchDeleteInput();
            continue;
          }
          return 'selected';
        }
        if (matchSuffix(rawTxt) >= 0) {
          const st = scrubParagraphTail(paragraph);
          if (st !== 'empty') return st;
          continue;
        }
        if (i === paragraphCount && paragraphs.length === paragraphCount + 1 && paragraph !== editor.lastElementChild) {
          return 'unknown';
        }
        sawUnknown = true;
      }
      if (sawUnknown) return 'unknown';
      return 'empty';
    }
    if (paragraphs.length === paragraphCount) {
      const lastP = paragraphCount > 0 ? paragraphs[paragraphCount - 1] : null;
      if (!lastP) return 'empty';
      return scrubParagraphTail(lastP);
    }
    return 'unknown';
  })(${JSON.stringify(BODY_SELECTOR)}, ${paragraphCount}, ${JSON.stringify(topic)}, ${JSON.stringify(allowDomFallback)})`;

  let lastState = 'unknown';
  for (let pass = 0; pass < 3; pass += 1) {
    lastState = await page.evaluate(scriptFor(pass >= 1));
    if (lastState === 'empty') return;
    if (lastState === 'selected') {
      await page.pressKey('Backspace');
      continue;
    }
    break;
  }
  if (lastState !== 'empty') {
    throw new CommandExecutionError('Could not isolate the temporary topic query');
  }
}

async function scrubOrphanTopicTails(page, skippedTopics) {
  const cleanedTargets = (Array.isArray(skippedTopics) ? skippedTopics : [])
    .map((t) => String(t || '').replace(/[\u200b-\u200d\ufeff\u00a0]/g, '').replace(/^#/, '').replace(/\s+/g, '').trim())
    .filter(Boolean);
  if (!cleanedTargets.length) return 0;
  return Number(await page.evaluate(
    `((selector, targets) => {
      const editor = Array.from(document.querySelectorAll(selector))
        .find((element) => element && element.offsetParent !== null);
      if (!editor || typeof editor.querySelectorAll !== 'function') return 0;
      const paragraphs = Array.from(editor.querySelectorAll(':scope > p'));
      const stripInvis = (s) => String(s || '').replace(/[\\u200b-\\u200d\\ufeff\\u00a0]/g, '');
      const escapeRe = (s) => String(s || '').replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
      const INVIS = '[\\\\u200b-\\\\u200d\\\\ufeff\\\\u00a0\\\\s]*';
      const regexes = targets.map((t) => new RegExp('#' + INVIS + t.split('').map(escapeRe).join(INVIS) + INVIS + '$'));
      const isTopicChip = (node) => Boolean(
        node && node.nodeType === 1 && (
          (typeof node.matches === 'function' && node.matches('a.tiptap-topic'))
          || (String(node.tagName || '').toUpperCase() === 'A' && String(node.className || '').includes('tiptap-topic'))
        )
      );
      const hasTopicChip = (el) => Boolean(
        el && typeof el.querySelector === 'function' && el.querySelector('a.tiptap-topic')
      );
      const matchAny = (txt) => {
        for (const re of regexes) {
          const m = re.exec(String(txt || ''));
          if (m) return m.index;
        }
        return -1;
      };
      let removed = 0;
      for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
        const p = paragraphs[i];
        if (!p) continue;
        let progress = true;
        let touchedHere = false;
        while (progress) {
          progress = false;
          if (!p.childNodes) {
            if (hasTopicChip(p)) break;
            const full = String(p.textContent || '');
            const idx = matchAny(full);
            if (idx >= 0) {
              p.textContent = full.slice(0, idx);
              removed += 1;
              progress = true;
              touchedHere = true;
            }
            continue;
          }
          const kids = Array.from(p.childNodes);
          let tail = null;
          for (let k = kids.length - 1; k >= 0; k -= 1) {
            const n = kids[k];
            if (!n) continue;
            if (n.nodeType === 1 && String(n.tagName || '').toUpperCase() === 'BR') continue;
            if (n.nodeType === 3 && !stripInvis(n.nodeValue ?? '').trim()) continue;
            if (n.nodeType === 1 && !isTopicChip(n) && !hasTopicChip(n) && !stripInvis(n.textContent || '').trim()) continue;
            tail = n;
            break;
          }
          if (!tail || isTopicChip(tail)) break;
          if (tail.nodeType === 3) {
            const val = String(tail.nodeValue ?? '');
            const idx = matchAny(val);
            if (idx >= 0) {
              if (typeof tail.deleteData === 'function') tail.deleteData(idx, val.length - idx);
              else tail.nodeValue = val.slice(0, idx);
              removed += 1;
              progress = true;
              touchedHere = true;
            }
          } else if (tail.nodeType === 1 && !hasTopicChip(tail)) {
            const rawEl = String(tail.textContent || '');
            const cleanedEl = stripInvis(rawEl).replace(/\\s+/g, '');
            const isWhole = targets.some((t) => cleanedEl === '#' + t || cleanedEl === t);
            if (isWhole) {
              if (typeof tail.remove === 'function') tail.remove();
              else if (tail.parentNode && typeof tail.parentNode.removeChild === 'function') tail.parentNode.removeChild(tail);
              else tail.textContent = '';
              removed += 1;
              progress = true;
              touchedHere = true;
            } else {
              const idx = matchAny(rawEl);
              if (idx >= 0) {
                const subKids = tail.childNodes ? Array.from(tail.childNodes) : [];
                const lastSub = subKids.length ? subKids[subKids.length - 1] : null;
                if (lastSub && lastSub.nodeType === 3) {
                  const sv = String(lastSub.nodeValue ?? '');
                  const sIdx = matchAny(sv);
                  if (sIdx >= 0) {
                    if (typeof lastSub.deleteData === 'function') lastSub.deleteData(sIdx, sv.length - sIdx);
                    else lastSub.nodeValue = sv.slice(0, sIdx);
                    removed += 1;
                    progress = true;
                    touchedHere = true;
                  }
                }
              }
            }
          }
        }
        const remTxt = stripInvis(p.textContent || '').trim();
        if (!touchedHere && remTxt && !hasTopicChip(p)) break;
        if (remTxt) break;
      }
      if (removed > 0 && typeof editor.dispatchEvent === 'function' && typeof InputEvent === 'function') {
        try {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        } catch {}
      }
      return removed;
    })(${JSON.stringify(BODY_SELECTOR)}, ${JSON.stringify(cleanedTargets)})`,
  ).catch(() => 0));
}

async function addTopic(page, topic, { allowFallback = false, selectedNames = null } = {}) {
  if (typeof page.insertText !== 'function') {
    throw new CommandExecutionError('Native text insertion is unavailable in this Browser Bridge version');
  }
  const taken = selectedNames instanceof Set ? selectedNames : new Set();
  const maxAttempts = allowFallback ? 1 : 3;
  const pollTimeoutMs = allowFallback ? 5000 : 15000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const focusInfo = await focusBodyEnd(page, { reuseTrailingEmpty: true });
    const paragraphCount = focusInfo.paragraphCount;
    if (!focusInfo.reusedEmpty) {
      await page.pressKey('Enter');
    }
    let choice;
    let suggestions = [];
    try {
      // Let Tiptap commit the new paragraph before opening the React picker.
      // Opening both in the same event loop turn intermittently yields an empty
      // candidate list.
      await page.wait({ time: 0.3 });
      const picker = await page.evaluate(
        `(() => {
          const candidates = Array.from(document.querySelectorAll('button'));
          const target = candidates.find((button) => (button.innerText || '').includes('话题'));
          if (!target) return false;
          target.click();
          return true;
        })()`,
      );
      if (!picker) {
        throw new CommandExecutionError('Could not open the Xiaohongshu topic picker');
      }
      await page.wait({ time: 0.3 });

      await page.insertText(topic);
      await page.wait({ time: 0.8 });
      const startedAt = Date.now();
      const deadline = startedAt + pollTimeoutMs;
      while (Date.now() < deadline) {
        const allowFuzzyNow = allowFallback && (Date.now() - startedAt >= 1600);
        choice = await page.evaluate(
          `((wanted, allowFuzzy, alreadyTaken) => {
            const norm = (value) => String(value || '').replace(/^#/, '').replace(/\\s+/g, '').trim();
            const container = document.querySelector('#creator-editor-topic-container');
            if (!container) return { ok: false, items: [] };
            const items = Array.from(container.querySelectorAll('.item'));
            const labels = items.map((item) => {
              const name = item.querySelector('.name');
              return (name?.textContent || item.textContent || '').trim();
            });
            const takenSet = new Set(Array.isArray(alreadyTaken) ? alreadyTaken.map(norm) : []);
            const wantedNorm = norm(wanted);
            let index = labels.findIndex((label) => norm(label) === wantedNorm);
            let fallbackUsed = false;
            if (index < 0 && allowFuzzy && labels.length > 0) {
              const promoRe = /^(?:AI|howto)|(?:流量|涨粉|打卡|活动|挑战|抽奖|官方|创作|薯条|助手|激励)/i;
              const wantedCjk = new Set((wantedNorm.match(/[\\u4e00-\\u9fff]/g) || []));
              const wantedLower = wantedNorm.toLowerCase();
              let bestIdx = -1;
              let bestScore = 0;
              labels.forEach((rawLabel, idx) => {
                const cand = norm(rawLabel);
                if (!cand || takenSet.has(cand) || [...cand].length > 16 || promoRe.test(cand)) return;
                const candCjk = [...new Set(cand.match(/[\\u4e00-\\u9fff]/g) || [])];
                let overlap = candCjk.filter((ch) => wantedCjk.has(ch)).length;
                const candLower = cand.toLowerCase();
                if (wantedLower.length >= 3 && (candLower.includes(wantedLower) || wantedLower.includes(candLower))) {
                  overlap = Math.max(overlap, 3);
                }
                if (overlap >= 2 && overlap > bestScore) {
                  bestScore = overlap;
                  bestIdx = idx;
                }
              });
              if (bestIdx >= 0) {
                index = bestIdx;
                fallbackUsed = true;
              }
            }
            const chosenName = index >= 0 ? norm(labels[index]) : '';
            if (index >= 0) items[index].click();
            return { ok: index >= 0, index, selected: index >= 0, chosenName, fallbackUsed, items: labels.slice(0, 12) };
          })(${JSON.stringify(topic)}, ${JSON.stringify(allowFuzzyNow)}, ${JSON.stringify([...taken])})`,
        );
        if (choice?.ok) break;
        if (choice?.items?.length) {
          suggestions = choice.items;
          if (allowFuzzyNow) break;
        }
        await page.wait({ time: 0.45 });
      }
    } catch (error) {
      await discardTopicQuery(page, paragraphCount, topic);
      throw error;
    }
    if (choice?.ok) {
      await page.wait({ time: 0.6 });
      const resolved = String(choice.chosenName || topic).replace(/^#/, '').trim();
      if (choice.fallbackUsed) {
        emitProgress('selected', { kind: 'topic_secondary_fallback', requested: topic, selected: resolved });
      }
      return resolved;
    }
    await discardTopicQuery(page, paragraphCount, topic);
    if (allowFallback) {
      emitProgress('selected', { kind: 'topic_secondary_skipped', requested: topic, suggestions: suggestions.slice(0, 6) });
      return null;
    }
    if (suggestions.length || attempt === maxAttempts) {
      throw new CommandExecutionError(
        `Topic "${topic}" was not found exactly. Visible suggestions: ${suggestions.join(' | ') || 'none'}`,
      );
    }
    emitProgress('selected', { kind: 'topic_candidate_empty_retry', topic, attempt, maxAttempts });
  }
  return null;
}

async function replaceTopics(page, topics, { requiredTopics = null } = {}) {
  const resolved = [];
  const skippedTopics = [];
  const selectedNames = new Set();
  const explicitRequired = Array.isArray(requiredTopics)
    ? new Set(requiredTopics.map(t => String(t || '').replace(/^#/, '').replace(/\s+/g, '').trim()).filter(Boolean))
    : null;
  for (const [idx, topic] of topics.entries()) {
    const normWanted = String(topic || '').replace(/^#/, '').replace(/\s+/g, '').trim();
    if (!normWanted || selectedNames.has(normWanted)) continue;
    const isRequired = explicitRequired !== null ? explicitRequired.has(normWanted) : idx === 0;
    const chosen = await addTopic(page, topic, {
      allowFallback: !isRequired,
      selectedNames,
    });
    if (chosen && !selectedNames.has(chosen)) {
      selectedNames.add(chosen);
      resolved.push(chosen);
    } else if (!chosen) {
      skippedTopics.push(topic);
    }
  }
  if (skippedTopics.length > 0) {
    await scrubOrphanTopicTails(page, skippedTopics);
  }
  return resolved;
}

const MAX_CAROUSEL_IMAGES = 18;

async function removeLeadingImageTiles(page, removeCount, startCount) {
  const liveBrowser = typeof page.cdp === 'function';
  let expected = startCount;
  if (liveBrowser && removeCount > 0) {
    // Fast path on live Chrome: invoke Vue's `.close-btn.click()` directly in tight micro-steps
    // to bypass slow CDP coordinate scroll/hover misses across multi-row carousels.
    for (let guard = 0; guard < removeCount; guard += 1) {
      expected -= 1;
      let observed = Number(await page.evaluate(`(() => {
        const btn = document.querySelector('.img-container .close-btn');
        if (btn) btn.click();
        return document.querySelectorAll('.img-container').length;
      })()`));
      if (observed > expected) {
        await page.wait({ time: 0.12 });
        observed = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
      }
      if (observed > expected) {
        await page.hover('.img-container', { nth: 0, firstOnMulti: true });
        await page.click('.img-container .close-btn', { nth: 0, firstOnMulti: true });
        await page.wait({ time: 0.2 });
      }
    }
    return;
  }
  for (let guard = 0; guard < removeCount; guard += 1) {
    expected -= 1;
    await page.hover('.img-container', { nth: 0, firstOnMulti: true });
    await page.click('.img-container .close-btn', { nth: 0, firstOnMulti: true });
    await page.wait({ time: 0.4 });
    let observed = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
    if (observed > expected) {
      for (let attempt = 0; attempt < 3 && observed > expected; attempt += 1) {
        await page.evaluate(`(() => {
          const btn = document.querySelector('.img-container .close-btn');
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        await page.wait({ time: 0.35 });
        observed = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
      }
    }
  }
}

async function replaceImages(page, images) {
  if (!images.length) return;

  const originalCount = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
  let remainingOriginals = originalCount;

  // Xiaohongshu's note editor enforces an 18-image hard ceiling. Retain at
  // least 1 original image before starting replacement uploads so the editor
  // never leaves image-carousel mode, while pre-trimming excess originals
  // whenever originalCount + images.length > 18.
  if (originalCount > 1 && originalCount + images.length > MAX_CAROUSEL_IMAGES) {
    const preTrim = Math.min(originalCount - 1, (originalCount + images.length) - MAX_CAROUSEL_IMAGES);
    await removeLeadingImageTiles(page, preTrim, originalCount);
    remainingOriginals = originalCount - preTrim;
    await waitFor(
      page,
      async () =>
        Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) ===
        remainingOriginals,
      45000,
      500,
      `Xiaohongshu pre-upload image trim (${remainingOriginals} remaining)`,
    );
  }

  // The edit page's upload input rejects CDP DOM.setFileInputFiles with
  // "Not allowed", although the same files upload correctly through a native
  // FileList change event. Upload one file per event so large multi-image
  // payloads cannot reset the Browser Bridge connection.
  //
  // IMPORTANT: Never trigger an unguarded native click on `.img-upload-area .entry`,
  // because clicking `.entry` invokes `input[type="file"].click()` and pops open
  // macOS Chrome's native Finder file-chooser modal sheet on every note! Only
  // activate `.entry` when the file `<input>` is not yet mounted in the DOM, and
  // suppress `input[type="file"].click()` during activation so zero OS file dialogs open.
  const hasImageInput = Boolean(
    await page.evaluate(
      `(sel => Boolean(document.querySelector(sel)))(${JSON.stringify(IMAGE_INPUT_SELECTOR)})`,
    ),
  );
  if (!hasImageInput) {
    await page.hover('.img-container', { nth: 0, firstOnMulti: true });
    await page.evaluate(`(() => {
      if (typeof HTMLInputElement !== 'undefined' && !window.__stewardOrigInputClick) {
        window.__stewardOrigInputClick = HTMLInputElement.prototype.click;
        HTMLInputElement.prototype.click = function(...args) {
          if (this && this.type === 'file') return undefined;
          return window.__stewardOrigInputClick.apply(this, args);
        };
      }
      if (typeof window !== 'undefined' && !window.__stewardBlockFileDialog) {
        window.__stewardBlockFileDialog = (event) => {
          const target = event?.target;
          if (target && target.tagName === 'INPUT' && target.type === 'file') {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        };
        window.addEventListener('click', window.__stewardBlockFileDialog, true);
      }
      return true;
    })()`);
    try {
      await page.click('.img-upload-area .entry', { nth: 0, firstOnMulti: true });
      await page.wait({ time: 0.3 });
    } finally {
      await page.evaluate(`(() => {
        if (window.__stewardOrigInputClick) {
          HTMLInputElement.prototype.click = window.__stewardOrigInputClick;
          delete window.__stewardOrigInputClick;
        }
        if (window.__stewardBlockFileDialog) {
          window.removeEventListener('click', window.__stewardBlockFileDialog, true);
          delete window.__stewardBlockFileDialog;
        }
        return true;
      })()`).catch(() => {});
    }
  }

  const liveBrowser = typeof page.cdp === 'function';
  if (liveBrowser) {
    // Fast multi-file batch DataTransfer path: upload all slides concurrently to XHS CDN
    // while respecting the 18-image editor ceiling.
    const attachImageBatch = async (batchFiles, startIndex, expectedTotalAfter) => {
      emitProgress('uploading', { mediaType: 'image', index: startIndex + 1, batchCount: batchFiles.length, total: images.length });
      await page.evaluate('window.__opencliXhsBatchFiles = []; window.__opencliXhsUploadParts = []; true');
      const chunkSize = 512 * 1024;
      let totalBatchBytes = 0;
      try {
        for (const fp of batchFiles) {
          const bytes = fs.readFileSync(fp);
          totalBatchBytes += bytes.length;
          const meta = {
            name: path.basename(fp),
            mimeType: IMAGE_MIME_TYPES[path.extname(fp).toLowerCase()] || 'image/png',
          };
          await page.evaluate('window.__opencliXhsUploadParts = []; true');
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const chunk = bytes.subarray(offset, offset + chunkSize);
            const received = await page.evaluate(
              `(encoded => {
                const binary = atob(encoded);
                const part = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i += 1) part[i] = binary.charCodeAt(i);
                window.__opencliXhsUploadParts.push(part);
                return part.byteLength;
              })(${JSON.stringify(chunk.toString('base64'))})`,
            );
            if (Number(received) !== chunk.length) {
              throw new CommandExecutionError(`Incomplete image transfer: ${meta.name}`);
            }
          }
          const pushed = await page.evaluate(
            `(meta => {
              const parts = window.__opencliXhsUploadParts;
              if (!Array.isArray(parts)) return { ok: false };
              const file = new File(parts, meta.name, { type: meta.mimeType, lastModified: Date.now() });
              window.__opencliXhsUploadParts = [];
              window.__opencliXhsBatchFiles.push(file);
              return { ok: true, bytes: file.size };
            })(${JSON.stringify(meta)})`,
          );
          if (!pushed?.ok || Number(pushed.bytes) !== bytes.length) {
            throw new CommandExecutionError(`Failed reconstructing image ${meta.name}`);
          }
        }
        const upload = await page.evaluate(
          `((inputSelector, expectedFiles) => {
            const input = Array.from(document.querySelectorAll(inputSelector))
              .find((element) => element.offsetParent !== null) ||
              document.querySelector(inputSelector);
            if (!input) return { ok: false, error: 'No image file input found' };
            const files = window.__opencliXhsBatchFiles;
            if (!Array.isArray(files) || files.length !== expectedFiles) return { ok: false, error: 'Batch file count mismatch' };
            const transfer = new DataTransfer();
            let sumBytes = 0;
            for (const f of files) { transfer.items.add(f); sumBytes += f.size; }
            delete window.__opencliXhsBatchFiles;
            delete window.__opencliXhsUploadParts;
            Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, count: transfer.files.length, bytes: sumBytes };
          })(${JSON.stringify(IMAGE_INPUT_SELECTOR)}, ${JSON.stringify(batchFiles.length)})`,
        );
        if (!upload?.ok || upload.count !== batchFiles.length || upload.bytes !== totalBatchBytes) {
          throw new CommandExecutionError(`Batch image upload failed: ${upload?.error ?? 'unknown error'}`);
        }
      } finally {
        await page.evaluate('delete window.__opencliXhsBatchFiles; delete window.__opencliXhsUploadParts; true').catch(() => {});
      }
      emitProgress('processing', { mediaType: 'image', index: startIndex + batchFiles.length, total: images.length });
      await waitFor(
        page,
        async () => Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) === expectedTotalAfter,
        60000,
        250,
        `Xiaohongshu batch image upload (${batchFiles.length} slides)`,
      );
    };

    if (remainingOriginals > 0 && remainingOriginals + images.length > MAX_CAROUSEL_IMAGES) {
      await attachImageBatch([images[0]], 0, remainingOriginals + 1);
      await removeLeadingImageTiles(page, remainingOriginals, remainingOriginals + 1);
      remainingOriginals = 0;
      await waitFor(
        page,
        async () => Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) === 1,
        30000,
        200,
        'Xiaohongshu post-first-upload anchor trim',
      );
      if (images.length > 1) {
        await attachImageBatch(images.slice(1), 1, images.length);
      }
    } else {
      await attachImageBatch(images, 0, remainingOriginals + images.length);
      if (remainingOriginals > 0) {
        await removeLeadingImageTiles(page, remainingOriginals, remainingOriginals + images.length);
      }
    }
  } else {
    for (const [index, filePath] of images.entries()) {
      emitProgress('uploading', { mediaType: 'image', index: index + 1, total: images.length });
      const bytes = fs.readFileSync(filePath);
      const encoded = {
        name: path.basename(filePath),
        mimeType: IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()],
      };
      await page.evaluate('window.__opencliXhsUploadParts = []; true');
      const chunkSize = 512 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        const received = await page.evaluate(
          `(encoded => {
            const binary = atob(encoded);
            const part = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) part[i] = binary.charCodeAt(i);
            window.__opencliXhsUploadParts.push(part);
            return part.byteLength;
          })(${JSON.stringify(chunk.toString('base64'))})`,
        );
        if (Number(received) !== chunk.length) {
          throw new CommandExecutionError(`Incomplete image transfer: ${encoded.name}`);
        }
      }
      const expectedCount = remainingOriginals + index + 1;
      const upload = await page.evaluate(
        `((image, inputSelector) => {
          const input = Array.from(document.querySelectorAll(inputSelector))
            .find((element) => element.offsetParent !== null) ||
            document.querySelector(inputSelector);
          if (!input) return { ok: false, error: 'No image file input found' };
          const parts = window.__opencliXhsUploadParts;
          if (!Array.isArray(parts)) return { ok: false, error: 'Missing image chunks' };
          const transfer = new DataTransfer();
          const file = new File(parts, image.name, { type: image.mimeType });
          delete window.__opencliXhsUploadParts;
          transfer.items.add(file);
          Object.defineProperty(input, 'files', {
            configurable: true,
            value: transfer.files,
          });
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, count: transfer.files.length, bytes: file.size };
        })(${JSON.stringify(encoded)}, ${JSON.stringify(IMAGE_INPUT_SELECTOR)})`,
      );
      if (!upload?.ok || upload.count !== 1 || upload.bytes !== bytes.length) {
        throw new CommandExecutionError(
          `Image upload did not attach ${path.basename(filePath)}: ${upload?.error ?? 'unknown error'}`,
        );
      }
      emitProgress('processing', { mediaType: 'image', index: index + 1, total: images.length });
      await waitFor(
        page,
        async () =>
          Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) ===
          expectedCount,
        45000,
        1000,
        `Xiaohongshu image upload ${index + 1}/${images.length}`,
      );

      if (index === 0 && remainingOriginals > 0 && remainingOriginals + images.length > MAX_CAROUSEL_IMAGES) {
        await removeLeadingImageTiles(page, remainingOriginals, remainingOriginals + 1);
        remainingOriginals = 0;
        await waitFor(
          page,
          async () =>
            Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) === 1,
          45000,
          500,
          'Xiaohongshu post-first-upload anchor trim',
        );
      }
    }
    await waitFor(
      page,
      async () =>
        Number(await page.evaluate(`document.querySelectorAll('.img-container').length`)) ===
        remainingOriginals + images.length,
      45000,
      1000,
      'Xiaohongshu image upload',
    );

    if (remainingOriginals > 0) {
      await removeLeadingImageTiles(page, remainingOriginals, remainingOriginals + images.length);
    }
  }

  const remaining = Number(await page.evaluate(`document.querySelectorAll('.img-container').length`));
  if (remaining !== images.length) {
    throw new CommandExecutionError(
      `Expected ${images.length} replacement images after removing originals; ${remaining} remain`,
    );
  }
}

function armReplacementUploadTrackerScript() {
  return `(() => {
    if (typeof window === 'undefined') return { active: false };
    const isUploadTraffic = (method, url, body) => {
      const verb = String(method || 'GET').toUpperCase();
      if (verb !== 'POST' && verb !== 'PUT' && verb !== 'PATCH') return false;
      const target = String(url || '');
      if (/apm|buried|beacon|sentry|metric|stat|track|heartbeat|ping|collect/i.test(target)) return false;
      const binaryBody = (typeof Blob !== 'undefined' && body instanceof Blob)
        || (typeof File !== 'undefined' && body instanceof File)
        || (typeof FormData !== 'undefined' && body instanceof FormData)
        || (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body)))
        || (typeof body === 'string' && body.length > 65536);
      if (binaryBody) return true;
      return /upload|ros|cos|oss|vod|video|media|file|xhscdn|myqcloud|aliyuncs/i.test(target);
    };

    if (!window.__stewardReplaceNetInstalled) {
      window.__stewardReplaceNetInstalled = true;
      window.__stewardReplaceNet = {
        epoch: 0,
        armedAt: 0,
        started: 0,
        inFlight: 0,
        completed: 0,
        lastActivityAt: 0,
      };
      const state = window.__stewardReplaceNet;

      if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url, ...rest) {
          this.__stewardUploadMeta = { method, url };
          return origOpen.call(this, method, url, ...rest);
        };
        XMLHttpRequest.prototype.send = function(body) {
          const meta = this.__stewardUploadMeta;
          if (state.epoch > 0 && meta && isUploadTraffic(meta.method, meta.url, body)) {
            const trackedEpoch = state.epoch;
            state.started += 1;
            state.inFlight += 1;
            state.lastActivityAt = Date.now();
            const touch = () => {
              if (state.epoch === trackedEpoch) state.lastActivityAt = Date.now();
            };
            try {
              if (this.upload && typeof this.upload.addEventListener === 'function') {
                this.upload.addEventListener('progress', touch);
              }
              this.addEventListener('loadend', () => {
                if (state.epoch === trackedEpoch) {
                  state.inFlight = Math.max(0, state.inFlight - 1);
                  state.completed += 1;
                  state.lastActivityAt = Date.now();
                }
              }, { once: true });
            } catch {
              state.inFlight = Math.max(0, state.inFlight - 1);
            }
          }
          return origSend.call(this, body);
        };
      }

      if (typeof window.fetch === 'function') {
        const origFetch = window.fetch.bind(window);
        window.fetch = function(input, init) {
          const method = init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
          const url = typeof input === 'string' ? input : (input?.url || '');
          const body = init?.body ?? null;
          if (state.epoch > 0 && isUploadTraffic(method, url, body)) {
            const trackedEpoch = state.epoch;
            state.started += 1;
            state.inFlight += 1;
            state.lastActivityAt = Date.now();
            return origFetch(input, init).finally(() => {
              if (state.epoch === trackedEpoch) {
                state.inFlight = Math.max(0, state.inFlight - 1);
                state.completed += 1;
                state.lastActivityAt = Date.now();
              }
            });
          }
          return origFetch(input, init);
        };
      }
    }

    const now = Date.now();
    window.__stewardReplaceNet.epoch += 1;
    window.__stewardReplaceNet.armedAt = now;
    window.__stewardReplaceNet.started = 0;
    window.__stewardReplaceNet.inFlight = 0;
    window.__stewardReplaceNet.completed = 0;
    window.__stewardReplaceNet.lastActivityAt = now;
    return { active: true, epoch: window.__stewardReplaceNet.epoch };
  })()`;
}

function replacementUploadStateScript(filename = '') {
  return `(filename => {
    const isVis = (el) => {
      if (!el) return false;
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        if (typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        return true;
      }
      return el.offsetParent !== null;
    };
    const qsa = (sel) => {
      try {
        return Array.from(document.querySelectorAll(sel));
      } catch {
        return [];
      }
    };
    const bodyText = String(document.body?.innerText || '');
    const domErrors = qsa('[class*="upload"][class*="error"], [class*="upload"] [class*="error"]')
      .filter(isVis)
      .map((el) => String(el.innerText || '').trim())
      .filter(Boolean);
    const textErrors = bodyText.match(/(?:视频)?(?:上传|转码|处理)(?:失败|错误)/g) || [];
    const errors = [...new Set([...domErrors, ...textErrors])];

    const progressEls = qsa('[class*="uploading"], [class*="upload"][class*="progress"], [class*="transcoding"], [class*="progress-bar"], [role="progressbar"]')
      .filter(isVis)
      .map((el) => String(el.className || el.getAttribute?.('role') || 'progress').slice(0, 60));

    const progressLabels = qsa('span, div, p, button')
      .filter((el) => isVis(el) && (el.childElementCount ?? 0) <= 2 && !el.closest?.('.tiptap, .ProseMirror'))
      .map((el) => String(el.innerText || '').trim())
      .filter((t) => /^(?:上传中|正在上传|视频上传中|转码中|视频转码中|处理中|视频处理中|解析中|取消上传|暂停上传|\\d{1,3}(?:\\.\\d+)?%)$/.test(t)
        || /(?:视频上传中|正在上传|视频转码中|视频处理中|取消上传)/.test(t));

    const publishHosts = qsa('xhs-publish-btn').filter(isVis);
    const publishBusy = publishHosts.some((host) => {
      const inner = host.shadowRoot?.querySelector?.('button, [role="button"]') || null;
      const cls = String(host.className || '') + ' ' + String(inner?.className || '');
      return Boolean(
        host.disabled ||
        host.loading ||
        host.hasAttribute?.('disabled') ||
        host.getAttribute?.('aria-disabled') === 'true' ||
        inner?.disabled ||
        inner?.hasAttribute?.('disabled') ||
        inner?.getAttribute?.('aria-disabled') === 'true' ||
        /\\b(?:disabled|is-disabled|loading|is-loading)\\b/i.test(cls)
      );
    });

    const net = typeof window !== 'undefined' ? window.__stewardReplaceNet : null;
    const now = Date.now();
    const netActive = Boolean(
      net &&
      net.epoch > 0 &&
      now - net.armedAt < 180000 &&
      (net.inFlight > 0
        || (net.started > 0 && now - net.lastActivityAt < 1800)
        || (net.started === 0 && now - net.armedAt < 2500))
    );

    if (!progressEls.length && !progressLabels.length && typeof HTMLMediaElement !== 'undefined') {
      const player = qsa('video').find((v) => {
        const src = String(v.currentSrc || v.src || v.querySelector?.('source')?.src || '');
        return src.startsWith('blob:') && v.readyState === 0 && !v.error && !v.dataset?.stewardMetadataRequested;
      });
      if (player) {
        try {
          if (player.dataset) player.dataset.stewardMetadataRequested = '1';
          player.preload = 'metadata';
          if (player.networkState <= HTMLMediaElement.NETWORK_IDLE) player.load();
        } catch {}
      }
    }

    const readyAction = Boolean(filename) && qsa('button, span, div').some((el) => {
      if (!isVis(el) || (el.childElementCount ?? 0) >= 3 || el.closest?.('.tiptap, .ProseMirror')) return false;
      const t = String(el.innerText || '').trim();
      return t === '重新上传' || t === '替换视频' || t === '更换视频' || t === '上传成功' || t === filename;
    });

    return {
      errors,
      pending: progressEls.length > 0 || progressLabels.length > 0 || publishBusy || netActive,
      progressCount: progressEls.length + progressLabels.length,
      publishBusy,
      netActive,
      netStarted: net?.started ?? 0,
      netInFlight: net?.inFlight ?? 0,
      netCompleted: net?.completed ?? 0,
      readyAction,
    };
  })(${JSON.stringify(filename)})`;
}

async function replaceVideo(page, video, timeoutMs = 600000, { beforeSnapshot = null, onUploadStarted = null } = {}) {
  if (!video) return null;
  const before = beforeSnapshot || await readEditor(page);
  if (!before?.videoPresent) {
    throw new CommandExecutionError('The edit target is not a video note');
  }
  const videoInput = await page.evaluate(`() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'))
      .filter(el => /video|\\.mp4|\\.mov|\\.m4v/i.test(el.accept));
    if (inputs.length !== 1) return '';
    inputs[0].setAttribute('data-steward-video-replacement', 'true');
    return 'input[data-steward-video-replacement="true"]';
  }`);
  if (!videoInput) {
    throw new CommandExecutionError('The video replacement input is unavailable; the note remains unsubmitted');
  }
  if (typeof page.setFileInput !== 'function') {
    throw new CommandExecutionError('Update OpenCLI Browser Bridge: local video upload is unavailable');
  }
  const liveBrowser = typeof page.cdp === 'function';
  if (liveBrowser) {
    await page.evaluate(armReplacementUploadTrackerScript()).catch(() => {});
  }
  // Exactly one upload attempt. If the bridge loses the result after the
  // file reaches the platform, the controller retains the task as unknown.
  emitProgress('uploading', { mediaType: 'video', replacement: true });
  try {
    await page.setFileInput([video], videoInput);
  } catch (error) {
    const msg = String(error?.message || error || '');
    if (!(/Not allowed/i.test(msg) || msg.includes('-32000')) || typeof page.evaluate !== 'function') {
      throw error;
    }
    await page.evaluate('window.__stewardReplaceParts = []; true');
    try {
      const bytes = fs.readFileSync(video);
      const chunkSize = 512 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        const received = await page.evaluate(
          `(encoded => {
            const binary = atob(encoded);
            const part = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) part[i] = binary.charCodeAt(i);
            window.__stewardReplaceParts.push(part);
            return part.byteLength;
          })(${JSON.stringify(chunk.toString('base64'))})`,
        );
        if (Number(received) !== chunk.length) {
          throw new CommandExecutionError('Incomplete replacement video chunk transfer');
        }
      }
      const ext = path.extname(video).toLowerCase();
      const mimeMap = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v' };
      const attached = await page.evaluate(
        `((meta, selector) => {
          const input = document.querySelector(selector);
          if (!input) return { ok: false, error: 'Replacement video input disappeared' };
          const parts = window.__stewardReplaceParts;
          if (!Array.isArray(parts)) return { ok: false, error: 'Missing replacement video chunks' };
          const file = new File(parts, meta.name, { type: meta.mimeType, lastModified: Date.now() });
          delete window.__stewardReplaceParts;
          const transfer = new DataTransfer();
          transfer.items.add(file);
          Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, count: input.files?.length ?? 0, bytes: file.size };
        })(${JSON.stringify({ name: path.basename(video), mimeType: mimeMap[ext] || 'video/mp4' })}, ${JSON.stringify(videoInput)})`,
      );
      if (!attached?.ok || attached.count !== 1) {
        throw new CommandExecutionError(`Replacement video DataTransfer failed: ${attached?.error ?? 'unknown'}`);
      }
    } finally {
      await page.evaluate('delete window.__stewardReplaceParts; true').catch(() => {});
    }
  }
  emitProgress('processing', { mediaType: 'video', replacement: true });
  const selectedFile = await page.evaluate(`(selector => {
    const input = document.querySelector(selector);
    const file = input?.files?.[0];
    return input?.files?.length === 1 && file ? { name: file.name, bytes: file.size } : null;
  })(${JSON.stringify(videoInput)})`);
  if (selectedFile?.name !== path.basename(video) || selectedFile?.bytes !== fs.statSync(video).size) {
    throw new CommandExecutionError('The replacement video selection could not be confirmed; inspect the current composer');
  }
  if (typeof onUploadStarted === 'function') {
    // Overlap title/body/topic filling with the ongoing background MP4 upload & CDN transcode
    await onUploadStarted();
  } else if (liveBrowser) {
    await page.wait({ time: 0.25 });
  }
  const filename = path.basename(video);
  const requiredStreak = liveBrowser ? 2 : 1;
  const pollIntervalMs = liveBrowser ? 450 : 1000;
  let readyStreak = 0;
  let lastLogged = '';
  await waitFor(
    page,
    async () => {
      const state = await readEditor(page);
      const probe = await page.evaluate(replacementUploadStateScript(filename));
      if (liveBrowser) {
        const summary = JSON.stringify({
          videoPresent: Boolean(state?.videoPresent),
          changed: Boolean(state?.video?.src && state.video.src !== before.video?.src),
          ...probe,
        });
        if (summary !== lastLogged) {
          lastLogged = summary;
          console.error('Replacement media:', summary);
        }
      }
      const ready = Boolean(
        state?.videoPresent &&
        state.video?.src &&
        state.video.src !== before.video?.src &&
        !probe?.errors?.length &&
        !probe?.pending,
      );
      readyStreak = ready ? readyStreak + 1 : 0;
      return readyStreak >= requiredStreak;
    },
    timeoutMs,
    pollIntervalMs,
    'Xiaohongshu video upload and processing',
  );
  if (liveBrowser) {
    await page.wait({ time: 0.25 });
  }
  const prepared = await readEditor(page);
  return { selectedFile, before: before.video, prepared: prepared.video };
}

function armEditSubmitObserverScript() {
  return `(() => {
    if (typeof window === 'undefined') return { armed: false };
    const pushBounded = (arr, val, cap) => {
      const text = String(val || '').replace(/\\s+/g, ' ').trim();
      if (!text || text.length > 240 || arr.includes(text)) return;
      if (arr.length >= cap) arr.shift();
      arr.push(text);
    };
    const isSubmitApiUrl = (url) => {
      const target = String(url || '');
      if (!target || /apm|buried|beacon|sentry|metric|stat|track|heartbeat|ping|collect/i.test(target)) return false;
      if (/upload|ros|cos|oss|vod|xhscdn|myqcloud|aliyuncs/i.test(target)) return false;
      return /note|publish|update|edit|galaxy|creator|web_api|edith/i.test(target);
    };
    const inspectApiPayload = (state, epoch, rawText) => {
      if (state.epoch !== epoch || !rawText || rawText.length > 65536 || rawText[0] !== '{') return;
      try {
        const data = JSON.parse(rawText);
        const failed = data?.success === false
          || (typeof data?.code === 'number' && data.code !== 0)
          || (typeof data?.result === 'number' && data.result !== 0);
        if (!failed) return;
        const msg = data?.msg || data?.message || data?.error_msg || data?.data?.msg || data?.data?.message || '';
        const code = data?.code ?? data?.result ?? '';
        if (msg) pushBounded(state.apiErrors, code !== '' ? \`\${msg} (code=\${code})\` : String(msg), 16);
      } catch {}
    };
    const harvestToastNode = (state, node) => {
      if (!node || node.nodeType !== 1) return;
      if (node.closest?.('.tiptap, .ProseMirror, [contenteditable="true"]')) return;
      const checkEl = (el) => {
        if (!el || el.closest?.('.tiptap, .ProseMirror, [contenteditable="true"]')) return;
        const cls = String(el.className || '');
        const role = String(el.getAttribute?.('role') || '');
        const tag = String(el.tagName || '').toLowerCase();
        if (
          role === 'alert'
          || tag.includes('toast')
          || tag.includes('message')
          || /toast|message|notice|error|alert|snack|notification/i.test(cls)
        ) {
          const txt = String(el.innerText || el.textContent || '').trim();
          if (txt && txt.length < 180) pushBounded(state.latchedToasts, txt, 24);
        }
        if (el.shadowRoot) {
          for (const child of Array.from(el.shadowRoot.querySelectorAll('*'))) checkEl(child);
        }
      };
      checkEl(node);
      if (typeof node.querySelectorAll === 'function') {
        for (const desc of Array.from(node.querySelectorAll('[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], .d-message, .d-toast'))) {
          checkEl(desc);
        }
      }
    };

    if (!window.__stewardSubmitWatchInstalled) {
      window.__stewardSubmitWatchInstalled = true;
      window.__stewardSubmitWatch = {
        epoch: 0,
        armedAt: 0,
        latchedToasts: [],
        apiErrors: [],
      };
      const state = window.__stewardSubmitWatch;

      if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
        try {
          const mo = new MutationObserver((mutations) => {
            if (state.epoch <= 0) return;
            for (const m of mutations) {
              if (m.type === 'childList') {
                for (const added of Array.from(m.addedNodes || [])) harvestToastNode(state, added);
              } else if (m.type === 'characterData' && m.target?.parentElement) {
                harvestToastNode(state, m.target.parentElement);
              }
            }
          });
          mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        } catch {}
      }

      if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url, ...rest) {
          this.__stewardSubmitMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
          return origOpen.call(this, method, url, ...rest);
        };
        XMLHttpRequest.prototype.send = function(body) {
          const meta = this.__stewardSubmitMeta;
          if (state.epoch > 0 && meta && ['POST', 'PUT', 'PATCH'].includes(meta.method) && isSubmitApiUrl(meta.url)) {
            const trackedEpoch = state.epoch;
            try {
              this.addEventListener('loadend', () => {
                try {
                  if (typeof this.responseText === 'string') {
                    inspectApiPayload(state, trackedEpoch, this.responseText.trim());
                  }
                } catch {}
              }, { once: true });
            } catch {}
          }
          return origSend.call(this, body);
        };
      }

      if (typeof window.fetch === 'function') {
        const origFetch = window.fetch.bind(window);
        window.fetch = function(input, init) {
          const method = String(init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
          const url = typeof input === 'string' ? input : (input?.url || '');
          const trackedEpoch = state.epoch;
          const shouldInspect = trackedEpoch > 0 && ['POST', 'PUT', 'PATCH'].includes(method) && isSubmitApiUrl(url);
          const p = origFetch(input, init);
          if (shouldInspect && p && typeof p.then === 'function') {
            p.then((resp) => {
              try {
                if (resp && typeof resp.clone === 'function') {
                  resp.clone().text().then((txt) => inspectApiPayload(state, trackedEpoch, String(txt || '').trim())).catch(() => {});
                }
              } catch {}
            }).catch(() => {});
          }
          return p;
        };
      }
    }

    window.__stewardSubmitWatch.epoch += 1;
    window.__stewardSubmitWatch.armedAt = Date.now();
    window.__stewardSubmitWatch.latchedToasts = [];
    window.__stewardSubmitWatch.apiErrors = [];
    return { armed: true, epoch: window.__stewardSubmitWatch.epoch };
  })()`;
}

async function submitEdit(page) {
  const liveBrowser = typeof page.cdp === 'function';
  if (liveBrowser) {
    await page.evaluate(armEditSubmitObserverScript()).catch(() => {});
  }
  const invokePublish = async () => page.evaluate(
    `(methodNames => {
      try {
        if (typeof document !== 'undefined' && typeof document.activeElement?.blur === 'function') {
          document.activeElement.blur();
        }
      } catch {}
      const visible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const hosts = Array.from(document.querySelectorAll('xhs-publish-btn')).filter(visible);
      const enabledHosts = hosts.filter((host) => !host.disabled && !host.hasAttribute?.('disabled') && host.getAttribute?.('aria-disabled') !== 'true');
      const ordered = enabledHosts.length ? enabledHosts : hosts;
      for (const host of ordered) {
        for (const name of methodNames) {
          if (typeof host[name] !== 'function') continue;
          try {
            host[name]();
            return { ok: true, via: 'component-method', name };
          } catch (error) {
            throw new Error('Submit handler threw after invocation; reconcile the note before another attempt: ' + String(error));
          }
        }
      }
      return { ok: false, hosts: hosts.length };
    })(${JSON.stringify(PUBLISH_METHOD_NAMES)})`,
  );

  const invoked = await invokePublish();
  if (!invoked?.ok) {
    throw new CommandExecutionError(
      `Could not submit the edit (visible xhs-publish-btn hosts: ${invoked?.hosts ?? 0})`,
    );
  }

  let idleReadyPolls = 0;
  let idleRetries = 0;
  try {
    await waitFor(
      page,
      async () => {
        const res = await page.evaluate(`((deletedSource, securitySource, editCapSource) => {
          const url = String(location.href);
          if (url.includes(${JSON.stringify(SUCCESS_PATH)})) return { url, quotaToast: '', verifyToast: '', missingManuscriptToast: '', securityRateLimitToast: '', noteEditCapToast: '', onEditPage: false, uploadPending: false, btnIdle: false };
          const isVis = el => {
            if (!el) return false;
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
              if (typeof el.getBoundingClientRect === 'function') {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              }
              return true;
            }
            return el.offsetParent !== null;
          };
          const qsa = (sel, root = document) => {
            try { return Array.from(root.querySelectorAll(sel)); } catch { return []; }
          };
          const toastSelector = '[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], [class*="snack"], [class*="notification"], .d-message, .d-toast';
          const collectVisibleToasts = (root, acc) => {
            if (!root || typeof root.querySelectorAll !== 'function') return;
            for (const el of qsa(toastSelector, root)) {
              if (el.closest?.('.tiptap, .ProseMirror, [contenteditable="true"]')) continue;
              if (!isVis(el)) continue;
              const txt = String(el.innerText || el.textContent || '').trim();
              if (txt && txt.length < 200) acc.push(txt);
            }
            for (const host of qsa('*', root)) {
              if (host.shadowRoot) collectVisibleToasts(host.shadowRoot, acc);
            }
          };
          const toasts = [];
          if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
            collectVisibleToasts(document, toasts);
          }
          const watch = typeof window !== 'undefined' ? window.__stewardSubmitWatch : null;
          const latchedToasts = Array.isArray(watch?.latchedToasts) ? watch.latchedToasts : [];
          const apiErrors = Array.isArray(watch?.apiErrors) ? watch.apiErrors : [];
          for (const t of toasts) {
            if (watch && Array.isArray(watch.latchedToasts) && !watch.latchedToasts.includes(t)) {
              if (watch.latchedToasts.length >= 24) watch.latchedToasts.shift();
              watch.latchedToasts.push(t);
            }
          }
          let nonEditorBodyLines = [];
          if (typeof document !== 'undefined' && document.body) {
            if (typeof document.body.querySelectorAll === 'function') {
              const editors = qsa('.tiptap, .ProseMirror, [contenteditable="true"]');
              if (editors.length > 0) {
                const editorTexts = new Set(
                  editors
                    .flatMap(ed => String(ed.innerText || ed.textContent || '').split(String.fromCharCode(10)))
                    .map(s => s.trim())
                    .filter(Boolean)
                );
                nonEditorBodyLines = String(document.body.innerText || '')
                  .split(String.fromCharCode(10))
                  .map(s => s.trim())
                  .filter(s => s && s.length < 160 && !editorTexts.has(s));
              } else {
                nonEditorBodyLines = String(document.body.innerText || '')
                  .split(String.fromCharCode(10)).map(s => s.trim()).filter(s => s && s.length < 160);
              }
            } else if (document.body.innerText) {
              nonEditorBodyLines = String(document.body.innerText)
                .split(String.fromCharCode(10)).map(s => s.trim()).filter(s => s && s.length < 160);
            }
          }
          const candidates = [...toasts, ...latchedToasts, ...apiErrors, ...nonEditorBodyLines];
          const deletedRe = new RegExp(deletedSource);
          const securityRe = new RegExp(securitySource);
          const editCapRe = new RegExp(editCapSource);
          const quotaToast = candidates.find(t => /今日发布数达到上限|发布数达到上限|发布次数已达上限|明天再试|-14000/.test(t)) || '';
          const verifyToast = candidates.find(t => /验证码|人机验证|安全验证|滑块验证/.test(t)) || '';
          const missingManuscriptToast = candidates.find(t => deletedRe.test(t)) || '';
          const securityRateLimitToast = candidates.find(t => securityRe.test(t)) || '';
          const noteEditCapToast = candidates.find(t => editCapRe.test(t)) || '';
          const counterTexts = qsa('[class*="count"], [class*="limit"], [class*="error"], [class*="length"]')
            .filter(isVis).map(el => (el.innerText || '').trim()).filter(Boolean);
          let bodyLengthToast = '';
          for (const t of [...toasts, ...latchedToasts, ...counterTexts]) {
            const m = t.match(/(?:^|\\D)(\\d{4,5})\\s*\\/\\s*1000(?:\\D|$)/);
            if (m && Number(m[1]) > 1000) {
              bodyLengthToast = m[1] + '/1000';
              break;
            }
          }
          const progressEls = qsa('[class*="uploading"], [class*="upload"][class*="progress"], [class*="transcoding"], [class*="progress-bar"], [role="progressbar"]').filter(isVis);
          const net = typeof window !== 'undefined' ? window.__stewardReplaceNet : null;
          const netBusy = Boolean(net && net.epoch > 0 && (net.inFlight > 0 || (net.started > 0 && Date.now() - net.lastActivityAt < 1800)));
          const hosts = qsa(['xhs', 'publish', 'btn'].join('-')).filter(isVis);
          const btnIdle = hosts.length > 0 && hosts.every(host => {
            const inner = host.shadowRoot?.querySelector?.('button, [role="button"]') || null;
            const cls = String(host.className || '') + ' ' + String(inner?.className || '');
            const text = String(inner?.innerText || host.innerText || '').trim();
            return !host.disabled && !host.loading && !host.hasAttribute?.('disabled') &&
              host.getAttribute?.('aria-disabled') !== 'true' &&
              !inner?.disabled && inner?.getAttribute?.('aria-disabled') !== 'true' &&
              !/\\b(?:disabled|is-disabled|loading|is-loading)\\b/i.test(cls) &&
              !/(?:发布中|保存中|提交中|处理中)/.test(text);
          });
          const errorSignalPool = [...toasts, ...latchedToasts, ...apiErrors];
          return {
            url,
            quotaToast,
            verifyToast,
            missingManuscriptToast,
            securityRateLimitToast,
            noteEditCapToast,
            bodyLengthToast,
            hasToastError: errorSignalPool.some(t => /失败|错误|异常|限制|频繁|原稿不存在|必须重新发布|已删除|不存在|不可编辑|无法|修改次数已达上限|不可继续修改|100024|300013/.test(t)),
            onEditPage: url.includes(${JSON.stringify(EDIT_PATH)}),
            uploadPending: progressEls.length > 0 || netBusy,
            btnIdle,
          };
        })(${JSON.stringify(DELETED_NOTE_TOAST_SOURCE)}, ${JSON.stringify(SECURITY_RATE_LIMIT_TEXT_SOURCE)}, ${JSON.stringify(NOTE_EDIT_CAP_100024_SOURCE)})`);
        const url = typeof res === 'string' ? res : String(res?.url || '');
        if (detectSecurityRateLimitUrl(url) || (typeof res === 'object' && res?.securityRateLimitToast)) {
          throw new CliError(
            'SECURITY_RATE_LIMIT_300013',
            `security_rate_limit_300013: ${res?.securityRateLimitToast || url}`,
            'Pause this account for security cooldown before retrying.',
            78,
          );
        }
        if (typeof res === 'object' && res?.noteEditCapToast) {
          const err = new CommandExecutionError(`note_edit_cap_100024: ${res.noteEditCapToast}`);
          err.code = 'note_edit_cap_100024';
          throw err;
        }
        if (typeof res === 'object' && res?.bodyLengthToast) {
          const err = new CommandExecutionError(`body_length_exceeded: Xiaohongshu editor counter reports ${res.bodyLengthToast}`);
          err.code = 'body_length_exceeded';
          throw err;
        }
        if (typeof res === 'object' && res?.quotaToast) {
          const err = new CommandExecutionError(`daily_quota_exceeded (-14000): ${res.quotaToast}`);
          err.code = 'daily_quota_exceeded';
          throw err;
        }
        if (typeof res === 'object' && (res?.verifyToast || /captcha|x-verify/i.test(url))) {
          const err = new CommandExecutionError(`verification_required: ${res?.verifyToast || url}`);
          err.code = 'verification_required';
          throw err;
        }
        if (typeof res === 'object' && res?.missingManuscriptToast) {
          const err = new CommandExecutionError(
            `deleted_manuscript_requires_republish: ${res.missingManuscriptToast} — Original note or backing manuscript was deleted on Xiaohongshu; publish a fresh replacement note (kind: "publish", replacesNoteId) and run catalog consolidate`,
          );
          err.code = 'deleted_manuscript_requires_republish';
          throw err;
        }
        if (url.includes(SUCCESS_PATH)) return true;
        if (liveBrowser && typeof res === 'object' && res?.onEditPage && !res?.uploadPending && res?.btnIdle && !res?.hasToastError) {
          idleReadyPolls += 1;
          if (idleReadyPolls >= 20 && idleRetries < 2) {
            idleReadyPolls = 0;
            idleRetries += 1;
            console.error(`Edit submit remained idle on update page; re-invoking publish control (retry ${idleRetries}/2)`);
            await invokePublish();
          }
        } else {
          idleReadyPolls = 0;
        }
        return false;
      },
      90000,
      500,
      'Xiaohongshu edit confirmation',
    );
  } catch (error) {
    if (!['daily_quota_exceeded', 'verification_required', 'deleted_manuscript_requires_republish', 'SECURITY_RATE_LIMIT_300013', 'note_edit_cap_100024', 'body_length_exceeded'].includes(error?.code)) {
      try {
        const state = await page.evaluate(`(() => {
          const isVis = el => {
            if (!el) return false;
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
              if (typeof el.getBoundingClientRect === 'function') {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              }
              return true;
            }
            return el.offsetParent !== null;
          };
          const toasts = Array.from(document.querySelectorAll('[role="alert"], [class*="toast"], [class*="message"], [class*="notice"], [class*="error"], .d-message, .d-toast'))
            .filter(isVis).map(el => (el.innerText || '').trim()).filter(Boolean);
          const watch = typeof window !== 'undefined' ? window.__stewardSubmitWatch : null;
          const latchedToasts = Array.isArray(watch?.latchedToasts) ? watch.latchedToasts : [];
          const apiErrors = Array.isArray(watch?.apiErrors) ? watch.apiErrors : [];
          const lines = (document.body?.innerText || '').split(String.fromCharCode(10)).map(s => s.trim())
            .filter(s => s && s.length < 120 && /失败|限制|审核|频繁|错误|不可|编辑|保存|发布|超过|次数|异常|验证码|原稿|已删除|不存在|重新发布|下架|违规/.test(s));
          const hints = [...new Set([...toasts, ...latchedToasts, ...apiErrors, ...lines])].slice(0, 24);
          const btns = Array.from(document.querySelectorAll('xhs-publish-btn, button')).filter(isVis)
            .filter(el => el.tagName === 'XHS-PUBLISH-BTN' || /保存|发布|确认|完成/.test(el.innerText || ''))
            .map(el => ({ tag: el.tagName, text: (el.innerText || '').trim().slice(0, 40), disabled: Boolean(el.disabled || el.getAttribute('disabled')) })).slice(0, 8);
          return { url: location.href, hints, latchedToasts, apiErrors, btns };
        })()`);
        console.error('Edit submit timeout state:', JSON.stringify(state));
      } catch {}
    }
    throw error;
  }
  return invoked.name;
}

function sameTopics(actual, expected) {
  if (actual.length !== expected.length) return false;
  return expected.every((topic, index) => actual[index]?.name === topic && Boolean(actual[index]?.id));
}


export { normalizeText, normalizeForComparison, parseImagePaths, validateNoteId, validateTitle, validateBody, validateTopics, validateImages, validateVideo, editUrl, waitFor, waitForEditor, openEditor, readEditor, fillTitle, fillBody, addTopic, replaceTopics, replaceImages, replaceVideo, submitEdit, sameTopics, IMAGE_INPUT_SELECTOR };
