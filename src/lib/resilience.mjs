/**
 * RedNote Steward 2026-12 Resilience Layer:
 * 1. Multi-tier ARIA & semantic selector anchors (resists Creator Web CSS class churn).
 * 2. Desensitized DOM drift diagnostic snapshots (redacts tokens, cookies, phone numbers, and local paths).
 * 3. Daily publish quota watermark, exponential backoff, and bounded human timing jitter guard.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import pRetry from 'p-retry';

export async function retryWithExponentialBackoff(taskFn, {
  retries = 2,
  minTimeout = 500,
  maxTimeout = 10_000,
  onFailedAttempt = null,
} = {}) {
  return pRetry(taskFn, {
    retries,
    factor: 2,
    minTimeout,
    maxTimeout,
    randomize: true,
    ...(typeof onFailedAttempt === 'function' ? { onFailedAttempt } : {}),
  });
}

export const CREATOR_SEMANTIC_ANCHORS = Object.freeze({
  titleSelectors: [
    'input[aria-label*="标题"]',
    'textarea[aria-label*="标题"]',
    'input[placeholder*="标题"]',
    'textarea[placeholder*="标题"]',
    '[role="textbox"][aria-label*="标题"]',
  ],
  bodySelectors: [
    '[role="textbox"][contenteditable="true"]',
    '[role="textbox"][aria-multiline="true"]',
    '.tiptap.ProseMirror[contenteditable="true"]',
    '.tiptap.ProseMirror',
    'div[contenteditable="true"]:not([role="button"])',
  ],
  publishButtonLabels: ['发布', '保存修改', '确认发布', '保存'],
  topicTriggerLabels: ['话题', '#话题'],
});

export const SEMANTIC_TITLE_SELECTOR = CREATOR_SEMANTIC_ANCHORS.titleSelectors.join(', ');
export const SEMANTIC_BODY_SELECTOR = CREATOR_SEMANTIC_ANCHORS.bodySelectors.join(', ');

const HOME_DIR_RE = new RegExp('\\/(?:Users|home)\\/[A-Za-z][\\w.-]+\\/', 'g');
const TOKEN_RE = /(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:session|token|cookie|sid|web_session)[=:"'\s]+[A-Za-z0-9._%-]{12,})/gi;
const CN_PHONE_RE = /\b1[3-9]\d{9}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function redactSensitiveText(input) {
  return String(input ?? '')
    .replace(TOKEN_RE, '[REDACTED_AUTH]')
    .replace(HOME_DIR_RE, '/[REDACTED_HOME]/')
    .replace(CN_PHONE_RE, '[REDACTED_PHONE]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
}

export function sanitizeDomDiagnostic(rawSnapshot = {}) {
  const safeUrl = (() => {
    const raw = String(rawSnapshot.url ?? '');
    if (!raw) return '';
    try {
      const parsed = new URL(raw);
      for (const key of [...parsed.searchParams.keys()]) {
        if (/token|code|auth|session|ticket|key|sign/i.test(key)) {
          parsed.searchParams.set(key, 'REDACTED');
        }
      }
      return redactSensitiveText(parsed.toString());
    } catch {
      return redactSensitiveText(raw);
    }
  })();

  const cleanControls = (Array.isArray(rawSnapshot.controls) ? rawSnapshot.controls : [])
    .slice(0, 40)
    .map((ctrl) => ({
      tag: String(ctrl?.tag ?? '').toLowerCase(),
      role: redactSensitiveText(ctrl?.role ?? ''),
      ariaLabel: redactSensitiveText(ctrl?.ariaLabel ?? '').slice(0, 80),
      placeholder: redactSensitiveText(ctrl?.placeholder ?? '').slice(0, 80),
      text: redactSensitiveText(ctrl?.text ?? '').slice(0, 80),
      contentEditable: Boolean(ctrl?.contentEditable),
      disabled: Boolean(ctrl?.disabled),
    }));

  const cleanAlerts = (Array.isArray(rawSnapshot.alerts) ? rawSnapshot.alerts : [])
    .slice(0, 20)
    .map((msg) => redactSensitiveText(msg).slice(0, 160))
    .filter(Boolean);

  return {
    schema: 'rednote.dom_drift_diagnostic.v1',
    capturedAt: rawSnapshot.capturedAt || new Date().toISOString(),
    reason: redactSensitiveText(rawSnapshot.reason ?? 'selector_drift'),
    url: safeUrl,
    matchedAnchors: {
      titleFound: Boolean(rawSnapshot.matchedAnchors?.titleFound),
      bodyFound: Boolean(rawSnapshot.matchedAnchors?.bodyFound),
      publishFound: Boolean(rawSnapshot.matchedAnchors?.publishFound),
    },
    controls: cleanControls,
    alerts: cleanAlerts,
  };
}

export async function captureDomDriftSnapshot(page, { workspaceDir = null, reason = 'selector_drift' } = {}) {
  let raw = { reason };
  if (page && typeof page.evaluate === 'function') {
    try {
      const evaluated = await page.evaluate(`((titleSel, bodySel) => {
        const isVis = (el) => Boolean(el && el.offsetParent !== null);
        const controls = Array.from(
          document.querySelectorAll('input, textarea, button, xhs-publish-btn, [role="textbox"], [role="button"], [contenteditable="true"]')
        ).filter(isVis).slice(0, 40).map((el) => ({
          tag: el.tagName,
          role: el.getAttribute('role') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          placeholder: el.getAttribute('placeholder') || '',
          text: (el.innerText || '').trim().slice(0, 80),
          contentEditable: el.isContentEditable || el.getAttribute('contenteditable') === 'true',
          disabled: Boolean(el.disabled || el.getAttribute('disabled')),
        }));
        const alerts = Array.from(document.querySelectorAll('[role="alert"], .d-message, .d-toast, [class*="toast"], [class*="error"]'))
          .filter(isVis).map((el) => (el.innerText || '').trim()).filter(Boolean).slice(0, 20);
        return {
          url: String(location.href),
          matchedAnchors: {
            titleFound: Array.from(document.querySelectorAll(titleSel)).some(isVis),
            bodyFound: Array.from(document.querySelectorAll(bodySel)).some(isVis),
            publishFound: Array.from(document.querySelectorAll('xhs-publish-btn, button')).some(
              (el) => isVis(el) && (el.tagName === 'XHS-PUBLISH-BTN' || /发布|保存/.test(el.innerText || ''))
            ),
          },
          controls,
          alerts,
        };
      })(${JSON.stringify(SEMANTIC_TITLE_SELECTOR)}, ${JSON.stringify(SEMANTIC_BODY_SELECTOR)})`);
      if (evaluated && typeof evaluated === 'object') {
        raw = { ...evaluated, reason };
      }
    } catch (err) {
      raw = { reason: `${reason}: ${err?.message ?? String(err)}` };
    }
  }

  const diagnostic = sanitizeDomDiagnostic(raw);
  if (workspaceDir) {
    const diagDir = path.join(workspaceDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true });
    const stamp = diagnostic.capturedAt.replace(/[:.]/g, '-');
    const filePath = path.join(diagDir, `dom-drift-${stamp}.json`);
    fs.writeFileSync(filePath, JSON.stringify(diagnostic, null, 2) + '\n', 'utf8');
    return { diagnostic, savedPath: filePath };
  }
  return { diagnostic, savedPath: null };
}

export function computeHumanJitterMs({ minMs = 1800, maxMs = 5200, randomFn = Math.random } = {}) {
  const low = Math.max(0, Math.floor(minMs));
  const high = Math.max(low, Math.floor(maxMs));
  if (high === low) return low;
  const r = Math.min(0.999999, Math.max(0, Number(randomFn())));
  return low + Math.floor(r * (high - low + 1));
}

export function computeBackoffMs(attempt = 1, { baseMs = 15000, maxMs = 900000, jitterRatio = 0.2, randomFn = Math.random } = {}) {
  const step = Math.max(0, Math.floor(attempt) - 1);
  const exp = Math.min(maxMs, baseMs * (2 ** step));
  const spread = Math.floor(exp * Math.max(0, Math.min(0.5, jitterRatio)));
  const offset = spread > 0 ? Math.floor((Number(randomFn()) * 2 - 1) * spread) : 0;
  return Math.max(baseMs, Math.min(maxMs, exp + offset));
}

export function evaluatePublishGuard({
  publishedToday = 0,
  dailyQuotaLimit = 24,
  consecutiveRateLimits = 0,
  lastErrorCode = '',
  randomFn = Math.random,
} = {}) {
  const limit = Math.max(1, Math.floor(dailyQuotaLimit));
  const count = Math.max(0, Math.floor(publishedToday));
  if (lastErrorCode === 'verification_required') {
    return {
      allowed: false,
      action: 'pause_for_human_verification',
      reason: 'Platform requested interactive security/CAPTCHA verification; halting automated retries.',
      waitMs: null,
      remainingQuota: Math.max(0, limit - count),
    };
  }
  if (lastErrorCode === 'daily_quota_exceeded' || count >= limit) {
    return {
      allowed: false,
      action: 'defer_until_daily_reset',
      reason: `Daily publication watermark reached (${count}/${limit}); deferring remaining queue until post-midnight reset.`,
      waitMs: null,
      remainingQuota: 0,
    };
  }
  if (consecutiveRateLimits > 0) {
    return {
      allowed: true,
      action: 'backoff_then_proceed',
      reason: `Applying exponential backoff after ${consecutiveRateLimits} transient rate signal(s).`,
      waitMs: computeBackoffMs(consecutiveRateLimits, { randomFn }),
      remainingQuota: limit - count,
    };
  }
  return {
    allowed: true,
    action: 'proceed_with_jitter',
    reason: 'Within daily quota watermark.',
    waitMs: computeHumanJitterMs({ randomFn }),
    remainingQuota: limit - count,
  };
}
