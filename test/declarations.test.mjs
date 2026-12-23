import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  applyDeclarations,
  hydrateOriginalStatementPermission,
  readDeclarations,
  validateDeclarations,
} from '../adapters/opencli/xiaohongshu/declarations.mjs';

function fixture(specs = [], { confirmationDialog = false } = {}) {
  let clicks = 0, evaluations = 0, dialog = false;
  const labels = specs.map(({ text, checked = false, disabled = false }) => {
    const control = { offsetParent: {}, checked, disabled,
      matches: () => true, getAttribute: () => null,
      click() { clicks++; this.checked = !this.checked; if (confirmationDialog) dialog = true; },
    };
    return { offsetParent: {}, innerText: text, getAttribute: () => null,
      matches: () => false, querySelector: () => control, control };
  });
  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith('label')) return labels;
      if (selector.startsWith('[role="dialog"]')) return dialog ? [{ offsetParent: {}, innerText: '请阅读并确认声明' }] : [];
      return [];
    }, getElementById: () => null,
  };
  const page = { evaluate(source) { evaluations++; return vm.runInNewContext(source, { document }); } };
  return { page, labels, clicks: () => clicks, evaluations: () => evaluations };
}

function creatorSwitchFixture({ checked = false, disabled = false, disabledReason = '', withAgreementModal = true } = {}) {
  let switchClicks = 0, agreementClicks = 0, confirmClicks = 0;
  let isChecked = checked;
  let modalOpen = false;
  let agreementChecked = false;

  const inputEl = {
    offsetParent: null, // native checkbox inside .d-switch-simulator is often CSS-hidden
    get checked() { return isChecked; },
    disabled,
    matches: (sel) => sel.includes('input[type="checkbox"]'),
    getAttribute: () => null,
  };
  const simEl = {
    offsetParent: {},
    get className() { return `d-switch-simulator ${isChecked ? 'checked' : 'unchecked'}${disabled ? ' disabled' : ''}`; },
    getAttribute: () => null,
  };
  const switchEl = {
    offsetParent: {},
    get className() { return `d-switch${disabled ? ' disabled' : ''}`; },
    getAttribute: () => null,
    click() {
      switchClicks += 1;
      if (!isChecked && withAgreementModal) {
        modalOpen = true;
        agreementChecked = false;
      } else {
        isChecked = !isChecked;
      }
    },
  };
  const titleNode = { innerText: '原创声明' };
  const wrapper = {
    offsetParent: {},
    className: 'original-wrapper',
    innerText: disabledReason ? `原创声明 ${disabledReason}` : '原创声明',
    matches: (sel) => sel.includes('.original-wrapper'),
    querySelector(sel) {
      if (sel.includes('.switch-name')) return titleNode;
      if (sel.includes('.d-switch,')) return switchEl;
      if (sel === '.d-switch-simulator') return simEl;
      if (sel.includes('input[type="checkbox"]')) return inputEl;
      return null;
    },
  };

  const modalCbInput = {
    offsetParent: {},
    get checked() { return agreementChecked; },
    matches: (sel) => sel.includes('input[type="checkbox"]'),
    click() {
      agreementClicks += 1;
      agreementChecked = !agreementChecked;
    },
  };
  const modalCbHost = {
    id: 'originalCheckBox',
    offsetParent: {},
    get className() { return `d-checkbox ${agreementChecked ? 'checked' : ''}`; },
    matches: () => false,
    querySelector: (sel) => sel.includes('input[type="checkbox"]') ? modalCbInput : null,
  };
  const confirmBtn = {
    offsetParent: {},
    innerText: '声明原创',
    get disabled() { return !agreementChecked; },
    get className() { return `d-button ${agreementChecked ? '' : 'disabled'}`; },
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
      if (agreementChecked) {
        isChecked = true;
        modalOpen = false;
      }
    },
  };
  const modalEl = {
    offsetParent: {},
    className: 'd-modal creator-modal-style',
    innerText: '笔记完成原创声明后，将获得以下权益\n我已阅读并同意 《原创声明须知》\n取消 声明原创',
    querySelector(sel) {
      if (sel === '#originalCheckBox') return modalCbHost;
      if (sel.includes('input[type="checkbox"]')) return modalCbInput;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('button')) return [confirmBtn];
      return [];
    },
  };

  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith('label')) return [];
      if (selector.includes('.original-wrapper')) return [wrapper];
      if (selector.includes('.creator-modal-style') || selector.startsWith('[role="dialog"]')) {
        return modalOpen ? [modalEl] : [];
      }
      return [];
    },
    getElementById: () => null,
  };

  const page = {
    wait: async () => {},
    evaluate(source) { return vm.runInNewContext(source, { document }); },
  };
  return {
    page,
    isChecked: () => isChecked,
    modalOpen: () => modalOpen,
    counts: () => ({ switchClicks, agreementClicks, confirmClicks }),
  };
}

