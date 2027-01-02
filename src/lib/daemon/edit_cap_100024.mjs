import * as fs from 'node:fs';
import * as path from 'node:path';
import { withKernelFlock } from '../flock.mjs';
import { runOpencli } from '../opencli.mjs';
import { atomicWriteJsonFile, utcNowIso } from '../outbox.mjs';
import { readJsonSafe } from './accounts.mjs';
import { HARD_TERMINAL_PLATFORM_CODES } from './constants.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

const toInt = (v) => (Number.isFinite(Number(v ?? 0)) ? Math.max(0, Math.trunc(Number(v ?? 0))) : 0);
const clipQuery = (q) => String(q || '').replace(/\s+/g, ' ').trim().replace(/[？?！!。，,、：:；;]+$/g, '').trim().slice(0, 12);

export function normalizeEngagementRow(r) {
  if (!r || typeof r !== 'object') return null;
  const s = (r.metrics && typeof r.metrics === 'object') ? r.metrics : r;
  return { views: toInt(s.views ?? s.view_count ?? s.read_count), likes: toInt(s.likes ?? s.liked_count ?? s.like_count), collects: toInt(s.collects ?? s.collected_count ?? s.collect_count), comments: toInt(s.comments ?? s.comment_count) };
}

export async function lookupMetricsForEditCap({ stateDir, accountId, noteId, matrixRoot = process.env.OPL_MATRIX_ROOT || null } = {}) {
  const target = String(noteId || '').trim().toLowerCase();
  if (!accountId || !/^[a-f0-9]{24}$/.test(target)) return null;
  const cands = [
    ...(stateDir ? [path.join(stateDir, 'ledgers', accountId, 'metrics', 'xhs_metrics_snapshot.json'), path.join(stateDir, 'ledgers', accountId, 'xhs_metrics_snapshot.json')] : []),
    ...(matrixRoot ? [path.join(matrixRoot, 'accounts', accountId, 'publish', 'metrics', 'xhs_metrics_snapshot.json')] : []),
  ];
  for (const p of new Set(cands)) {
    if (!fs.existsSync(p)) continue;
    const doc = await readJsonSafe(p, null);
    const raw = doc?.rows ?? doc?.notes ?? doc?.items ?? [];
    const rows = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
    const hit = rows.find((r) => r && typeof r === 'object' && String(r.note_id || r.id || '').trim().toLowerCase() === target);
    if (hit) return normalizeEngagementRow(hit);
  }
  return null;
}

export async function resolveMetricsForEditCap({ stateDir, accountId, noteId, queryTitle = '', boundProfile = null, windowMode = 'background', runOpencliFn = runOpencli, matrixRoot = process.env.OPL_MATRIX_ROOT || null } = {}) {
  const target = String(noteId || '').trim().toLowerCase();
  if (!accountId || !/^[a-f0-9]{24}$/.test(target)) return { metrics: null, source: 'unavailable' };
  if (boundProfile && typeof runOpencliFn === 'function') {
    const q = clipQuery(queryTitle);
    try {
      const res = await runOpencliFn(['xiaohongshu', 'steward-card-metrics', '--note-id', target, ...(q ? ['--query', q] : []), '--window', windowMode, '-f', 'json'], { timeoutMs: 45_000, profile: boundProfile });
      const uw = Array.isArray(res?.json) ? res.json[0] : res?.json;
      const list = Array.isArray(uw?.notes) ? uw.notes : (Array.isArray(res?.json) ? res.json : []);
      const hit = res?.exitCode === 0 && list.find((n) => n && typeof n === 'object' && String(n.id || n.note_id || '').trim().toLowerCase() === target);
      if (hit) { const parsed = normalizeEngagementRow(hit); if (parsed) return { metrics: parsed, source: 'live_card_probe' }; }
    } catch {}
  }
  const snap = await lookupMetricsForEditCap({ stateDir, accountId, noteId: target, matrixRoot });
  return snap ? { metrics: snap, source: 'local_snapshot' } : { metrics: null, source: 'unavailable' };
}

export function evaluateEditCap100024Strategy({ complianceOk = 1, forceRepublishOnEditCap = false, metrics = null } = {}) {
  const mandatory = Number(complianceOk ?? 1) === 0 || forceRepublishOnEditCap === true;
  const hasMetrics = Boolean(metrics && typeof metrics === 'object' && ['comments', 'likes', 'collects'].every((k) => Number.isFinite(Number(metrics[k]))));
  if (!hasMetrics) {
    return mandatory
      ? { tier: 4, action: 'hold_viral_review', mandatoryComplianceUpgrade: true, hasMetrics: false, reason: 'compliance_upgrade_metrics_unavailable_fail_closed_review' }
      : { tier: 2, action: 'waive_preserve_aligned', mandatoryComplianceUpgrade: false, hasMetrics: false, reason: 'routine_upgrade_metrics_unavailable_fail_closed_waiver' };
  }
  const [comments, likes, collects] = ['comments', 'likes', 'collects'].map((k) => toInt(metrics[k]));
  if (comments === 0 && likes <= 20 && collects <= 20) return { tier: 1, action: 'auto_delete_republish', mandatoryComplianceUpgrade: mandatory, hasMetrics: true, reason: 'low_engagement_zero_comments_auto_republish' };
  if (!mandatory) return { tier: 2, action: 'waive_preserve_aligned', mandatoryComplianceUpgrade: false, hasMetrics: true, reason: 'routine_upgrade_preserve_engagement_watermark_waiver' };
  if (comments < 20 && likes < 200 && collects < 200) return { tier: 3, action: 'archive_comments_and_republish', mandatoryComplianceUpgrade: true, hasMetrics: true, reason: 'compliance_upgrade_moderate_engagement_archive_and_republish' };
  return { tier: 4, action: 'hold_viral_review', mandatoryComplianceUpgrade: true, hasMetrics: true, reason: 'compliance_upgrade_viral_engagement_hold_for_review' };
}

