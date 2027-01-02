import * as os from 'node:os';
import * as path from 'node:path';
import { copyFile, readFile, rm } from 'node:fs/promises';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { compareCoverImages } from '../../../src/lib/cover-evidence.mjs';
import { waitFor } from './editor-helpers.mjs';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';

const DIALOG_SELECTOR = '[role="dialog"], .d-modal, .d-drawer, [class*="cover-dialog"], [class*="cover-modal"]';
const INPUT_SELECTOR = 'input[data-rednote-cover-input="true"]';
const ACTIVE_DIALOG_SELECTOR = '[data-rednote-cover-dialog="true"]';

const IS_VIS_HELPER = `const isVis = el => {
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
  if (el.offsetParent === null) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  return true;
};
const inCoverPreview = el => {
  if (!el || typeof el.closest !== 'function') return false;
  const anc = el.closest('.cover-plugin-preview');
  if (!anc) return false;
  return Boolean(
    anc.classList?.contains?.('cover-plugin-preview')
    || String(anc.className || '').split(/\s+/).includes('cover-plugin-preview')
  );
};
const findVisibleCoverDialogs = dlgSel =>
  Array.from(document.querySelectorAll(dlgSel)).filter(el => isVis(el) && !inCoverPreview(el));
const findCoverDialogAndInput = dlgSel => {
  const dialogs = findVisibleCoverDialogs(dlgSel);
  const dlgInputs = [...new Set(dialogs.flatMap(el => Array.from(el.querySelectorAll('input[type="file"]'))))]
    .filter(el => /image|\\.jpg|\\.png/i.test(el.accept || '') && !inCoverPreview(el));
  if (dlgInputs.length > 1) return { ambiguous: true, count: dlgInputs.length };
  if (dlgInputs.length === 1) {
    const input = dlgInputs[0];
    const dialog = typeof input.closest === 'function' ? input.closest(dlgSel) : null;
    if (dialog && isVis(dialog) && !inCoverPreview(dialog)) {
      return { dialog, input, count: 1 };
    }
  }
  return null;
};`;

const previewSourceScript = `() => {
  const preview = document.querySelector(
    '.cover-plugin-preview .default[style*="background-image"], ' +
    '.cover-plugin-preview [style*="background-image"]'
  );
  const match = String(preview?.style?.backgroundImage || '').match(/^url\\((['"]?)(.*?)\\1\\)$/);
  const image = Array.from(document.querySelectorAll('.cover-plugin-preview img'))
    .find(img => /^(https?:|blob:)/.test(img.currentSrc || img.src || ''));
  return match?.[2] || image?.currentSrc || image?.src || '';
}`;

const entryVisibilityScript = selector => `(() => {
  ${IS_VIS_HELPER}
  const entries = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
  const visible = entries.map(entry => isVis(entry));
  return { count: entries.length, visible };
})()`;

function activateCoverEntryScript() {
  return `(selector => {
    const entry = document.querySelector(selector);
    if (!entry) return { clicked: false, reason: 'missing-entry' };
    const target = entry.querySelector('.cover-edit-entry-text') || entry;
    const rect = target.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0,
      clientX: rect.left + Math.max(1, rect.width / 2),
      clientY: rect.top + Math.max(1, rect.height / 2),
    };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      target.dispatchEvent(new MouseEvent(type, options));
    }
    return { clicked: true, target: 'cover-edit-entry' };
  })(${JSON.stringify('.cover-plugin-preview .cover-edit-entry')})`;
}

const UPLOAD_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
};

function isFileUrlPermissionBlocked(error) {
  const msg = String(error?.message || error || '');
  return /Not allowed/i.test(msg) || msg.includes('-32000');
}

