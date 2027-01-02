import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { acquireKernelFlock } from '../flock.mjs';
import { cstDateString } from '../soft-block-cooldown.mjs';
import { readJsonSafe } from './accounts.mjs';
import { CST_OFFSET_MS, HARD_TERMINAL_PLATFORM_CODES } from './constants.mjs';
import { parseEpisodeNumber } from './copy_sanitizer.mjs';

export { HARD_TERMINAL_PLATFORM_CODES };

export async function updateRuntimeLedgerMirror({ stateDir, lockDir, accountId, accountMeta, lease, actionKind, noteId, taskId, title, topics, durationSec, videoSha256, coverSha256, copySha256 = null, replacesNoteId = null, liveState = 'published' }) {
  if (!stateDir || !accountId) return;
  const ledPath = path.join(stateDir, 'ledgers', accountId, 'content_ledger.json');
  const isSwap = ['swap_cover', 'swap_copy', 'swap_video', 'swap_carousel'].includes(actionKind);
  if (!fs.existsSync(ledPath) && (isSwap || liveState === 'deleted_on_platform' || liveState === 'superseded')) return;
  await fsp.mkdir(lockDir, { recursive: true });
  const handle = await acquireKernelFlock(path.join(lockDir, `ledger-${accountId.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`), { nonBlocking: false, timeoutMs: 10_000, ownerTag: `daemon-ledger:${accountId}` });
  try {
    const doc = (await readJsonSafe(ledPath, null)) || { schema: 'opl.content_ledger.v1', account_id: accountId, rows: [] };
    doc.schema ||= 'opl.content_ledger.v1'; doc.account_id ||= accountId;
    const rows = Array.isArray(doc.rows) ? doc.rows : (doc.rows = []);
    const nowIso = new Date().toISOString(), payload = lease?.input_payload || {};
    const sid = String(payload.series_id || '').trim(), iid = String(payload.item_id || '').trim();
    if (liveState === 'deleted_on_platform' || liveState === 'superseded') {
      for (const r of rows) if (String(r?.note_id || '') === String(noteId || '')) {
        if (liveState === 'deleted_on_platform') r.platform_note_status = 'deleted_on_platform';
        r.live_edit_terminal_state = liveState; r.deleted_detected_at = nowIso;
      }
    } else if (isSwap) {
      for (const r of rows) if (String(r?.note_id || '') === String(noteId || '') || (sid && r?.series_id === sid && r?.item_id === iid)) {
        if (videoSha256) { r.video_sha256 = r.live_video_sha256 = videoSha256; if ('sha256' in r) r.sha256 = videoSha256; }
        if (coverSha256) r.cover_sha256 = coverSha256;
        if (copySha256) r.copy_sha256 = copySha256;
        if (title) r.title = title;
        r.upgraded_at = nowIso; r.edit_steward_task_id = taskId;
      }
    } else {
      if (replacesNoteId) for (const r of rows) if (String(r?.note_id || '') === String(replacesNoteId)) {
        Object.assign(r, { status: 'superseded_by_republish', platform_note_status: 'deleted_on_platform', live_edit_terminal_state: 'superseded', replaced_by_note_id: noteId, superseded_at: nowIso });
      }
      if (!rows.some((r) => String(r?.note_id || '') === String(noteId))) {
        const epNum = parseEpisodeNumber(iid, title);
        const resolvedMediaKind = String(payload.media_kind || (actionKind === 'swap_carousel' ? 'image_carousel' : 'video')).trim().toLowerCase() || 'video';
        const isCarousel = resolvedMediaKind === 'image_carousel';
        rows.push({
          note_id: noteId, series_id: sid, item_id: iid, episode: iid, number: epNum, episode_number: epNum, title,
          account: accountMeta?.display_name || accountId, topics, channel_id: payload.channel_id || 'general-science-video',
          media_kind: resolvedMediaKind, steward_task_id: taskId, publish_station_id: accountMeta?.publish_station_id || 'PUB-03',
          published_at: `${cstDateString()} ${new Date(Date.now() + CST_OFFSET_MS).toISOString().slice(11, 16)}`,
          created_at: nowIso, duration_seconds: isCarousel ? 0 : durationSec, sha256: isCarousel ? (coverSha256 || videoSha256) : videoSha256, video_sha256: videoSha256, live_video_sha256: videoSha256,
          cover_sha256: coverSha256, status: 'published', verified: true, ...(replacesNoteId ? { replaces_note_id: replacesNoteId } : {}),
        });
      }
    }
    doc.updated_at = nowIso;
    await fsp.mkdir(path.dirname(ledPath), { recursive: true });
    await writeFileAtomic(ledPath, `${JSON.stringify(doc, null, 2)}\n`);
  } finally { await handle.release(); }
}
