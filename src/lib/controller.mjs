import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openWalSqliteDb } from './sqlite-util.mjs';
import { existsSync } from 'node:fs';
import { reviewItem, reviewRevision } from './review.mjs';
import { stateRoot, privateDirectory, getAccount, listAccounts } from './config.mjs';
import { openDatabase, transaction, addEvent, rowToTask, claimTask, claimNextTask, taskPause, setTaskPhase, recordWorkerLaunch } from './db.mjs';
import { inspectPackage, verifyFrozenPackage, normalizeText } from './package.mjs';
import { publishArgs, editArgs, readInventory, readNote, readMetrics, runOpencli, verifiedIdentity, invalidateVerifiedIdentity, rowOf } from './opencli.mjs';
import { videoSourceChanged, videoSourceIdentity } from './media.mjs';
import { createCoverEvidence, verifyCoverEvidence, verifyRemoteCoverMatchesLocal } from './cover-evidence.mjs';
import { acquireAccountWrite, inspectAccountOwner, resolveAccountWrite } from './owner.mjs';
import { classifyExecutionBreakpoint } from './breakpoint.mjs';
import { auditDrafts, pruneDrafts } from './drafts.mjs';
import { assertPackageCompliance, normalizeComplianceProfile, preflightPackageCompliance } from './compliance.mjs';
import { assignBoardNotes, ensureBoards, listBoardNotes, listBoards, reorderBoards } from './boards.mjs';
import { assignCollectionNotes, deleteCollections, ensureCollections, listCollectionNotes, listCollections, removeCollectionNotes, sortCollectionNotes } from './collections.mjs';
import { auditCommentMentions, replyComments, verifyCommentThreads } from './comments.mjs';
import { auditOriginalDeclarations, declareOriginalNotes } from './original.mjs';
import { showProfile } from './profile.mjs';
import { autoBindAccounts, ensureBrowserProfiles } from './browser-profiles.mjs';
import { importInventory, catalogNotes, updateCatalogNote, consolidateCatalogNotes, catalogReceipts, upsertSeries, seriesOverview,
  inspectionCandidates, getAccountPolicy, setAccountPolicy, getInspectionCursor, setInspectionCursor } from './catalog.mjs';
import { activateCooldownForAccount, buildGovernancePreset, evaluateGovernancePreflight, getStoredGovernancePolicy, listGovernancePresets, saveStoredGovernancePolicy } from './governance.mjs';