export async function attachFilesViaDataTransfer(page, files, selector) {
  if (!Array.isArray(files) || !files.length) {
    throw new CommandExecutionError('No files were provided for DataTransfer upload');
  }
  await page.evaluate('window.__stewardUploadFiles = []; window.__stewardUploadParts = []; true');
  const chunkSize = 512 * 1024;
  try {
    for (const filePath of files) {
      const bytes = await readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = UPLOAD_MIME_TYPES[ext] || 'application/octet-stream';
      const name = path.basename(filePath);
      await page.evaluate('window.__stewardUploadParts = []; true');
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        const received = await page.evaluate(
          `(encoded => {
            const binary = atob(encoded);
            const part = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) part[i] = binary.charCodeAt(i);
            window.__stewardUploadParts.push(part);
            return part.byteLength;
          })(${JSON.stringify(chunk.toString('base64'))})`,
        );
        if (Number(received) !== chunk.length) {
          throw new CommandExecutionError(`Incomplete chunk transfer for ${name}`);
        }
      }
      const staged = await page.evaluate(
        `(meta => {
          const parts = window.__stewardUploadParts;
          if (!Array.isArray(parts)) return { ok: false, error: 'Missing file parts' };
          const file = new File(parts, meta.name, { type: meta.mimeType, lastModified: Date.now() });
          window.__stewardUploadParts = [];
          window.__stewardUploadFiles.push(file);
          return { ok: true, size: file.size };
        })(${JSON.stringify({ name, mimeType })})`,
      );
      if (!staged?.ok || Number(staged.size) !== bytes.length) {
        throw new CommandExecutionError(`Failed to reconstruct ${name} in browser memory`);
      }
    }
    const attached = await page.evaluate(
      `((inputSelector, expectedCount) => {
        const candidates = Array.from(document.querySelectorAll(inputSelector));
        const input = candidates.find(el => el.offsetParent !== null) || candidates[0];
        if (!input) return { ok: false, error: 'No matching file input found' };
        const stagedFiles = window.__stewardUploadFiles;
        if (!Array.isArray(stagedFiles) || stagedFiles.length !== expectedCount) {
          return { ok: false, error: 'Staged file count mismatch' };
        }
        const transfer = new DataTransfer();
        for (const f of stagedFiles) transfer.items.add(f);
        delete window.__stewardUploadFiles;
        delete window.__stewardUploadParts;
        try {
          input.files = transfer.files;
        } catch {
          Object.defineProperty(input, 'files', {
            configurable: true,
            value: transfer.files,
          });
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, count: input.files?.length ?? 0 };
      })(${JSON.stringify(selector)}, ${JSON.stringify(files.length)})`,
    );
    if (!attached?.ok || Number(attached.count) !== files.length) {
      throw new CommandExecutionError(
        `The media file input did not accept DataTransfer files: ${attached?.error ?? 'unknown error'}`,
      );
    }
  } finally {
    await page.evaluate('delete window.__stewardUploadFiles; delete window.__stewardUploadParts; true').catch(() => {});
  }
}

export async function attachFiles(page, files, selector, { direct = false, forceDataTransfer = false } = {}) {
  if (forceDataTransfer) {
    await attachFilesViaDataTransfer(page, files, selector);
    return;
  }
  try {
    if (typeof page.setFileInput === 'function' && direct) {
      await page.setFileInput(files, selector);
      return;
    }
    if (typeof page.uploadFiles === 'function') {
      const result = await page.uploadFiles(selector, files);
      if (result?.uploaded !== true || Number(result?.files) !== files.length) {
        throw new CommandExecutionError('The media file input did not confirm the upload');
      }
      return;
    }
    if (typeof page.setFileInput !== 'function') {
      if (typeof page.cdp === 'function' && typeof page.evaluate === 'function') {
        await attachFilesViaDataTransfer(page, files, selector);
        return;
      }
      throw new CommandExecutionError('Update OpenCLI Browser Bridge: local file upload is unavailable');
    }
    // No retry after an ambiguous CDP upload. The controller retains the attempt.
    await page.setFileInput(files, selector);
  } catch (error) {
    if (!isFileUrlPermissionBlocked(error) || typeof page.evaluate !== 'function') {
      throw error;
    }
    await attachFilesViaDataTransfer(page, files, selector);
  }
}

