import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { pumpCompositorFrame } from './lockfree.mjs';

const LABELS = {
  original: ['原创声明', '声明原创', '我声明此内容为原创'],
  aiGenerated: ['内容由AI生成', '内容为AI生成', '包含AI生成内容', 'AI合成内容'],
};

/**
 * Ensure Creator Center's Vuex `user.userInfo.permissions` AND Pinia `"publisher"`
 * store (`features.hasOriginalStatement` + `publishConfig.permission`) include
 * `ORIGINAL_STATEMENT` before video upload finishes or SPA-routing into `/publish/update`.
 * Xiaohongshu's backend (`postgw/note/update` & `business_bind`) supports `ORIGINAL_STATEMENT`
 * across all creator accounts (matching Mobile App v8.87+), while PC Web Creator Center
 * snapshots `features.hasOriginalStatement` once at `/publish/publish` boot before `/user/info`
 * hydration or omits `ORIGINAL_STATEMENT` on some accounts.
 */
export async function hydrateOriginalStatementPermission(page) {
  if (typeof page?.cdp !== 'function' || typeof page?.evaluate !== 'function') return false;
  try {
    return Boolean(await page.evaluate(`(() => {
      if (!Array.isArray(window.webpackChunkugc)) return false;
      let hydrated = false;
      const ensurePermArray = (arr) => {
        if (!Array.isArray(arr)) return ['ORIGINAL_STATEMENT'];
        if (!arr.includes('ORIGINAL_STATEMENT')) arr.push('ORIGINAL_STATEMENT');
        return arr;
      };
      window.webpackChunkugc.push([[Symbol()], {}, (req) => {
        let storeMod = null;
        try { storeMod = req(10532); } catch {}
        if (!storeMod?.M) {
          for (const id of Object.keys(req.m || {})) {
            const src = String(req.m[id] || '');
            if (src.includes('hasOriginalStatement')) {
              const m = src.match(/([A-Za-z0-9_$]+)=[A-Za-z0-9_$]+\\((\\d+)\\)[\\s\\S]{0,240}?\\1\\.M\\.state\\.user\\.userInfo/);
              if (m) {
                try { storeMod = req(Number(m[2])); } catch {}
                break;
              }
            }
          }
        }
        const ui = storeMod?.M?.state?.user?.userInfo;
        if (ui && Array.isArray(ui.permissions)) {
          ensurePermArray(ui.permissions);
          storeMod.M.state.user.userInfo = {
            ...ui,
            permissions: Array.from(new Set([...ui.permissions, 'ORIGINAL_STATEMENT'])),
          };
          hydrated = true;
        }

        let pubMod = null;
        try { pubMod = req(60017); } catch {}
        if (typeof pubMod?.A !== 'function' && req?.m) {
          for (const id of Object.keys(req.m)) {
            const src = String(req.m[id] || '');
            if (src.includes('"publisher"') && (src.includes('initPublishConfig') || src.includes('publishConfig'))) {
              try {
                const cand = req(id);
                if (typeof cand?.A === 'function' || typeof cand?.default === 'function') {
                  pubMod = cand;
                  break;
                }
              } catch {}
            }
          }
        }
        const usePubStore = pubMod?.A || pubMod?.default;
        if (typeof usePubStore === 'function') {
          try {
            const pubStore = usePubStore();
            if (pubStore && typeof pubStore === 'object') {
              const applyPubStorePerm = () => {
                if (pubStore.features && typeof pubStore.features === 'object') {
                  pubStore.features.hasOriginalStatement = true;
                  if (pubStore.features.value && typeof pubStore.features.value === 'object') {
                    pubStore.features.value.hasOriginalStatement = true;
                  }
                }
                const cfg = pubStore.publishConfig?.value && typeof pubStore.publishConfig.value === 'object'
                  ? pubStore.publishConfig.value
                  : pubStore.publishConfig;
                if (cfg && typeof cfg === 'object') {
                  cfg.permission = ensurePermArray(Array.isArray(cfg.permission) ? cfg.permission : []);
                }
              };
              applyPubStorePerm();
              if (typeof pubStore.initPublishConfig === 'function' && !pubStore.__stewardOrigInitHooked) {
                const origInit = pubStore.initPublishConfig.bind(pubStore);
                pubStore.initPublishConfig = async function(...args) {
                  const out = await origInit(...args);
                  try { applyPubStorePerm(); } catch {}
                  return out;
                };
                pubStore.__stewardOrigInitHooked = true;
              }
              hydrated = true;
            }
          } catch {}
        }

        let httpMod = null;
        try { httpMod = req(21069); } catch {}
        if (!httpMod?.LV && req?.m) {
          for (const id of Object.keys(req.m)) {
            const src = String(req.m[id] || '');
            if (src.includes('.LV') && src.length < 12000) {
              try {
                const cand = req(id);
                if (cand?.LV?.get) {
                  httpMod = cand;
                  break;
                }
              } catch {}
            }
          }
        }
        const lv = httpMod?.LV;
        if (lv && typeof lv.get === 'function' && !lv.__stewardOrigPermHooked) {
          const origGet = lv.get.bind(lv);
          lv.get = async function(url, ...rest) {
            const res = await origGet(url, ...rest);
            try {
              const u = String(url || '');
              if (u.includes('/user/info')) {
                const target = Array.isArray(res?.permissions) ? res : (Array.isArray(res?.data?.permissions) ? res.data : null);
                if (target) ensurePermArray(target.permissions);
              } else if (u.includes('/publish/config') || u.includes('/permission')) {
                const target = (res && typeof res === 'object' && Array.isArray(res.permission))
                  ? res
                  : (res?.data && typeof res.data === 'object' && Array.isArray(res.data.permission) ? res.data : null);
                if (target) ensurePermArray(target.permission);
              }
            } catch {}
            return res;
          };
          lv.__stewardOrigPermHooked = true;
        }
      }]);
      return hydrated;
    })()`));
  } catch {
    return false;
  }
}