const now = () => new Date().toISOString();
const serialize = value => value == null ? null : JSON.stringify(value);
export const HARD_TERMINAL_PLATFORM_CODES = new Set([
  'note_edit_cap_100024',
  'deleted_manuscript_requires_republish',
  'security_rate_limit_300013',
  'media_kind_mismatch',
]);
export function detectHardTerminalPlatformRejection(
  signalText,
  { taskKind = 'edit', errorCode = '', breakpointKind = '' } = {},
) {
  const sig = String(signalText ?? '');
  const codeLow = String(errorCode ?? '').trim().toLowerCase();
  const bpLow = String(breakpointKind ?? '').trim().toLowerCase();
  if (
    bpLow === 'security_rate_limit_300013'
    || codeLow === 'security_rate_limit_300013'
    || /security_rate_limit_300013|error_code=300013|website-login\/error|(?<![0-9])300013(?![0-9])|检测到异常访问|由于安全限制/i.test(sig)
  ) {
    return 'security_rate_limit_300013';
  }
  if (taskKind === 'edit') {
    if (
      codeLow === 'note_edit_cap_100024'
      || /note_edit_cap_100024|code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改/i.test(sig)
    ) {
      return 'note_edit_cap_100024';
    }
    if (
      codeLow === 'deleted_manuscript_requires_republish'
      || /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在.{0,12}必须重新发布|原稿已不存在|原稿已删除|此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|原笔记.{0,8}不可用.{0,12}重新创建|code=-9129|原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|笔记不存在(?:或已删除)?|(?:该|此)笔记不存在/i.test(sig)
    ) {
      return 'deleted_manuscript_requires_republish';
    }
    if (
      codeLow === 'media_kind_mismatch'
      || /media_kind_mismatch|Video notes cannot replace media with images|Video replacement and custom covers require an existing video note|not an image note/i.test(sig)
    ) {
      return 'media_kind_mismatch';
    }
  }
  return null;
}
function resultData(response, label) {
  if (response.exitCode !== 0 || response.json == null) throw adapterError(response, `${label} returned no data`);
  return response.json;
}
function adapterError(response, fallback) {
  const structured = rowOf(response.json)?.error;
  const detail = structured && typeof structured === 'object' ? structured : null;
  const error = new Error(response.timedOut ? 'Adapter timed out; submission result is unknown'
    : detail?.message || (typeof structured === 'string' ? structured : '') || response.stderr?.trim() || fallback);
  error.code = detail?.code || (response.timedOut ? 'adapter_timeout' : 'adapter_failed');
  error.detail = { ...(detail || {}), exitCode: response.exitCode, timedOut: Boolean(response.timedOut),
    ...(response.stderr?.trim() ? { stderr: response.stderr.trim().slice(0, 4096) } : {}) };
  return error;
}
function batchIdentifier(value) {
  if (value == null) return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error('Batch ID must use letters, numbers, _ or -');
  return value;
}
function checkNoteId(id) {
  if (!/^[a-f0-9]{24}$/i.test(id ?? '')) throw new Error('A 24-character platform note ID is required');
  return id.toLowerCase();
}
function activeProcess(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function isCoverOnlyEdit(item) {
  if (!item || item.kind !== 'edit') return false;
  const sourceNoteId = item.sourceNoteId ?? item.source_note_id;
  const images = Array.isArray(item.images) ? item.images : [];
  return Boolean(sourceNoteId && item.cover && !item.video && images.length === 0);
}
export function isFallbackVideoFrameCoverUrl(url) {
  return /\/spectrum\/1040g0k0/i.test(String(url ?? ''));
}
function isReconciledCoverMismatch(task) {
  if (!isCoverOnlyEdit(task)) return false;
  if (task.last_error_code === 'cover_preview_mismatch') return true;
  const checks = task.verification?.checks;
  if (!checks) return false;
  return checks.noteId === true && checks.title === true && checks.body === true
    && checks.topics === true && checks.media === true
    && checks.videoPreserved !== false && checks.customCover === false;
}

function unchangedNote(before, after) {
  const fieldsReadable = row => row?.verification?.title === true && row?.verification?.body === true
    && row?.verification?.nativeTopics === true && Array.isArray(row.topics)
    && row.topics.every(topic => topic?.id && topic?.name);
  if (!fieldsReadable(before) || !fieldsReadable(after) || before.noteId !== after.noteId) return false;
  const topics = row => JSON.stringify((row.topics || []).map(topic => [topic.id, topic.name]).sort());
  if (before.title !== after.title || normalizeText(before.body) !== normalizeText(after.body)
    || topics(before) !== topics(after) || before.mediaType !== after.mediaType) return false;
  const source = videoSourceIdentity;
  if (before.mediaType === 'video') {
    if (!before.videoPresent || !after.videoPresent || !source(before.video?.src)
      || source(before.video.src) !== source(after.video?.src)
      || (before.video?.duration > 0 && after.video?.duration > 0
        && Math.abs(before.video.duration - after.video.duration) > 0.25)) return false;
  } else if (before.mediaType === 'image') {
    if (before.verification.imageCount !== true || after.verification.imageCount !== true
      || before.imageCount !== after.imageCount || !before.images?.length
      || before.images.length !== before.imageCount || after.images?.length !== before.images.length) return false;
    for (let index = 0; index < before.images.length; index++) {
      if (!source(before.images[index].url) || source(before.images[index].url) !== source(after.images[index].url)) return false;
    }
  } else return false;
  if (before.cover?.url || after.cover?.url) {
    if (!source(before.cover?.url) || source(before.cover.url) !== source(after.cover?.url)) return false;
  }
  return true;
}
function stagedPublication(task, events, publication) {
  const attemptStart = events.findLastIndex(event => event.event === 'execution_claimed'
    && event.payload?.attemptId === task.attempt_id);
  const current = task.attempt_id ? (attemptStart < 0 ? [] : events.slice(attemptStart)) : events;
  const finished = current.findLast(event => event.event === 'adapter_finished'
    && (!event.payload?.attemptId || event.payload.attemptId === task.attempt_id));
  publication ??= finished?.payload?.publication ?? null;
  const coverEvents = current.filter(event => event.event === 'phase'
    && event.payload?.detail?.stage === 'cover-and-copy'
    && event.payload.detail.noteId === task.source_note_id
    && (!task.attempt_id || event.payload.detail.attemptId === task.attempt_id));
  const prepared = coverEvents.findLast(event => event.payload.phase === 'prepared')?.payload.detail;
  const attempted = coverEvents.findLast(event => event.payload.phase === 'submit_attempted')?.payload.detail;
  if (!prepared && !attempted) return publication;
  return { ...publication, cover: { ...prepared?.cover, ...attempted?.cover, ...publication?.cover,
    ...(prepared?.preCoverSource ? { preCoverSource: prepared.preCoverSource } : {}),
    ...(attempted ? { submissionAttempted: true } : {}) } };
}
export function compareReadback(task, row, publication = null, coverContentEvidence = null) {
  const expectedId = task.platform_note_id || task.source_note_id;
  const topics = Array.isArray(row?.topics) ? row.topics : [];
  const hasTieredRequired = Array.isArray(task.required_topics);
  const hasAdapterResolved = Array.isArray(publication?.resolvedTopics) && (
    hasTieredRequired
      ? task.required_topics.every(req => publication.resolvedTopics.includes(req))
      : (publication.resolvedTopics.length > 0 && (!task.topics.length || publication.resolvedTopics[0] === task.topics[0]))
  );
  const adapterResolved = hasAdapterResolved ? publication.resolvedTopics : task.topics;
  const expectedTopics = [...adapterResolved].sort();
  const actualTopics = topics.map(topic => typeof topic === 'object' ? topic.name : topic).sort();
  const nativeTopics = topics.every(topic => typeof topic === 'object' && String(topic.id ?? '').length > 0);
  const topicsMatched = hasAdapterResolved || !hasTieredRequired
    ? JSON.stringify(actualTopics) === JSON.stringify(expectedTopics)
    : (task.required_topics.every(req => actualTopics.includes(req)) && actualTopics.every(act => task.topics.includes(act)));
  const checks = {
    noteId: Boolean(row?.noteId && (!expectedId || row.noteId === expectedId)),
    title: row?.verification?.title === true && row.title === task.title,
    body: row?.verification?.body === true && normalizeText(row.body) === normalizeText(task.body),
    topics: row?.verification?.nativeTopics === true && nativeTopics && topicsMatched,
  };
  const expectedDeclarations = task.declarations && Object.keys(task.declarations).length ? task.declarations : null;
  if (expectedDeclarations) checks.declarations = row?.declarations?.verification === 'saved-composer-controls'
    && Object.entries(expectedDeclarations).every(([key,value]) => row.declarations.values?.[key] === value);
  const baseline = task.baseline_note;
  if (task.video || task.cover) {
    checks.media = row?.mediaType === 'video' && row?.videoPresent === true && Boolean(row.video?.src);
    if (task.kind === 'edit' && task.video) {
      checks.videoReplacement = videoSourceChanged(baseline?.video?.src, row?.video?.src);
      const preparedDuration = publication?.replacement?.prepared?.duration;
      if (preparedDuration > 0 && row?.video?.duration > 0) {
        checks.videoDuration = Math.abs(row.video.duration - preparedDuration) <= 0.5;
      }
    } else if (task.kind === 'edit' && task.cover) {
      checks.videoPreserved = Boolean(videoSourceIdentity(baseline?.video?.src)
        && videoSourceIdentity(baseline.video.src) === videoSourceIdentity(row?.video?.src));
    }
    if (task.cover) {
      const nonFallbackCover = Boolean(row?.cover?.url) && !isFallbackVideoFrameCoverUrl(row?.cover?.url);
      if (task.kind === 'edit') {
        const staged = publication?.cover || {};
        const preCoverSource = staged.preCoverSource;
        const savedSource = videoSourceIdentity(row?.cover?.url);
        // Xiaohongshu Spectrum encodes 1080p-height custom posters (e.g. 1440x1080 Std 2.4)
        // under /spectrum/1040g0k0..., so proven resource rotation from preCoverSource wins.
        const coverSourceChanged = videoSourceChanged(preCoverSource, row?.cover?.url) && Boolean(savedSource);
        checks.customCover = Boolean(
          staged.selectionVerified
          && staged.confirmationClicked
          && typeof staged.source === 'string' && /^(https?:|blob:)/.test(staged.source)
          && (staged.saveVerified === true || staged.identityVerifiedAfterSave === true || staged.submissionAttempted === true)
          && coverSourceChanged
          && row?.cover?.url
        );
      } else {
        const pubCover = publication?.cover || {};
        const verifiedCustomSelection = Boolean(
          pubCover.selectionVerified === true
          && pubCover.confirmationClicked === true
          && typeof pubCover.source === 'string' && /^(https?:|blob:)/.test(pubCover.source)
          && (!videoSourceIdentity(pubCover.previousSource) || videoSourceChanged(pubCover.previousSource, row?.cover?.url))
        );
        const verifiedCoverRepair = Boolean(pubCover.confirmationClicked && pubCover.repairedByTaskId);
        checks.customCover = Boolean(
          row?.cover?.url
          && (verifiedCustomSelection || verifiedCoverRepair || (pubCover.confirmationClicked && nonFallbackCover))
        );
      }
    }
  } else if (task.images.length) {
    checks.media = row?.mediaType === 'image' && row?.verification?.imageCount === true && row.imageCount === task.images.length;
  } else if (baseline?.mediaType === 'video' || task.content_type === 'video') {
    checks.media = row?.mediaType === 'video' && row.videoPresent === true;
  } else {
    checks.media = Boolean(baseline && row?.verification?.imageCount === true && row.imageCount === baseline.imageCount && row.mediaType === baseline.mediaType);
  }
  const contentCoverMatched = Boolean(task.cover && coverContentEvidence?.comparison?.matched === true
    && coverContentEvidence.taskId === task.id && coverContentEvidence.fingerprint === task.fingerprint
    && coverContentEvidence.accountUserId === task.account_user_id && coverContentEvidence.noteId === row?.noteId
    && coverContentEvidence.local?.sha256 === task.cover.sha256
    && videoSourceIdentity(coverContentEvidence.platform?.url) === videoSourceIdentity(row?.cover?.url));
  if (task.cover && coverContentEvidence) checks.customCover = contentCoverMatched;
  return {
    matched: Object.values(checks).every(Boolean), checks,
    ...(coverContentEvidence ? { coverContentEvidence } : {}),
    scope: 'Observable title, body, native topics, media presence/count and changed video resource for replacements',
    limits: { mediaBytes: 'not-compared', imageOrder: 'platform-urls-only',
      videoReplacement: task.kind === 'edit' && task.video
        ? (checks.videoReplacement ? 'saved-source-changed; bytes-not-compared' : 'unconfirmed') : 'not-requested',
      customCover: task.cover ? (contentCoverMatched ? 'current-platform-content-recomputed' : checks.customCover
        ? task.kind === 'edit' ? 'selection-confirmed-and-saved-resource-changed; transformed-bytes-not-compared' : 'selection-confirmed-and-cover-present'
        : 'not-confirmed') : 'not-requested',
      declarations: expectedDeclarations ? (checks.declarations ? 'saved-composer-controls-match' : 'saved fields unconfirmed') : 'not-requested',
      publicVisibility: 'not-evaluated', moderation: 'not-evaluated' },
  };
}

export class Controller {
  constructor(root = stateRoot()) { this.root = root; this.dbPath = path.join(root, 'xhs-ops.sqlite'); }
  database() { return openDatabase(this.dbPath); }
  withDatabase(fn) { const db = this.database(); try { return fn(db); } finally { db.close(); } }
  withReadDatabase(fn, empty = { ok: true, notes: [] }) {
    const db = openWalSqliteDb(this.dbPath, { readOnly: true, timeout: 5000 });
    if (!db) return empty;
    try { return fn(db); } finally { db.close(); }
  }
  init() {
    privateDirectory(this.root); privateDirectory(path.join(this.root, 'receipts'));
    this.withDatabase(() => {});
    return { ok: true, home: this.root, database: this.dbPath, accounts: listAccounts() };
  }
  show(id) {
    return this.withDatabase(db => {
      const task = rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
      if (!task) throw new Error(`Task not found: ${id}`);
      const events = db.prepare('SELECT event, payload_json, created_at FROM events WHERE task_id = ? ORDER BY id').all(id)
        .map(({ payload_json, ...row }) => ({ ...row, payload: payload_json ? JSON.parse(payload_json) : null }));
      return { ok: true, task, events };
    });
  }
  plan({ account, batchId, all = false } = {}) {
    return this.withDatabase(db => {
      const where = [all ? '1 = 1' : "state IN ('draft','queued','paused','running','submitted','needs_review','failed')"];
      const params = [];
      if (account) { where.push('account = ?'); params.push(account); }
      if (batchId) { where.push('batch_id = ?'); params.push(batchIdentifier(batchId)); }
      const tasks = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params).map(rowToTask);
      for (const task of tasks) {
        const blocker = db.prepare(`SELECT id,state FROM tasks WHERE id<>? AND state IN ('running','submitted','needs_review')
          AND (account_user_id=? OR browser_profile=? OR account=?) LIMIT 1`)
          .get(task.id, task.account_user_id, task.browser_profile, task.account);
        const pause = taskPause(db,task);
        task.execution = { eligible: task.state === 'queued' && (!task.scheduled_at || task.scheduled_at <= now()) && !blocker && !pause,
          ...(blocker ? { blocker } : {}), ...(pause ? { pause } : {}), ...(task.state === 'paused' ? { reason: task.pause_reason || 'paused' } : {}) };
      }
      return { ok: true, tasks, executable: tasks.filter(task => task.execution.eligible).length };
    });
  }
  async review({ taskId, account, fingerprint, revision } = {}) {
    if (!taskId && (fingerprint || revision)) throw new Error('An exact task ID is required with a fingerprint or revision');
    if (!existsSync(this.dbPath)) {
      if (taskId) throw new Error(`Task not found: ${taskId}`);
      return { ok: true, items: [] };
    }
    // A preview neither initializes/migrates the database nor adds review state.
    const db = openWalSqliteDb(this.dbPath, { readOnly: true, timeout: 5000 });
    let snapshots;
    try {
      db.exec('BEGIN');
      const tasks = taskId ? [rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId))]
        : db.prepare(`SELECT * FROM tasks ${account ? 'WHERE account = ?' : ''} ORDER BY updated_at DESC`).all(...(account ? [account] : [])).map(rowToTask);
      if (taskId && !tasks[0]) throw new Error(`Task not found: ${taskId}`);
      snapshots = tasks.map(task => ({ task, events: db.prepare('SELECT event, payload_json, created_at FROM events WHERE task_id = ? ORDER BY id').all(task.id)
        .map(({ payload_json, ...event }) => ({ ...event, payload: payload_json ? JSON.parse(payload_json) : null })) }));
      db.exec('COMMIT');
    } finally { db.close(); }
    const items = [];
    for (const { task, events } of snapshots) {
      if (account && task.account !== account) throw new Error('Task does not belong to the selected account');
      if (revision && reviewRevision(task) !== revision) throw new Error('Task revision changed; reopen the exact task');
      let source = { state: 'current' };
      let livePkg = null;
      try {
        this.frozenAccount(task);
        livePkg = await verifyFrozenPackage(task);
        if (livePkg.driftedFromIngest) source = { state: 'current', drifted: true };
      } catch (error) { source = { state: 'stale', reason: error.message }; }
      if (fingerprint && fingerprint !== task.fingerprint && fingerprint !== livePkg?.fingerprint) {
        throw new Error('Task content fingerprint does not match stored or live package');
      }
      items.push(reviewItem(task, events, source));
    }
    return { ok: true, items };
  }
  async preflight(input, { compliance = 'general' } = {}) {
    const content = await inspectPackage(input);
    const report = await preflightPackageCompliance(content, { profile: compliance });
    return { ok: report.ok, package: content, compliance: report };
  }
  async ingest(input, { dryRun = false, batchId, allowCoverRetry = false, compliance = null } = {}) {
    const content = await inspectPackage(input);
    const activeCompliance = normalizeComplianceProfile(
      compliance ?? content.complianceProfile ?? process.env.XHS_OPS_COMPLIANCE_PROFILE,
      'off',
    );
    const complianceReport = activeCompliance !== 'off'
      ? await assertPackageCompliance(content, { profile: activeCompliance })
      : null;
    batchId = batchIdentifier(batchId);
    if (allowCoverRetry && !isCoverOnlyEdit(content)) {
      throw new Error('--allow-retry applies only to cover-only edit tasks');
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        package: content,
        ...(complianceReport ? { compliance: complianceReport } : {}),
      };
    }
    const account = getAccount(content.account);
    const result = this.withDatabase(db => transaction(db, () => {
      const duplicate = db.prepare(`SELECT id, state, batch_id, runner_pid, adapter_pid, write_started_at FROM tasks WHERE account_user_id = ? AND kind = ?
        AND fingerprint = ? AND COALESCE(source_note_id,'') = COALESCE(?,'')
        AND state NOT IN ('cancelled','superseded','failed') LIMIT 1`).get(account.userId, content.kind, content.fingerprint, content.sourceNoteId);
      let supersededTask = null;
      if (duplicate) {
        const workerAlive = activeProcess(duplicate.runner_pid) || activeProcess(duplicate.adapter_pid);
        const deadPreflightRunning = duplicate.state === 'running' && !workerAlive && !duplicate.write_started_at;
        const shouldSupersede = allowCoverRetry && (['needs_review', 'submitted', 'verified'].includes(duplicate.state) || deadPreflightRunning);
        if (allowCoverRetry && (workerAlive || (duplicate.state === 'running' && !deadPreflightRunning))) {
          throw new Error(`Cover edit task ${duplicate.id} is still running; wait before retrying`);
        }
        if (shouldSupersede) {
          db.prepare("UPDATE tasks SET state='superseded', runner_pid=NULL, adapter_pid=NULL, updated_at=? WHERE id=?").run(now(), duplicate.id);
          addEvent(db, duplicate.id, 'superseded', {
            reason: 'Superseded by controlled idempotent cover-only retry',
            previousState: duplicate.state,
            ...(deadPreflightRunning ? { preflightOrphanRecovered: true } : {}),
            sourceNoteId: content.sourceNoteId,
            fingerprint: content.fingerprint,
          });
          supersededTask = { id: duplicate.id, previousState: duplicate.state };
        } else {
          let assigned = false;
          if (batchId && !duplicate.batch_id && ['draft','queued'].includes(duplicate.state)) {
            db.prepare('UPDATE tasks SET batch_id=?,updated_at=? WHERE id=?').run(batchId,now(),duplicate.id);
            addEvent(db,duplicate.id,'batch_assigned',{ batchId, source: 'duplicate-ingest' });
            assigned = true;
          }
          const existingBatch = assigned ? batchId : duplicate.batch_id;
          const assignmentSkipped = Boolean(batchId && existingBatch !== batchId);
          return { ok: true, duplicate: true, taskId: duplicate.id, state: duplicate.state,
            batchId: existingBatch, ...(batchId ? { batchAssigned: assigned || existingBatch === batchId,
              ...(assignmentSkipped ? { assignmentSkipped: true, existingBatch } : {}) } : {}) };
        }
      }
      if (content.kind === 'publish' && content.replacesNoteId) {
        const existingReplacement = db.prepare(`SELECT id, state, platform_note_id, title FROM tasks
          WHERE account_user_id = ? AND kind = 'publish' AND replaces_note_id = ?
          AND state NOT IN ('cancelled', 'superseded', 'failed')
          ORDER BY created_at DESC LIMIT 1`).get(account.userId, content.replacesNoteId);
        if (existingReplacement) {
          const err = new Error(
            `Duplicate republish blocked: note ${content.replacesNoteId} already has active or verified replacement task ${existingReplacement.id} (${existingReplacement.state}${existingReplacement.platform_note_id ? `, noteId=${existingReplacement.platform_note_id}` : ''})`,
          );
          err.code = 'duplicate_republish_blocked';
          err.detail = {
            replacesNoteId: content.replacesNoteId,
            existingTaskId: existingReplacement.id,
            existingState: existingReplacement.state,
            existingNoteId: existingReplacement.platform_note_id ?? null,
          };
          throw err;
        }
        if (content.seriesId && content.episode != null) {
          const hasCatalog = Boolean(
            db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_notes'").get(),
          );
          if (hasCatalog) {
            const activeEpNote = db.prepare(`SELECT note_id, title, maintenance_status FROM catalog_notes
              WHERE account_user_id = ? AND series_id = ? AND episode = ?
              AND (? IS NULL OR content_type IS NULL OR content_type = ?)
              AND note_id <> ? AND COALESCE(maintenance_status, '') <> 'superseded'
              ORDER BY COALESCE(published_at, last_seen_at) DESC, note_id LIMIT 1`).get(
              account.userId,
              content.seriesId,
              String(content.episode),
              content.contentType ?? null,
              content.contentType ?? null,
              content.replacesNoteId,
            );
            if (activeEpNote) {
              const err = new Error(
                `Duplicate republish blocked: series ${content.seriesId} episode ${content.episode} already has active catalog note ${activeEpNote.note_id} (replacing ${content.replacesNoteId})`,
              );
              err.code = 'duplicate_republish_blocked';
              err.detail = {
                replacesNoteId: content.replacesNoteId,
                seriesId: content.seriesId,
                episode: String(content.episode),
                existingNoteId: activeEpNote.note_id,
              };
              throw err;
            }
          }
        }
      }
      const id = `xhs_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
      const timestamp = now();
      db.prepare(`INSERT INTO tasks (
        id,fingerprint,kind,account,account_user_id,browser_profile,source_note_id,replaces_note_id,
        title,body,topics_json,required_topics_json,images_json,video_json,cover_json,subtitle_json,manifest_path,package_dir,
        state,scheduled_at,created_at,updated_at,batch_id,media_lineage_json,declarations_json,series_id,episode,content_type,
        board_target,collection_target,compliance_profile
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, content.fingerprint, content.kind, content.account, account.userId, account.profile,
        content.sourceNoteId, content.replacesNoteId, content.title, content.body,
        serialize(content.topics), serialize(content.requiredTopics ?? null),
        serialize(content.images), serialize(content.video), serialize(content.cover), serialize(content.subtitle),
        content.manifestPath, content.packageDir, content.publishAt, timestamp, timestamp, batchId,
        serialize(content.mediaLineage), serialize(content.declarations), content.seriesId ?? null,
        content.episode == null ? null : String(content.episode), content.contentType ?? null,
        content.board ?? null, content.collection ?? null, activeCompliance !== 'off' ? activeCompliance : null,
      );
      addEvent(db, id, 'ingested', {
        fingerprint: content.fingerprint,
        warnings: content.warnings,
        ...(supersededTask ? { supersededTaskId: supersededTask.id, previousState: supersededTask.previousState } : {}),
      });
      return {
        ok: true,
        taskId: id,
        state: 'draft',
        batchId,
        fingerprint: content.fingerprint,
        warnings: content.warnings,
        ...(supersededTask ? { supersededTaskId: supersededTask.id, supersededState: supersededTask.previousState } : {}),
      };
    }));
    if (result.supersededTaskId && ['needs_review', 'submitted', 'running'].includes(result.supersededState)) {
      try {
        resolveAccountWrite({
          accountUserId: account.userId,
          browserProfile: account.profile,
          home: this.root,
          taskId: result.supersededTaskId,
          reason: 'Superseded by controlled idempotent cover-only retry',
        });
      } catch {}
    }
    return result;
  }
  async ingestBatch(inputs, { batchId = `batch_${randomUUID().replaceAll('-', '').slice(0, 20)}`, dryRun = false, allowCoverRetry = false, compliance = null } = {}) {
    batchIdentifier(batchId);
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('A nonempty package path list is required');
    const results = [];
    for (const input of inputs) {
      try { results.push({ input, ...await this.ingest(input, { batchId, dryRun, allowCoverRetry, compliance }) }); }
      catch (error) { results.push({ input, ok: false, error: error.message }); }
    }
    return { ok: results.every(result => result.ok), batchId, results,
      summary: { included: results.filter(result => result.ok && !result.assignmentSkipped).length,
        excluded: results.filter(result => result.assignmentSkipped).length, failed: results.filter(result => !result.ok).length } };
  }
  approveBatch(batchId, options = {}) {
    const tasks = this.plan({ batchId, all: true }).tasks.filter(task => ['draft','queued','failed','needs_review'].includes(task.state));
    if (!tasks.length) throw new Error('Batch contains no authorizable tasks');
    const results = tasks.map(task => {
      try { return this.approve(task.id, options); } catch (error) { return { ok: false, taskId: task.id, error: error.message }; }
    });
    return { ok: results.every(result => result.ok), batchId, results };
  }
  approve(id, { at, authorization = 'Current operator instruction', fingerprint, revision, force = false } = {}) {
    return this.withDatabase(db => transaction(db, () => {
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      if (!['draft', 'queued', 'failed', 'needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; reconcile an unresolved attempt before authorizing a retry`);
      const parsedTask = rowToTask(task);
      if (task.state === 'needs_review' && task.write_started_at && !force && !isReconciledCoverMismatch(parsedTask)) {
        throw new Error('Task is needs_review after a platform write started; reconcile the attempt or pass force to retry');
      }
      if (task.state === 'needs_review') { try { resolveAccountWrite({ accountUserId: task.account_user_id, browserProfile: task.browser_profile, home: this.root, taskId: id, reason: 'Operator re-approved needs_review task' }); } catch {} }
      if (revision && reviewRevision(rowToTask(task)) !== revision) throw new Error('Task revision changed; reopen the exact task');
      const scheduledAt = at || task.scheduled_at || now();
      if (!Number.isFinite(Date.parse(scheduledAt))) throw new Error('Schedule must be a valid ISO date');
      const schedule = new Date(scheduledAt).toISOString();
      db.prepare(`UPDATE tasks SET state='queued', scheduled_at=?, approved_at=?, authorization=?, last_error=NULL, last_error_code=NULL,
        last_error_detail_json=NULL, worker_launch_json=NULL, worker_launched_at=NULL, updated_at=? WHERE id=?`)
        .run(schedule, now(), String(authorization), now(), id);
      addEvent(db, id, 'authorized', { authorization: String(authorization), scheduledAt: schedule, previousState: task.state });
      return { ok: true, taskId: id, state: 'queued', scheduledAt: schedule };
    }));
  }
  cancel(id, { reason = 'Cancelled by the current operator' } = {}) {
    return this.withDatabase(db => transaction(db, () => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      if (!['draft','queued','paused','failed','needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; active writes must finish before cancelling`);
      if (task.state === 'needs_review') { try { resolveAccountWrite({ accountUserId: task.account_user_id, browserProfile: task.browser_profile, home: this.root, taskId: id, reason: String(reason) }); } catch {} }
      db.prepare("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=?").run(now(), id);
      addEvent(db, id, 'cancelled', { reason: String(reason), previousState: task.state });
      return { ok: true, taskId: id, state: 'cancelled' };
    }));
  }
  pause({ account, batchId, reason = 'Paused by the current operator' } = {}) {
    if (!account && !batchId) throw new Error('Pause requires an account or batch ID');
    const checkedBatch = batchIdentifier(batchId);
    return this.withDatabase(db => transaction(db, () => {
      const timestamp = now();
      const scope = JSON.stringify([account ?? null, checkedBatch ?? null]);
      db.prepare(`INSERT INTO queue_pauses (id,account,batch_id,reason,created_at) VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at`)
        .run(scope, account ?? null, checkedBatch ?? null, String(reason), timestamp);
      const where = ["state = 'queued'"];
      const params = [];
      if (account) { where.push('account = ?'); params.push(account); }
      if (checkedBatch) { where.push('batch_id = ?'); params.push(checkedBatch); }
      const selected = db.prepare(`SELECT id FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params);
      const result = [];
      for (const task of selected) {
        const changed = db.prepare("UPDATE tasks SET state='paused',paused_at=?,pause_reason=?,updated_at=? WHERE id=? AND state='queued'").run(timestamp, String(reason), timestamp, task.id);
        if (changed.changes) { addEvent(db, task.id, 'paused', { reason: String(reason) }); result.push(task.id); }
      }
      return { ok: true, paused: result, account: account ?? null, batchId: checkedBatch ?? null,
        persistent: true, activeWritesUnaffected: true };
    }));
  }
  resume({ account, batchId } = {}) {
    if (!account && !batchId) throw new Error('Resume requires an account or batch ID');
    const checkedBatch = batchIdentifier(batchId);
    return this.withDatabase(db => transaction(db, () => {
      db.prepare('DELETE FROM queue_pauses WHERE id=?').run(JSON.stringify([account ?? null, checkedBatch ?? null]));
      const where = ["state = 'paused'"];
      const params = [];
      if (account) { where.push('account = ?'); params.push(account); }
      if (checkedBatch) { where.push('batch_id = ?'); params.push(checkedBatch); }
      const selected = db.prepare(`SELECT id, account, batch_id FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params);
      const result = [];
      for (const task of selected) {
        if (taskPause(db, task)) continue;
        const changed = db.prepare("UPDATE tasks SET state='queued',paused_at=NULL,pause_reason=NULL,updated_at=? WHERE id=? AND state='paused'").run(now(), task.id);
        if (changed.changes) { addEvent(db, task.id, 'resumed'); result.push(task.id); }
      }
      return { ok: true, resumed: result };
    }));
  }
  phase(id, phase, detail) { return this.withDatabase(db => setTaskPhase(db, id, phase, detail)); }
  recordWorkerLaunch(id, launch) { return this.withDatabase(db => recordWorkerLaunch(db, id, launch)); }
  update(id, state, fields = {}, event = state, payload = {}, guards = {}) {
    return this.withDatabase(db => transaction(db, () => {
      const allowed = new Set(['last_error','last_error_code','last_error_detail_json','platform_note_id','readback_json','verification_json','baseline_ids_json','baseline_note_json','write_started_at','runner_pid','adapter_pid','phase','phase_at']);
      for (const key of Object.keys(fields)) if (!allowed.has(key)) throw new Error(`Unknown task field ${key}`);
      const where = ['id = ?'];
      const whereParams = [id];
      if (Array.isArray(guards.expectedStates) && guards.expectedStates.length > 0) {
        where.push(`state IN (${guards.expectedStates.map(() => '?').join(',')})`);
        whereParams.push(...guards.expectedStates);
      }
      if ('expectedAttemptId' in guards) {
        where.push("COALESCE(attempt_id, '') = COALESCE(?, '')");
        whereParams.push(guards.expectedAttemptId ?? null);
      }
      const sets = Object.keys(fields).map(key => `${key}=?`);
      if (!('runner_pid' in fields)) sets.push('runner_pid=NULL');
      const changed = db.prepare(`UPDATE tasks SET state=?, updated_at=?${sets.length ? `, ${sets.join(',')}` : ''} WHERE ${where.join(' AND ')}`)
        .run(state, now(), ...Object.values(fields), ...whereParams);
      if (changed.changes !== 1) {
        throw new Error(`Task ${id} state or attempt changed concurrently before ${event} transition`);
      }
      addEvent(db, id, event, payload);
    }));
  }
  async inventory(alias, limit = 1000, { window } = {}) {
    const account = getAccount(alias);
    const identity = await verifiedIdentity(account, { window });
    const payload = resultData(
      await readInventory(limit, account.profile, { includeMeta: true, window }),
      'Inventory',
    );
    const notes = Array.isArray(payload) ? payload : payload?.notes;
    if (!Array.isArray(notes)) throw new Error('Inventory did not return an array');
    return {
      ok: true,
      account: alias,
      identity,
      notes,
      ...(!Array.isArray(payload) && payload
        ? {
            total: payload.total,
            returned: payload.returned,
            complete: payload.complete,
            truncated: payload.truncated,
            requestedLimit: payload.requestedLimit,
          }
        : {}),
    };
  }
  async catalogSync(alias, { limit = 100, window } = {}) {
    const inventory = await this.inventory(alias, limit, { window });
    return this.withDatabase(db => importInventory(db, { account: alias, accountUserId: inventory.identity.userId,
      notes: inventory.notes, capturedAt: now() }));
  }
  catalog(options = {}) { return this.withReadDatabase(db => catalogNotes(db, options)); }
  catalogReceipts(options = {}) { return this.withReadDatabase(db => catalogReceipts(db, options)); }
  series(options = {}) { return this.withReadDatabase(db => seriesOverview(db, options), { ok: true, series: [] }); }
  inspection(alias, { limit = 6 } = {}) {
    const account = getAccount(alias);
    return this.withReadDatabase(db => inspectionCandidates(db, { accountUserId: account.userId, limit }),
      { ok: true, notes: [], cursor: null, schedulingCreated: false });
  }
  catalogUpdate(alias, noteId, changes) {
    const account = getAccount(alias);
    return this.withDatabase(db => updateCatalogNote(db, { accountUserId: account.userId, noteId, ...changes }));
  }
  catalogConsolidate(alias, canonicalNoteId, options = {}) {
    const account = getAccount(alias);
    return this.withDatabase(db => consolidateCatalogNotes(db, {
      ...options, account: alias, accountUserId: account.userId, canonicalNoteId,
    }));
  }
  seriesUpsert(alias, options) {
    const account = getAccount(alias);
    return this.withDatabase(db => upsertSeries(db, { ...options, account: alias, accountUserId: account.userId }));
  }
  policy(alias, { policy } = {}) {
    const account = getAccount(alias);
    return policy == null
      ? this.withReadDatabase(db => getAccountPolicy(db, { accountUserId: account.userId }), { ok: true, policy: null, schedulingCreated: false })
      : this.withDatabase(db => setAccountPolicy(db, { account: alias, accountUserId: account.userId, policy }));
  }
  cursor(alias, { watermark, boundaryNoteIds } = {}) {
    const account = getAccount(alias);
    return watermark == null
      ? this.withReadDatabase(db => getInspectionCursor(db, { accountUserId: account.userId }), { ok: true, cursor: null })
      : this.withDatabase(db => setInspectionCursor(db, { account: alias, accountUserId: account.userId, watermark, boundaryNoteIds }));
  }
  async note(alias, id, noteType = 'normal', { window } = {}) {
    checkNoteId(id);
    const account = getAccount(alias);
    const identity = await verifiedIdentity(account, { window });
    const note = rowOf(resultData(await readNote(id, account.profile, noteType, { window }), 'Note readback'));
    if (note?.noteId !== id) throw new Error('Readback note ID did not match the requested note');
    return { ok: true, account: alias, identity, note };
  }
  frozenAccount(task) {
    const account = getAccount(task.account);
    if (account.userId !== task.account_user_id || account.profile !== task.browser_profile) {
      throw new Error('Account binding changed since ingest');
    }
    return account;
  }
  async findPublished(task, publication = null, attempts = 3, { window } = {}) {
    const before = new Set(task.baseline_ids ?? []);
    if (!task.baseline_ids) throw new Error('Pre-submit inventory is missing; supply a verified note ID to reconcile');
    const proposed = publication?.noteId;
    if (proposed && /^[a-f0-9]{24}$/i.test(proposed) && !before.has(proposed)) return proposed;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const rows = resultData(await readInventory(100, task.browser_profile, { window }), 'Inventory');
      if (!Array.isArray(rows)) throw new Error('Inventory did not return an array');
      const matches = rows.filter(row => !before.has(String(row.id)) && row.title === task.title);
      if (matches.length === 1) return String(matches[0].id);
      if (matches.length > 1) throw new Error('Multiple new notes match the title; reconcile using the exact note ID');
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 2000));
    }
    return null;
  }
  async completeReadback(task, noteId, publication = null, { reservation = null, coverEvidence = null, observedNote = null, window, remoteCoverVerifier = verifyRemoteCoverMatchesLocal, coverUnchanged = false } = {}) {
    checkNoteId(noteId);
    const noteType = task.video || task.cover || task.content_type === 'video' || task.baseline_note?.mediaType === 'video' ? 'video' : 'normal';
    const row = observedNote ?? rowOf(resultData(await readNote(noteId, task.browser_profile, noteType, { coverHash: Boolean(coverEvidence), window }), 'Note readback'));
    const coverContentEvidence = coverEvidence ? await verifyCoverEvidence(coverEvidence, { ...task, platform_note_id: noteId }, row) : null;
    const verification = compareReadback({ ...task, platform_note_id: noteId }, row, publication, coverContentEvidence);
    const stagedCover = publication?.cover || {};
    const effCoverUnchanged = Boolean(coverUnchanged || task.media_lineage?.coverUnchanged);
    const coverSaveConfirmed = task.kind === 'edit'
      ? Boolean(
          (stagedCover.selectionVerified && stagedCover.confirmationClicked && (stagedCover.saveVerified === true || stagedCover.identityVerifiedAfterSave === true))
          || (effCoverUnchanged && task.video && verification.checks.videoReplacement === true),
        )
      : true;
    if (
      (task.kind === 'edit' || task.kind === 'publish')
      && task.cover?.path
      && !coverEvidence
      && !verification.matched
      && verification.checks.customCover === false
      && coverSaveConfirmed
      && row?.cover?.url
      && existsSync(task.cover.path)
      && typeof remoteCoverVerifier === 'function'
    ) {
      // Xiaohongshu Spectrum stores 1080p-height custom posters (1440x1080 Std 2.4) under
      // /spectrum/1040g0k0...; pixel-level SSIM (>= 0.92) cleanly distinguishes an already-saved
      // 1440x1080 custom cover (or intact unchanged swap_video cover) from a reset opening frame.
      const remoteComparison = await remoteCoverVerifier(task.cover.path, row.cover.url);
      const ssimMatched = remoteComparison?.matched === true
        || (typeof remoteComparison?.score === 'number' && remoteComparison.score >= 0.92);
      if (ssimMatched) {
        verification.checks.customCover = true;
        verification.limits.customCover = effCoverUnchanged
          ? 'cover-unchanged-and-platform-cover-ssim-preserved'
          : 'selection-confirmed-and-platform-cover-ssim-matched';
        verification.remoteCoverComparison = remoteComparison;
        verification.matched = Object.values(verification.checks).every(Boolean);
      }
    }
    const state = verification.matched ? 'verified'
      : task.kind === 'edit' && task.cover ? 'needs_review' : 'submitted';
    const error = verification.matched ? null : 'Submission located; some requested fields still need review';
    if (reservation) {
      this.withDatabase(db => transaction(db, () => {
        const current = db.prepare('SELECT state,phase FROM tasks WHERE id=?').get(task.id);
        if (current?.state !== 'needs_review' || current.phase !== reservation) throw new Error('Manual linkage reservation changed; inspect the current task');
        db.prepare(`UPDATE tasks SET state=?,platform_note_id=?,readback_json=?,verification_json=?,last_error=?,
          phase=?,phase_at=?,updated_at=?,runner_pid=NULL WHERE id=? AND phase=?`)
          .run(state,noteId,serialize(row),serialize(verification),error,verification.matched ? 'readback_verified' : 'readback_needs_review',now(),now(),task.id,reservation);
        addEvent(db,task.id,'platform_readback',{noteId,verification});
      }));
    } else this.update(task.id, state, { platform_note_id: noteId, readback_json: serialize(row), verification_json: serialize(verification), last_error: error,
      phase: verification.matched ? 'readback_verified' : 'readback_needs_review', phase_at: now() },
    'platform_readback', { noteId, verification }, { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id });
    try {
      this.withDatabase(db => {
        importInventory(db, { account: task.account, accountUserId: task.account_user_id, notes: [row], capturedAt: now(), source: 'readback' });
        updateCatalogNote(db, { accountUserId: task.account_user_id, noteId, latestTaskId: task.id, sourcePath: task.manifest_path,
          ...(task.series_id ? { seriesId: task.series_id } : {}), ...(task.episode ? { episode: task.episode } : {}),
          ...(task.content_type ? { contentType: task.content_type } : {}) });
      });
    } catch (catalogError) {
      this.withDatabase(db => addEvent(db, task.id, 'catalog_update_failed', { error: catalogError.message, publicationUnaffected: true }));
    }
    return { ok: verification.matched, taskId: task.id, state, platformNoteId: noteId, verification, readback: row };
  }
  healAccountBlockers({ account = null } = {}) {
    if (account) getAccount(account);
    const healed = [];
    this.withDatabase(db => transaction(db, () => {
      const where = ["state = 'running'"];
      const params = [];
      if (account) { where.push('account = ?'); params.push(account); }
      const runningRows = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')}`).all(...params);
      for (const raw of runningRows) {
        const alive = activeProcess(raw.runner_pid) || activeProcess(raw.adapter_pid);
        if (alive) continue;
        if (!raw.write_started_at && !raw.platform_note_id) {
          db.prepare(`UPDATE tasks SET state='failed', runner_pid=NULL, adapter_pid=NULL,
            last_error='Worker exited before submission began (auto-healed)',
            last_error_code='preflight_interrupted', phase='preflight_interrupted', phase_at=?, updated_at=? WHERE id=?`)
            .run(now(), now(), raw.id);
          addEvent(db, raw.id, 'preflight_interrupted', { autoHealed: true });
          healed.push({
            taskId: raw.id,
            account: raw.account,
            accountUserId: raw.account_user_id,
            browserProfile: raw.browser_profile,
            previousState: 'running',
            newState: 'failed',
            reason: 'dead_worker_before_write',
          });
        }
      }
    }));
    for (const item of healed) {
      try {
        resolveAccountWrite({
          accountUserId: item.accountUserId,
          browserProfile: item.browserProfile,
          home: this.root,
          taskId: item.taskId,
          reason: 'Auto-healed dead worker before any platform submission began',
        });
      } catch {}
    }
    return { ok: true, account: account ?? null, healedCount: healed.length, healed };
  }
  async healAccountBlockersLive({
    account = null,
    reconcileQuotaBlockers = false,
    reconcileDeadRunning = true,
    window = 'background',
  } = {}) {
    const syncRes = this.healAccountBlockers({ account });
    const healed = [...syncRes.healed];
    if (reconcileDeadRunning) {
      const runningCandidates = this.withReadDatabase(db => {
        const where = ["state = 'running'"];
        const params = [];
        if (account) { where.push('account = ?'); params.push(account); }
        return db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at ASC`).all(...params).map(rowToTask);
      }, []);
      for (const candidate of (Array.isArray(runningCandidates) ? runningCandidates : [])) {
        if (activeProcess(candidate.runner_pid) || activeProcess(candidate.adapter_pid)) continue;
        try {
          const ownerSnap = inspectAccountOwner({
            accountUserId: candidate.account_user_id,
            browserProfile: candidate.browser_profile,
            home: this.root,
            alias: candidate.account,
          });
          if (ownerSnap.leases.some(l => l.task_id === candidate.id && l.process_active)) continue;
        } catch {}

        let latest;
        try { latest = this.show(candidate.id); } catch { continue; }
        const latestTask = latest.task;
        const events = latest.events || [];
        if (latestTask.state !== 'running') continue;
        if (activeProcess(latestTask.runner_pid) || activeProcess(latestTask.adapter_pid)) continue;

        const reachedSubmit = Boolean(latestTask.platform_note_id) || events.some(ev =>
          ev.event === 'phase'
          && ['submit_attempted', 'platform_accepted'].includes(ev.payload?.phase)
          && (!latestTask.attempt_id || !ev.payload?.detail?.attemptId || ev.payload.detail.attemptId === latestTask.attempt_id),
        );

        let rec = null;
        let recErr = null;
        try {
          rec = await this.reconcile(latestTask.id, { window });
        } catch (err) {
          recErr = err;
        }
        if (rec?.state === 'verified') {
          healed.push({
            taskId: latestTask.id,
            account: latestTask.account,
            previousState: 'running',
            newState: 'verified',
            reason: 'dead_worker_verified_by_readback',
          });
          continue;
        }

        const errSignal = `${recErr?.code || ''} ${recErr?.message || ''}`;
        const deletedTargetErr = Boolean(
          recErr
          && /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在|原笔记不可用|code=-9129|原内容已删除|笔记已删除|笔记不存在/i.test(errSignal),
        );
        const canSafelyFailDeadAttempt = !reachedSubmit
          || (latestTask.kind === 'edit' && (Boolean(rec) || deletedTargetErr))
          || (latestTask.kind === 'publish' && Boolean(rec) && !(Array.isArray(rec.candidates) && rec.candidates.length > 0));
        if (!canSafelyFailDeadAttempt) continue;

        try {
          const cur = this.show(latestTask.id).task;
          if (!['running', 'submitted', 'needs_review'].includes(cur.state)) continue;
          if (activeProcess(cur.runner_pid) || activeProcess(cur.adapter_pid)) continue;
          const reasonCode = !reachedSubmit ? 'dead_worker_pre_submit_aborted' : 'dead_worker_readback_unapplied';
          const reasonMsg = !reachedSubmit
            ? 'Worker exited after preflight/upload began but before platform submission (auto-reconciled)'
            : 'Worker exited mid-attempt and platform readback confirmed package was not applied (auto-reconciled)';
          this.update(
            cur.id,
            'failed',
            {
              last_error: reasonMsg,
              last_error_code: reasonCode,
              adapter_pid: null,
              phase: reasonCode,
              phase_at: now(),
            },
            reasonCode,
            { autoHealed: true, reachedSubmit },
            { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: cur.attempt_id },
          );
          try {
            resolveAccountWrite({
              accountUserId: cur.account_user_id,
              browserProfile: cur.browser_profile,
              home: this.root,
              taskId: cur.id,
              reason: reasonMsg,
            });
          } catch {}
          healed.push({
            taskId: cur.id,
            account: cur.account,
            previousState: 'running',
            newState: 'failed',
            reason: reasonCode,
          });
        } catch {}
      }
    }
    if (reconcileQuotaBlockers) {
      const candidates = this.withReadDatabase(db => {
        const where = ["state = 'needs_review'", 'platform_note_id IS NULL'];
        const params = [];
        if (account) { where.push('account = ?'); params.push(account); }
        return db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')}`).all(...params).map(rowToTask);
      }, []);
      for (const task of (Array.isArray(candidates) ? candidates : [])) {
        if (task.last_error_detail?.breakpoint?.kind !== 'daily_quota_exceeded' && task.last_error_code !== 'daily_quota_exceeded') {
          continue;
        }
        try {
          if (task.kind === 'publish' && Array.isArray(task.baseline_ids)) {
            const found = await this.findPublished(task, null, 1, { window });
            if (!found) {
              const rec = await this.reconcile(task.id, {
                absent: true,
                reason: 'Confirmed absent in creator inventory after platform -14000 daily quota rejection',
                window,
              });
              if (rec.state === 'failed') {
                healed.push({ taskId: task.id, account: task.account, previousState: 'needs_review', newState: 'failed', reason: 'verified_absent_quota_rejection' });
              }
            }
          } else if (task.kind === 'edit' && task.baseline_note) {
            const rec = await this.reconcile(task.id, {
              absent: true,
              reason: 'Confirmed unchanged edit target after platform -14000 daily quota rejection',
              window,
            });
            if (rec.state === 'failed') {
              healed.push({ taskId: task.id, account: task.account, previousState: 'needs_review', newState: 'failed', reason: 'verified_unchanged_quota_rejection' });
            }
          }
        } catch {}
      }
    }
    return { ok: true, account: account ?? null, healedCount: healed.length, healed };
  }
  async execute(id, { dryRun = false, account, batchId, prepareOnly = false, excludeIds = [], preclaimedTask = null, window, coverTimeout, pauseOnBreakpoint = true, autoRepairCover = false, coverUnchanged = false, verifyCoverSsimFn = null, bypassGovernance = false, _inAutoCoverRepair = false } = {}) {
    let task = preclaimedTask;
    if (id && (account || batchId)) {
      const selected = this.show(id).task;
      if ((account && selected.account !== account) || (batchId && selected.batch_id !== batchIdentifier(batchId))) {
        throw new Error('Task does not belong to the selected account or batch');
      }
    }
    if (!id) {
      if (dryRun) task = this.plan({ account, batchId }).tasks.find(candidate => candidate.execution.eligible);
      else {
        const deferredTasks = [];
        const skipped = new Set(excludeIds);
        for (let scanned = 0; scanned < 1000; scanned++) {
          task = this.withDatabase(db => claimNextTask(db, { account, batchId: batchIdentifier(batchId), excludeIds: [...skipped] }));
          if (!task) return { ok: deferredTasks.length === 0, executed: [], deferredTasks,
            message: deferredTasks.length ? 'No further executable task; some due tasks are deferred by another state owner' : 'No executable due queued task' };
          id = task.id;
          const selected = task;
          const result = await this.execute(id, { account, batchId, prepareOnly, preclaimedTask: selected, window, coverTimeout, pauseOnBreakpoint, autoRepairCover, coverUnchanged, verifyCoverSsimFn });
          if (result.deferred) {
            deferredTasks.push({ taskId: result.taskId, errorCode: result.errorCode, error: result.error });
            skipped.add(result.taskId);
            continue;
          }
          return { ...result, deferredTasks };
        }
        return { ok: false, executed: [], deferredTasks, scanLimit: 1000,
          message: 'Automatic task selection reached its bounded scan limit' };
      }
      if (!task) return { ok: true, executed: [], message: 'No executable due queued task' };
      id = task.id;
    }
    if (dryRun) {
      task = this.show(id).task;
      if (task.state !== 'queued') throw new Error('Only queued tasks can execute');
      this.frozenAccount(task);
      await verifyFrozenPackage(task);
      return { ok: true, taskId: id, state: task.state, dryRun: true, profile: task.browser_profile,
        argv: ['opencli', ...(task.kind === 'edit' ? editArgs(task, { window, coverTimeout }) : publishArgs(task, { window, coverTimeout }))] };
    }
    if (!task || dryRun) task = this.withDatabase(db => claimTask(db, id));
    let writeStarted = false;
    let publication = null;
    let lease = null;
    let lastResponse = null;
    try {
      const account = this.frozenAccount(task);
      lease = acquireAccountWrite({ accountUserId: task.account_user_id, browserProfile: task.browser_profile,
        home: this.root, taskId: id, attemptId: task.attempt_id });
      this.phase(id, 'preflight');
      await verifyFrozenPackage(task);
      if (!prepareOnly && !bypassGovernance) {
        const gov = this.withReadDatabase(db => getStoredGovernancePolicy(db, { account: account.alias, accountUserId: account.userId }), null);
        if (gov?.enabled) {
          const actionKind = task.kind === 'publish'
            ? (task.replaces_note_id ? 'republish_deleted' : 'publish_new')
            : (task.video ? 'swap_video' : (task.cover ? 'swap_cover' : 'swap_copy'));
          const evalRes = this._evaluateLocalGovernance(account, gov, { actionKind, seriesId: task.series_id || '' });
          if (!evalRes.allowed) {
            this.withDatabase(db => transaction(db, () => {
              db.prepare("UPDATE tasks SET state='queued', attempts=MAX(0,attempts-1), runner_pid=NULL, adapter_pid=NULL, last_error_code=?, last_error=?, phase='governance_blocked', phase_at=?, updated_at=? WHERE id=? AND state='running'")
                .run('governance_blocked', String(evalRes.reason || evalRes.code || 'governance_blocked'), now(), now(), id);
              addEvent(db, id, 'governance_blocked', { actionKind, code: evalRes.code, reason: evalRes.reason });
            }));
            return { ok: false, blocked: true, taskId: id, state: 'queued', errorCode: 'governance_blocked', reason: evalRes.reason, governance: evalRes };
          }
        }
      }
      await verifiedIdentity(account, { window, home: this.root });
      const isInlineEdit = task.kind === 'edit';
      let beforeIds = null, beforeNote = null;
      const markSubmissionStarted = (resolvedBeforeIds, resolvedBeforeNote) => {
        if (writeStarted) return;
        task = { ...task, baseline_ids: resolvedBeforeIds, baseline_note: resolvedBeforeNote };
        this.withDatabase(db => transaction(db, () => {
          db.prepare('UPDATE tasks SET baseline_ids_json=?,baseline_note_json=?,write_started_at=?,updated_at=? WHERE id=?')
            .run(serialize(resolvedBeforeIds), serialize(resolvedBeforeNote), now(), now(), id);
          addEvent(db, id, 'submission_started', { accountUserId: account.userId, mediaType: task.video || task.cover ? 'video' : 'image' });
        }));
        writeStarted = true;
      };
      if (task.kind === 'publish') {
        const rows = resultData(await readInventory(100, account.profile, { window }), 'Pre-submit inventory');
        if (!Array.isArray(rows)) throw new Error('Pre-submit inventory is not an array');
        if (!prepareOnly && process.env.XHS_OPS_PREVENT_DUPLICATE_TITLE !== '0' && normalizeText(task.title)) {
          const existingSameTitle = rows.find(row =>
            row?.id
            && String(row.id) !== String(task.replaces_note_id || '')
            && normalizeText(row.title) === normalizeText(task.title),
          );
          if (existingSameTitle) {
            const existingNoteId = String(existingSameTitle.id);
            const alreadyOwned = this.withReadDatabase(db =>
              db.prepare("SELECT id FROM tasks WHERE account_user_id=? AND platform_note_id=? AND id<>? AND state='verified' LIMIT 1")
                .get(account.userId, existingNoteId, id),
              null,
            );
            if (!alreadyOwned) {
              this.withDatabase(db => addEvent(db, id, 'pre_submit_existing_note_adopted', {
                noteId: existingNoteId,
                title: task.title,
                reason: 'Found identical title in live creator inventory prior to upload (recovering unlinked post)',
              }));
              let adoptedOutcome = await this.completeReadback(
                task,
                existingNoteId,
                { cover: { confirmationClicked: true } },
                { window },
              );
              if (!adoptedOutcome.ok
                && autoRepairCover
                && !_inAutoCoverRepair
                && task.cover
                && adoptedOutcome.verification?.checks?.media === true
                && adoptedOutcome.verification?.checks?.customCover === false) {
                try {
                  const repaired = await this.repairCover({ fromTask: id, noteId: existingNoteId, force: true, window, coverTimeout });
                  if (repaired?.ok && repaired.state === 'verified') {
                    this.withDatabase(db => addEvent(db, id, 'auto_cover_repair_succeeded', { repairTaskId: repaired.taskId }));
                    adoptedOutcome = await this.completeReadback(
                      task,
                      existingNoteId,
                      { cover: { confirmationClicked: true, repairedByTaskId: repaired.taskId } },
                      { window },
                    );
                  }
                } catch (repErr) {
                  this.withDatabase(db => addEvent(db, id, 'auto_cover_repair_failed', { error: repErr.message }));
                }
              }
              return { ...adoptedOutcome, deduplicatedExistingPlatformNote: true };
            }
            const dupErr = new Error(`Duplicate publish blocked: account already has live note ${existingNoteId} with identical title "${task.title}" (owned by task ${alreadyOwned.id})`);
            dupErr.code = 'duplicate_live_title_blocked';
            dupErr.detail = { existingNoteId, existingOwnerTaskId: alreadyOwned.id, title: task.title };
            throw dupErr;
          }
        }
        beforeIds = rows.map(row => String(row.id));
        markSubmissionStarted(beforeIds, null);
      }
      this.phase(id, 'adapter_started', { prepareOnly, ...(isInlineEdit ? { inlineEditBaseline: true } : {}) });
      const args = task.kind === 'edit'
        ? editArgs(task, { prepareOnly, keepTab: prepareOnly, window, coverTimeout })
        : publishArgs(task, { prepareOnly, keepTab: prepareOnly, window, coverTimeout });
      const response = await runOpencli(args, { profile: account.profile, timeoutMs: task.video || task.cover ? 1_200_000 : 300_000,
        onSpawn: pid => this.withDatabase(db => db.prepare('UPDATE tasks SET adapter_pid=? WHERE id=?').run(pid, id)),
        onProgress: event => {
          if (isInlineEdit) {
            if (event?.phase === 'selected' && event?.detail?.baselineNote?.noteId === task.source_note_id && !beforeNote) {
              beforeNote = event.detail.baselineNote;
              if (!writeStarted) {
                markSubmissionStarted(null, beforeNote);
              } else {
                task = { ...task, baseline_note: beforeNote };
                this.withDatabase(db => db.prepare('UPDATE tasks SET baseline_note_json=?,updated_at=? WHERE id=?')
                  .run(serialize(beforeNote), now(), id));
              }
            } else if (!writeStarted && ['uploading', 'processing', 'prepared', 'submit_attempted'].includes(event?.phase)) {
              markSubmissionStarted(null, beforeNote);
            }
          }
          if (event?.phase) {
            const { baselineNote: _omitBaseline, ...leanDetail } = event.detail || {};
            this.phase(id, event.phase, { ...leanDetail, attemptId: task.attempt_id });
          }
        },
      });
      lastResponse = response;
      this.withDatabase(db => db.prepare('UPDATE tasks SET adapter_pid=NULL WHERE id=?').run(id));
      publication = rowOf(response.json);
      privateDirectory(path.join(this.root, 'receipts'));
      const receipt = path.join(this.root, 'receipts', `${id}-${task.attempts}.json`);
      await fs.writeFile(receipt, `${JSON.stringify({ taskId: id, createdAt: now(), response }, null, 2)}\n`, { mode: 0o600 });
      this.withDatabase(db => addEvent(db, id, 'adapter_finished', { receipt, exitCode: response.exitCode, timedOut: response.timedOut, publication,
        attemptId: task.attempt_id }));
      const inlineSignal = [
        publication?.error?.code || '',
        typeof publication?.error === 'string' ? publication.error : (publication?.error?.message || ''),
        response.stderr || '',
        response.stdout || '',
      ].join('\n');
      const hardRejectBeforeReadback = detectHardTerminalPlatformRejection(inlineSignal, {
        taskKind: task.kind,
        errorCode: publication?.error?.code || '',
      });
      if (hardRejectBeforeReadback) {
        const hardErr = adapterError(response, `Platform hard rejection: ${hardRejectBeforeReadback}`);
        hardErr.code = hardRejectBeforeReadback;
        throw hardErr;
      }
      if (response.exitCode !== 0) throw adapterError(response, `Adapter exited ${response.exitCode}`);
      if (prepareOnly) {
        if (publication?.status !== 'prepared' || publication?.submitted !== false) throw new Error('Adapter did not confirm a prepared-only composer');
        this.update(id, 'needs_review', { phase: 'prepared', phase_at: now(), write_started_at: null }, 'prepared_for_handoff',
          { receipt, fingerprint: task.fingerprint, publication }, { expectedStates: ['running'], expectedAttemptId: task.attempt_id });
        return { ok: true, taskId: id, state: 'needs_review', phase: 'prepared', submitted: false, receipt,
          recovery: 'Inspect the existing composer before continuing; uploaded media reuse is not assumed.' };
      }
      this.phase(id, 'platform_accepted', { receipt });
      if (process.env.XHS_OPS_OPENCLI_BIN) await verifiedIdentity(account, { window });
      const noteId = task.kind === 'edit' ? task.source_note_id : await this.findPublished(task, publication, 3, { window });
      if (!noteId) throw new Error('Submission returned but no unique platform note was located');
      publication = stagedPublication(task, this.show(id).events, publication);
      const inlineObservedNote = task.kind === 'edit'
        && publication?.observedNote?.noteId === noteId
        && publication.observedNote?.verification?.title === true
        ? publication.observedNote
        : null;
      const effCoverUnchanged = Boolean(coverUnchanged || task.media_lineage?.coverUnchanged);
      const effCoverVerifier = verifyCoverSsimFn || verifyRemoteCoverMatchesLocal;
      let readbackOutcome = await this.completeReadback(task, noteId, publication, {
        observedNote: inlineObservedNote,
        window,
        remoteCoverVerifier: effCoverVerifier,
        coverUnchanged: effCoverUnchanged,
      });
      const mediaReadyForCoverRepair = task.kind === 'edit'
        ? readbackOutcome.verification?.checks?.videoReplacement === true
        : readbackOutcome.verification?.checks?.media === true;
      if (!readbackOutcome.ok
        && autoRepairCover
        && !_inAutoCoverRepair
        && (task.kind === 'edit' || task.kind === 'publish')
        && task.video
        && task.cover
        && mediaReadyForCoverRepair
        && readbackOutcome.verification?.checks?.customCover === false) {
        let repairHardErr = null;
        try {
          const repaired = await this.repairCover({ fromTask: id, noteId, force: true, window, coverTimeout });
          if (repaired?.ok && repaired.state === 'verified') {
            this.withDatabase(db => addEvent(db, id, 'auto_cover_repair_succeeded', { repairTaskId: repaired.taskId }));
            if (task.kind === 'publish') {
              readbackOutcome = await this.completeReadback(
                task,
                noteId,
                { ...(publication || {}), cover: { ...(publication?.cover || {}), confirmationClicked: true, repairedByTaskId: repaired.taskId } },
                { window, remoteCoverVerifier: effCoverVerifier },
              );
              readbackOutcome = { ...readbackOutcome, autoCoverRepairedFromTaskId: id, repairTaskId: repaired.taskId };
            } else {
              readbackOutcome = { ...repaired, autoCoverRepairedFromTaskId: id };
            }
          } else if (repaired && !repaired.ok) {
            const hardRepairCode = detectHardTerminalPlatformRejection(
              `${repaired.errorCode || ''}\n${repaired.error || ''}`,
              { taskKind: 'edit', errorCode: repaired.errorCode || '' },
            );
            if (hardRepairCode) {
              repairHardErr = new Error(repaired.error || `Auto cover repair rejected with ${hardRepairCode}`);
              repairHardErr.code = hardRepairCode;
            }
          }
        } catch (repErr) {
          const hardRepairCode = detectHardTerminalPlatformRejection(
            `${repErr?.code || ''}\n${repErr?.message || ''}`,
            { taskKind: 'edit', errorCode: repErr?.code || '' },
          );
          if (hardRepairCode) {
            repairHardErr = repErr;
            repairHardErr.code = hardRepairCode;
          } else {
            this.withDatabase(db => addEvent(db, id, 'auto_cover_repair_failed', { error: repErr.message }));
          }
        }
        if (repairHardErr) throw repairHardErr;
      }
      let boardAssignment = null;
      if (readbackOutcome.ok && readbackOutcome.state === 'verified' && task.board_target) {
        try {
          boardAssignment = await assignBoardNotes(task.account, {
            board: task.board_target,
            notes: [noteId],
            window: 'background',
            home: this.root,
          });
          this.withDatabase(db => addEvent(db, id, 'board_assigned', { board: task.board_target, noteId, result: boardAssignment }));
        } catch (boardError) {
          boardAssignment = { ok: false, board: task.board_target, error: boardError.message };
          this.withDatabase(db => addEvent(db, id, 'board_assign_failed', { board: task.board_target, noteId, error: boardError.message, publicationUnaffected: true }));
        }
      }
      let collectionAssignment = null;
      if (readbackOutcome.ok && readbackOutcome.state === 'verified' && task.collection_target) {
        try {
          collectionAssignment = await assignCollectionNotes(task.account, {
            collection: task.collection_target,
            notes: [noteId],
            window: 'background',
            home: this.root,
          });
          this.withDatabase(db => addEvent(db, id, 'collection_assigned', { collection: task.collection_target, noteId, result: collectionAssignment }));
        } catch (collectionError) {
          collectionAssignment = { ok: false, collection: task.collection_target, error: collectionError.message };
          this.withDatabase(db => addEvent(db, id, 'collection_assign_failed', { collection: task.collection_target, noteId, error: collectionError.message, publicationUnaffected: true }));
        }
      }
      return {
        ...readbackOutcome,
        receipt,
        ...(boardAssignment ? { boardAssignment } : {}),
        ...(collectionAssignment ? { collectionAssignment } : {}),
      };
    } catch (error) {
      if (!writeStarted && ['state_owner_conflict','account_write_unresolved'].includes(error.code)) {
        this.withDatabase(db => transaction(db, () => {
          db.prepare(`UPDATE tasks SET state='queued',attempts=MAX(0,attempts-1),runner_pid=NULL,adapter_pid=NULL,
            last_error=?,last_error_code=?,last_error_detail_json=?,phase='owner_blocked',phase_at=?,updated_at=? WHERE id=?`)
            .run(error.message,error.code,serialize(error.details || error.detail),now(),now(),id);
          addEvent(db,id,'execution_deferred',{ error: error.message, code: error.code, attemptId: task.attempt_id, authorizationPreserved: true });
        }));
        return { ok: false, taskId: id, state: 'queued', deferred: true, error: error.message, errorCode: error.code };
      }
      const breakpoint = classifyExecutionBreakpoint(error, lastResponse);
      if (breakpoint?.kind === 'auth_required' || /auth_required|login required/i.test(String(error?.code || error?.message || ''))) {
        await invalidateVerifiedIdentity(task.browser_profile, { home: this.root });
      }
      const errSignal = [
        error?.code || '',
        error?.message || '',
        lastResponse?.stderr || '',
        lastResponse?.stdout || '',
      ].join('\n');
      const hardTerminalCode = detectHardTerminalPlatformRejection(errSignal, {
        taskKind: task.kind,
        errorCode: error?.code || '',
        breakpointKind: breakpoint?.kind || '',
      });
      const deletedManuscriptRejected = hardTerminalCode === 'deleted_manuscript_requires_republish';
      const mediaKindMismatchRejected = hardTerminalCode === 'media_kind_mismatch';
      const securityRateLimitRejected = hardTerminalCode === 'security_rate_limit_300013';
      const noteEditCapRejected = hardTerminalCode === 'note_edit_cap_100024';
      if (hardTerminalCode) {
        error.code = hardTerminalCode;
      }
      const detail = {
        ...(error.detail || error.details || {}),
        ...(breakpoint ? { breakpoint } : {}),
        ...(deletedManuscriptRejected ? {
          republishRequired: true,
          remediation: 'Ingest a fresh kind="publish" package with replacesNoteId pointing to the takedown note, then run catalog consolidate.',
        } : {}),
        ...(mediaKindMismatchRejected ? {
          mediaKindMismatch: true,
          remediation: 'Target note media type differs from package media type; preserve existing note or supply matching media.',
        } : {}),
        ...(securityRateLimitRejected ? {
          securityRateLimit: true,
          remediation: 'Pause this account for 90-minute security cooldown before retrying.',
        } : {}),
        ...(noteEditCapRejected ? {
          noteEditCapReached: true,
          remediation: 'Xiaohongshu reached per-note edit limit (code=100024); preserve current note or decide explicitly on fresh republish.',
        } : {}),
      };
      const cleanTerminalReject = !writeStarted || deletedManuscriptRejected || mediaKindMismatchRejected || securityRateLimitRejected || noteEditCapRejected;
      const state = cleanTerminalReject ? 'failed' : 'needs_review';
      const terminalPhase = deletedManuscriptRejected
        ? 'deleted_manuscript_requires_republish'
        : mediaKindMismatchRejected
          ? 'media_kind_mismatch'
          : securityRateLimitRejected
            ? 'security_rate_limit_300013'
            : noteEditCapRejected
              ? 'note_edit_cap_100024'
              : (!writeStarted ? 'preflight_failed' : null);
      this.update(id, state, { last_error: error.message, last_error_code: error.code || null,
        last_error_detail_json: serialize(Object.keys(detail).length ? detail : null),
        ...(terminalPhase ? { phase: terminalPhase, phase_at: now() } : {}) }, state,
      { error: error.message, code: error.code || null, detail: Object.keys(detail).length ? detail : null },
      { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id });
      let pausedQueue = null;
      if (breakpoint?.pauseQueue && pauseOnBreakpoint) {
        try {
          pausedQueue = this.pause({ account: task.account, batchId: null, reason: `${breakpoint.kind}: ${breakpoint.summary}` });
        } catch {}
      }
      return {
        ok: false,
        taskId: id,
        state,
        error: error.message,
        ...(error.code ? { errorCode: error.code } : {}),
        ...(breakpoint ? { breakpoint, queuePaused: Boolean(pausedQueue?.ok) } : {}),
      };
    } finally {
      if (lease) {
        const current = this.show(id).task;
        lease.release({ unresolved: ['running','submitted','needs_review'].includes(current.state) });
      }
    }
  }
  prepare(id, options = {}) { return this.execute(id, { ...options, prepareOnly: true }); }
  async executeBatch({ account, batchId, limit = 10, window, coverTimeout, pauseOnBreakpoint = true } = {}) {
    if (!account && !batchId) throw new Error('Batch execution requires an account or batch ID');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Batch limit must be 1–1000');
    const results = [];
    const deferredIds = [];
    const deferredTasks = [];
    let stoppedByBreakpoint = null;
    for (let index = 0; index < limit; index++) {
      let result;
      try { result = await this.execute(null, { account, batchId, excludeIds: deferredIds, window, coverTimeout, pauseOnBreakpoint }); }
      catch (error) { results.push({ ok: false, state: 'blocked', error: error.message }); break; }
      for (const deferred of result.deferredTasks || []) {
        if (!deferredIds.includes(deferred.taskId)) deferredIds.push(deferred.taskId);
        deferredTasks.push(deferred);
      }
      if (Array.isArray(result.executed) && result.executed.length === 0) break;
      results.push(result);
      if (result.deferred) {
        deferredIds.push(result.taskId);
        deferredTasks.push({ taskId: result.taskId, errorCode: result.errorCode, error: result.error });
      }
      if (result.breakpoint?.stopBatch) {
        stoppedByBreakpoint = result.breakpoint;
        break;
      }
    }
    return {
      ok: results.every(result => result.ok) && deferredTasks.length === 0 && !stoppedByBreakpoint,
      account,
      batchId,
      results,
      deferredTasks,
      ...(stoppedByBreakpoint ? { stoppedByBreakpoint } : {}),
      summary: results.reduce((counts, result) => ({ ...counts, [result.state]: (counts[result.state] || 0) + 1 }), {}),
    };
  }
  async repairCover({
    packagePath = null,
    fromTask = null,
    account = null,
    noteId = null,
    cover = null,
    title = null,
    body = null,
    topics = null,
    declarations = null,
    video = null,
    images = null,
    batchId = null,
    force = false,
    allowRetry = true,
    dryRun = false,
    run = true,
    window,
    coverTimeout,
  } = {}) {
    if (video || (Array.isArray(images) && images.length)) {
      throw new Error('repair-cover is cover-only and never accepts video or images');
    }
    let manifestInput = null;
    let resolvedNoteId = null;
    let resolvedAccount = account;
    let tempPackageDir = null;

    try {
      if (packagePath) {
        const inspected = await inspectPackage(packagePath);
        if (!isCoverOnlyEdit(inspected)) {
          throw new Error('repair-cover requires a cover-only edit package without video or images');
        }
        manifestInput = inspected.manifestPath;
        resolvedNoteId = inspected.sourceNoteId;
        resolvedAccount = inspected.account;
      } else {
        const sourceTask = fromTask ? this.show(fromTask).task : null;
        resolvedAccount = resolvedAccount || sourceTask?.account || null;
        if (!resolvedAccount) {
          throw new Error('repair-cover requires --package, --from-task, or --account with --note-id and --cover');
        }
        getAccount(resolvedAccount);
        resolvedNoteId = checkNoteId(noteId || sourceTask?.source_note_id || sourceTask?.platform_note_id);
        const resolvedCoverPath = cover || sourceTask?.cover?.path;
        if (!resolvedCoverPath) {
          throw new Error('repair-cover requires --cover PATH or a source task with a cover asset');
        }
        let resolvedTitle = title ?? sourceTask?.title ?? null;
        let resolvedBody = body ?? sourceTask?.body ?? null;
        const savedReadbackTopics = Array.isArray(sourceTask?.readback?.topics) && sourceTask.readback.topics.length
          ? sourceTask.readback.topics.map(t => typeof t === 'string' ? t : t?.name).filter(Boolean)
          : null;
        let resolvedTopics = topics != null ? topics : (savedReadbackTopics ?? sourceTask?.topics ?? null);
        const resolvedDeclarations = declarations != null
          ? declarations
          : (sourceTask?.declarations && Object.keys(sourceTask.declarations).length ? sourceTask.declarations : null);

        if (resolvedTitle == null || resolvedBody == null || resolvedTopics == null) {
          const live = await this.note(resolvedAccount, resolvedNoteId, 'video', { window });
          if (live.note?.mediaType !== 'video') {
            throw new Error('Custom cover repair requires an existing video note');
          }
          resolvedTitle ??= live.note.title;
          resolvedBody ??= live.note.body ?? '';
          resolvedTopics ??= (live.note.topics || []).map(t => typeof t === 'string' ? t : t?.name).filter(Boolean);
        }

        const stamp = `${resolvedAccount}-${resolvedNoteId}-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const packageDir = path.join(this.root, 'repair-packages', stamp);
        if (dryRun) tempPackageDir = packageDir;
        privateDirectory(packageDir);
        const sourceCoverAbs = path.resolve(resolvedCoverPath);
        const coverExt = path.extname(sourceCoverAbs).toLowerCase() || '.png';
        const coverFile = `cover${coverExt}`;
        await fs.copyFile(sourceCoverAbs, path.join(packageDir, coverFile));
        const manifest = {
          schemaVersion: 1,
          platform: 'xiaohongshu',
          kind: 'edit',
          account: resolvedAccount,
          sourceNoteId: resolvedNoteId,
          title: resolvedTitle,
          body: resolvedBody,
          topics: resolvedTopics,
          cover: coverFile,
          ...(resolvedDeclarations ? { declarations: resolvedDeclarations } : {}),
          ...(sourceTask?.series_id ? { seriesId: sourceTask.series_id } : {}),
          ...(sourceTask?.episode != null ? { episode: sourceTask.episode } : {}),
          ...(sourceTask?.content_type ? { contentType: sourceTask.content_type } : {}),
        };
        manifestInput = path.join(packageDir, 'post.json');
        await fs.writeFile(manifestInput, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        await inspectPackage(manifestInput);
      }

      if (dryRun) {
        const preview = await this.ingest(manifestInput, { dryRun: true, batchId, allowCoverRetry: allowRetry });
        return { ...preview, noteId: resolvedNoteId };
      }

      if (force && allowRetry) {
        const acct = getAccount(resolvedAccount);
        const supersededRows = this.withDatabase(db => transaction(db, () => {
          const rows = db.prepare(`SELECT * FROM tasks WHERE account_user_id = ? AND kind = 'edit'
            AND source_note_id = ? AND (state IN ('needs_review', 'submitted') OR (state = 'running' AND write_started_at IS NULL))`).all(acct.userId, resolvedNoteId);
          const cleared = [];
          for (const raw of rows) {
            const parsed = rowToTask(raw);
            if (!isCoverOnlyEdit(parsed)) continue;
            if (activeProcess(parsed.runner_pid) || activeProcess(parsed.adapter_pid)) {
              throw new Error(`Cover edit task ${parsed.id} is still running; wait before retrying`);
            }
            db.prepare("UPDATE tasks SET state='superseded', runner_pid=NULL, adapter_pid=NULL, updated_at=? WHERE id=?").run(now(), parsed.id);
            addEvent(db, parsed.id, 'superseded', {
              reason: 'Superseded by forced cover-only repair retry',
              previousState: parsed.state,
              sourceNoteId: resolvedNoteId,
            });
            cleared.push(parsed.id);
          }
          return cleared;
        }));
        for (const oldId of supersededRows) {
          try {
            resolveAccountWrite({
              accountUserId: acct.userId,
              browserProfile: acct.profile,
              home: this.root,
              taskId: oldId,
              reason: 'Superseded by forced cover-only repair retry',
            });
          } catch {}
        }
      }

      const ingested = await this.ingest(manifestInput, { batchId, allowCoverRetry: allowRetry });
      const approved = this.approve(ingested.taskId, {
        force,
        authorization: 'Controlled cover-repair operator action',
      });
      if (!run) {
        return {
          ok: true,
          executed: false,
          noteId: resolvedNoteId,
          taskId: ingested.taskId,
          state: approved.state,
          ingested,
          approved,
        };
      }
      const executed = await this.execute(ingested.taskId, { window, coverTimeout });
      return { ...executed, noteId: resolvedNoteId, ingested, approved };
    } finally {
      if (tempPackageDir) {
        try { await fs.rm(tempPackageDir, { recursive: true, force: true }); } catch {}
      }
    }
  }
  checkpoint({ account = null, batchId = null } = {}) {
    if (account) getAccount(account);
    if (batchId) batchIdentifier(batchId);
    return this.withReadDatabase(db => {
      const filters = ['1 = 1'];
      const params = [];
      if (account) { filters.push('account = ?'); params.push(account); }
      if (batchId) { filters.push('batch_id = ?'); params.push(batchIdentifier(batchId)); }
      const tasks = db.prepare(`SELECT * FROM tasks WHERE ${filters.join(' AND ')} ORDER BY updated_at DESC`)
        .all(...params).map(rowToTask);
      const counts = tasks.reduce((acc, task) => ({ ...acc, [task.state]: (acc[task.state] || 0) + 1 }), {});
      const pauseRows = db.prepare('SELECT account, batch_id, reason, created_at FROM queue_pauses ORDER BY created_at DESC').all()
        .filter(pause => (!account || pause.account == null || pause.account === account)
          && (!batchId || pause.batch_id == null || pause.batch_id === batchId))
        .map(pause => ({ account: pause.account ?? null, batchId: pause.batch_id ?? null, reason: pause.reason, createdAt: pause.created_at }));
      const blockers = tasks
        .filter(task => ['running', 'submitted', 'needs_review'].includes(task.state))
        .map(task => ({
          id: task.id,
          account: task.account,
          kind: task.kind,
          title: task.title,
          state: task.state,
          phase: task.phase ?? null,
          sourceNoteId: task.source_note_id ?? null,
          platformNoteId: task.platform_note_id ?? null,
          lastError: task.last_error ?? null,
          lastErrorCode: task.last_error_code ?? null,
          breakpoint: task.last_error_detail?.breakpoint ?? null,
          updatedAt: task.updated_at,
        }));
      const executableNow = tasks.filter(task => {
        if (task.state !== 'queued') return false;
        if (task.scheduled_at && task.scheduled_at > now()) return false;
        const hasBlocker = blockers.some(b => b.id !== task.id && b.account === task.account);
        if (hasBlocker) return false;
        const pausedForTask = pauseRows.some(p => (p.account == null || p.account === task.account)
          && (p.batchId == null || p.batchId === task.batch_id));
        return !pausedForTask;
      }).length;
      const latestWithBreakpoint = tasks.find(task => task.last_error_detail?.breakpoint);
      const latestBreakpoint = latestWithBreakpoint
        ? {
            taskId: latestWithBreakpoint.id,
            account: latestWithBreakpoint.account,
            state: latestWithBreakpoint.state,
            updatedAt: latestWithBreakpoint.updated_at,
            ...latestWithBreakpoint.last_error_detail.breakpoint,
          }
        : null;
      const nextActions = [];
      for (const b of blockers) {
        nextActions.push(`Reconcile ${b.state} task ${b.id} (${b.kind}) before starting further writes on ${b.account}.`);
      }
      if (pauseRows.length > 0) {
        const scopes = pauseRows.map(p => p.account || p.batchId || 'global').join(', ');
        nextActions.push(`Queue is paused (${scopes}); resume when ready with xhs-ops resume.`);
      }
      return {
        ok: true,
        account: account ?? null,
        batchId: batchId ?? null,
        paused: pauseRows.length > 0,
        pauses: pauseRows,
        counts,
        executableNow,
        blockers,
        latestBreakpoint,
        nextActions,
      };
    }, {
      ok: true,
      account: account ?? null,
      batchId: batchId ?? null,
      paused: false,
      pauses: [],
      counts: {},
      executableNow: 0,
      blockers: [],
      latestBreakpoint: null,
      nextActions: [],
    });
  }
  draftsAudit(options = {}) { return auditDrafts(this, options); }
  draftsPrune(options = {}) { return pruneDrafts(this, options); }
  boardsList(alias, options = {}) { return listBoards(alias, { ...options, home: this.root }); }
  boardsNotes(alias, options = {}) { return listBoardNotes(alias, { ...options, home: this.root }); }
  boardsEnsure(alias, options = {}) { return ensureBoards(alias, { ...options, home: this.root }); }
  boardsAssign(alias, options = {}) { return assignBoardNotes(alias, { ...options, home: this.root }); }
  boardsReorder(alias, options = {}) { return reorderBoards(alias, { ...options, home: this.root }); }
  collectionsList(alias, options = {}) { return listCollections(alias, { ...options, home: this.root }); }
  collectionsNotes(alias, options = {}) { return listCollectionNotes(alias, { ...options, home: this.root }); }
  collectionsEnsure(alias, options = {}) { return ensureCollections(alias, { ...options, home: this.root }); }
  collectionsAssign(alias, options = {}) { return assignCollectionNotes(alias, { ...options, home: this.root }); }
  collectionsRemove(alias, options = {}) { return removeCollectionNotes(alias, { ...options, home: this.root }); }
  collectionsDelete(alias, options = {}) { return deleteCollections(alias, { ...options, home: this.root }); }
  collectionsSort(alias, options = {}) { return sortCollectionNotes(alias, { ...options, home: this.root }); }
  commentsMentions(alias, options = {}) { return auditCommentMentions(alias, { ...options, home: this.root }); }
  commentsVerify(alias, options = {}) { return verifyCommentThreads(alias, { ...options, home: this.root }); }
  commentsReply(alias, options = {}) { return replyComments(alias, { ...options, home: this.root }); }
  originalAudit(alias, options = {}) { return auditOriginalDeclarations(alias, { ...options, home: this.root }); }
  originalDeclare(alias, options = {}) { return declareOriginalNotes(alias, { ...options, home: this.root }); }
  profileShow(alias, options = {}) { return showProfile(alias, { ...options, home: this.root }); }
  browserEnsure(options = {}) { return ensureBrowserProfiles(options); }
  accountAutoBind(options = {}) { return autoBindAccounts(options); }
  async executeParallel({
    accounts = null,
    batchId = null,
    limitPerAccount = 25,
    minIntervalMs = 48_000,
    autoHealBlockers = true,
    autoRepairCover = true,
    maxNoteFailures = 2,
    noteCooldownMs = 300_000,
    window,
    coverTimeout,
    pauseOnBreakpoint = true,
  } = {}) {
    const checkedBatch = batchIdentifier(batchId);
    if (!Number.isInteger(limitPerAccount) || limitPerAccount < 1 || limitPerAccount > 1000) {
      throw new Error('limitPerAccount must be an integer between 1 and 1000');
    }
    const configuredAliases = listAccounts().map(a => a.alias);
    const targetAccounts = (Array.isArray(accounts) && accounts.length ? accounts : configuredAliases)
      .map(a => String(a || '').trim())
      .filter(Boolean);
    for (const alias of targetAccounts) getAccount(alias);

    const perAccount = {};
    const pacingMs = Math.max(0, Number(minIntervalMs) || 0);

    await Promise.all([...new Set(targetAccounts)].map(async (alias) => {
      const healed = autoHealBlockers ? this.healAccountBlockers({ account: alias }) : { healedCount: 0, healed: [] };
      const results = [];
      const skippedTaskIds = new Set();
      const noteFailureState = new Map();
      const quarantinedNotes = [];
      let stoppedByBreakpoint = null;
      let lastStartMs = 0;

      for (let step = 0; step < limitPerAccount; step += 1) {
        const nowMs = Date.now();
        // Temporarily exclude queued edit tasks whose source_note_id is cooling down or quarantined
        const planTasks = this.plan({ account: alias, batchId: checkedBatch }).tasks;
        for (const candidate of planTasks) {
          if (candidate.state !== 'queued' || !candidate.source_note_id) continue;
          const nf = noteFailureState.get(candidate.source_note_id);
          if (nf && (nf.quarantined || nf.cooldownUntil > nowMs)) {
            skippedTaskIds.add(candidate.id);
          }
        }

        const hasEligible = planTasks.some(t => t.execution?.eligible && !skippedTaskIds.has(t.id));
        if (!hasEligible) break;

        if (pacingMs > 0 && lastStartMs > 0) {
          const elapsed = Date.now() - lastStartMs;
          if (elapsed < pacingMs) {
            await new Promise(resolve => setTimeout(resolve, pacingMs - elapsed));
          }
        }
        lastStartMs = Date.now();

        let res;
        try {
          res = await this.execute(null, {
            account: alias,
            batchId: checkedBatch,
            excludeIds: [...skippedTaskIds],
            window,
            coverTimeout,
            pauseOnBreakpoint,
            autoRepairCover,
          });
        } catch (err) {
          results.push({ ok: false, account: alias, state: 'blocked', error: err.message });
          break;
        }
        if (Array.isArray(res.executed) && res.executed.length === 0) break;
        results.push(res);

        if (res.deferred && res.taskId) {
          skippedTaskIds.add(res.taskId);
        }
        if (!res.ok && res.taskId) {
          const failedTask = this.show(res.taskId).task;
          const srcNid = failedTask?.source_note_id;
          const isSoftBlockAccountLimit = res.errorCode === 'security_rate_limit_300013'
            || res.breakpoint?.kind === 'security_rate_limit_300013';
          if (srcNid && !isSoftBlockAccountLimit) {
            const prev = noteFailureState.get(srcNid) || { failures: 0, cooldownUntil: 0, quarantined: false };
            const failures = prev.failures + 1;
            const terminalCode = ['deleted_manuscript_requires_republish', 'media_kind_mismatch', 'note_edit_cap_100024'].includes(res.errorCode);
            const quarantined = terminalCode || failures >= Math.max(1, Number(maxNoteFailures) || 2);
            noteFailureState.set(srcNid, {
              failures,
              quarantined,
              cooldownUntil: quarantined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, Number(noteCooldownMs) || 0),
              lastErrorCode: res.errorCode || null,
            });
            if (quarantined && !quarantinedNotes.includes(srcNid)) {
              quarantinedNotes.push(srcNid);
            }
          }
        }
        if (res.breakpoint?.stopBatch) {
          stoppedByBreakpoint = res.breakpoint;
          break;
        }
      }

      perAccount[alias] = {
        account: alias,
        ok: results.every(r => r.ok) && !stoppedByBreakpoint,
        healedBlockers: healed.healedCount,
        executedCount: results.length,
        quarantinedNotes,
        ...(stoppedByBreakpoint ? { stoppedByBreakpoint } : {}),
        summary: results.reduce((acc, r) => ({ ...acc, [r.state]: (acc[r.state] || 0) + 1 }), {}),
        results,
      };
    }));

    const accountReports = Object.values(perAccount);
    return {
      ok: accountReports.every(r => r.ok),
      concurrencyMode: 'per_account_isolated_parallel',
      accounts: targetAccounts,
      batchId: checkedBatch,
      minIntervalMs: pacingMs,
      perAccount,
      summary: {
        accountsDispatched: accountReports.filter(r => r.executedCount > 0).length,
        totalExecuted: accountReports.reduce((sum, r) => sum + r.executedCount, 0),
        totalHealedBlockers: accountReports.reduce((sum, r) => sum + r.healedBlockers, 0),
      },
    };
  }
  async reconcile(id, { noteId, absent = false, reason, window } = {}) {
    let { task, events } = this.show(id);
    if (task.state === 'verified') {
      const account = this.frozenAccount(task);
      resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile,
        home: this.root, taskId: id, reason: 'Task already has verified same-note readback' });
      return { ok: true, taskId: id, state: 'verified', unchanged: true, verification: task.verification };
    }
    const existingHardCode = HARD_TERMINAL_PLATFORM_CODES.has(String(task.last_error_code || ''))
      ? String(task.last_error_code)
      : (HARD_TERMINAL_PLATFORM_CODES.has(String(task.phase || '')) ? String(task.phase) : null);
    if (existingHardCode) {
      const account = this.frozenAccount(task);
      if (['running', 'submitted', 'needs_review'].includes(task.state)) {
        this.update(
          id,
          'failed',
          { last_error_code: existingHardCode, phase: existingHardCode, phase_at: now() },
          existingHardCode,
          { preservedHardTerminal: true },
          { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id },
        );
      }
      try {
        resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile,
          home: this.root, taskId: id, reason: `Preserved hard platform terminal state ${existingHardCode}` });
      } catch {}
      return {
        ok: false,
        taskId: id,
        state: 'failed',
        errorCode: existingHardCode,
        phase: existingHardCode,
        preservedHardTerminal: true,
        error: task.last_error || existingHardCode,
      };
    }
    if (!['running', 'submitted', 'needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; reconciliation applies to unresolved attempts`);
    if (activeProcess(task.runner_pid) || activeProcess(task.adapter_pid)) throw new Error('The task worker or browser writer is still running; wait for its result before reconciling');
    const account = this.frozenAccount(task);
    const reconcileGuards = { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id };
    if (task.state === 'running' && !task.write_started_at) {
      this.update(id, 'failed', { last_error: 'Worker exited before submission began' }, 'preflight_interrupted', {}, reconcileGuards);
      resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile, home: this.root,
        taskId: id, reason: 'Worker ended before any adapter submission was started' });
      return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
    }
    await verifiedIdentity(account, { window });
    if (noteId) checkNoteId(noteId);
    const publication = stagedPublication(task, events);
    if (task.kind === 'edit') {
      if (noteId && noteId !== task.source_note_id) throw new Error('Reconcile an edit using its original note ID');
      if (absent) {
        if (!String(reason ?? '').trim()) throw new Error('--absent requires --reason describing the inspected note and composer');
        const current = rowOf(resultData(await readNote(task.source_note_id, task.browser_profile,
          task.video || task.cover || task.content_type === 'video' || task.baseline_note?.mediaType === 'video' ? 'video' : 'normal', { window }), 'Unchanged edit target'));
        if (!unchangedNote(task.baseline_note, current)) {
          throw new Error('The edit target changed or its baseline is incomplete; inspect the saved note before retrying');
        }
        this.update(id, 'failed', { last_error: `Operator confirmed no edit applied: ${reason}`, readback_json: serialize(current) },
          'unchanged_edit_confirmed', { reason, noteId: task.source_note_id }, reconcileGuards);
        resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile, home: this.root, taskId: id, reason });
        return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
      }
      noteId = task.source_note_id;
    } else if (!noteId) {
      if (task.platform_note_id) noteId = task.platform_note_id;
      else if (task.baseline_ids) noteId = await this.findPublished(task, publication, 1, { window });
      else {
        const rows = resultData(await readInventory(100, task.browser_profile, { window }), 'Missing-baseline reconciliation inventory');
        if (!Array.isArray(rows)) throw new Error('Inventory did not return an array');
        const candidates = rows.filter(row => row.title === task.title).map(row => ({ noteId: String(row.id), title: row.title }));
        if (candidates.length) {
          this.update(id, 'needs_review', { last_error: 'No pre-submit baseline is available and title-matching notes exist; link the exact note ID' },
            'missing_baseline_candidates', { candidates }, reconcileGuards);
          return { ok: false, taskId: id, state: 'needs_review', candidates,
            message: 'A title match cannot establish which note belongs to this attempt; reconcile or link the exact note ID' };
        }
        if (!absent) {
          this.update(id, 'needs_review', { last_error: 'No pre-submit baseline is available; inspect the account and active composer before confirming absence' },
            'missing_baseline_unresolved', { inventoryRead: true, titleMatches: 0 }, reconcileGuards);
          return { ok: false, taskId: id, state: 'needs_review', message: 'Missing baseline requires explicit inspected absence or an exact existing note ID' };
        }
      }
    } else if ((task.baseline_ids ?? []).includes(noteId)) {
      throw new Error('This note existed before the attempted publication');
    }
    if (noteId) {
      if (absent) throw new Error('A candidate note exists; reconcile it before considering another submission');
      const completed = await this.completeReadback(task, noteId, publication, { window });
      if (completed.state === 'verified') resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile,
        home: this.root, taskId: id, reason: 'Same-note platform readback matched the frozen task' });
      return completed;
    }
    if (absent) {
      if (!String(reason ?? '').trim()) throw new Error('--absent requires --reason describing confirmation that no note or active composer remains');
      this.update(id, 'failed', { last_error: `Operator confirmed absent: ${reason}` }, 'absence_confirmed', { reason }, reconcileGuards);
      resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile, home: this.root, taskId: id, reason });
      return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
    }
    this.update(id, 'needs_review', { last_error: 'No matching note observed; this does not prove the submission was absent' }, 'reconciled_unresolved', {}, reconcileGuards);
    return { ok: false, taskId: id, state: 'needs_review', message: 'No matching note observed; inspect the account and active composer before retrying' };
  }
  handoff(id) {
    const { task, events } = this.show(id);
    const publication = stagedPublication(task, events);
    const stagedCover = task.kind === 'edit' && task.cover && publication?.cover?.preCoverSource;
    return { ok: true, taskId: id, fingerprint: task.fingerprint, revision: reviewRevision(task),
      account: task.account, accountUserId: task.account_user_id, browserProfile: task.browser_profile,
      title: task.title, body: task.body, topics: task.topics, images: task.images,
      video: task.video, cover: task.cover, phase: task.phase, phaseAt: task.phase_at,
      status: task.state, submitted: task.platform_note_id ? true : task.write_started_at ? null : false,
      evidence: { platformNoteId: task.platform_note_id, verification: task.verification,
        phase: task.phase, source: 'local-task', composerReuse: 'requires-live-inspection',
        ...(publication?.cover ? { coverStage: publication.cover } : {}) },
      next: stagedCover
        ? `Inspect the cover on this same note and keep the saved video. Read back with xhs-ops reconcile ${id} before another submission. Without recorded selected-cover source evidence, the cover remains needs_review.`
        : `After completing this exact package manually, link its note ID with xhs-ops link-existing ${id} --note-id NOTE_ID --reason TEXT.` };
  }
  async linkExisting(id, { noteId, reason, coverEvidence = null, window } = {}) {
    checkNoteId(noteId);
    if (!String(reason || '').trim()) throw new Error('A reason describing the manual publication or existing-note match is required');
    const { task, events } = this.show(id);
    if (['cancelled', 'superseded'].includes(task.state)) throw new Error('A cancelled or superseded task cannot be linked; select the intended active task');
    if (activeProcess(task.runner_pid) || activeProcess(task.adapter_pid)) throw new Error('The task worker or browser writer is still running');
    if (task.kind === 'edit' && task.source_note_id !== noteId) throw new Error('An edit must link the original note ID');
    if (task.platform_note_id && task.platform_note_id !== noteId) throw new Error('This task is already linked to a different platform note');
    if (task.kind === 'publish' && (task.baseline_ids || []).includes(noteId)) throw new Error('This note existed before the attempted publication');
    const account = this.frozenAccount(task);
    const reservation = `manual_link_${randomUUID().replaceAll('-', '')}`;
    this.withDatabase(db => transaction(db, () => {
      const current = rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(id));
      if (reviewRevision(current) !== reviewRevision(task)) throw new Error('Task changed before manual linkage; inspect the current task');
      db.prepare("UPDATE tasks SET state='needs_review',phase=?,phase_at=?,updated_at=? WHERE id=?")
        .run(reservation,now(),now(),id);
      addEvent(db,id,'manual_link_reserved',{ noteId, reservation, previousState: task.state });
    }));
    try {
    await verifiedIdentity(account, { window });
    const publication = stagedPublication(task, events);
    const noteType = task.video || task.cover || task.content_type === 'video' || task.baseline_note?.mediaType === 'video' ? 'video' : 'normal';
    const row = rowOf(resultData(await readNote(noteId, task.browser_profile, noteType, { coverHash: Boolean(coverEvidence), window }), 'Manual publication readback'));
    const verification = compareReadback({ ...task, platform_note_id: noteId }, row, publication);
    if (!verification.checks.noteId || !verification.checks.title || !verification.checks.body || !verification.checks.topics) {
      throw new Error('The specified note does not match this account task’s frozen title, body and native topics');
    }
    this.withDatabase(db => addEvent(db, id, 'manual_publication_claimed', { noteId, reason: String(reason).trim(),
      source: 'operator', verifiedByReadback: false }));
    this.withDatabase(db => {
      const current = db.prepare('SELECT state,phase FROM tasks WHERE id=?').get(id);
      if (current.state !== 'needs_review' || current.phase !== reservation) throw new Error('Manual linkage reservation changed; inspect the current task');
    });
    const completed = await this.completeReadback(task, noteId, publication, { reservation, coverEvidence, observedNote: row, window });
    if (completed.state === 'verified') resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile,
      home: this.root, taskId: id, reason: 'Manually identified note matched by same-note platform readback' });
    return { ...completed, source: 'manual-link', publishedByThisCall: false };
    } catch (error) {
      this.withDatabase(db => transaction(db, () => {
        const changed = db.prepare(`UPDATE tasks SET state=?,phase=?,phase_at=?,updated_at=? WHERE id=? AND state='needs_review' AND phase=?`)
          .run(task.state,task.phase ?? null,task.phase_at ?? null,now(),id,reservation);
        if (changed.changes) addEvent(db,id,'manual_link_failed',{ error: error.message, reservation });
      }));
      throw error;
    }
  }
  async coverEvidence(id, { noteId, platformCover } = {}) {
    noteId = checkNoteId(noteId);
    const { task } = this.show(id);
    if (['cancelled', 'superseded'].includes(task.state)) throw new Error('Select an active task for cover evidence');
    if (task.kind === 'edit' && task.source_note_id !== noteId || task.platform_note_id && task.platform_note_id !== noteId) {
      throw new Error('Cover evidence must use the exact original note');
    }
    const account = this.frozenAccount(task);
    await verifiedIdentity(account);
    const row = rowOf(resultData(await readNote(noteId, account.profile, 'video', { coverHash: true }), 'Cover evidence readback'));
    if (!row.coverContent?.sha256 || row.coverContent.bytes <= 0) throw new Error('Bound browser could not produce current cover bytes');
    const verification = compareReadback({ ...task, platform_note_id: noteId }, row);
    if (!verification.checks.noteId || !verification.checks.title || !verification.checks.body || !verification.checks.topics) {
      throw new Error('Cover evidence note does not match the frozen task');
    }
    return createCoverEvidence({ ...task, platform_note_id: noteId }, row, platformCover);
  }
  async supersede(id, { replacementId, reason } = {}) {
    if (!replacementId || replacementId === id || !String(reason || '').trim()) throw new Error('An exact replacement task and supersession reason are required');
    const { task } = this.show(id), { task: replacement } = this.show(replacementId);
    if (!['draft', 'queued', 'paused', 'failed', 'submitted', 'needs_review', 'superseded'].includes(task.state)) throw new Error('Active or verified tasks cannot be superseded');
    if (activeProcess(task.runner_pid) || activeProcess(task.adapter_pid) || activeProcess(replacement.runner_pid) || activeProcess(replacement.adapter_pid)) throw new Error('A task worker or browser writer is still running');
    const noteId = task.platform_note_id || task.source_note_id;
    if (!noteId || replacement.platform_note_id !== noteId || replacement.account_user_id !== task.account_user_id || replacement.browser_profile !== task.browser_profile ||
        replacement.state !== 'verified' || replacement.verification?.matched !== true || replacement.readback?.noteId !== noteId) {
      throw new Error('Supersession requires a verified replacement for the same account and exact note');
    }
    const account = this.frozenAccount(task); this.frozenAccount(replacement);
    await verifiedIdentity(account);
    const noteType = replacement.video || replacement.cover || replacement.content_type === 'video' || replacement.baseline_note?.mediaType === 'video' ? 'video' : 'normal';
    const row = rowOf(resultData(await readNote(noteId, account.profile, noteType), 'Replacement note readback'));
    if (!unchangedNote(replacement.readback, row)) throw new Error('The replacement note changed or its saved readback is incomplete; reconcile it first');
    this.withDatabase(db => transaction(db, () => {
      const current = rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(id));
      const successor = rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(replacementId));
      if (reviewRevision(current) !== reviewRevision(task) || reviewRevision(successor) !== reviewRevision(replacement)) throw new Error('Task changed during supersession; inspect the current tasks');
      if (task.state === 'superseded') {
        const previous = db.prepare("SELECT payload_json FROM events WHERE task_id=? AND event='superseded' ORDER BY id DESC LIMIT 1").get(id);
        if (JSON.parse(previous?.payload_json || '{}').replacementId !== replacementId) throw new Error('This task has a different recorded replacement');
      } else {
        db.prepare("UPDATE tasks SET state='superseded',updated_at=? WHERE id=?").run(now(), id);
        addEvent(db, id, 'superseded', { replacementId, replacementFingerprint: replacement.fingerprint, noteId,
          reason: String(reason).trim(), previousState: task.state, verified: false, currentNoteReadAt: now() });
      }
    }));
    resolveAccountWrite({ accountUserId: account.userId, browserProfile: account.profile, home: this.root, taskId: id,
      reason: `Exact note is owned by verified replacement ${replacementId}; original task is superseded, not verified` });
    return { ok: true, taskId: id, state: 'superseded', replacementId, platformNoteId: noteId, verified: false, publishedByThisCall: false };
  }
  async collect(alias, limit = 120, { window } = {}) {
    const account = getAccount(alias);
    await verifiedIdentity(account, { window });
    const rows = resultData(await readMetrics(limit, account.profile, { window }), 'Metrics');
    if (!Array.isArray(rows)) throw new Error('Metrics did not return an array');
    const capturedAt = now();
    const current = this.withDatabase(db => rows.map(row => {
      const task = db.prepare(`SELECT id,fingerprint,state FROM tasks WHERE account_user_id=?
        AND (platform_note_id=? OR source_note_id=?) AND (write_started_at IS NOT NULL OR platform_note_id IS NOT NULL)
        ORDER BY updated_at DESC LIMIT 1`)
        .get(account.userId, String(row.id), String(row.id));
      return { row, task };
    }));
    this.withDatabase(db => transaction(db, () => {
      const fields = ['note_id','account','account_user_id','title','published_at','views','likes','collects','comments','shares','avg_view_time','rise_fans','top_source','top_source_pct','top_interest','top_interest_pct','url','captured_at'];
      const statement = db.prepare(`INSERT INTO metrics (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')}) ON CONFLICT(note_id) DO UPDATE SET ${fields.slice(1).map(key => `${key}=excluded.${key}`).join(',')}`);
      const observations = db.prepare(`INSERT INTO metric_observations (
        note_id,account,account_user_id,title,published_at,views,likes,collects,comments,shares,avg_view_time,rise_fans,
        top_source,top_source_pct,top_interest,top_interest_pct,url,content_revision,captured_at,source
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'collection')`);
      for (const { row, task } of current) {
        const values = [String(row.id),alias,account.userId,String(row.title ?? ''),String(row.published_at ?? row.date ?? ''),
          row.views ?? null,row.likes ?? null,row.collects ?? null,row.comments ?? null,row.shares ?? null,
          row.avg_view_time ?? null,row.rise_fans ?? null,row.top_source ?? null,row.top_source_pct ?? null,
          row.top_interest ?? null,row.top_interest_pct ?? null,row.url ?? null];
        statement.run(...values,capturedAt);
        observations.run(String(row.id),alias,account.userId,String(row.title ?? ''),String(row.published_at ?? row.date ?? ''),
          row.views ?? null,row.likes ?? null,row.collects ?? null,row.comments ?? null,row.shares ?? null,
          row.avg_view_time ?? null,row.rise_fans ?? null,row.top_source ?? null,row.top_source_pct ?? null,
          row.top_interest ?? null,row.top_interest_pct ?? null,row.url ?? null,task?.state === 'verified' ? task.fingerprint : null,capturedAt);
      }
    }));
    return { ok: true, account: alias, capturedAt, notes: rows.length };
  }
  metricsHistory({ account, noteId, limit = 50 } = {}) {
    if (!account && !noteId) throw new Error('Metric history requires an account or note ID');
    if (noteId) checkNoteId(noteId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('History limit must be 1–1000');
    return this.withReadDatabase(db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metric_observations'").get()) {
        return { ok: true, account: account ?? null, noteId: noteId ?? null, observations: [],
          message: 'History is unavailable until the next explicit state migration or metrics collection' };
      }
      const filters = [], params = [];
      if (account) { filters.push('account=?'); params.push(account); }
      if (noteId) { filters.push('note_id=?'); params.push(noteId); }
      const rows = db.prepare(`SELECT * FROM metric_observations WHERE ${filters.join(' AND ')} ORDER BY captured_at DESC LIMIT ?`)
        .all(...params,limit);
      return { ok: true, account: account ?? null, noteId: noteId ?? null, observations: rows,
        coverage: { requested: rows.length, captured: rows.length,
          legacyLatest: rows.filter(row => row.source === 'legacy-latest').length,
          missingIdentity: rows.filter(row => !row.account_user_id).length,
          fields: Object.fromEntries(['views','likes','collects','comments','shares'].map(field => [field,
            { observed: rows.filter(row => row[field] != null).length, missing: rows.filter(row => row[field] == null).length }])) } };
    }, { ok: true, account: account ?? null, noteId: noteId ?? null, observations: [] });
  }
  report({ account, limit = 50 } = {}) {
    return this.withDatabase(db => {
      const filter = account ? ' WHERE account=?' : '';
      const params = account ? [account] : [];
      return { ok: true, generatedAt: now(),
        counts: db.prepare(`SELECT state,COUNT(*) AS count FROM tasks${filter} GROUP BY state`).all(...params),
        tasks: db.prepare(`SELECT id,account,kind,title,state,platform_note_id,last_error FROM tasks${filter} ORDER BY updated_at DESC LIMIT ?`).all(...params,limit),
        metrics: db.prepare(`SELECT * FROM metrics${filter} ORDER BY captured_at DESC LIMIT ?`).all(...params,limit),
        metricObservations: db.prepare(`SELECT * FROM metric_observations${filter} ORDER BY captured_at DESC LIMIT ?`).all(...params,limit) };
    });
  }
  _evaluateLocalGovernance(account, gov, { actionKind = 'publish_new', seriesId = '', nowMs = Date.now() } = {}) {
    const todayPrefix = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
    const ctx = this.withReadDatabase(db => {
      const pubRows = db.prepare(
        "SELECT updated_at, kind, title FROM tasks WHERE account_user_id=? AND kind='publish' AND state='verified' ORDER BY updated_at DESC LIMIT 60",
      ).all(account.userId);
      const editRows = db.prepare(
        "SELECT updated_at FROM tasks WHERE account_user_id=? AND kind='edit' AND state='verified' ORDER BY updated_at DESC LIMIT 60",
      ).all(account.userId);
      let metRows = [];
      try {
        metRows = db.prepare(
          'SELECT note_id, published_at, views, likes, collects, comments FROM metrics WHERE account_user_id=? ORDER BY published_at DESC LIMIT 60',
        ).all(account.userId);
      } catch {}
      return { pubRows, editRows, metRows };
    }, { pubRows: [], editRows: [], metRows: [] });

    let todayPub = 0;
    let latestPubMs = null;
    for (const r of ctx.pubRows) {
      const ms = Date.parse(String(r.updated_at || ''));
      if (Number.isFinite(ms)) {
        if (new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) === todayPrefix) todayPub += 1;
        if (latestPubMs === null || ms > latestPubMs) latestPubMs = ms;
      }
    }
    const ledgerDoc = { rows: ctx.editRows.map(r => ({ upgraded_at: r.updated_at })) };
    const metricsDoc = ctx.metRows.length ? { rows: ctx.metRows } : null;
    return evaluateGovernancePreflight({
      accountConfig: gov,
      actionKind,
      ledgerDoc,
      metricsDoc,
      localLedgerTodayCount: todayPub,
      latestPublishedMs: latestPubMs,
      candidateSeriesId: seriesId,
      nowMs,
    });
  }
  governancePresets() {
    return { ok: true, presets: listGovernancePresets() };
  }
  governanceShow(alias, { nowMs = Date.now() } = {}) {
    const account = getAccount(alias);
    const gov = this.withReadDatabase(db => getStoredGovernancePolicy(db, { account: account.alias, accountUserId: account.userId }), null);
    const effective = gov || buildGovernancePreset('unrestricted', { nowMs });
    return { ok: true, account: account.alias, accountUserId: account.userId, configured: Boolean(gov), governance: effective };
  }
  governanceSet(alias, { preset = '', policy = null, cooldownDays = 7, allowActions = [], reason = '', nowMs = Date.now() } = {}) {
    const account = getAccount(alias);
    const nextPolicy = policy && typeof policy === 'object'
      ? policy
      : buildGovernancePreset(preset || 'steady_healthy', { nowMs, cooldownDays, allowActions, reason });
    const saved = this.withDatabase(db => saveStoredGovernancePolicy(db, { account: account.alias, accountUserId: account.userId, governance: nextPolicy }));
    return { ok: true, account: account.alias, accountUserId: account.userId, governance: saved };
  }
  governanceCooldown(alias, { days = 7, reason = '', allowActions = [], nowMs = Date.now() } = {}) {
    const account = getAccount(alias);
    const saved = this.withDatabase(db => activateCooldownForAccount(db, {
      account: account.alias, accountUserId: account.userId, days: Number(days) || 7, reason, allowActions, nowMs,
    }));
    return { ok: true, account: account.alias, accountUserId: account.userId, governance: saved };
  }
  governanceAudit(alias, { actionKind = 'publish_new', seriesId = '', nowMs = Date.now() } = {}) {
    const account = getAccount(alias);
    const gov = this.withReadDatabase(db => getStoredGovernancePolicy(db, { account: account.alias, accountUserId: account.userId }), null);
    const effective = gov || buildGovernancePreset('unrestricted', { nowMs });
    const evaluation = this._evaluateLocalGovernance(account, effective, { actionKind, seriesId, nowMs });
    return { ok: true, account: account.alias, configured: Boolean(gov), actionKind, evaluation };
  }
}
