import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { classifyExecutionBreakpoint, nextLocalMidnightIso } from '../src/lib/breakpoint.mjs';
import { openDatabase, addEvent } from '../src/lib/db.mjs';
import { classifyDrafts, collectActiveTaskWhitelist, normalizeDraftTypes } from '../src/lib/drafts.mjs';

test('classifyExecutionBreakpoint detects quota, captcha, auth and ignores unrelated errors', () => {
  const now = new Date('2026-12-08T10:15:30.000Z');
  const midnight = nextLocalMidnightIso(now);
  assert.ok(Date.parse(midnight) > now.getTime());

  const quotaErr = classifyExecutionBreakpoint({ code: 'daily_quota_exceeded', message: '今日发布数达到上限 (-14000)' }, null, { now });
  assert.equal(quotaErr.kind, 'daily_quota_exceeded');
  assert.equal(quotaErr.platformCode, -14000);
  assert.equal(quotaErr.stopBatch, true);
  assert.equal(quotaErr.pauseQueue, true);
  assert.equal(quotaErr.retryAfter, midnight);

  const quotaFromResponse = classifyExecutionBreakpoint(
    new Error('Adapter exited 1'),
    { stderr: 'toast: 发布次数已达上限，请明天再试' },
    { now },
  );
  assert.equal(quotaFromResponse.kind, 'daily_quota_exceeded');

  const sec = classifyExecutionBreakpoint(
    { code: 'SECURITY_RATE_LIMIT_300013', message: 'https://www.xiaohongshu.com/website-login/error?error_code=300013' },
    null,
    { now },
  );
  assert.equal(sec.kind, 'security_rate_limit_300013');
  assert.equal(sec.platformCode, 300013);
  assert.equal(sec.stopBatch, true);
  assert.equal(sec.pauseQueue, true);
  assert.equal(Date.parse(sec.retryAfter) - now.getTime(), 90 * 60 * 1000);

  const captcha = classifyExecutionBreakpoint(new Error('安全验证 required (captcha)'));
  assert.equal(captcha.kind, 'verification_required');
  assert.equal(captcha.stopBatch, true);
  assert.equal(captcha.pauseQueue, true);
  assert.equal(captcha.retryAfter, null);

  const auth = classifyExecutionBreakpoint({ message: '登录过期，请先登录' });
  assert.equal(auth.kind, 'auth_required');
  assert.equal(auth.stopBatch, true);
  assert.equal(auth.pauseQueue, true);

  const unrelated = classifyExecutionBreakpoint(new Error('ECONNRESET socket hang up'));
  assert.equal(unrelated, null);
});

test('normalizeDraftTypes validates comma lists and rejects unknown types', () => {
  assert.deepEqual(normalizeDraftTypes('all'), ['video', 'image', 'article', 'audio']);
  assert.deepEqual(normalizeDraftTypes('video, image, video'), ['video', 'image']);
  assert.throws(() => normalizeDraftTypes('story'), /Unsupported draft type/);
});

test('collectActiveTaskWhitelist ignores URL false hits and classifyDrafts protects whitelists', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-drafts-unit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = openDatabase(path.join(dir, 'state.sqlite'));
  try {
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO tasks (
      id,fingerprint,kind,account,account_user_id,title,body,topics_json,images_json,manifest_path,package_dir,state,created_at,updated_at,last_error_detail_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'xhs_active_001', 'fp1', 'publish', 'medical', 'u1', 'Active Episode', 'Body', '[]', '[]', '/tmp/p.json', '/tmp', 'queued', ts, ts,
      JSON.stringify({ url: 'https://creator.xiaohongshu.com/v1/s:fake_url_path', draftId: 's:real_draft_id_01' }),
    );
    addEvent(db, 'xhs_active_001', 'phase', { note: 'path:/foo/n:not_a_draft_id', ref: 'n:real_draft_id_02' });

    db.prepare(`INSERT INTO tasks (
      id,fingerprint,kind,account,account_user_id,title,body,topics_json,images_json,manifest_path,package_dir,state,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'xhs_done_002', 'fp2', 'publish', 'medical', 'u1', 'Already Live Episode', 'Body', '[]', '[]', '/tmp/p2.json', '/tmp', 'verified', ts, ts,
    );

    const whitelist = collectActiveTaskWhitelist(db, 'u1');
    assert.ok(whitelist.activeTitles.has('Active Episode'));
    assert.ok(whitelist.activeDraftIds.has('s:real_draft_id_01'));
    assert.ok(whitelist.activeDraftIds.has('n:real_draft_id_02'));
    assert.equal(whitelist.activeDraftIds.has('s:fake_url_path'), false);
    assert.equal(whitelist.activeDraftIds.has('n:not_a_draft_id'), false);
    assert.ok(whitelist.publishedTitles.has('Already Live Episode'));

    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const classified = classifyDrafts([
      { id: 's:real_draft_id_01', title: 'Some other title', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:manual_keep', title: 'Manual Keep', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:recent_one', title: 'Recent Draft', updated_at: '2026-12-08T10:30:00Z' },
      { id: 's:old_published', title: 'Already Live Episode', updated_at: '2026-11-20T00:00:00Z' },
      { id: 's:untitled_old', title: '(untitled)', updated_at: '2026-11-20T00:00:00Z' },
    ], {
      keepIds: ['s:manual_keep', 's:missing_from_box'],
      keepTitles: ['Explicit Title Keep'],
      activeWhitelist: whitelist,
      keepActiveTasks: true,
      keepUntitled: false,
      keepRecentHours: 3,
      nowMs,
    });

    assert.deepEqual(classified.kept.map(d => d.id), ['s:real_draft_id_01', 's:manual_keep', 's:recent_one']);
    assert.deepEqual(classified.pruneCandidates.map(d => d.id), ['s:old_published', 's:untitled_old']);
    assert.deepEqual(classified.pruneCandidates[0].reasons, ['already-published']);
    assert.deepEqual(classified.pruneCandidates[1].reasons, ['untitled']);
    assert.deepEqual(classified.missingKeepIds, ['s:missing_from_box']);
  } finally {
    db.close();
  }
});