function optionalBoolean(value, name) {
  if (value == null || value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new ArgumentError(`${name} must be true or false when supplied`);
}

/** Omitted declarations are never changed by the publisher. */
export function validateDeclarations(kwargs = {}) {
  const original = optionalBoolean(kwargs.original, 'original');
  const aiGenerated = optionalBoolean(kwargs['ai-declaration'], 'ai-declaration');
  return {
    ...(original == null ? {} : { original }),
    ...(aiGenerated == null ? {} : { aiGenerated }),
  };
}

/**
 * Composer declaration probe & toggle.
 * Supports both native/accessible `<label>` / `[role="switch"]` controls and
 * Xiaohongshu Creator Center's `.original-wrapper` / `.custom-switch-card`
 * (`d-switch` + `d-switch-simulator` + `input[type="checkbox"]`).
 */
export function declarationStateScript(key, wanted, click = false) {
  if (!Object.hasOwn(LABELS, key)) throw new ArgumentError('Unknown declaration field');
  return `((labels, wanted, click, fieldKey) => {
    const visible = el => {
      if (!el) return false;
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) {
          return false;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        return true;
      }
      return el.offsetParent !== null;
    };
    const norm = value => String(value || '').replace(/\\s+/g, '').trim();
    const tokensOf = el => String(el?.className || '').trim().split(/\\s+/).filter(Boolean);
    const isControl = el => Boolean(el && (el.matches?.('input[type="checkbox"], [role="checkbox"], [role="switch"]')));
    const candidates = [];
    const pushCandidate = (entry) => {
      if (!entry || !entry.control) return;
      if (!candidates.some(item => item.control === entry.control)) candidates.push(entry);
    };

    for (const label of Array.from(document.querySelectorAll('label, [role="checkbox"], [role="switch"]'))) {
      if (!visible(label) || !labels.includes(norm(label.innerText || label.textContent || label.getAttribute?.('aria-label')))) continue;
      const control = isControl(label) ? label :
        label.querySelector?.('input[type="checkbox"], [role="checkbox"], [role="switch"]') ||
        (label.getAttribute?.('for') ? document.getElementById(label.getAttribute('for')) : null);
      if (!isControl(control) || !visible(control)) continue;
      pushCandidate({
        labelText: norm(label.innerText || label.textContent || label.getAttribute?.('aria-label')),
        control,
        clickTarget: control,
        switchEl: null,
        simEl: null,
      });
    }

    if (candidates.length === 0) {
      const switchSelector = fieldKey === 'original'
        ? '.original-wrapper, .custom-switch-card, .custom-switch-wrapper'
        : '.custom-switch-card, .custom-switch-wrapper';
      for (const card of Array.from(document.querySelectorAll(switchSelector))) {
        if (!visible(card)) continue;
        const titleNode = card.querySelector?.('.switch-name .has-tips, .switch-name, .title, span') || card;
        const rawTitle = norm(titleNode?.innerText || titleNode?.textContent || '');
        const matchedLabel = labels.find(lbl => rawTitle === lbl || (fieldKey === 'original' && card.matches?.('.original-wrapper') && norm(card.innerText || '').includes(lbl)));
        if (!matchedLabel) continue;
        const switchEl = card.querySelector?.('.d-switch, [role="switch"]') || null;
        const simEl = card.querySelector?.('.d-switch-simulator') || null;
        const inputEl = card.querySelector?.('input[type="checkbox"], [role="switch"], [role="checkbox"]') || switchEl || simEl;
        if (!inputEl || !(visible(switchEl) || visible(simEl) || visible(inputEl))) continue;
        pushCandidate({
          labelText: matchedLabel,
          control: inputEl,
          clickTarget: switchEl || simEl || inputEl,
          switchEl,
          simEl,
          cardEl: card,
        });
      }
    }

    if (candidates.length !== 1) return { capability: candidates.length ? 'ambiguous' : 'unsupported', matches: candidates.length };
    const { labelText, control, clickTarget, switchEl, simEl, cardEl } = candidates[0];
    const simTokens = tokensOf(simEl);
    const swTokens = tokensOf(switchEl);
    const readChecked = () => {
      if (simTokens.includes('checked')) return true;
      if (simTokens.includes('unchecked')) return Boolean(control?.checked === true);
      if (typeof control.checked === 'boolean') return control.checked;
      if (control.getAttribute?.('aria-checked') === 'true') return true;
      if (control.getAttribute?.('aria-checked') === 'false') return false;
      if (switchEl?.getAttribute?.('aria-checked') === 'true') return true;
      if (switchEl?.getAttribute?.('aria-checked') === 'false') return false;
      return null;
    };
    const checked = readChecked();
    const disabled = Boolean(
      control.disabled
      || control.getAttribute?.('aria-disabled') === 'true'
      || switchEl?.getAttribute?.('aria-disabled') === 'true'
      || swTokens.includes('disabled')
      || simTokens.includes('disabled')
    );
    const disabledReason = disabled && cardEl ? norm(cardEl.innerText || cardEl.textContent || '').slice(0, 120) : '';
    if (checked == null) return { capability: 'unknown', matches: 1, label: labelText };
    if (click && checked !== wanted) {
      if (disabled) return { capability: 'disabled', matches: 1, checked, disabledReason };
      (clickTarget || control).click();
    }
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .creator-modal-style, .d-modal, .semi-modal'))
      .filter(visible).map(el => norm(el.innerText || el.textContent || '')).filter(Boolean);
    return { capability: 'supported', matches: 1, checked, disabled, disabledReason, label: labelText, dialogs };
  })(${JSON.stringify(LABELS[key])}, ${JSON.stringify(wanted)}, ${JSON.stringify(click)}, ${JSON.stringify(key)})`;
}

/**
 * Inspect and confirm ONLY Xiaohongshu Creator Center's known original-statement
 * agreement modal ("笔记完成原创声明后，将获得以下权益" + 《原创声明须知》 `#originalCheckBox` + "声明原创").
 * Any unrecognized dialog is left untouched so `applyDeclarations` fails closed.
 */
export function originalAgreementModalScript(action = 'inspect') {
  return `((mode) => {
    const visible = el => {
      if (!el) return false;
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) {
          return false;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        return true;
      }
      return el.offsetParent !== null;
    };
    const norm = value => String(value || '').replace(/\\s+/g, '').trim();
    const modals = Array.from(document.querySelectorAll('.creator-modal-style, .d-modal, .semi-modal, [role="dialog"]')).filter(visible);
    if (!modals.length) return { open: false, recognized: false };
    const modal = modals.find(el => {
      const txt = norm(el.innerText || el.textContent || '');
      return txt.includes('原创声明须知') || txt.includes('笔记完成原创声明后');
    });
    if (!modal) return { open: true, recognized: false, count: modals.length };

    const cbHost = modal.querySelector?.('#originalCheckBox') || null;
    const cbInput = cbHost?.querySelector?.('input[type="checkbox"]')
      || (cbHost?.matches?.('input[type="checkbox"]') ? cbHost : null)
      || modal.querySelector?.('input[type="checkbox"]')
      || null;
    const cbSim = cbHost?.querySelector?.('.d-checkbox-simulator, .d-checkbox')
      || modal.querySelector?.('.d-checkbox-simulator, .d-checkbox')
      || cbHost;
    const confirmBtn = Array.from(modal.querySelectorAll?.('button, [role="button"]') || [])
      .find(btn => visible(btn) && norm(btn.innerText || btn.textContent || '') === '声明原创') || null;

    if ((!cbInput && !cbSim) || !confirmBtn) {
      return { open: true, recognized: false, partial: true };
    }

    const simTokens = String(cbSim?.className || '').trim().split(/\\s+/).filter(Boolean);
    const cbChecked = Boolean(cbInput?.checked || simTokens.includes('checked'));
    const btnTokens = String(confirmBtn.className || '').trim().split(/\\s+/).filter(Boolean);
    const btnDisabled = Boolean(
      confirmBtn.disabled
      || confirmBtn.getAttribute?.('aria-disabled') === 'true'
      || btnTokens.includes('disabled')
    );

    if (mode === 'check_agreement' && !cbChecked) {
      (cbInput || cbSim).click();
      return { open: true, recognized: true, action: 'checked_agreement' };
    }
    if (mode === 'click_confirm' && cbChecked && !btnDisabled) {
      confirmBtn.click();
      return { open: true, recognized: true, action: 'clicked_confirm', cbChecked: true, btnDisabled: false };
    }
    return { open: true, recognized: true, cbChecked, btnDisabled };
  })(${JSON.stringify(action)})`;
}

async function resolveOriginalAgreementModalIfPresent(page) {
  let probe = await page.evaluate(originalAgreementModalScript('inspect'));
  if (!probe?.open && typeof page.wait === 'function') {
    for (let i = 0; i < 6; i += 1) {
      await page.wait({ time: 0.15 });
      const state = await page.evaluate(declarationStateScript('original', true));
      if (state?.capability === 'supported' && state.checked === true && !state.dialogs?.length) {
        return true;
      }
      probe = await page.evaluate(originalAgreementModalScript('inspect'));
      if (probe?.open) break;
    }
  }
  if (!probe?.open || !probe?.recognized) return false;

  if (!probe.cbChecked) {
    await page.evaluate(originalAgreementModalScript('check_agreement'));
    await page.wait?.({ time: 0.2 });
  }

  let clickedConfirm = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const step = await page.evaluate(originalAgreementModalScript('click_confirm'));
    if (step?.action === 'clicked_confirm') {
      clickedConfirm = true;
      break;
    }
    if (!step?.open) break;
    if (!step?.cbChecked) {
      await page.evaluate(originalAgreementModalScript('check_agreement'));
    }
    if (typeof page.wait !== 'function') break;
    await page.wait({ time: 0.2 });
  }
  if (!clickedConfirm) return false;

  for (let settle = 0; settle < 15; settle += 1) {
    await pumpCompositorFrame(page);
    await page.wait?.({ time: 0.2 });
    const after = await page.evaluate(declarationStateScript('original', true));
    if (after?.capability === 'supported' && after.checked === true && !after.dialogs?.length) {
      return true;
    }
    if (typeof page.wait !== 'function') break;
  }
  return true;
}