// The upload command attaches the selected file once. Some creator versions
// remove its input after upload or use Mojito's canvas editor without legacy
// thumbnail <img> nodes; detect both states cleanly inside the active dialog.
function selectionStateScript(filename, previousSources, action = 'read') {
  return `(() => {
    ${IS_VIS_HELPER}
    const visible = isVis;
    const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
    if (!visible(dialog)) return null;
    const input = document.querySelector(${JSON.stringify(INPUT_SELECTOR)});
    if (input && (!dialog.contains(input) || (input.files?.length > 0 && input.files[0]?.name !== ${JSON.stringify(filename)}))) return null;
    const freshPreview = Array.from(dialog.querySelectorAll('img')).find(img => {
      const source = img.currentSrc || img.src || '';
      return source.startsWith('blob:') && img.complete && img.naturalWidth > 0 && !${JSON.stringify(previousSources)}.includes(source);
    });
    const dialogButtons = Array.from(dialog.querySelectorAll('button, [role="button"]'));
    const clearBtn = dialogButtons.find(el => visible(el) && el.getAttribute?.('aria-label') === '清除已上传封面')
      || (typeof dialog.querySelector === 'function'
        ? (() => { const el = dialog.querySelector('[aria-label="清除已上传封面"]'); return visible(el) ? el : null; })()
        : null);
    if (!freshPreview && !clearBtn) return null;
    const buttons = dialogButtons
      .filter(el => visible(el) && !el.disabled && !(typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) &&
        el.getAttribute?.('aria-disabled') !== 'true' && /^(确定|完成|保存)$/.test((el.innerText || '').trim()));
    if (buttons.length !== 1) return null;
    ${action === 'confirm' ? 'buttons[0].click();' : ''}
    ${action === 'locate-confirm' ? "buttons[0].setAttribute?.('data-steward-cover-confirm', 'true');" : ''}
    const thumbSrc = freshPreview ? (freshPreview.currentSrc || freshPreview.src) : 'mojito-canvas-uploaded';
    return {
      filename: ${JSON.stringify(filename)},
      hasThumbnail: Boolean(freshPreview),
      editorMode: 'mojito',
      thumbnailSource: thumbSrc,
      fileSelectionEvidence: input ? 'file-input' : (clearBtn ? 'mojito-clear-button-and-ready' : 'attachment-acknowledged-and-fresh-thumbnail'),
      thumbnailSelected: true,
      confirmationClicked: ${action === 'confirm'},
    };
  })()`;
}

export async function readCoverPreviewSource(page) {
  return String(await page.evaluate(previewSourceScript) || '');
}

