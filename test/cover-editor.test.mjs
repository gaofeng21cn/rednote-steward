import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import vm from 'node:vm';
import { applyCover, verifyCoverPreview } from '../adapters/opencli/xiaohongshu/cover-editor.mjs';

function coverPage(options = {}) {
  const observed = { uploads: 0, confirmations: 0, outsideClicks: 0, hovered: false, entryActivations: 0 };
  let opened = false;
  let closed = false;
  let inputRemoved = false;
  let images = [{ src: 'https://example.invalid/old-thumbnail.jpg', complete: true, naturalWidth: 100 }];
  const node = properties => Object.defineProperties({
    offsetParent: {},
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
    getAttribute(name) { return this.attributes[name] ?? null; },
  }, Object.getOwnPropertyDescriptors(properties));
  const preview = node({ style: { backgroundImage: 'url("https://example.invalid/before.jpg?token=old")' } });
  const outside = node({ innerText: '保存', click() { observed.outsideClicks++; } });
  const loading = node({});
  const input = node({ accept: 'image/png,image/jpeg', files: [], closest: () => dialog });
  const button = node({ innerText: '完成', disabled: Boolean(options.disabled), click() {
    observed.confirmations++;
    closed = true;
    preview.style.backgroundImage = options.unquoted
      ? 'url(https://example.invalid/selected.jpg?token=new)'
      : 'url("https://example.invalid/selected.jpg?token=new")';
  } });
  if (options.ariaDisabled) button.attributes['aria-disabled'] = 'true';
  const entryText = node({
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    dispatchEvent: () => {
      observed.entryActivations++;
      opened = true;
    },
  });
  const entry = node({
    querySelector: selector => selector === '.cover-edit-entry-text' ? entryText : null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    dispatchEvent: () => {
      observed.entryActivations++;
      opened = true;
    },
  });
  const dialog = node({
    get offsetParent() { return opened && !closed ? {} : null; },
    contains: el => !inputRemoved && el === input,
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return inputRemoved ? [] : [input];
      if (selector === 'img') return images;
      if (selector === '[class*="loading"], [class*="uploading"]') return options.loading ? [loading] : [];
      if (selector === 'button, [role="button"]') return [button];
      throw new Error(`Unexpected dialog selector ${selector}`);
    },
  });
  const wrapper = node({
    get offsetParent() { return opened && !closed ? {} : null; },
    querySelectorAll: selector => selector === 'input[type="file"]' ? [input] : [],
  });
  const otherInput = node({ accept: 'image/png', closest: () => otherDialog });
  const otherDialog = node({ querySelectorAll: selector => selector === 'input[type="file"]' ? [otherInput] : [] });
  const all = [preview, input, dialog, wrapper, button, outside];
  const document = {
    querySelector(selector) {
      if (selector.startsWith('.cover-plugin-preview .default[style')) return preview;
      if (selector === 'input[data-rednote-cover-input="true"]') return !inputRemoved && input.attributes['data-rednote-cover-input'] ? input : null;
      if (selector === '[data-rednote-cover-dialog="true"]') return dialog.attributes['data-rednote-cover-dialog'] ? dialog : null;
      if (selector === '.cover-plugin-preview .cover-edit-entry') return entry;
      throw new Error(`Unexpected document selector ${selector}`);
    },
    querySelectorAll(selector) {
      if (selector === '.cover-plugin-preview img') return [{ src: 'data:image/png;base64,decorative' }];
      if (selector.startsWith('[data-steward-cover-preview]')) return all;
      if (selector === '.cover-plugin-preview .default, [class*="cover-preview"]') return [preview];
      if (selector === '.cover-plugin-preview .cover-edit-entry') return [entry];
      if (selector.startsWith('[role="dialog"]')) return options.ambiguous ? [dialog, otherDialog] : [wrapper, dialog];
      // There is a real enabled save button outside the dialog. It must never be used.
      if (selector === 'button, [role="button"]') return [outside, button];
      throw new Error(`Unexpected document selector ${selector}`);
    },
  };
  const page = {
    evaluate: async source => {
      const result = vm.runInNewContext(`(${source})`, {
        document,
        window: {},
        MouseEvent: class {
          constructor(type, options) { this.type = type; this.options = options; }
        },
      });
      return typeof result === 'function' ? result() : result;
    },
    hover: async (selector, options) => {
      assert.equal(selector, '[data-steward-cover-preview="true"]');
      assert.deepEqual(options, { nth: 0, firstOnMulti: false });
      observed.hovered = true;
    },
    setFileInput: async (files, selector) => {
      observed.uploads++;
      assert.equal(selector, 'input[data-rednote-cover-input="true"]');
      assert.equal(files.length, 1);
      input.files = [{ name: options.wrongFilename ? 'another.png' : path.basename(files[0]) }];
      inputRemoved = Boolean(options.removeInputAfterUpload);
      images = [{
        src: options.stale ? 'https://example.invalid/old-thumbnail.jpg' : 'blob:https://example.invalid/new-upload',
        complete: !options.incomplete,
        naturalWidth: options.incomplete ? 0 : 200,
        classList: { contains: name => name === 'uploaded-thumbnail-img' && !options.stale },
      }];
    },
    // A pending state is enough to test rejection without a real 30-second wait.
    wait: async (waitOptions = {}) => {
      if (waitOptions.time === 1) return;
      throw new Error('Cover UI remains pending');
    },
  };
  return { page, observed };
}