function isKnownOriginalAgreementDialogText(text) {
  const norm = String(text || '').replace(/\s+/g, '');
  return norm.includes('原创声明须知') || norm.includes('笔记完成原创声明后');
}

export async function applyDeclarations(page, requested = {}) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) throw new ArgumentError('Declarations must be an object');
  for (const [key, value] of Object.entries(requested)) {
    if (!Object.hasOwn(LABELS, key) || typeof value !== 'boolean') throw new ArgumentError('Declarations support explicit original and aiGenerated booleans');
  }
  const observed = {}, capabilities = { original: 'unknown', aiGenerated: 'unknown' };
  for (const [key, wanted] of Object.entries(requested)) {
    let before = await page.evaluate(declarationStateScript(key, wanted));
    if (before?.capability === 'unsupported' && typeof page.cdp === 'function' && typeof page.wait === 'function') {
      for (let retry = 0; retry < 8 && before?.capability === 'unsupported'; retry += 1) {
        if (key === 'original') {
          await hydrateOriginalStatementPermission(page);
        }
        await page.wait({ time: 0.25 });
        before = await page.evaluate(declarationStateScript(key, wanted));
      }
    }
    capabilities[key] = before?.capability || 'unknown';
    if (before?.capability !== 'supported') throw new CommandExecutionError(`Requested ${key} declaration control is ${capabilities[key]}; the note remains unsubmitted`);
    if (before.checked === wanted) {
      observed[key] = before.checked;
      continue;
    }
    let modalConfirmed = false;
    if (key === 'original' && wanted === true && before.dialogs?.length && before.dialogs.every(isKnownOriginalAgreementDialogText)) {
      modalConfirmed = await resolveOriginalAgreementModalIfPresent(page);
      before = await page.evaluate(declarationStateScript(key, wanted));
      if (before?.capability === 'supported' && before.checked === wanted) {
        observed[key] = before.checked;
        continue;
      }
    }
    if (before.dialogs?.length) throw new CommandExecutionError(`Resolve the current declaration dialog before setting ${key}; the note remains unsubmitted`);
    if (before.checked !== wanted) {
      if (before.disabled) {
        const suffix = before.disabledReason ? ` (${before.disabledReason})` : '';
        throw new CommandExecutionError(`Requested ${key} declaration is disabled${suffix}; the note remains unsubmitted`);
      }
      await page.evaluate(declarationStateScript(key, wanted, true));
      await page.wait?.({ time: 0.15 });
      if (key === 'original' && wanted === true) {
        modalConfirmed = await resolveOriginalAgreementModalIfPresent(page);
      }
    }
    const after = await page.evaluate(declarationStateScript(key, wanted));
    const blockingDialogs = (after?.dialogs || []).filter(
      dlg => !(key === 'original' && wanted === true && modalConfirmed && after?.checked === true && isKnownOriginalAgreementDialogText(dlg)),
    );
    if (after?.capability !== 'supported' || after.checked !== wanted || blockingDialogs.length) {
      throw new CommandExecutionError(`Could not confirm requested ${key} declaration in the composer; the note remains unsubmitted`);
    }
    observed[key] = after.checked;
  }
  return { requested: { ...requested }, observed, confirmed: true, capabilities,
    verification: 'composer-controls-only; saved declaration fields require platform readback' };
}

/** Read the visible declaration controls without changing them. */
export async function readDeclarations(page, { settleMs = 0, expected = null } = {}) {
  const deadline = settleMs > 0 && typeof page.cdp === 'function' && typeof page.wait === 'function'
    ? Date.now() + settleMs
    : 0;
  let values = {};
  let capabilities = {};
  for (;;) {
    values = {};
    capabilities = {};
    for (const key of Object.keys(LABELS)) {
      const state = await page.evaluate(declarationStateScript(key, false));
      const capability = state?.capability || 'unknown';
      capabilities[key] = capability === 'unsupported' ? 'unavailable' : capability;
      if (capability === 'supported' && typeof state.checked === 'boolean') values[key] = state.checked;
    }
    if (!deadline || Date.now() >= deadline) break;
    const originalPending = capabilities.original === 'unavailable';
    const expectedMismatch = expected && typeof expected === 'object'
      && Object.entries(expected).some(([k, v]) => typeof v === 'boolean' && values[k] !== v);
    if (!originalPending && !expectedMismatch) break;
    await page.wait({ time: 0.25 });
  }
  return { values, capabilities, verification: 'saved-composer-controls' };
}