export async function verifyCoverPreview(coverPath, previewUrl, {
  fetchPreview = null,
  compare = compareCoverImages,
  strict = process.env.XHS_OPS_STRICT_COVER_PREVIEW === '1',
} = {}) {
  let bytes = null;
  if (typeof fetchPreview === 'function') {
    bytes = Buffer.from(await fetchPreview(previewUrl));
  } else {
    let parsed;
    try { parsed = new URL(String(previewUrl || '')); } catch { return null; }
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.xhscdn.com')) return null;
    const response = await fetch(parsed, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!response.ok) throw new CommandExecutionError(`The selected cover preview could not be read (${response.status})`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  const approved = await readFile(coverPath);
  const comparison = await compare(approved, bytes);
  if (comparison.matched) return comparison;
  if (comparison.reason === 'comparison-unavailable' && !strict) {
    console.error('Cover preview verification skipped: comparison tool unavailable');
    return comparison;
  }
  const error = new CommandExecutionError(
    `The selected cover preview differs from the approved image (score=${comparison.score ?? 'null'}, method=${comparison.method})`,
  );
  error.code = 'cover_preview_mismatch';
  error.detail = { comparison, previewUrl };
  throw error;
}

export async function applyCover(page, cover, {
  previewTimeoutMs = 120_000,
  verifyPreview = true,
  fetchPreview = null,
  compare = compareCoverImages,
} = {}) {
  let effectiveCover = cover;
  let tempAsciiCover = null;
  if (typeof cover === 'string' && /[^\x00-\x7F]/.test(cover)) {
    const ext = path.extname(cover).toLowerCase() || '.jpg';
    const candidate = path.join(os.tmpdir(), `xhs-cover-${process.pid}-${Date.now()}${ext}`);
    try {
      await copyFile(cover, candidate);
      tempAsciiCover = candidate;
      effectiveCover = candidate;
    } catch {
      tempAsciiCover = null;
      effectiveCover = cover;
    }
  }
  const filename = path.basename(effectiveCover);
  try {
  await ensureLockFreePage(page);
  const before = await page.evaluate(previewSourceScript);
  const previewSelector = await page.evaluate(`() => {
    ${IS_VIS_HELPER}
    for (const el of document.querySelectorAll('[data-steward-cover-preview], [data-rednote-cover-input], [data-rednote-cover-dialog], [data-steward-cover-choice], [data-steward-cover-confirm]')) {
      el.removeAttribute('data-steward-cover-preview');
      el.removeAttribute('data-rednote-cover-input');
      el.removeAttribute('data-rednote-cover-dialog');
      el.removeAttribute('data-steward-cover-choice');
      el.removeAttribute('data-steward-cover-confirm');
    }
    const candidates = Array.from(document.querySelectorAll(
      '.cover-plugin-preview .default, [class*="cover-preview"]'
    ));
    const preview = candidates.find(el => isVis(el) && el.classList?.contains?.('default'))
      || candidates.find(el => isVis(el) && !(typeof el.closest === 'function' && el.closest('.pk-cover-list')));
    if (!preview) return '';
    preview.setAttribute('data-steward-cover-preview', 'true');
    return '[data-steward-cover-preview="true"]';
  }`);
  if (!previewSelector) throw new CommandExecutionError('The custom cover preview is unavailable; the cover stage remains unsubmitted');
  // Scroll primary cover into viewport center before CDP hover, and fall back to synthetic pointer hover + forced reveal
  // if background window focus shifts prevent CSS :hover from revealing .cover-edit-entry on the first attempt.
  const coverEntry = entryVisibilityScript('.cover-plugin-preview .cover-edit-entry');
  await page.evaluate(`(() => {
    const card = document.querySelector('[data-steward-cover-preview="true"]');
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
    return Boolean(card);
  })()`).catch(() => {});
  const fireSyntheticCoverHover = async () => {
    await page.evaluate(`(() => {
      const card = document.querySelector('[data-steward-cover-preview="true"]');
      if (!card) return false;
      if (typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
        const EventType = (type.startsWith('pointer') && typeof PointerEvent === 'function') ? PointerEvent : MouseEvent;
        card.dispatchEvent(new EventType(type, { bubbles: true, view: window }));
      }
      const entry = document.querySelector('.cover-plugin-preview .cover-edit-entry');
      if (entry && entry.style) {
        entry.style.display = 'flex';
        entry.style.visibility = 'visible';
        entry.style.opacity = '1';
      }
      let anc = entry?.parentElement;
      for (let depth = 0; anc && depth < 6 && anc !== card && !(anc.classList?.contains?.('cover-plugin-preview')); depth += 1) {
        if (anc.style && typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(anc);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) {
            if (cs.display === 'none') anc.style.display = 'block';
            anc.style.visibility = 'visible';
            anc.style.opacity = '1';
          }
        }
        anc = anc.parentElement;
      }
      return true;
    })()`).catch(() => {});
  };
  try {
    await page.hover(previewSelector, { nth: 0, firstOnMulti: false });
  } catch (error) {
    console.error('Cover hover transport:', error.message);
    await fireSyntheticCoverHover();
  }
  console.error('Cover stage: hover completed');
  let hoverFallbackAttempts = 0;
  let lastHoverFallbackAt = 0;
  try {
    await waitFor(page, async () => {
      const entry = await page.evaluate(coverEntry);
      if (entry?.count === 1 && entry.visible?.[0] === true) return true;
      if (entry?.count === 1 && hoverFallbackAttempts < 3 && (hoverFallbackAttempts === 0 || Date.now() - lastHoverFallbackAt >= 2_000)) {
        hoverFallbackAttempts += 1;
        lastHoverFallbackAt = Date.now();
        try { await page.hover(previewSelector, { nth: 0, firstOnMulti: false }); } catch {}
        await fireSyntheticCoverHover();
        const entryAfter = await page.evaluate(coverEntry);
        return entryAfter?.count === 1 && entryAfter.visible?.[0] === true;
      }
      return false;
    }, 12_000, 400, 'visible custom cover control');
  } catch {
    const state = await page.evaluate(coverEntry);
    throw new CommandExecutionError(`The custom cover control is unavailable; the cover stage remains unsubmitted (${JSON.stringify(state)})`);
  }
  const opened = await page.evaluate(activateCoverEntryScript());
  console.error('Cover stage: edit control activated');
  if (!opened?.clicked) throw new CommandExecutionError('The custom cover control is unavailable; the cover stage remains unsubmitted');

  const checkAnyCoverDialog = async () => Boolean(await page.evaluate(`() => {
    ${IS_VIS_HELPER}
    return Boolean(findCoverDialogAndInput(${JSON.stringify(DIALOG_SELECTOR)}) || findVisibleCoverDialogs(${JSON.stringify(DIALOG_SELECTOR)}).length > 0);
  }`));
  let hasDialog = false;
  try {
    await waitFor(page, checkAnyCoverDialog, 2_500, 300, 'custom cover dialog container');
    hasDialog = true;
  } catch {
    hasDialog = false;
  }
  if (!hasDialog && typeof page.click === 'function') {
    console.error('Cover stage: fallback CDP click on edit entry');
    try { await page.hover(previewSelector, { nth: 0, firstOnMulti: false }); } catch {}
    try {
      await page.click('.cover-plugin-preview .cover-edit-entry');
    } catch {
      try { await page.click('.cover-plugin-preview .cover-edit-entry-text'); } catch {}
    }
  }

  let tabSwitchCount = 0;
  let lastTabSwitchAt = 0;
  try {
    await waitFor(page, async () => {
      const allowSwitch = tabSwitchCount < 2 && (Date.now() - lastTabSwitchAt >= 1_500);
      const res = await page.evaluate(`(() => {
        ${IS_VIS_HELPER}
        const found = findCoverDialogAndInput(${JSON.stringify(DIALOG_SELECTOR)});
        if (found) return { ready: true, switched: false };
        if (!${allowSwitch ? 'true' : 'false'}) return { ready: false, switched: false };
        const dlgs = findVisibleCoverDialogs(${JSON.stringify(DIALOG_SELECTOR)});
        for (const dlg of dlgs) {
          const matches = Array.from(dlg.querySelectorAll('*'))
            .filter(el => isVis(el) && (el.innerText || el.textContent || '').trim() === '上传封面');
          const leaf = matches.find(el => !matches.some(other => other !== el && typeof el.contains === 'function' && el.contains(other)));
          if (leaf) {
            const r = typeof leaf.getBoundingClientRect === 'function'
              ? leaf.getBoundingClientRect()
              : { left: 0, top: 0, width: 10, height: 10 };
            const opts = { bubbles: true, cancelable: true, view: window, button: 0,
              clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
            for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
              leaf.dispatchEvent(new MouseEvent(t, opts));
            }
            if (typeof leaf.click === 'function') leaf.click();
            return { ready: false, switched: true };
          }
        }
        return { ready: false, switched: false };
      })()`);
      if (res?.switched) {
        tabSwitchCount += 1;
        lastTabSwitchAt = Date.now();
        console.error('Cover stage: switched to 上传封面 tab');
      }
      return Boolean(res?.ready);
    }, 20_000, 400, 'custom cover editor');
  } catch (error) {
    const diag = await page.evaluate(`() => {
      ${IS_VIS_HELPER}
      const entry = document.querySelector('.cover-plugin-preview .cover-edit-entry');
      const entryRect = entry && typeof entry.getBoundingClientRect === 'function' ? entry.getBoundingClientRect() : null;
      const visDialogs = findVisibleCoverDialogs(${JSON.stringify(DIALOG_SELECTOR)})
        .map(el => ({ tag: el.tagName, cls: String(el.className || '').slice(0, 120), role: el.getAttribute?.('role') ?? null }));
      const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).map(el => ({
        accept: el.accept || '',
        inPreview: inCoverPreview(el),
        parentCls: String(el.parentElement?.className || '').slice(0, 120),
        closestDlgCls: String((typeof el.closest === 'function'
          ? el.closest('[role="dialog"], .d-modal, .d-drawer, [class*="modal"], [class*="dialog"]')
          : null)?.className || '').slice(0, 120),
      }));
      const hints = (document.body?.innerText || '').split(String.fromCharCode(10)).map(s => s.trim())
        .filter(s => s && s.length < 100 && /封面|审核|限制|失败|频繁|加载|旧版本|不可/.test(s)).slice(0, 15);
      return {
        url: typeof location !== 'undefined' ? location.href : '',
        entryRect: entryRect ? { x: Math.round(entryRect.x), y: Math.round(entryRect.y), w: Math.round(entryRect.width), h: Math.round(entryRect.height) } : null,
        visDialogsCount: visDialogs.length,
        visDialogs: visDialogs.slice(0, 6),
        fileInputs: fileInputs.slice(0, 8),
        hints,
      };
    }`);
    console.error('Cover dialog timeout state:', JSON.stringify(diag));
    throw error;
  }

  const selector = await page.evaluate(`() => {
    ${IS_VIS_HELPER}
    const found = findCoverDialogAndInput(${JSON.stringify(DIALOG_SELECTOR)});
    if (!found || found.ambiguous || !found.input || !found.dialog) return '';
    found.input.setAttribute('data-rednote-cover-input', 'true');
    found.dialog.setAttribute('data-rednote-cover-dialog', 'true');
    return ${JSON.stringify(INPUT_SELECTOR)};
  }`);
  if (!selector) throw new CommandExecutionError('A unique custom cover file input was not exposed; the cover stage remains unsubmitted');
  const previousSources = await page.evaluate(`() => {
    const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
    return Array.from(dialog?.querySelectorAll('img') || []).map(img => img.currentSrc || img.src || '');
  }`);
  console.error('Cover stage: file input ready');
  await attachFiles(page, [effectiveCover], selector, { direct: process.env.XHS_HANDOFF_DIRECT_COVER === '1' });
  console.error('Cover stage: file attachment acknowledged');
  await ensureLockFreePage(page);

  const previewWaitStartedAt = Date.now();
  let dataTransferFallbackTried = false;
  try {
    await waitFor(page, async () => {
      if (await page.evaluate(selectionStateScript(filename, previousSources))) return true;
      if (!dataTransferFallbackTried && typeof page.cdp === 'function' && Date.now() - previewWaitStartedAt >= 6_000) {
        const dialogIdle = await page.evaluate(`(() => {
          ${IS_VIS_HELPER}
          const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
          if (!isVis(dialog)) return false;
          const input = document.querySelector(${JSON.stringify(INPUT_SELECTOR)});
          if (input && (input.files?.length || 0) > 0) return false;
          if (Array.from(dialog.querySelectorAll('[class*="loading"], [class*="uploading"], .d-spin')).some(isVis)) return false;
          const hasBlob = Array.from(dialog.querySelectorAll('img')).some(img => {
            const s = img.currentSrc || img.src || '';
            return s.startsWith('blob:') && img.naturalWidth > 0;
          });
          if (hasBlob) return false;
          const dialogButtons = Array.from(dialog.querySelectorAll('button, [role="button"]'));
          if (dialogButtons.some(el => isVis(el) && el.getAttribute?.('aria-label') === '清除已上传封面')) return false;
          return Boolean(input && dialog.contains(input));
        })()`);
        if (dialogIdle) {
          dataTransferFallbackTried = true;
          console.error('Cover stage: native file input remained idle after 6s; retrying via DataTransfer');
          await attachFilesViaDataTransfer(page, [effectiveCover], selector);
          await ensureLockFreePage(page);
        }
      }
      return Boolean(await page.evaluate(selectionStateScript(filename, previousSources)));
    }, previewTimeoutMs, 500, 'custom cover preview');
  } catch (error) {
    const prevDiag = await page.evaluate(`(() => {
      ${IS_VIS_HELPER}
      const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
      const input = document.querySelector(${JSON.stringify(INPUT_SELECTOR)});
      const imgs = Array.from(dialog?.querySelectorAll('img') || []).map(img => ({
        cls: String(img.className || '').slice(0, 80),
        src: String(img.currentSrc || img.src || '').slice(0, 80),
        complete: Boolean(img.complete),
        w: Number(img.naturalWidth || 0),
      }));
      const dialogButtons = Array.from(dialog?.querySelectorAll('button, [role="button"]') || []);
      const btns = dialogButtons.filter(isVis).map(el => ({
        text: (el.innerText || '').trim().slice(0, 30),
        disabled: Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true'),
      }));
      const hasClearBtn = dialogButtons.some(el => isVis(el) && el.getAttribute?.('aria-label') === '清除已上传封面');
      return {
        dialogOpen: isVis(dialog),
        dialogCls: String(dialog?.className || '').slice(0, 120),
        inputFiles: Array.from(input?.files || []).map(f => f.name),
        hasClearBtn,
        imgs: imgs.slice(0, 12),
        btns: btns.slice(0, 12),
      };
    })()`);
    console.error('Cover preview timeout state:', JSON.stringify(prevDiag));
    throw error;
  }

  let selected;
  const nativeClickEnabled = process.env.XHS_OPS_NATIVE_COVER !== '0'
    && process.env.XHS_HANDOFF_NATIVE_COVER !== '0'
    && typeof page.click === 'function';

  if (process.env.XHS_HANDOFF_COVER_REVIEW === '1') {
    const choice = await page.evaluate(selectionStateScript(filename, previousSources));
    await waitFor(page, async () => {
      const after = await page.evaluate(previewSourceScript);
      const shown = await page.evaluate(`() => {
        ${IS_VIS_HELPER}
        const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
        return isVis(dialog);
      }`);
      return Boolean(!shown && after && after !== before);
    }, 240_000, 500, 'operator cover choice');
    selected = { ...choice, confirmationClicked: true, selectionMode: 'operator-review' };
  } else if (nativeClickEnabled) {
    const choice = await page.evaluate(selectionStateScript(filename, previousSources));
    if (!choice) throw new CommandExecutionError('The uploaded cover choice is unavailable');
    if (typeof page.cdp === 'function') {
      await pumpCompositorFrame(page);
      await page.wait({ time: 0.6 });
      await pumpCompositorFrame(page);
    }
    await waitFor(page, async () => Boolean(await page.evaluate(
      selectionStateScript(filename, previousSources, 'locate-confirm'))), 12_000, 400, 'uploaded cover confirmation');
    await page.click('[data-steward-cover-confirm="true"]');
    await pumpCompositorFrame(page);
    selected = { ...choice, thumbnailSelected: true, confirmationClicked: true, selectionMode: 'cdp-native' };
  } else {
    if (typeof page.cdp === 'function') {
      await pumpCompositorFrame(page);
      await page.wait({ time: 0.6 });
      await pumpCompositorFrame(page);
    }
    await waitFor(page, async () => {
      selected = await page.evaluate(selectionStateScript(filename, previousSources, 'confirm'));
      return selected?.confirmationClicked === true;
    }, 12_000, 400, 'confirming the uploaded cover');
    await pumpCompositorFrame(page);
    selected = { ...selected, thumbnailSelected: true, selectionMode: 'dom-fallback' };
  }

  if (!selected?.confirmationClicked || selected.filename !== filename) {
    throw new CommandExecutionError('Custom cover selection could not be confirmed; the cover stage remains unsubmitted');
  }

  // Keep submission outside a visibly open cover editor.
  let after = before;
  const confirmStartedAt = Date.now();
  let confirmRetries = 0;
  try {
    await waitFor(page, async () => {
      await pumpCompositorFrame(page);
      after = await page.evaluate(previewSourceScript);
      const visible = await page.evaluate(`() => {
        ${IS_VIS_HELPER}
        const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
        return isVis(dialog);
      }`);
      if (!visible && after && after !== before) return true;
      if (visible && typeof page.cdp === 'function' && confirmRetries < 2 && Date.now() - confirmStartedAt >= (confirmRetries === 0 ? 2_500 : 6_000)) {
        const busy = await page.evaluate(`() => {
          ${IS_VIS_HELPER}
          const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
          if (!isVis(dialog)) return true;
          return Array.from(dialog.querySelectorAll('[class*="loading"], [class*="uploading"], .d-spin')).some(isVis);
        }`);
        if (!busy) {
          confirmRetries += 1;
          await ensureLockFreePage(page);
          const ready = await page.evaluate(selectionStateScript(filename, previousSources, confirmRetries === 1 && nativeClickEnabled ? 'locate-confirm' : 'confirm'));
          if (ready && confirmRetries === 1 && nativeClickEnabled) {
            try { await page.click('[data-steward-cover-confirm="true"]'); } catch {}
          }
          await pumpCompositorFrame(page);
        }
      }
      return false;
    }, Math.min(previewTimeoutMs, 60_000), 400, 'confirmed cover and closed editor');
  } catch (error) {
    const state = await page.evaluate(`() => {
      ${IS_VIS_HELPER}
      const dialog = document.querySelector(${JSON.stringify(ACTIVE_DIALOG_SELECTOR)});
      const canvases = Array.from(dialog?.querySelectorAll('canvas') || []).map(c => ({ w: c.width, h: c.height }));
      return {
        open: isVis(dialog),
        nativelyOccluded: typeof window !== 'undefined' && typeof window.__stewardIsNativelyOccluded === 'function' ? window.__stewardIsNativelyOccluded() : null,
        canvases,
        messages: (document.body?.innerText || '').split(String.fromCharCode(10)).map(s => s.trim())
          .filter(s => /PK|封面|裁剪|上传失败|确定|完成|取消/.test(s) && s.length < 100).slice(-35),
        controls: Array.from(dialog?.querySelectorAll('button,[role="button"],[role="switch"],input[type="checkbox"]') || [])
          .filter(isVis)
          .map(el => ({ text: (el.innerText || '').trim(), title: el.title,
            disabled: Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true'),
            checked: el.checked ?? el.getAttribute?.('aria-checked'), role: el.getAttribute?.('role') })),
      };
    }`);
    console.error('Cover confirmation feedback:', JSON.stringify({ ...state, before, after, confirmRetries }));
    throw error;
  }

  await page.wait({ time: typeof page.cdp === 'function' ? 0.25 : 1 });

  let previewComparison = null;
  let bytesCompared = false;
  const skipRemotePreviewFetch = process.env.XHS_OPS_FAST_COVER_VERIFY !== '0' && !fetchPreview && Boolean(after && after !== before);
  if (verifyPreview && !skipRemotePreviewFetch) {
    previewComparison = await verifyCoverPreview(cover, after, { fetchPreview, compare });
    bytesCompared = Boolean(previewComparison && previewComparison.reason !== 'comparison-unavailable');
  }

  return {
    ...selected,
    previousSource: before,
    source: after,
    selectionVerified: true,
    identityVerifiedAfterSave: false,
    bytesCompared,
    ...(previewComparison ? { previewComparison } : {}),
  };
  } finally {
    if (tempAsciiCover) {
      await rm(tempAsciiCover, { force: true }).catch(() => {});
    }
  }
}