test('cover selection uses the active dialog, decodes CSS URLs and defers persisted identity verification', async () => {
  const { page, observed } = coverPage();
  const result = await applyCover(page, '/synthetic/cover.png');
  assert.deepEqual(observed, { uploads: 1, confirmations: 1, outsideClicks: 0, hovered: true, entryActivations: 5 });
  assert.equal(result.filename, 'cover.png');
  assert.equal(result.previousSource, 'https://example.invalid/before.jpg?token=old');
  assert.equal(result.source, 'https://example.invalid/selected.jpg?token=new');
  assert.equal(result.selectionVerified, true);
  assert.equal(result.identityVerifiedAfterSave, false);
  assert.equal(result.bytesCompared, false);
  assert.equal(result.thumbnailSource, 'blob:https://example.invalid/new-upload');
  assert.equal(result.fileSelectionEvidence, 'file-input');
});

test('cover preview also extracts an unquoted CSS URL', async () => {
  const { page } = coverPage({ unquoted: true });
  assert.equal((await applyCover(page, '/synthetic/cover.png')).source, 'https://example.invalid/selected.jpg?token=new');
});

test('cover selection succeeds after the platform removes the replaced file input', async () => {
  const { page, observed } = coverPage({ removeInputAfterUpload: true });
  const result = await applyCover(page, '/synthetic/cover.png');
  assert.equal(observed.uploads, 1);
  assert.equal(observed.confirmations, 1);
  assert.equal(result.thumbnailSource, 'blob:https://example.invalid/new-upload');
  assert.equal(result.fileSelectionEvidence, 'attachment-acknowledged-and-fresh-thumbnail');
});

test('cover confirmation succeeds even when the creator retains a hidden modal node', async () => {
  const { page, observed } = coverPage({ delayedClose: true });
  const result = await applyCover(page, '/synthetic/cover.png');
  assert.equal(observed.uploads, 1);
  assert.equal(observed.confirmations, 1);
  assert.equal(result.selectionVerified, true);
  assert.equal(result.source, 'https://example.invalid/selected.jpg?token=new');
});

for (const [description, options] of [
  ['stale thumbnail', { stale: true }],
  ['wrong local filename', { wrongFilename: true }],
  ['incomplete thumbnail', { incomplete: true }],
  ['disabled confirmation', { disabled: true }],
  ['aria-disabled confirmation', { ariaDisabled: true }],
]) {
  test(`cover selection waits for ${description} and never clicks an outside save button`, async () => {
    const { page, observed } = coverPage(options);
    await assert.rejects(applyCover(page, '/synthetic/cover.png'), /Cover UI remains pending/);
    assert.equal(observed.uploads, 1);
    assert.equal(observed.confirmations, 0);
    assert.equal(observed.outsideClicks, 0);
  });
}