export async function archiveNoteCommentsBeforeEditCapDelete({ stateDir, lockDir, accountId, boundProfile, noteId, episodeKey, title = '', metrics = null, windowMode = 'background', runOpencliFn = runOpencli } = {}) {
  const target = String(noteId || '').trim().toLowerCase();
  const capErr = (msg) => Object.assign(new Error(msg), { code: 'note_edit_cap_100024' });
  if (!stateDir || !lockDir || !accountId || !boundProfile || !/^[a-f0-9]{24}$/.test(target)) throw capErr(`note_edit_cap_100024 comment archive missing required context for ${target || 'unknown'}`);
  const res = await runOpencliFn(['xiaohongshu', 'steward-comments', 'mentions', '--pages', '5', '--window', windowMode, '-f', 'json'], { timeoutMs: 60_000, profile: boundProfile });
  const payload = Array.isArray(res?.json) ? res.json[0] : res?.json;
  if (res?.exitCode !== 0 || !payload || typeof payload !== 'object' || payload.error) throw capErr(`note_edit_cap_100024 comment archive probe failed for ${target}: exit=${res?.exitCode} err=${payload?.error || 'invalid_payload'}`);
  const matched = (Array.isArray(payload.items) ? payload.items : [])
    .filter((it) => it && typeof it === 'object' && String(it.note_id || '').trim().toLowerCase() === target)
    .map((it) => ({ comment_id: String(it.comment_id || ''), notification_id: String(it.notification_id || ''), user_id: String(it.user_id || ''), user_nickname: String(it.user_nickname || ''), comment_content: String(it.comment_content || ''), target_comment: String(it.target_comment || ''), timestamp: Number(it.timestamp || 0), note_xsec_token: String(it.note_xsec_token || '') }));
  const archivePath = path.join(stateDir, 'ledgers', accountId, 'archived_edit_cap_comments.json');
  const lockPath = path.join(lockDir, `comment-archive-${String(accountId).replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  const archivedAt = utcNowIso();
  await withKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 10_000, ownerTag: `comment-archive:${accountId}` }, async () => {
    const doc = (await readJsonSafe(archivePath, null)) || { schema: 'rednote.archived_edit_cap_comments.v1', account_id: accountId, entries: [] };
    const entries = Array.isArray(doc.entries) ? doc.entries : [];
    const prev = entries.find((e) => e && String(e.note_id || '').toLowerCase() === target);
    const merged = [...new Map([...(prev?.comments || []), ...matched].map((c) => [String(c?.comment_id || c?.notification_id || JSON.stringify(c)), c])).values()];
    const nextEntries = [...entries.filter((e) => !e || String(e.note_id || '').toLowerCase() !== target), { note_id: target, episode_key: String(episodeKey || ''), account_id: accountId, note_title: String(title || ''), metrics_at_archive: metrics, expected_comment_count: Number(metrics?.comments ?? 0), archived_comments_count: merged.length, archived_at: archivedAt, comments: merged }];
    await atomicWriteJsonFile(archivePath, { schema: 'rednote.archived_edit_cap_comments.v1', account_id: accountId, updated_at: archivedAt, entries: nextEntries });
    const verify = await readJsonSafe(archivePath, null);
    if (!verify?.entries?.find((e) => e && String(e.note_id || '').toLowerCase() === target && e.episode_key === String(episodeKey || '') && Array.isArray(e.comments))) {
      throw capErr(`SM-R3 readback verification failed for comment archive ${archivePath} on ${target}`);
    }
  });
  return { archivePath, archivedCommentsCount: matched.length, archivedAt };
}

export function classifyPublishDefectCode(errorOrText) {
  const txt = String(errorOrText?.message ?? errorOrText ?? '');
  if (/SM-R3\s+(?:video|cover|copy)\s+SHA-256\s+mismatch/i.test(txt)) return 'publish_sm_r3_digest_mismatch';
  if (/Pre-submit\s+body\s+mismatch/i.test(txt)) return 'publish_pre_submit_body_mismatch';
  return 'publish_content_defect';
}

export const isEditCapLockAckAccepted = (ack) => Boolean(ack && ((Number(ack.delivered || 0) > 0 && Number(ack.rejected || 0) === 0) || (ack.ok === true && ack.acked !== false)));