test('declarations are opt-in and require explicit boolean values', async () => {
  assert.deepEqual(validateDeclarations({}), {});
  assert.deepEqual(validateDeclarations({ original: 'true', 'ai-declaration': false }), { original: true, aiGenerated: false });
  assert.throws(() => validateDeclarations({ original: '转载' }), /true or false/);
  const f = fixture();
  const actual = await applyDeclarations(f.page);
  assert.equal(actual.confirmed, true);
  assert.equal(f.evaluations(), 0);
  assert.equal(actual.capabilities.original, 'unknown');
});

test('an exact original declaration checkbox is clicked once and reread', async () => {
  const f = fixture([{ text: '原创声明' }]);
  const actual = await applyDeclarations(f.page, { original: true });
  assert.equal(f.clicks(), 1);
  assert.equal(actual.observed.original, true);
  assert.match(actual.verification, /composer-controls-only/);
  await applyDeclarations(f.page, { original: true });
  assert.equal(f.clicks(), 1);
});

test('Creator Center .original-wrapper d-switch and 原创声明须知 agreement modal are confirmed end-to-end', async () => {
  const f = creatorSwitchFixture({ checked: false, withAgreementModal: true });
  const before = await readDeclarations(f.page);
  assert.equal(before.values.original, false);

  const applied = await applyDeclarations(f.page, { original: true });
  assert.equal(applied.confirmed, true);
  assert.equal(applied.observed.original, true);
  assert.equal(f.isChecked(), true);
  assert.equal(f.modalOpen(), false);
  assert.deepEqual(f.counts(), { switchClicks: 1, agreementClicks: 1, confirmClicks: 1 });

  // Re-applying when already checked is an idempotent no-op
  const reapplied = await applyDeclarations(f.page, { original: true });
  assert.equal(reapplied.observed.original, true);
  assert.deepEqual(f.counts(), { switchClicks: 1, agreementClicks: 1, confirmClicks: 1 });
});

test('Creator Center disabled .original-wrapper (e.g. <10s video) fails closed with disabled reason', async () => {
  const f = creatorSwitchFixture({ checked: false, disabled: true, disabledReason: '视频时长小于10s，暂不支持原创声明' });
  await assert.rejects(applyDeclarations(f.page, { original: true }), /disabled.*视频时长小于10s/);
  assert.deepEqual(f.counts(), { switchClicks: 0, agreementClicks: 0, confirmClicks: 0 });
});

test('repost language and ambiguous original controls never become original claims', async () => {
  const repost = fixture([{ text: '来源转载' }]);
  await assert.rejects(applyDeclarations(repost.page, { original: true }), /unsupported/);
  assert.equal(repost.clicks(), 0);
  const ambiguous = fixture([{ text: '原创声明' }, { text: '声明原创' }]);
  await assert.rejects(applyDeclarations(ambiguous.page, { original: true }), /ambiguous/);
  assert.equal(ambiguous.clicks(), 0);
});

test('AI declaration false is applied only when explicitly requested', async () => {
  const f = fixture([{ text: '内容由 AI 生成', checked: true }]);
  const actual = await applyDeclarations(f.page, { aiGenerated: false });
  assert.equal(actual.observed.aiGenerated, false);
  assert.equal(f.clicks(), 1);
});

test('disabled controls and new confirmation dialogs stop before submission', async () => {
  const disabled = fixture([{ text: '原创声明', disabled: true }]);
  await assert.rejects(applyDeclarations(disabled.page, { original: true }), /disabled/);
  assert.equal(disabled.clicks(), 0);
  const confirmation = fixture([{ text: '原创声明' }], { confirmationDialog: true });
  await assert.rejects(applyDeclarations(confirmation.page, { original: true }), /Could not confirm/);
  assert.equal(confirmation.clicks(), 1);
});

test('readDeclarations reports available values and leaves the composer unchanged', async () => {
  const f = fixture([{ text: '原创声明', checked: true }, { text: '内容由AI生成', checked: false }]);
  const actual = await readDeclarations(f.page);
  assert.deepEqual(actual.values, { original: true, aiGenerated: false });
  assert.equal(actual.capabilities.original, 'supported');
  assert.equal(actual.verification, 'saved-composer-controls');
  assert.equal(f.clicks(), 0);
});