test('two distinct active cover file inputs stop before attachment', async () => {
  const { page, observed } = coverPage({ ambiguous: true });
  await assert.rejects(applyCover(page, '/synthetic/cover.png'), /unique custom cover file input/);
  assert.equal(observed.uploads, 0);
  assert.equal(observed.confirmations, 0);
});

function advancedCoverPage({ mojito = false, requireTabSwitch = false, fixedModal = false, withNativeClick = true, removeInputAfterUpload = false } = {}) {
  const observed = { uploads: 0, confirmations: 0, tabSwitches: 0, clicks: [] };
  let opened = false;
  let closed = false;
  let tabSwitched = !requireTabSwitch;
  let uploadedReady = false;

  const node = (properties = {}) => {
    const attrs = {};
    const cls = String(properties.className || '').split(/\s+/).filter(Boolean);
    return Object.defineProperties({
      offsetParent: fixedModal ? null : {},
      style: { display: 'block', visibility: 'visible', opacity: '1' },
      attributes: attrs,
      classList: { contains: name => cls.includes(name) },
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 320, height: 240 }),
      setAttribute(name, value) { attrs[name] = value; },
      removeAttribute(name) { delete attrs[name]; },
      hasAttribute(name) { return Object.hasOwn(attrs, name); },
      getAttribute(name) { return attrs[name] ?? null; },
    }, Object.getOwnPropertyDescriptors(properties));
  };

  const preview = node({
    className: 'default',
    style: { display: 'block', visibility: 'visible', opacity: '1', backgroundImage: 'url("https://sns-img-bd.xhscdn.com/first-frame.jpg")' },
  });
  const decoyInput = node({
    accept: 'image/png',
    className: 'decoy-input',
    closest: selector => selector?.includes('cover-plugin-preview') ? previewBox : null,
  });
  const previewBox = node({
    className: 'cover-plugin-preview',
    querySelectorAll: () => [decoyInput],
  });
  decoyInput.parentElement = previewBox;

  const uploadInput = node({
    accept: 'image/png,image/jpeg',
    files: [],
    closest: selector => selector?.includes('dialog') || selector?.includes('modal') ? dialog : null,
  });
  const tabButton = node({
    innerText: '上传封面',
    dispatchEvent() {},
    click() {
      observed.tabSwitches++;
      tabSwitched = true;
    },
  });
  const clearButton = node({
    attributes: { 'aria-label': '清除已上传封面' },
    getBoundingClientRect: () => (uploadedReady ? { left: 10, top: 10, width: 24, height: 24 } : { width: 0, height: 0 }),
  });
  clearButton.getAttribute = name => clearButton.attributes[name] ?? null;
  clearButton.hasAttribute = name => Object.hasOwn(clearButton.attributes, name);

  const confirmButton = node({
    innerText: '完成',
    disabled: false,
    click() {
      observed.confirmations++;
      closed = true;
      preview.style.backgroundImage = 'url("https://sns-img-bd.xhscdn.com/custom-cover.jpg")';
    },
  });
  const thumbnailImg = node({
    src: 'blob:https://example.invalid/uploaded-thumb',
    complete: true,
    naturalWidth: 240,
    className: 'uploaded-thumbnail-img',
    click() {},
  });

  const entry = node({
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    dispatchEvent() { opened = true; },
    querySelector: () => null,
  });
  const dialog = node({
    className: 'd-modal',
    getBoundingClientRect: () => (opened && !closed ? { left: 0, top: 0, width: 600, height: 500 } : { width: 0, height: 0 }),
    contains: el => (tabSwitched && !(removeInputAfterUpload && uploadedReady) ? el === uploadInput : false),
    querySelector: selector => {
      if (selector === '[aria-label="清除已上传封面"]') return uploadedReady && mojito ? clearButton : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return tabSwitched && !(removeInputAfterUpload && uploadedReady) ? [uploadInput] : [];
      if (selector === 'img') return mojito ? [] : (uploadedReady ? [thumbnailImg] : []);
      if (selector === '[class*="loading"], [class*="uploading"]') return [];
      if (selector === 'button, [role="button"]') {
        return [tabButton, ...(mojito && uploadedReady ? [clearButton] : []), confirmButton];
      }
      if (selector === '*') return [tabButton, confirmButton];
      return [];
    },
  });

  const all = [preview, previewBox, decoyInput, uploadInput, dialog, tabButton, clearButton, confirmButton, entry];
  const document = {
    querySelector(selector) {
      if (selector.startsWith('.cover-plugin-preview .default[style')) return preview;
      if (selector === 'input[data-rednote-cover-input="true"]') {
        return !(removeInputAfterUpload && uploadedReady) && uploadInput.attributes['data-rednote-cover-input'] ? uploadInput : null;
      }
      if (selector === '[data-rednote-cover-dialog="true"]') return dialog.attributes['data-rednote-cover-dialog'] ? dialog : null;
      if (selector === '.cover-plugin-preview .cover-edit-entry') return entry;
      if (selector === '[data-steward-cover-choice="true"]') return thumbnailImg;
      if (selector === '[data-steward-cover-confirm="true"]') return confirmButton;
      return null;
    },
    querySelectorAll(selector) {
      if (selector.startsWith('[data-steward-cover-preview]')) return all;
      if (selector.includes('.cover-plugin-preview .default')) return [preview];
      if (selector === '.cover-plugin-preview .cover-edit-entry') return [entry];
      if (selector === 'input[type="file"]') return tabSwitched ? [decoyInput, uploadInput] : [decoyInput];
      if (selector.startsWith('[role="dialog"]')) return opened && !closed ? [dialog] : [];
      if (selector === 'button, [role="button"]') return [confirmButton];
      return [];
    },
  };

  const page = {
    evaluate: async source => {
      const result = vm.runInNewContext(`(${source})`, {
        document,
        window: {
          getComputedStyle: el => el.style || { display: 'block', visibility: 'visible', opacity: '1' },
        },
        getComputedStyle: el => el.style || { display: 'block', visibility: 'visible', opacity: '1' },
        MouseEvent: class { constructor(t, o) { this.type = t; this.options = o; } },
        PointerEvent: class { constructor(t, o) { this.type = t; this.options = o; } },
      });
      return typeof result === 'function' ? result() : result;
    },
    hover: async () => {},
    setFileInput: async (files, selector) => {
      observed.uploads++;
      assert.equal(selector, 'input[data-rednote-cover-input="true"]');
      uploadInput.files = [{ name: path.basename(files[0]) }];
      uploadedReady = true;
    },
    ...(withNativeClick ? {
      click: async selector => {
        observed.clicks.push(selector);
        if (selector === '[data-steward-cover-confirm="true"]') confirmButton.click();
      },
    } : {}),
    wait: async () => {},
  };
  return { page, observed };
}

