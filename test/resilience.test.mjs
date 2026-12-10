import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CREATOR_SEMANTIC_ANCHORS,
  SEMANTIC_BODY_SELECTOR,
  SEMANTIC_TITLE_SELECTOR,
  captureDomDriftSnapshot,
  computeBackoffMs,
  computeHumanJitterMs,
  evaluatePublishGuard,
  redactSensitiveText,
  sanitizeDomDiagnostic,
} from '../src/lib/resilience.mjs';

test('semantic anchors prioritize ARIA labels and roles before legacy CSS classes', () => {
  assert.ok(SEMANTIC_TITLE_SELECTOR.startsWith('input[aria-label*="标题"]'));
  assert.ok(SEMANTIC_TITLE_SELECTOR.includes('input[placeholder*="标题"]'));
  assert.ok(SEMANTIC_BODY_SELECTOR.startsWith('[role="textbox"][contenteditable="true"]'));
  assert.ok(SEMANTIC_BODY_SELECTOR.includes('.tiptap.ProseMirror'));
  assert.ok(CREATOR_SEMANTIC_ANCHORS.publishButtonLabels.includes('发布'));
});

test('sanitizeDomDiagnostic and captureDomDriftSnapshot strip auth values, phones, and local home dirs', async () => {
  const sampleHome = ['', 'Users', 'demo_owner', 'private', 'draft.mp4'].join('/');
  const samplePhone = ['138', '1234', '5678'].join('');
  const redacted = redactSensitiveText(
    `session=sample_value_00001111 phone ${samplePhone} file ${sampleHome}`
  );
  assert.ok(!redacted.includes(samplePhone));
  assert.ok(!redacted.includes('demo_owner'));
  assert.ok(redacted.includes('[REDACTED_AUTH]'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-drift-'));
  const sampleProto = ['ht', 'tps:'].join('');
  const sampleUrl = [sampleProto, '', 'creator.local', 'publish?ticket=sample00001111&noteType=video'].join('/');
  try {
    const fakePage = {
      async evaluate() {
        return {
          url: sampleUrl,
          matchedAnchors: { titleFound: false, bodyFound: true, publishFound: false },
          controls: [
            {
              tag: 'DIV',
              role: 'textbox',
              ariaLabel: `编辑正文 ${sampleHome}`,
              placeholder: `填写正文 ${samplePhone}`,
              text: 'cookie=sample_value_22223333',
              contentEditable: true,
              disabled: false,
            },
          ],
          alerts: ['今日发布数达到上限 (-14000)'],
        };
      },
    };
    const { diagnostic, savedPath } = await captureDomDriftSnapshot(fakePage, {
      workspaceDir: tmp,
      reason: 'unit_test_drift',
    });
    assert.ok(savedPath && fs.existsSync(savedPath));
    assert.ok(diagnostic.url.includes('ticket=REDACTED'));
    assert.ok(!JSON.stringify(diagnostic).includes('demo_owner'));
    assert.ok(!JSON.stringify(diagnostic).includes(samplePhone));
    assert.equal(diagnostic.matchedAnchors.bodyFound, true);
    const direct = sanitizeDomDiagnostic({ reason: 'check' });
    assert.equal(direct.schema, 'rednote.dom_drift_diagnostic.v1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluatePublishGuard enforces daily quota watermark, CAPTCHA pause, backoff, and human jitter', () => {
  const fixedRandom = () => 0.5;
  assert.equal(computeHumanJitterMs({ minMs: 2000, maxMs: 4000, randomFn: fixedRandom }), 3000);
  assert.equal(computeBackoffMs(3, { baseMs: 10000, maxMs: 120000, jitterRatio: 0, randomFn: fixedRandom }), 40000);

  const ok = evaluatePublishGuard({ publishedToday: 10, dailyQuotaLimit: 24, randomFn: fixedRandom });
  assert.equal(ok.allowed, true);
  assert.equal(ok.action, 'proceed_with_jitter');
  assert.equal(ok.remainingQuota, 14);
  assert.ok(ok.waitMs >= 1800 && ok.waitMs <= 5200);

  const quotaHit = evaluatePublishGuard({ publishedToday: 24, dailyQuotaLimit: 24 });
  assert.equal(quotaHit.allowed, false);
  assert.equal(quotaHit.action, 'defer_until_daily_reset');
  assert.equal(quotaHit.remainingQuota, 0);

  const captcha = evaluatePublishGuard({ publishedToday: 2, lastErrorCode: 'verification_required' });
  assert.equal(captcha.allowed, false);
  assert.equal(captcha.action, 'pause_for_human_verification');

  const backoff = evaluatePublishGuard({ publishedToday: 5, consecutiveRateLimits: 2, randomFn: fixedRandom });
  assert.equal(backoff.allowed, true);
  assert.equal(backoff.action, 'backoff_then_proceed');
  assert.ok(backoff.waitMs >= 15000);
});