test('readDeclarations reports unavailable controls without throwing', async () => {
  const f = fixture();
  const actual = await readDeclarations(f.page);
  assert.deepEqual(actual.values, {});
  assert.equal(actual.capabilities.original, 'unavailable');
  assert.equal(actual.capabilities.aiGenerated, 'unavailable');
  assert.equal(f.clicks(), 0);
});

test('background-tab fading 原创声明须知 modal after clicked_confirm does not block applyDeclarations', async () => {
  const f = creatorSwitchFixture({ checked: false, withAgreementModal: true });
  // Simulate background tab where confirmBtn.click() checks the switch, but CSS fade-out keeps modal DOM visible briefly
  const origEval = f.page.evaluate.bind(f.page);
  let sawConfirm = false;
  f.page.evaluate = (source) => {
    const res = origEval(source);
    if (res?.action === 'clicked_confirm') sawConfirm = true;
    if (sawConfirm && res?.capability === 'supported' && res.checked === true) {
      return { ...res, dialogs: ['笔记完成原创声明后，将获得以下权益 我已阅读并同意《原创声明须知》 声明原创'] };
    }
    return res;
  };
  const applied = await applyDeclarations(f.page, { original: true });
  assert.equal(applied.confirmed, true);
  assert.equal(applied.observed.original, true);
});

test('hydrateOriginalStatementPermission hydrates both Vuex 10532 and Pinia publisher 60017 stores', async () => {
  const vuexUser = { permissions: ['BASIC_PUBLISH'] };
  const piniaStore = {
    features: { hasOriginalStatement: false, value: { hasOriginalStatement: false } },
    publishConfig: { permission: ['BASIC_PUBLISH'] },
    async initPublishConfig() {
      this.features.hasOriginalStatement = false;
      this.publishConfig.permission = ['BASIC_PUBLISH'];
      return this.publishConfig;
    },
  };
  const httpClient = {
    LV: {
      async get(url) {
        if (url.includes('/user/info')) return { data: { permissions: ['BASIC_PUBLISH'] } };
        if (url.includes('/publish/config')) return { data: { permission: ['BASIC_PUBLISH'] } };
        return {};
      },
    },
  };
  const req = (id) => {
    if (id === 10532) return { M: { state: { user: { userInfo: vuexUser } } } };
    if (id === 60017) return { A: () => piniaStore };
    if (id === 21069) return httpClient;
    throw new Error(`unknown module ${id}`);
  };
  req.m = {};
  const webpackChunkugc = [];
  webpackChunkugc.push = function push(entry) {
    if (Array.isArray(entry) && typeof entry[2] === 'function') entry[2](req);
    return 1;
  };
  const window = { webpackChunkugc };
  const page = {
    cdp: async () => ({}),
    evaluate(source) { return vm.runInNewContext(source, { window }); },
  };
  const ok = await hydrateOriginalStatementPermission(page);
  assert.equal(ok, true);
  assert.ok(vuexUser.permissions.includes('ORIGINAL_STATEMENT'));
  assert.equal(piniaStore.features.hasOriginalStatement, true);
  assert.equal(piniaStore.features.value.hasOriginalStatement, true);
  assert.ok(piniaStore.publishConfig.permission.includes('ORIGINAL_STATEMENT'));

  await piniaStore.initPublishConfig();
  assert.equal(piniaStore.features.hasOriginalStatement, true);
  assert.ok(piniaStore.publishConfig.permission.includes('ORIGINAL_STATEMENT'));

  const userRes = await httpClient.LV.get('/api/galaxy/user/info');
  assert.ok(userRes.data.permissions.includes('ORIGINAL_STATEMENT'));
  const cfgRes = await httpClient.LV.get('/api/galaxy/creator/note/publish/config');
  assert.ok(cfgRes.data.permission.includes('ORIGINAL_STATEMENT'));
});


test("already-checked original declaration returns idempotently even when ambient image-editor dialog exists", async () => {
  const f = creatorSwitchFixture({ checked: true });
  const origEval = f.page.evaluate.bind(f.page);
  f.page.evaluate = (source) => {
    const res = origEval(source);
    if (res?.capability === "supported") {
      return { ...res, dialogs: ["图片编辑预览抽屉"] };
    }
    return res;
  };
  const applied = await applyDeclarations(f.page, { original: true });
  assert.equal(applied.confirmed, true);
  assert.equal(applied.observed.original, true);
});