test('fixed modal with offsetParent=null switches to 上传封面 tab and excludes .cover-plugin-preview', async () => {
  const { page, observed } = advancedCoverPage({ fixedModal: true, requireTabSwitch: true, mojito: false });
  const result = await applyCover(page, '/synthetic/cover.png', { verifyPreview: false });
  assert.equal(observed.tabSwitches, 1);
  assert.equal(observed.uploads, 1);
  assert.equal(result.selectionMode, 'cdp-native');
  assert.equal(result.editorMode, 'legacy');
  assert.deepEqual(observed.clicks, ['[data-steward-cover-choice="true"]', '[data-steward-cover-confirm="true"]']);
});

test('Mojito cover dialog uses clear-button readiness and native CDP confirmation by default', async () => {
  const { page, observed } = advancedCoverPage({ fixedModal: true, mojito: true, removeInputAfterUpload: true });
  const result = await applyCover(page, '/synthetic/cover.png', { verifyPreview: false });
  assert.equal(observed.uploads, 1);
  assert.equal(result.editorMode, 'mojito');
  assert.equal(result.selectionMode, 'cdp-native');
  assert.equal(result.fileSelectionEvidence, 'mojito-clear-button-and-ready');
  assert.deepEqual(observed.clicks, ['[data-steward-cover-confirm="true"]']);
});

test('verifyCoverPreview rejects first-frame fallback mismatch and passes when CDN cover matches', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-cover-preview-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const coverFile = path.join(dir, 'cover.png');
  await fs.writeFile(coverFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));

  await assert.rejects(
    verifyCoverPreview(coverFile, 'https://sns-img-bd.xhscdn.com/first-frame.jpg', {
      fetchPreview: async () => Buffer.from('first-frame-bytes'),
      compare: async () => ({ matched: false, score: 0.8606, method: 'ffmpeg-ssim' }),
    }),
    error => error.code === 'cover_preview_mismatch' && /0\.8606/.test(error.message),
  );

  const ok = await verifyCoverPreview(coverFile, 'https://sns-img-bd.xhscdn.com/custom.jpg', {
    fetchPreview: async () => Buffer.from('custom-bytes'),
    compare: async () => ({ matched: true, score: 0.992, method: 'ffmpeg-ssim' }),
  });
  assert.equal(ok.matched, true);
});

test('applyCover recovers when cover-edit-entry and its wrapper start hidden until synthetic hover reveal', async () => {
  const { page, observed } = advancedCoverPage({ fixedModal: true, requireTabSwitch: true, mojito: false });
  const originalEvaluate = page.evaluate;
  const wrapperStyle = { display: 'none', visibility: 'hidden', opacity: '0' };
  const entryStyle = { display: 'none', visibility: 'hidden', opacity: '0' };
  let hoverCalls = 0;
  let revealApplied = false;
  page.hover = async () => {
    hoverCalls += 1;
  };
  page.evaluate = async source => {
    if (source.includes('return { count: entries.length, visible };')) {
      const visible = revealApplied || (entryStyle.display !== 'none' && entryStyle.visibility !== 'hidden' && entryStyle.opacity !== '0'
        && wrapperStyle.display !== 'none' && wrapperStyle.visibility !== 'hidden' && wrapperStyle.opacity !== '0');
      return { count: 1, visible: [visible] };
    }
    if (source.includes('let anc = entry?.parentElement;')) {
      entryStyle.display = 'flex';
      entryStyle.visibility = 'visible';
      entryStyle.opacity = '1';
      wrapperStyle.display = 'block';
      wrapperStyle.visibility = 'visible';
      wrapperStyle.opacity = '1';
      revealApplied = true;
      return true;
    }
    return originalEvaluate(source);
  };
  const result = await applyCover(page, '/synthetic/cover.png', { verifyPreview: false });
  assert.ok(hoverCalls >= 2);
  assert.equal(revealApplied, true);
  assert.equal(wrapperStyle.display, 'block');
  assert.equal(wrapperStyle.visibility, 'visible');
  assert.equal(entryStyle.display, 'flex');
  assert.equal(observed.uploads, 1);
  assert.equal(result.editorMode, 'legacy');
});

test('applyCover reveals hidden ancestor style nodes via real vm evaluation', async () => {
  let opened = false;
  let closed = false;
  let uploadedReady = false;
  const node = props => Object.defineProperties({
    attributes: {},
    style: { display: 'block', visibility: 'visible', opacity: '1' },
    classList: { contains: () => false },
    setAttribute(k, v) { this.attributes[k] = v; },
    removeAttribute(k) { delete this.attributes[k]; },
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    getBoundingClientRect() { return { left: 10, top: 20, width: 80, height: 30 }; },
  }, Object.getOwnPropertyDescriptors(props));

  const preview = node({
    className: 'default',
    classList: { contains: name => name === 'default' },
    style: { display: 'block', visibility: 'visible', opacity: '1', backgroundImage: 'url("https://example.invalid/before.jpg")' },
    dispatchEvent() {},
    scrollIntoView() {},
  });
  const previewBox = node({
    className: 'cover-plugin-preview',
    classList: { contains: name => name === 'cover-plugin-preview' },
  });
  const hiddenWrap = node({
    style: { display: 'none', visibility: 'hidden', opacity: '0' },
    parentElement: previewBox,
  });
  const entry = node({
    style: { display: 'none', visibility: 'hidden', opacity: '0' },
    parentElement: hiddenWrap,
    querySelector: () => null,
    dispatchEvent() { opened = true; },
  });
  const input = node({
    accept: 'image/png,image/jpeg',
    files: [],
    closest: sel => sel?.includes('dialog') || sel?.includes('modal') ? dialog : null,
  });
  const clearBtn = node({
    attributes: { 'aria-label': '清除已上传封面' },
    getBoundingClientRect: () => (uploadedReady ? { left: 10, top: 10, width: 24, height: 24 } : { width: 0, height: 0 }),
  });
  const confirmBtn = node({
    innerText: '完成',
    disabled: false,
    click() {
      closed = true;
      preview.style.backgroundImage = 'url("https://sns-img-bd.xhscdn.com/custom-cover.jpg")';
    },
  });
  const dialog = node({
    className: 'd-modal',
    getBoundingClientRect: () => (opened && !closed ? { left: 0, top: 0, width: 600, height: 500 } : { width: 0, height: 0 }),
    contains: el => el === input,
    querySelector: sel => sel === '[aria-label="清除已上传封面"]' && uploadedReady ? clearBtn : null,
    querySelectorAll(sel) {
      if (sel === 'input[type="file"]') return [input];
      if (sel === 'img') return [];
      if (sel === '[class*="loading"], [class*="uploading"]') return [];
      if (sel === 'button, [role="button"]') return [...(uploadedReady ? [clearBtn] : []), confirmBtn];
      return [];
    },
  });
  const all = [preview, previewBox, hiddenWrap, entry, input, clearBtn, confirmBtn, dialog];
  const document = {
    querySelector(sel) {
      if (sel.startsWith('.cover-plugin-preview .default[style')) return preview;
      if (sel === '[data-steward-cover-preview="true"]') return preview;
      if (sel === '.cover-plugin-preview .cover-edit-entry') return entry;
      if (sel === 'input[data-rednote-cover-input="true"]') return input.attributes['data-rednote-cover-input'] ? input : null;
      if (sel === '[data-rednote-cover-dialog="true"]') return dialog.attributes['data-rednote-cover-dialog'] ? dialog : null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.startsWith('[data-steward-cover-preview]')) return all;
      if (sel.includes('.cover-plugin-preview .default')) return [preview];
      if (sel === '.cover-plugin-preview .cover-edit-entry') return [entry];
      if (sel === 'input[type="file"]') return [input];
      if (sel.startsWith('[role="dialog"]')) return opened && !closed ? [dialog] : [];
      if (sel === 'button, [role="button"]') return [confirmBtn];
      return [];
    },
  };
  const page = {
    evaluate: async source => {
      const result = vm.runInNewContext(`(${source})`, {
        document,
        window: {},
        getComputedStyle: el => {
          if (el === entry && (hiddenWrap.style.display === 'none' || hiddenWrap.style.visibility === 'hidden' || hiddenWrap.style.opacity === '0')) {
            return { display: 'none', visibility: 'hidden', opacity: '0' };
          }
          return el.style || { display: 'block', visibility: 'visible', opacity: '1' };
        },
        MouseEvent: class { constructor(t, o) { this.type = t; this.options = o; } },
      });
      return typeof result === 'function' ? result() : result;
    },
    hover: async () => {},
    setFileInput: async (files) => {
      input.files = [{ name: path.basename(files[0]) }];
      uploadedReady = true;
    },
    wait: async () => {},
  };
  const result = await applyCover(page, '/synthetic/cover.png', { verifyPreview: false });
  assert.equal(hiddenWrap.style.display, 'block');
  assert.equal(hiddenWrap.style.visibility, 'visible');
  assert.equal(hiddenWrap.style.opacity, '1');
  assert.equal(entry.style.display, 'flex');
  assert.equal(result.editorMode, 'mojito');
});
