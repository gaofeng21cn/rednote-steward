import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { openWalSqliteDb } from './sqlite-util.mjs';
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
import { importInventory, catalogNotes, updateCatalogNote, consolidateCatalogNotes, catalogReceipts, upsertSeries, seriesOverview, inspectionCandidates, getAccountPolicy, setAccountPolicy, getInspectionCursor, setInspectionCursor } from './catalog.mjs';
import { activateCooldownForAccount, buildGovernancePreset, evaluateGovernancePreflight, getStoredGovernancePolicy, listGovernancePresets, saveStoredGovernancePolicy } from './governance.mjs';

const now = () => new Date().toISOString();
const serialize = (v) => (v == null ? null : JSON.stringify(v));
const isHex24 = (id) => /^[a-f0-9]{24}$/i.test(id ?? '');
const checkNoteId = (id) => { if (!isHex24(id)) throw new Error('A 24-character platform note ID is required'); return id.toLowerCase(); };
const batchIdentifier = (v) => { if (v == null) return null; if (!/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw new Error('Batch ID must use letters, numbers, _ or -'); return v; };
const activeProcess = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const isCoverOnlyEdit = (it) => Boolean(it?.kind === 'edit' && (it.sourceNoteId ?? it.source_note_id) && it.cover && !it.video && !(Array.isArray(it.images) ? it.images : []).length);
const noteTypeOf = (t) => ((t.video || t.cover || t.content_type === 'video' || t.baseline_note?.mediaType === 'video') ? 'video' : 'normal');
const releaseOwnerSafe = (home, t, taskId, reason) => { try { resolveAccountWrite({ accountUserId: t.account_user_id, browserProfile: t.browser_profile, home, taskId, reason }); } catch {} };

export const HARD_TERMINAL_PLATFORM_CODES = new Set(['note_edit_cap_100024', 'deleted_manuscript_requires_republish', 'security_rate_limit_300013', 'media_kind_mismatch']);
export const isFallbackVideoFrameCoverUrl = (url) => /\/spectrum\/1040g0k0/i.test(String(url ?? ''));

export function detectHardTerminalPlatformRejection(signalText, { taskKind = 'edit', errorCode = '', breakpointKind = '' } = {}) {
  const sig = String(signalText ?? ''), code = String(errorCode ?? '').trim().toLowerCase(), bp = String(breakpointKind ?? '').trim().toLowerCase();
  if (bp === 'security_rate_limit_300013' || code === 'security_rate_limit_300013' || /security_rate_limit_300013|error_code=300013|website-login\/error|(?<![0-9])300013(?![0-9])|检测到异常访问|由于安全限制/i.test(sig)) return 'security_rate_limit_300013';
  if (taskKind !== 'edit') return null;
  if (code === 'note_edit_cap_100024' || /note_edit_cap_100024|code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改/i.test(sig)) return 'note_edit_cap_100024';
  if (code === 'deleted_manuscript_requires_republish' || /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在.{0,12}必须重新发布|原稿已不存在|原稿已删除|此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|原笔记.{0,8}不可用.{0,12}重新创建|code=-9129|原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|笔记不存在(?:或已删除)?|(?:该|此)笔记不存在/i.test(sig)) return 'deleted_manuscript_requires_republish';
  if (code === 'media_kind_mismatch' || /media_kind_mismatch|Video notes cannot replace media with images|Video replacement and custom covers require an existing video note|not an image note/i.test(sig)) return 'media_kind_mismatch';
  return null;
}

const adapterError = (res, fallback) => {
  const s = rowOf(res.json)?.error, d = s && typeof s === 'object' ? s : null;
  return Object.assign(new Error(res.timedOut ? 'Adapter timed out; submission result is unknown' : d?.message || (typeof s === 'string' ? s : '') || res.stderr?.trim() || fallback), {
    code: d?.code || (res.timedOut ? 'adapter_timeout' : 'adapter_failed'),
    detail: { ...(d || {}), exitCode: res.exitCode, timedOut: Boolean(res.timedOut), ...(res.stderr?.trim() ? { stderr: res.stderr.trim().slice(0, 4096) } : {}) },
  });
};
const resultData = (res, label) => { if (res.exitCode !== 0 || res.json == null) throw adapterError(res, `${label} returned no data`); return res.json; };
const isReconciledCoverMismatch = (t) => isCoverOnlyEdit(t) && (t.last_error_code === 'cover_preview_mismatch' || Boolean(t.verification?.checks && t.verification.checks.noteId === true && t.verification.checks.title === true && t.verification.checks.body === true && t.verification.checks.topics === true && t.verification.checks.media === true && t.verification.checks.videoPreserved !== false && t.verification.checks.customCover === false));

function unchangedNote(before, after) {
  const ok = (r) => r?.verification?.title === true && r?.verification?.body === true && r?.verification?.nativeTopics === true && Array.isArray(r.topics) && r.topics.every((t) => t?.id && t?.name);
  const topics = (r) => JSON.stringify((r.topics || []).map((t) => [t.id, t.name]).sort());
  if (!ok(before) || !ok(after) || before.noteId !== after.noteId || before.title !== after.title || normalizeText(before.body) !== normalizeText(after.body) || topics(before) !== topics(after) || before.mediaType !== after.mediaType) return false;
  const s = videoSourceIdentity;
  if (before.mediaType === 'video') {
    if (!before.videoPresent || !after.videoPresent || !s(before.video?.src) || s(before.video.src) !== s(after.video?.src) || (before.video?.duration > 0 && after.video?.duration > 0 && Math.abs(before.video.duration - after.video.duration) > 0.25)) return false;
  } else if (before.mediaType === 'image') {
    if (before.verification.imageCount !== true || after.verification.imageCount !== true || before.imageCount !== after.imageCount || !before.images?.length || before.images.length !== before.imageCount || after.images?.length !== before.images.length) return false;
    if (before.images.some((im, i) => !s(im.url) || s(im.url) !== s(after.images[i].url))) return false;
  } else return false;
  return !((before.cover?.url || after.cover?.url) && (!s(before.cover?.url) || s(before.cover.url) !== s(after.cover?.url)));
}

function stagedPublication(task, events, publication = null) {
  const start = events.findLastIndex((e) => e.event === 'execution_claimed' && e.payload?.attemptId === task.attempt_id);
  const cur = task.attempt_id ? (start < 0 ? [] : events.slice(start)) : events;
  publication ??= cur.findLast((e) => e.event === 'adapter_finished' && (!e.payload?.attemptId || e.payload.attemptId === task.attempt_id))?.payload?.publication ?? null;
  const coverEvs = cur.filter((e) => e.event === 'phase' && e.payload?.detail?.stage === 'cover-and-copy' && e.payload.detail.noteId === task.source_note_id && (!task.attempt_id || e.payload.detail.attemptId === task.attempt_id));
  const prep = coverEvs.findLast((e) => e.payload.phase === 'prepared')?.payload.detail, att = coverEvs.findLast((e) => e.payload.phase === 'submit_attempted')?.payload.detail;
  return (!prep && !att) ? publication : { ...publication, cover: { ...prep?.cover, ...att?.cover, ...publication?.cover, ...(prep?.preCoverSource ? { preCoverSource: prep.preCoverSource } : {}), ...(att ? { submissionAttempted: true } : {}) } };
}

export function compareReadback(task, row, publication = null, coverContentEvidence = null) {
  const expId = task.platform_note_id || task.source_note_id, topics = Array.isArray(row?.topics) ? row.topics : [];
  const hasReq = Array.isArray(task.required_topics);
  const hasAdp = Array.isArray(publication?.resolvedTopics) && (hasReq ? task.required_topics.every((r) => publication.resolvedTopics.includes(r)) : (publication.resolvedTopics.length > 0 && (!task.topics.length || publication.resolvedTopics[0] === task.topics[0])));
  const expTopics = [...(hasAdp ? publication.resolvedTopics : task.topics)].sort();
  const actTopics = topics.map((t) => (typeof t === 'object' ? t.name : t)).sort();
  const native = topics.every((t) => typeof t === 'object' && String(t.id ?? '').length > 0);
  const topicsOk = (hasAdp || !hasReq) ? JSON.stringify(actTopics) === JSON.stringify(expTopics) : (task.required_topics.every((r) => actTopics.includes(r)) && actTopics.every((a) => task.topics.includes(a)));
  const checks = { noteId: Boolean(row?.noteId && (!expId || row.noteId === expId)), title: row?.verification?.title === true && row.title === task.title, body: row?.verification?.body === true && normalizeText(row.body) === normalizeText(task.body), topics: row?.verification?.nativeTopics === true && native && topicsOk };
  const expDecl = task.declarations && Object.keys(task.declarations).length ? task.declarations : null;
  if (expDecl) checks.declarations = row?.declarations?.verification === 'saved-composer-controls' && Object.entries(expDecl).every(([k, v]) => row.declarations.values?.[k] === v);
  const base = task.baseline_note;
  if (task.video || task.cover) {
    checks.media = row?.mediaType === 'video' && row?.videoPresent === true && Boolean(row.video?.src);
    if (task.kind === 'edit' && task.video) {
      checks.videoReplacement = videoSourceChanged(base?.video?.src, row?.video?.src);
      const pd = publication?.replacement?.prepared?.duration;
      if (pd > 0 && row?.video?.duration > 0) checks.videoDuration = Math.abs(row.video.duration - pd) <= 0.5;
    } else if (task.kind === 'edit' && task.cover) {
      checks.videoPreserved = Boolean(videoSourceIdentity(base?.video?.src) && videoSourceIdentity(base.video.src) === videoSourceIdentity(row?.video?.src));
    }
    if (task.cover) {
      const c = publication?.cover || {};
      checks.customCover = task.kind === 'edit'
        ? Boolean(c.selectionVerified && c.confirmationClicked && typeof c.source === 'string' && /^(https?:|blob:)/.test(c.source) && (c.saveVerified === true || c.identityVerifiedAfterSave === true || c.submissionAttempted === true) && videoSourceChanged(c.preCoverSource, row?.cover?.url) && Boolean(videoSourceIdentity(row?.cover?.url)) && row?.cover?.url)
        : Boolean(row?.cover?.url && ((c.selectionVerified === true && c.confirmationClicked === true && typeof c.source === 'string' && /^(https?:|blob:)/.test(c.source) && (!videoSourceIdentity(c.previousSource) || videoSourceChanged(c.previousSource, row?.cover?.url))) || (c.confirmationClicked && c.repairedByTaskId) || (c.confirmationClicked && !isFallbackVideoFrameCoverUrl(row?.cover?.url))));
    }
  } else if (task.images.length) checks.media = row?.mediaType === 'image' && row?.verification?.imageCount === true && row.imageCount === task.images.length;
  else if (base?.mediaType === 'video' || task.content_type === 'video') checks.media = row?.mediaType === 'video' && row.videoPresent === true;
  else checks.media = Boolean(base && row?.verification?.imageCount === true && row.imageCount === base.imageCount && row.mediaType === base.mediaType);
  const ccMatched = Boolean(task.cover && coverContentEvidence?.comparison?.matched === true && coverContentEvidence.taskId === task.id && coverContentEvidence.fingerprint === task.fingerprint && coverContentEvidence.accountUserId === task.account_user_id && coverContentEvidence.noteId === row?.noteId && coverContentEvidence.local?.sha256 === task.cover.sha256 && videoSourceIdentity(coverContentEvidence.platform?.url) === videoSourceIdentity(row?.cover?.url));
  if (task.cover && coverContentEvidence) checks.customCover = ccMatched;
  return {
    matched: Object.values(checks).every(Boolean), checks, ...(coverContentEvidence ? { coverContentEvidence } : {}),
    scope: 'Observable title, body, native topics, media presence/count and changed video resource for replacements',
    limits: {
      mediaBytes: 'not-compared', imageOrder: 'platform-urls-only',
      videoReplacement: task.kind === 'edit' && task.video ? (checks.videoReplacement ? 'saved-source-changed; bytes-not-compared' : 'unconfirmed') : 'not-requested',
      customCover: task.cover ? (ccMatched ? 'current-platform-content-recomputed' : checks.customCover ? (task.kind === 'edit' ? 'selection-confirmed-and-saved-resource-changed; transformed-bytes-not-compared' : 'selection-confirmed-and-cover-present') : 'not-confirmed') : 'not-requested',
      declarations: expDecl ? (checks.declarations ? 'saved-composer-controls-match' : 'saved fields unconfirmed') : 'not-requested',
      publicVisibility: 'not-evaluated', moderation: 'not-evaluated',
    },
  };
}

export class Controller {
  constructor(root = stateRoot()) { this.root = root; this.dbPath = path.join(root, 'xhs-ops.sqlite'); }
  database() { return openDatabase(this.dbPath); }
  withDatabase(fn) { const db = this.database(); try { return fn(db); } finally { db.close(); } }
  withReadDatabase(fn, empty = { ok: true, notes: [] }) { const db = openWalSqliteDb(this.dbPath, { readOnly: true, timeout: 5000 }); if (!db) return empty; try { return fn(db); } finally { db.close(); } }
  init() { privateDirectory(this.root); privateDirectory(path.join(this.root, 'receipts')); this.withDatabase(() => {}); return { ok: true, home: this.root, database: this.dbPath, accounts: listAccounts() }; }
  show(id) {
    return this.withDatabase((db) => {
      const task = rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
      if (!task) throw new Error(`Task not found: ${id}`);
      const events = db.prepare('SELECT event, payload_json, created_at FROM events WHERE task_id = ? ORDER BY id').all(id).map(({ payload_json, ...r }) => ({ ...r, payload: payload_json ? JSON.parse(payload_json) : null }));
      return { ok: true, task, events };
    });
  }
  plan({ account, batchId, all = false } = {}) {
    return this.withDatabase((db) => {
      const where = [all ? '1 = 1' : "state IN ('draft','queued','paused','running','submitted','needs_review','failed')"], params = [];
      if (account) { where.push('account = ?'); params.push(account); }
      if (batchId) { where.push('batch_id = ?'); params.push(batchIdentifier(batchId)); }
      const tasks = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params).map(rowToTask);
      for (const t of tasks) {
        const blocker = db.prepare("SELECT id,state FROM tasks WHERE id<>? AND state IN ('running','submitted','needs_review') AND (account_user_id=? OR browser_profile=? OR account=?) LIMIT 1").get(t.id, t.account_user_id, t.browser_profile, t.account);
        const pause = taskPause(db, t);
        t.execution = { eligible: t.state === 'queued' && (!t.scheduled_at || t.scheduled_at <= now()) && !blocker && !pause, ...(blocker ? { blocker } : {}), ...(pause ? { pause } : {}), ...(t.state === 'paused' ? { reason: t.pause_reason || 'paused' } : {}) };
      }
      return { ok: true, tasks, executable: tasks.filter((t) => t.execution.eligible).length };
    });
  }
  async review({ taskId, account, fingerprint, revision } = {}) {
    if (!taskId && (fingerprint || revision)) throw new Error('An exact task ID is required with a fingerprint or revision');
    if (!existsSync(this.dbPath)) { if (taskId) throw new Error(`Task not found: ${taskId}`); return { ok: true, items: [] }; }
    const db = openWalSqliteDb(this.dbPath, { readOnly: true, timeout: 5000 });
    let snapshots;
    try {
      db.exec('BEGIN');
      const tasks = taskId ? [rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId))] : db.prepare(`SELECT * FROM tasks ${account ? 'WHERE account = ?' : ''} ORDER BY updated_at DESC`).all(...(account ? [account] : [])).map(rowToTask);
      if (taskId && !tasks[0]) throw new Error(`Task not found: ${taskId}`);
      snapshots = tasks.map((task) => ({ task, events: db.prepare('SELECT event, payload_json, created_at FROM events WHERE task_id = ? ORDER BY id').all(task.id).map(({ payload_json, ...e }) => ({ ...e, payload: payload_json ? JSON.parse(payload_json) : null })) }));
      db.exec('COMMIT');
    } finally { db.close(); }
    const items = [];
    for (const { task, events } of snapshots) {
      if (account && task.account !== account) throw new Error('Task does not belong to the selected account');
      if (revision && reviewRevision(task) !== revision) throw new Error('Task revision changed; reopen the exact task');
      let source = { state: 'current' }, livePkg = null;
      try { this.frozenAccount(task); livePkg = await verifyFrozenPackage(task); if (livePkg.driftedFromIngest) source = { state: 'current', drifted: true }; } catch (e) { source = { state: 'stale', reason: e.message }; }
      if (fingerprint && fingerprint !== task.fingerprint && fingerprint !== livePkg?.fingerprint) throw new Error('Task content fingerprint does not match stored or live package');
      items.push(reviewItem(task, events, source));
    }
    return { ok: true, items };
  }
  async preflight(input, { compliance = 'general' } = {}) {
    const pkg = await inspectPackage(input), rep = await preflightPackageCompliance(pkg, { profile: compliance });
    return { ok: rep.ok, package: pkg, compliance: rep };
  }
  async ingest(input, { dryRun = false, batchId, allowCoverRetry = false, compliance = null } = {}) {
    const content = await inspectPackage(input);
    const activeCompliance = normalizeComplianceProfile(compliance ?? content.complianceProfile ?? process.env.XHS_OPS_COMPLIANCE_PROFILE, 'off');
    const compRep = activeCompliance !== 'off' ? await assertPackageCompliance(content, { profile: activeCompliance }) : null;
    batchId = batchIdentifier(batchId);
    if (allowCoverRetry && !isCoverOnlyEdit(content)) throw new Error('--allow-retry applies only to cover-only edit tasks');
    if (dryRun) return { ok: true, dryRun: true, package: content, ...(compRep ? { compliance: compRep } : {}) };
    const account = getAccount(content.account);
    const result = this.withDatabase((db) => transaction(db, () => {
      const dup = db.prepare("SELECT id,state,batch_id,runner_pid,adapter_pid,write_started_at FROM tasks WHERE account_user_id=? AND kind=? AND fingerprint=? AND COALESCE(source_note_id,'')=COALESCE(?,'') AND state NOT IN ('cancelled','superseded','failed') LIMIT 1").get(account.userId, content.kind, content.fingerprint, content.sourceNoteId);
      let sup = null;
      if (dup) {
        const alive = activeProcess(dup.runner_pid) || activeProcess(dup.adapter_pid), orphan = dup.state === 'running' && !alive && !dup.write_started_at;
        if (allowCoverRetry && (alive || (dup.state === 'running' && !orphan))) throw new Error(`Cover edit task ${dup.id} is still running; wait before retrying`);
        if (allowCoverRetry && (['needs_review', 'submitted', 'verified'].includes(dup.state) || orphan)) {
          db.prepare("UPDATE tasks SET state='superseded',runner_pid=NULL,adapter_pid=NULL,updated_at=? WHERE id=?").run(now(), dup.id);
          addEvent(db, dup.id, 'superseded', { reason: 'Superseded by controlled idempotent cover-only retry', previousState: dup.state, ...(orphan ? { preflightOrphanRecovered: true } : {}), sourceNoteId: content.sourceNoteId, fingerprint: content.fingerprint });
          sup = { id: dup.id, previousState: dup.state };
        } else {
          let assigned = false;
          if (batchId && !dup.batch_id && ['draft', 'queued'].includes(dup.state)) { db.prepare('UPDATE tasks SET batch_id=?,updated_at=? WHERE id=?').run(batchId, now(), dup.id); addEvent(db, dup.id, 'batch_assigned', { batchId, source: 'duplicate-ingest' }); assigned = true; }
          const existingBatch = assigned ? batchId : dup.batch_id;
          return { ok: true, duplicate: true, taskId: dup.id, state: dup.state, batchId: existingBatch, ...(batchId ? { batchAssigned: assigned || existingBatch === batchId, ...(existingBatch !== batchId ? { assignmentSkipped: true, existingBatch } : {}) } : {}) };
        }
      }
      if (content.kind === 'publish' && content.replacesNoteId) {
        const ex = db.prepare("SELECT id,state,platform_note_id,title FROM tasks WHERE account_user_id=? AND kind='publish' AND replaces_note_id=? AND state NOT IN ('cancelled','superseded','failed') ORDER BY created_at DESC LIMIT 1").get(account.userId, content.replacesNoteId);
        if (ex) throw Object.assign(new Error(`Duplicate republish blocked: note ${content.replacesNoteId} already has active or verified replacement task ${ex.id} (${ex.state}${ex.platform_note_id ? `, noteId=${ex.platform_note_id}` : ''})`), { code: 'duplicate_republish_blocked', detail: { replacesNoteId: content.replacesNoteId, existingTaskId: ex.id, existingState: ex.state, existingNoteId: ex.platform_note_id ?? null } });
        if (content.seriesId && content.episode != null && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_notes'").get()) {
          const epNote = db.prepare("SELECT note_id FROM catalog_notes WHERE account_user_id=? AND series_id=? AND episode=? AND (? IS NULL OR content_type IS NULL OR content_type=?) AND note_id<>? AND COALESCE(maintenance_status,'')<>'superseded' ORDER BY COALESCE(published_at,last_seen_at) DESC,note_id LIMIT 1").get(account.userId, content.seriesId, String(content.episode), content.contentType ?? null, content.contentType ?? null, content.replacesNoteId);
          if (epNote) throw Object.assign(new Error(`Duplicate republish blocked: series ${content.seriesId} episode ${content.episode} already has active catalog note ${epNote.note_id} (replacing ${content.replacesNoteId})`), { code: 'duplicate_republish_blocked', detail: { replacesNoteId: content.replacesNoteId, seriesId: content.seriesId, episode: String(content.episode), existingNoteId: epNote.note_id } });
        }
      }
      const id = `xhs_${randomUUID().replaceAll('-', '').slice(0, 20)}`, ts = now();
      db.prepare("INSERT INTO tasks(id,fingerprint,kind,account,account_user_id,browser_profile,source_note_id,replaces_note_id,title,body,topics_json,required_topics_json,images_json,video_json,cover_json,subtitle_json,manifest_path,package_dir,state,scheduled_at,created_at,updated_at,batch_id,media_lineage_json,declarations_json,series_id,episode,content_type,board_target,collection_target,compliance_profile) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id, content.fingerprint, content.kind, content.account, account.userId, account.profile, content.sourceNoteId, content.replacesNoteId, content.title, content.body,
        serialize(content.topics), serialize(content.requiredTopics ?? null), serialize(content.images), serialize(content.video), serialize(content.cover), serialize(content.subtitle),
        content.manifestPath, content.packageDir, content.publishAt, ts, ts, batchId, serialize(content.mediaLineage), serialize(content.declarations),
        content.seriesId ?? null, content.episode == null ? null : String(content.episode), content.contentType ?? null, content.board ?? null, content.collection ?? null, activeCompliance !== 'off' ? activeCompliance : null,
      );
      addEvent(db, id, 'ingested', { fingerprint: content.fingerprint, warnings: content.warnings, ...(sup ? { supersededTaskId: sup.id, previousState: sup.previousState } : {}) });
      return { ok: true, taskId: id, state: 'draft', batchId, fingerprint: content.fingerprint, warnings: content.warnings, ...(sup ? { supersededTaskId: sup.id, supersededState: sup.previousState } : {}) };
    }));
    if (result.supersededTaskId && ['needs_review', 'submitted', 'running'].includes(result.supersededState)) releaseOwnerSafe(this.root, { account_user_id: account.userId, browser_profile: account.profile }, result.supersededTaskId, 'Superseded by controlled idempotent cover-only retry');
    return result;
  }
  async ingestBatch(inputs, { batchId = `batch_${randomUUID().replaceAll('-', '').slice(0, 20)}`, dryRun = false, allowCoverRetry = false, compliance = null } = {}) {
    batchIdentifier(batchId);
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('A nonempty package path list is required');
    const results = [];
    for (const input of inputs) try { results.push({ input, ...(await this.ingest(input, { batchId, dryRun, allowCoverRetry, compliance })) }); } catch (e) { results.push({ input, ok: false, error: e.message }); }
    return { ok: results.every((r) => r.ok), batchId, results, summary: { included: results.filter((r) => r.ok && !r.assignmentSkipped).length, excluded: results.filter((r) => r.assignmentSkipped).length, failed: results.filter((r) => !r.ok).length } };
  }
  approveBatch(batchId, options = {}) {
    const tasks = this.plan({ batchId, all: true }).tasks.filter((t) => ['draft', 'queued', 'failed', 'needs_review'].includes(t.state));
    if (!tasks.length) throw new Error('Batch contains no authorizable tasks');
    const results = tasks.map((t) => { try { return this.approve(t.id, options); } catch (e) { return { ok: false, taskId: t.id, error: e.message }; } });
    return { ok: results.every((r) => r.ok), batchId, results };
  }
  approve(id, { at, authorization = 'Current operator instruction', revision, force = false } = {}) {
    return this.withDatabase((db) => transaction(db, () => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      if (!['draft', 'queued', 'failed', 'needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; reconcile an unresolved attempt before authorizing a retry`);
      const parsed = rowToTask(task);
      if (task.state === 'needs_review' && task.write_started_at && !force && !isReconciledCoverMismatch(parsed)) throw new Error('Task is needs_review after a platform write started; reconcile the attempt or pass force to retry');
      if (task.state === 'needs_review') releaseOwnerSafe(this.root, task, id, 'Operator re-approved needs_review task');
      if (revision && reviewRevision(parsed) !== revision) throw new Error('Task revision changed; reopen the exact task');
      const sched = at || task.scheduled_at || now();
      if (!Number.isFinite(Date.parse(sched))) throw new Error('Schedule must be a valid ISO date');
      const scheduledAt = new Date(sched).toISOString();
      db.prepare("UPDATE tasks SET state='queued',scheduled_at=?,approved_at=?,authorization=?,last_error=NULL,last_error_code=NULL,last_error_detail_json=NULL,worker_launch_json=NULL,worker_launched_at=NULL,updated_at=? WHERE id=?").run(scheduledAt, now(), String(authorization), now(), id);
      addEvent(db, id, 'authorized', { authorization: String(authorization), scheduledAt, previousState: task.state });
      return { ok: true, taskId: id, state: 'queued', scheduledAt };
    }));
  }
  cancel(id, { reason = 'Cancelled by the current operator' } = {}) {
    return this.withDatabase((db) => transaction(db, () => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      if (!['draft', 'queued', 'paused', 'failed', 'needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; active writes must finish before cancelling`);
      if (task.state === 'needs_review') releaseOwnerSafe(this.root, task, id, String(reason));
      db.prepare("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=?").run(now(), id);
      addEvent(db, id, 'cancelled', { reason: String(reason), previousState: task.state });
      return { ok: true, taskId: id, state: 'cancelled' };
    }));
  }
  pause({ account, batchId, reason = 'Paused by the current operator' } = {}) {
    if (!account && !batchId) throw new Error('Pause requires an account or batch ID');
    const bid = batchIdentifier(batchId);
    return this.withDatabase((db) => transaction(db, () => {
      const ts = now();
      db.prepare('INSERT INTO queue_pauses(id,account,batch_id,reason,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at').run(JSON.stringify([account ?? null, bid ?? null]), account ?? null, bid ?? null, String(reason), ts);
      const where = ["state='queued'"], params = [];
      if (account) { where.push('account=?'); params.push(account); }
      if (bid) { where.push('batch_id=?'); params.push(bid); }
      const paused = db.prepare(`SELECT id FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params)
        .filter((t) => db.prepare("UPDATE tasks SET state='paused',paused_at=?,pause_reason=?,updated_at=? WHERE id=? AND state='queued'").run(ts, String(reason), ts, t.id).changes)
        .map((t) => (addEvent(db, t.id, 'paused', { reason: String(reason) }), t.id));
      return { ok: true, paused, account: account ?? null, batchId: bid ?? null, persistent: true, activeWritesUnaffected: true };
    }));
  }
  resume({ account, batchId } = {}) {
    if (!account && !batchId) throw new Error('Resume requires an account or batch ID');
    const bid = batchIdentifier(batchId);
    return this.withDatabase((db) => transaction(db, () => {
      db.prepare('DELETE FROM queue_pauses WHERE id=?').run(JSON.stringify([account ?? null, bid ?? null]));
      const where = ["state='paused'"], params = [];
      if (account) { where.push('account=?'); params.push(account); }
      if (bid) { where.push('batch_id=?'); params.push(bid); }
      const resumed = db.prepare(`SELECT id,account,batch_id FROM tasks WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,created_at),created_at`).all(...params)
        .filter((t) => !taskPause(db, t) && db.prepare("UPDATE tasks SET state='queued',paused_at=NULL,pause_reason=NULL,updated_at=? WHERE id=? AND state='paused'").run(now(), t.id).changes)
        .map((t) => (addEvent(db, t.id, 'resumed'), t.id));
      return { ok: true, resumed };
    }));
  }
  phase(id, phase, detail) { return this.withDatabase((db) => setTaskPhase(db, id, phase, detail)); }
  recordWorkerLaunch(id, launch) { return this.withDatabase((db) => recordWorkerLaunch(db, id, launch)); }
  update(id, state, fields = {}, event = state, payload = {}, guards = {}) {
    return this.withDatabase((db) => transaction(db, () => {
      const allowed = new Set(['last_error', 'last_error_code', 'last_error_detail_json', 'platform_note_id', 'readback_json', 'verification_json', 'baseline_ids_json', 'baseline_note_json', 'write_started_at', 'runner_pid', 'adapter_pid', 'phase', 'phase_at']);
      for (const k of Object.keys(fields)) if (!allowed.has(k)) throw new Error(`Unknown task field ${k}`);
      const where = ['id=?'], wp = [id];
      if (guards.expectedStates?.length) { where.push(`state IN (${guards.expectedStates.map(() => '?').join(',')})`); wp.push(...guards.expectedStates); }
      if ('expectedAttemptId' in guards) { where.push("COALESCE(attempt_id,'')=COALESCE(?,'')"); wp.push(guards.expectedAttemptId ?? null); }
      const sets = Object.keys(fields).map((k) => `${k}=?`);
      if (!('runner_pid' in fields)) sets.push('runner_pid=NULL');
      if (db.prepare(`UPDATE tasks SET state=?,updated_at=?${sets.length ? `,${sets.join(',')}` : ''} WHERE ${where.join(' AND ')}`).run(state, now(), ...Object.values(fields), ...wp).changes !== 1) {
        throw new Error(`Task ${id} state or attempt changed concurrently before ${event} transition`);
      }
      addEvent(db, id, event, payload);
    }));
  }
  async inventory(alias, limit = 1000, { window } = {}) {
    const account = getAccount(alias), identity = await verifiedIdentity(account, { window });
    const payload = resultData(await readInventory(limit, account.profile, { includeMeta: true, window }), 'Inventory');
    const notes = Array.isArray(payload) ? payload : payload?.notes;
    if (!Array.isArray(notes)) throw new Error('Inventory did not return an array');
    return { ok: true, account: alias, identity, notes, ...(!Array.isArray(payload) && payload ? { total: payload.total, returned: payload.returned, complete: payload.complete, truncated: payload.truncated, requestedLimit: payload.requestedLimit } : {}) };
  }
  async catalogSync(alias, { limit = 100, window } = {}) {
    const inv = await this.inventory(alias, limit, { window });
    return this.withDatabase((db) => importInventory(db, { account: alias, accountUserId: inv.identity.userId, notes: inv.notes, capturedAt: now() }));
  }
  catalog(opts = {}) { return this.withReadDatabase((db) => catalogNotes(db, opts)); }
  catalogReceipts(opts = {}) { return this.withReadDatabase((db) => catalogReceipts(db, opts)); }
  series(opts = {}) { return this.withReadDatabase((db) => seriesOverview(db, opts), { ok: true, series: [] }); }
  inspection(alias, { limit = 6 } = {}) { return this.withReadDatabase((db) => inspectionCandidates(db, { accountUserId: getAccount(alias).userId, limit }), { ok: true, notes: [], cursor: null, schedulingCreated: false }); }
  catalogUpdate(alias, noteId, changes) { return this.withDatabase((db) => updateCatalogNote(db, { accountUserId: getAccount(alias).userId, noteId, ...changes })); }
  catalogConsolidate(alias, canonicalNoteId, opts = {}) { return this.withDatabase((db) => consolidateCatalogNotes(db, { ...opts, account: alias, accountUserId: getAccount(alias).userId, canonicalNoteId })); }
  seriesUpsert(alias, opts) { return this.withDatabase((db) => upsertSeries(db, { ...opts, account: alias, accountUserId: getAccount(alias).userId })); }
  policy(alias, { policy } = {}) { const a = getAccount(alias); return policy == null ? this.withReadDatabase((db) => getAccountPolicy(db, { accountUserId: a.userId }), { ok: true, policy: null, schedulingCreated: false }) : this.withDatabase((db) => setAccountPolicy(db, { account: alias, accountUserId: a.userId, policy })); }
  cursor(alias, { watermark, boundaryNoteIds } = {}) { const a = getAccount(alias); return watermark == null ? this.withReadDatabase((db) => getInspectionCursor(db, { accountUserId: a.userId }), { ok: true, cursor: null }) : this.withDatabase((db) => setInspectionCursor(db, { account: alias, accountUserId: a.userId, watermark, boundaryNoteIds })); }
  async note(alias, id, noteType = 'normal', { window } = {}) {
    checkNoteId(id);
    const account = getAccount(alias), identity = await verifiedIdentity(account, { window });
    const note = rowOf(resultData(await readNote(id, account.profile, noteType, { window }), 'Note readback'));
    if (note?.noteId !== id) throw new Error('Readback note ID did not match the requested note');
    return { ok: true, account: alias, identity, note };
  }
  frozenAccount(task) {
    const account = getAccount(task.account);
    if (account.userId !== task.account_user_id || account.profile !== task.browser_profile) throw new Error('Account binding changed since ingest');
    return account;
  }
  async findPublished(task, publication = null, attempts = 3, { window } = {}) {
    if (!task.baseline_ids) throw new Error('Pre-submit inventory is missing; supply a verified note ID to reconcile');
    const before = new Set(task.baseline_ids), prop = publication?.noteId;
    if (prop && isHex24(prop) && !before.has(prop)) return prop;
    for (let i = 0; i < attempts; i += 1) {
      const rows = resultData(await readInventory(100, task.browser_profile, { window }), 'Inventory');
      if (!Array.isArray(rows)) throw new Error('Inventory did not return an array');
      const m = rows.filter((r) => !before.has(String(r.id)) && r.title === task.title);
      if (m.length === 1) return String(m[0].id);
      if (m.length > 1) throw new Error('Multiple new notes match the title; reconcile using the exact note ID');
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 2000));
    }
    return null;
  }
  async completeReadback(task, noteId, publication = null, { reservation = null, coverEvidence = null, observedNote = null, window, remoteCoverVerifier = verifyRemoteCoverMatchesLocal, coverUnchanged = false } = {}) {
    checkNoteId(noteId);
    const row = observedNote ?? rowOf(resultData(await readNote(noteId, task.browser_profile, noteTypeOf(task), { coverHash: Boolean(coverEvidence), window }), 'Note readback'));
    const coverContentEvidence = coverEvidence ? await verifyCoverEvidence(coverEvidence, { ...task, platform_note_id: noteId }, row) : null;
    const verification = compareReadback({ ...task, platform_note_id: noteId }, row, publication, coverContentEvidence);
    const sc = publication?.cover || {}, effUnchanged = Boolean(coverUnchanged || task.media_lineage?.coverUnchanged);
    const saveOk = task.kind !== 'edit' || Boolean((sc.selectionVerified && sc.confirmationClicked && (sc.saveVerified === true || sc.identityVerifiedAfterSave === true)) || (effUnchanged && task.video && verification.checks.videoReplacement === true));
    if ((task.kind === 'edit' || task.kind === 'publish') && task.cover?.path && !coverEvidence && !verification.matched && verification.checks.customCover === false && saveOk && row?.cover?.url && existsSync(task.cover.path) && typeof remoteCoverVerifier === 'function') {
      const cmp = await remoteCoverVerifier(task.cover.path, row.cover.url);
      if (cmp?.matched === true || (typeof cmp?.score === 'number' && cmp.score >= 0.92)) {
        verification.checks.customCover = true;
        verification.limits.customCover = effUnchanged ? 'cover-unchanged-and-platform-cover-ssim-preserved' : 'selection-confirmed-and-platform-cover-ssim-matched';
        verification.remoteCoverComparison = cmp;
        verification.matched = Object.values(verification.checks).every(Boolean);
      }
    }
    const state = verification.matched ? 'verified' : (task.kind === 'edit' && task.cover ? 'needs_review' : 'submitted');
    const error = verification.matched ? null : 'Submission located; some requested fields still need review', phase = verification.matched ? 'readback_verified' : 'readback_needs_review';
    if (reservation) {
      this.withDatabase((db) => transaction(db, () => {
        const cur = db.prepare('SELECT state,phase FROM tasks WHERE id=?').get(task.id);
        if (cur?.state !== 'needs_review' || cur.phase !== reservation) throw new Error('Manual linkage reservation changed; inspect the current task');
        db.prepare('UPDATE tasks SET state=?,platform_note_id=?,readback_json=?,verification_json=?,last_error=?,phase=?,phase_at=?,updated_at=?,runner_pid=NULL WHERE id=? AND phase=?').run(state, noteId, serialize(row), serialize(verification), error, phase, now(), now(), task.id, reservation);
        addEvent(db, task.id, 'platform_readback', { noteId, verification });
      }));
    } else this.update(task.id, state, { platform_note_id: noteId, readback_json: serialize(row), verification_json: serialize(verification), last_error: error, phase, phase_at: now() }, 'platform_readback', { noteId, verification }, { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id });
    try {
      this.withDatabase((db) => {
        importInventory(db, { account: task.account, accountUserId: task.account_user_id, notes: [row], capturedAt: now(), source: 'readback' });
        updateCatalogNote(db, { accountUserId: task.account_user_id, noteId, latestTaskId: task.id, sourcePath: task.manifest_path, ...(task.series_id ? { seriesId: task.series_id } : {}), ...(task.episode ? { episode: task.episode } : {}), ...(task.content_type ? { contentType: task.content_type } : {}) });
      });
    } catch (ce) { this.withDatabase((db) => addEvent(db, task.id, 'catalog_update_failed', { error: ce.message, publicationUnaffected: true })); }
    return { ok: verification.matched, taskId: task.id, state, platformNoteId: noteId, verification, readback: row };
  }
  healAccountBlockers({ account = null } = {}) {
    if (account) getAccount(account);
    const healed = [];
    this.withDatabase((db) => transaction(db, () => {
      for (const raw of db.prepare(`SELECT * FROM tasks WHERE state='running'${account ? ' AND account=?' : ''}`).all(...(account ? [account] : []))) {
        if (activeProcess(raw.runner_pid) || activeProcess(raw.adapter_pid) || raw.write_started_at || raw.platform_note_id) continue;
        db.prepare("UPDATE tasks SET state='failed',runner_pid=NULL,adapter_pid=NULL,last_error='Worker exited before submission began (auto-healed)',last_error_code='preflight_interrupted',phase='preflight_interrupted',phase_at=?,updated_at=? WHERE id=?").run(now(), now(), raw.id);
        addEvent(db, raw.id, 'preflight_interrupted', { autoHealed: true });
        healed.push({ taskId: raw.id, account: raw.account, accountUserId: raw.account_user_id, browserProfile: raw.browser_profile, previousState: 'running', newState: 'failed', reason: 'dead_worker_before_write' });
      }
    }));
    for (const it of healed) releaseOwnerSafe(this.root, { account_user_id: it.accountUserId, browser_profile: it.browserProfile }, it.taskId, 'Auto-healed dead worker before any platform submission began');
    return { ok: true, account: account ?? null, healedCount: healed.length, healed };
  }
  async healAccountBlockersLive({ account = null, reconcileQuotaBlockers = false, reconcileDeadRunning = true, window = 'background' } = {}) {
    const healed = [...this.healAccountBlockers({ account }).healed];
    const query = (where) => this.withReadDatabase((db) => db.prepare(`SELECT * FROM tasks WHERE ${where}${account ? ' AND account=?' : ''} ORDER BY updated_at ASC`).all(...(account ? [account] : [])).map(rowToTask), []);
    if (reconcileDeadRunning) {
      for (const cand of query("state='running'")) {
        if (activeProcess(cand.runner_pid) || activeProcess(cand.adapter_pid)) continue;
        try { if (inspectAccountOwner({ accountUserId: cand.account_user_id, browserProfile: cand.browser_profile, home: this.root, alias: cand.account }).leases.some((l) => l.task_id === cand.id && l.process_active)) continue; } catch {}
        let latest; try { latest = this.show(cand.id); } catch { continue; }
        const t = latest.task;
        if (t.state !== 'running' || activeProcess(t.runner_pid) || activeProcess(t.adapter_pid)) continue;
        const reached = Boolean(t.platform_note_id) || (latest.events || []).some((e) => e.event === 'phase' && ['submit_attempted', 'platform_accepted'].includes(e.payload?.phase) && (!t.attempt_id || !e.payload?.detail?.attemptId || e.payload.detail.attemptId === t.attempt_id));
        let rec = null, recErr = null;
        try { rec = await this.reconcile(t.id, { window }); } catch (e) { recErr = e; }
        if (rec?.state === 'verified') { healed.push({ taskId: t.id, account: t.account, previousState: 'running', newState: 'verified', reason: 'dead_worker_verified_by_readback' }); continue; }
        const delErr = Boolean(recErr && /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在|原笔记不可用|code=-9129|原内容已删除|笔记已删除|笔记不存在/i.test(`${recErr.code || ''} ${recErr.message || ''}`));
        if (reached && !((t.kind === 'edit' && (rec || delErr)) || (t.kind === 'publish' && rec && !rec.candidates?.length))) continue;
        try {
          const cur = this.show(t.id).task;
          if (!['running', 'submitted', 'needs_review'].includes(cur.state) || activeProcess(cur.runner_pid) || activeProcess(cur.adapter_pid)) continue;
          const code = !reached ? 'dead_worker_pre_submit_aborted' : 'dead_worker_readback_unapplied';
          const msg = !reached ? 'Worker exited after preflight/upload began but before platform submission (auto-reconciled)' : 'Worker exited mid-attempt and platform readback confirmed package was not applied (auto-reconciled)';
          this.update(cur.id, 'failed', { last_error: msg, last_error_code: code, adapter_pid: null, phase: code, phase_at: now() }, code, { autoHealed: true, reachedSubmit: reached }, { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: cur.attempt_id });
          releaseOwnerSafe(this.root, cur, cur.id, msg);
          healed.push({ taskId: cur.id, account: cur.account, previousState: 'running', newState: 'failed', reason: code });
        } catch {}
      }
    }
    if (reconcileQuotaBlockers) {
      for (const t of query("state='needs_review' AND platform_note_id IS NULL")) {
        if (t.last_error_detail?.breakpoint?.kind !== 'daily_quota_exceeded' && t.last_error_code !== 'daily_quota_exceeded') continue;
        try {
          const absent = (t.kind === 'publish' && Array.isArray(t.baseline_ids) && !(await this.findPublished(t, null, 1, { window }))) || (t.kind === 'edit' && Boolean(t.baseline_note));
          if (!absent) continue;
          const reason = t.kind === 'publish' ? 'Confirmed absent in creator inventory after platform -14000 daily quota rejection' : 'Confirmed unchanged edit target after platform -14000 daily quota rejection';
          if ((await this.reconcile(t.id, { absent: true, reason, window })).state === 'failed') healed.push({ taskId: t.id, account: t.account, previousState: 'needs_review', newState: 'failed', reason: t.kind === 'publish' ? 'verified_absent_quota_rejection' : 'verified_unchanged_quota_rejection' });
        } catch {}
      }
    }
    return { ok: true, account: account ?? null, healedCount: healed.length, healed };
  }
  async execute(id, { dryRun = false, account, batchId, prepareOnly = false, excludeIds = [], preclaimedTask = null, window, coverTimeout, pauseOnBreakpoint = true, autoRepairCover = false, coverUnchanged = false, verifyCoverSsimFn = null, bypassGovernance = false, _inAutoCoverRepair = false } = {}) {
    let task = preclaimedTask;
    if (id && (account || batchId)) { const s = this.show(id).task; if ((account && s.account !== account) || (batchId && s.batch_id !== batchIdentifier(batchId))) throw new Error('Task does not belong to the selected account or batch'); }
    if (!id) {
      if (dryRun) task = this.plan({ account, batchId }).tasks.find((c) => c.execution.eligible);
      else {
        const deferredTasks = [], skipped = new Set(excludeIds);
        for (let i = 0; i < 1000; i += 1) {
          task = this.withDatabase((db) => claimNextTask(db, { account, batchId: batchIdentifier(batchId), excludeIds: [...skipped] }));
          if (!task) return { ok: !deferredTasks.length, executed: [], deferredTasks, message: deferredTasks.length ? 'No further executable task; some due tasks are deferred by another state owner' : 'No executable due queued task' };
          const r = await this.execute(task.id, { account, batchId, prepareOnly, preclaimedTask: task, window, coverTimeout, pauseOnBreakpoint, autoRepairCover, coverUnchanged, verifyCoverSsimFn });
          if (r.deferred) { deferredTasks.push({ taskId: r.taskId, errorCode: r.errorCode, error: r.error }); skipped.add(r.taskId); continue; }
          return { ...r, deferredTasks };
        }
        return { ok: false, executed: [], deferredTasks, scanLimit: 1000, message: 'Automatic task selection reached its bounded scan limit' };
      }
      if (!task) return { ok: true, executed: [], message: 'No executable due queued task' };
      id = task.id;
    }
    if (dryRun) {
      task = this.show(id).task;
      if (task.state !== 'queued') throw new Error('Only queued tasks can execute');
      this.frozenAccount(task); await verifyFrozenPackage(task);
      return { ok: true, taskId: id, state: task.state, dryRun: true, profile: task.browser_profile, argv: ['opencli', ...(task.kind === 'edit' ? editArgs(task, { window, coverTimeout }) : publishArgs(task, { window, coverTimeout }))] };
    }
    if (!task) task = this.withDatabase((db) => claimTask(db, id));
    let writeStarted = false, publication = null, lease = null, lastResponse = null;
    try {
      const acct = this.frozenAccount(task);
      lease = acquireAccountWrite({ accountUserId: task.account_user_id, browserProfile: task.browser_profile, home: this.root, taskId: id, attemptId: task.attempt_id });
      this.phase(id, 'preflight'); await verifyFrozenPackage(task);
      if (!prepareOnly && !bypassGovernance) {
        const gov = this.withReadDatabase((db) => getStoredGovernancePolicy(db, { account: acct.alias, accountUserId: acct.userId }), null);
        if (gov?.enabled) {
          const actionKind = task.kind === 'publish' ? (task.replaces_note_id ? 'republish_deleted' : 'publish_new') : (task.video ? 'swap_video' : (task.cover ? 'swap_cover' : 'swap_copy'));
          const ev = this._evaluateLocalGovernance(acct, gov, { actionKind, seriesId: task.series_id || '' });
          if (!ev.allowed) {
            this.withDatabase((db) => transaction(db, () => {
              db.prepare("UPDATE tasks SET state='queued',attempts=MAX(0,attempts-1),runner_pid=NULL,adapter_pid=NULL,last_error_code=?,last_error=?,phase='governance_blocked',phase_at=?,updated_at=? WHERE id=? AND state='running'").run('governance_blocked', String(ev.reason || ev.code || 'governance_blocked'), now(), now(), id);
              addEvent(db, id, 'governance_blocked', { actionKind, code: ev.code, reason: ev.reason });
            }));
            return { ok: false, blocked: true, taskId: id, state: 'queued', errorCode: 'governance_blocked', reason: ev.reason, governance: ev };
          }
        }
      }
      await verifiedIdentity(acct, { window, home: this.root });
      const isInline = task.kind === 'edit';
      let beforeNote = null;
      const markStarted = (bIds, bNote) => {
        if (writeStarted) return;
        task = { ...task, baseline_ids: bIds, baseline_note: bNote };
        this.withDatabase((db) => transaction(db, () => {
          db.prepare('UPDATE tasks SET baseline_ids_json=?,baseline_note_json=?,write_started_at=?,updated_at=? WHERE id=?').run(serialize(bIds), serialize(bNote), now(), now(), id);
          addEvent(db, id, 'submission_started', { accountUserId: acct.userId, mediaType: task.video || task.cover ? 'video' : 'image' });
        }));
        writeStarted = true;
      };
      if (task.kind === 'publish') {
        const rows = resultData(await readInventory(100, acct.profile, { window }), 'Pre-submit inventory');
        if (!Array.isArray(rows)) throw new Error('Pre-submit inventory is not an array');
        if (!prepareOnly && process.env.XHS_OPS_PREVENT_DUPLICATE_TITLE !== '0' && normalizeText(task.title)) {
          const same = rows.find((r) => r?.id && String(r.id) !== String(task.replaces_note_id || '') && normalizeText(r.title) === normalizeText(task.title));
          if (same) {
            const nid = String(same.id), owned = this.withReadDatabase((db) => db.prepare("SELECT id FROM tasks WHERE account_user_id=? AND platform_note_id=? AND id<>? AND state='verified' LIMIT 1").get(acct.userId, nid, id), null);
            if (owned) throw Object.assign(new Error(`Duplicate publish blocked: account already has live note ${nid} with identical title "${task.title}" (owned by task ${owned.id})`), { code: 'duplicate_live_title_blocked', detail: { existingNoteId: nid, existingOwnerTaskId: owned.id, title: task.title } });
            this.withDatabase((db) => addEvent(db, id, 'pre_submit_existing_note_adopted', { noteId: nid, title: task.title, reason: 'Found identical title in live creator inventory prior to upload (recovering unlinked post)' }));
            let adopted = await this.completeReadback(task, nid, { cover: { confirmationClicked: true } }, { window });
            if (!adopted.ok && autoRepairCover && !_inAutoCoverRepair && task.cover && adopted.verification?.checks?.media === true && adopted.verification?.checks?.customCover === false) {
              try {
                const rep = await this.repairCover({ fromTask: id, noteId: nid, force: true, window, coverTimeout });
                if (rep?.ok && rep.state === 'verified') { this.withDatabase((db) => addEvent(db, id, 'auto_cover_repair_succeeded', { repairTaskId: rep.taskId })); adopted = await this.completeReadback(task, nid, { cover: { confirmationClicked: true, repairedByTaskId: rep.taskId } }, { window }); }
              } catch (re) { this.withDatabase((db) => addEvent(db, id, 'auto_cover_repair_failed', { error: re.message })); }
            }
            return { ...adopted, deduplicatedExistingPlatformNote: true };
          }
        }
        markStarted(rows.map((r) => String(r.id)), null);
      }
      this.phase(id, 'adapter_started', { prepareOnly, ...(isInline ? { inlineEditBaseline: true } : {}) });
      const args = task.kind === 'edit' ? editArgs(task, { prepareOnly, keepTab: prepareOnly, window, coverTimeout }) : publishArgs(task, { prepareOnly, keepTab: prepareOnly, window, coverTimeout });
      const response = await runOpencli(args, {
        profile: acct.profile, timeoutMs: task.video || task.cover ? 1_200_000 : 300_000,
        onSpawn: (pid) => this.withDatabase((db) => db.prepare('UPDATE tasks SET adapter_pid=? WHERE id=?').run(pid, id)),
        onProgress: (ev) => {
          if (isInline) {
            if (ev?.phase === 'selected' && ev?.detail?.baselineNote?.noteId === task.source_note_id && !beforeNote) {
              beforeNote = ev.detail.baselineNote;
              if (!writeStarted) markStarted(null, beforeNote);
              else { task = { ...task, baseline_note: beforeNote }; this.withDatabase((db) => db.prepare('UPDATE tasks SET baseline_note_json=?,updated_at=? WHERE id=?').run(serialize(beforeNote), now(), id)); }
            } else if (!writeStarted && ['uploading', 'processing', 'prepared', 'submit_attempted'].includes(ev?.phase)) markStarted(null, beforeNote);
          }
          if (ev?.phase) { const { baselineNote: _o, ...lean } = ev.detail || {}; this.phase(id, ev.phase, { ...lean, attemptId: task.attempt_id }); }
        },
      });
      lastResponse = response;
      this.withDatabase((db) => db.prepare('UPDATE tasks SET adapter_pid=NULL WHERE id=?').run(id));
      publication = rowOf(response.json);
      privateDirectory(path.join(this.root, 'receipts'));
      const receipt = path.join(this.root, 'receipts', `${id}-${task.attempts}.json`);
      await fs.writeFile(receipt, `${JSON.stringify({ taskId: id, createdAt: now(), response }, null, 2)}\n`, { mode: 0o600 });
      this.withDatabase((db) => addEvent(db, id, 'adapter_finished', { receipt, exitCode: response.exitCode, timedOut: response.timedOut, publication, attemptId: task.attempt_id }));
      const hardInline = detectHardTerminalPlatformRejection([publication?.error?.code || '', typeof publication?.error === 'string' ? publication.error : (publication?.error?.message || ''), response.stderr || '', response.stdout || ''].join('\n'), { taskKind: task.kind, errorCode: publication?.error?.code || '' });
      if (hardInline) throw Object.assign(adapterError(response, `Platform hard rejection: ${hardInline}`), { code: hardInline });
      if (response.exitCode !== 0) throw adapterError(response, `Adapter exited ${response.exitCode}`);
      if (prepareOnly) {
        if (publication?.status !== 'prepared' || publication?.submitted !== false) throw new Error('Adapter did not confirm a prepared-only composer');
        this.update(id, 'needs_review', { phase: 'prepared', phase_at: now(), write_started_at: null }, 'prepared_for_handoff', { receipt, fingerprint: task.fingerprint, publication }, { expectedStates: ['running'], expectedAttemptId: task.attempt_id });
        return { ok: true, taskId: id, state: 'needs_review', phase: 'prepared', submitted: false, receipt, recovery: 'Inspect the existing composer before continuing; uploaded media reuse is not assumed.' };
      }
      this.phase(id, 'platform_accepted', { receipt });
      if (process.env.XHS_OPS_OPENCLI_BIN) await verifiedIdentity(acct, { window });
      const noteId = task.kind === 'edit' ? task.source_note_id : await this.findPublished(task, publication, 3, { window });
      if (!noteId) throw new Error('Submission returned but no unique platform note was located');
      publication = stagedPublication(task, this.show(id).events, publication);
      const inlineObs = task.kind === 'edit' && publication?.observedNote?.noteId === noteId && publication.observedNote?.verification?.title === true ? publication.observedNote : null;
      const effVerifier = verifyCoverSsimFn || verifyRemoteCoverMatchesLocal;
      let outcome = await this.completeReadback(task, noteId, publication, { observedNote: inlineObs, window, remoteCoverVerifier: effVerifier, coverUnchanged: Boolean(coverUnchanged || task.media_lineage?.coverUnchanged) });
      const mediaOk = task.kind === 'edit' ? outcome.verification?.checks?.videoReplacement === true : outcome.verification?.checks?.media === true;
      if (!outcome.ok && autoRepairCover && !_inAutoCoverRepair && ['edit', 'publish'].includes(task.kind) && task.video && task.cover && mediaOk && outcome.verification?.checks?.customCover === false) {
        let repHard = null;
        try {
          const rep = await this.repairCover({ fromTask: id, noteId, force: true, window, coverTimeout });
          if (rep?.ok && rep.state === 'verified') {
            this.withDatabase((db) => addEvent(db, id, 'auto_cover_repair_succeeded', { repairTaskId: rep.taskId }));
            outcome = task.kind === 'publish' ? { ...(await this.completeReadback(task, noteId, { ...(publication || {}), cover: { ...(publication?.cover || {}), confirmationClicked: true, repairedByTaskId: rep.taskId } }, { window, remoteCoverVerifier: effVerifier })), autoCoverRepairedFromTaskId: id, repairTaskId: rep.taskId } : { ...rep, autoCoverRepairedFromTaskId: id };
          } else if (rep && !rep.ok) {
            const hc = detectHardTerminalPlatformRejection(`${rep.errorCode || ''}\n${rep.error || ''}`, { taskKind: 'edit', errorCode: rep.errorCode || '' });
            if (hc) repHard = Object.assign(new Error(rep.error || `Auto cover repair rejected with ${hc}`), { code: hc });
          }
        } catch (re) {
          const hc = detectHardTerminalPlatformRejection(`${re?.code || ''}\n${re?.message || ''}`, { taskKind: 'edit', errorCode: re?.code || '' });
          if (hc) repHard = Object.assign(re, { code: hc });
          else this.withDatabase((db) => addEvent(db, id, 'auto_cover_repair_failed', { error: re.message }));
        }
        if (repHard) throw repHard;
      }
      const postAssign = async (target, fn, okEv, failEv, key) => {
        if (!outcome.ok || outcome.state !== 'verified' || !target) return null;
        try { const r = await fn(task.account, { [key]: target, notes: [noteId], window: 'background', home: this.root }); this.withDatabase((db) => addEvent(db, id, okEv, { [key]: target, noteId, result: r })); return r; }
        catch (e) { this.withDatabase((db) => addEvent(db, id, failEv, { [key]: target, noteId, error: e.message, publicationUnaffected: true })); return { ok: false, [key]: target, error: e.message }; }
      };
      const boardAssignment = await postAssign(task.board_target, assignBoardNotes, 'board_assigned', 'board_assign_failed', 'board');
      const collectionAssignment = await postAssign(task.collection_target, assignCollectionNotes, 'collection_assigned', 'collection_assign_failed', 'collection');
      return { ...outcome, receipt, ...(boardAssignment ? { boardAssignment } : {}), ...(collectionAssignment ? { collectionAssignment } : {}) };
    } catch (error) {
      if (!writeStarted && ['state_owner_conflict', 'account_write_unresolved'].includes(error.code)) {
        this.withDatabase((db) => transaction(db, () => {
          db.prepare("UPDATE tasks SET state='queued',attempts=MAX(0,attempts-1),runner_pid=NULL,adapter_pid=NULL,last_error=?,last_error_code=?,last_error_detail_json=?,phase='owner_blocked',phase_at=?,updated_at=? WHERE id=?").run(error.message, error.code, serialize(error.details || error.detail), now(), now(), id);
          addEvent(db, id, 'execution_deferred', { error: error.message, code: error.code, attemptId: task.attempt_id, authorizationPreserved: true });
        }));
        return { ok: false, taskId: id, state: 'queued', deferred: true, error: error.message, errorCode: error.code };
      }
      const bp = classifyExecutionBreakpoint(error, lastResponse);
      if (bp?.kind === 'auth_required' || /auth_required|login required/i.test(String(error?.code || error?.message || ''))) await invalidateVerifiedIdentity(task.browser_profile, { home: this.root });
      const hard = detectHardTerminalPlatformRejection([error?.code || '', error?.message || '', lastResponse?.stderr || '', lastResponse?.stdout || ''].join('\n'), { taskKind: task.kind, errorCode: error?.code || '', breakpointKind: bp?.kind || '' });
      if (hard) error.code = hard;
      const meta = {
        deleted_manuscript_requires_republish: { republishRequired: true, remediation: 'Ingest a fresh kind="publish" package with replacesNoteId pointing to the takedown note, then run catalog consolidate.' },
        media_kind_mismatch: { mediaKindMismatch: true, remediation: 'Target note media type differs from package media type; preserve existing note or supply matching media.' },
        security_rate_limit_300013: { securityRateLimit: true, remediation: 'Pause this account for 90-minute security cooldown before retrying.' },
        note_edit_cap_100024: { noteEditCapReached: true, remediation: 'Xiaohongshu reached per-note edit limit (code=100024); preserve current note or decide explicitly on fresh republish.' },
      }[hard] || {};
      const detail = { ...(error.detail || error.details || {}), ...(bp ? { breakpoint: bp } : {}), ...meta };
      const state = (!writeStarted || hard) ? 'failed' : 'needs_review', phase = hard || (!writeStarted ? 'preflight_failed' : null);
      this.update(id, state, { last_error: error.message, last_error_code: error.code || null, last_error_detail_json: serialize(Object.keys(detail).length ? detail : null), ...(phase ? { phase, phase_at: now() } : {}) }, state, { error: error.message, code: error.code || null, detail: Object.keys(detail).length ? detail : null }, { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id });
      let pausedQueue = null;
      if (bp?.pauseQueue && pauseOnBreakpoint) try { pausedQueue = this.pause({ account: task.account, batchId: null, reason: `${bp.kind}: ${bp.summary}` }); } catch {}
      return { ok: false, taskId: id, state, error: error.message, ...(error.code ? { errorCode: error.code } : {}), ...(bp ? { breakpoint: bp, queuePaused: Boolean(pausedQueue?.ok) } : {}) };
    } finally {
      if (lease) lease.release({ unresolved: ['running', 'submitted', 'needs_review'].includes(this.show(id).task.state) });
    }
  }
  prepare(id, opts = {}) { return this.execute(id, { ...opts, prepareOnly: true }); }
  async executeBatch({ account, batchId, limit = 10, window, coverTimeout, pauseOnBreakpoint = true } = {}) {
    if (!account && !batchId) throw new Error('Batch execution requires an account or batch ID');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Batch limit must be 1–1000');
    const results = [], deferredIds = [], deferredTasks = []; let stopped = null;
    for (let i = 0; i < limit; i += 1) {
      let r; try { r = await this.execute(null, { account, batchId, excludeIds: deferredIds, window, coverTimeout, pauseOnBreakpoint }); } catch (e) { results.push({ ok: false, state: 'blocked', error: e.message }); break; }
      for (const d of r.deferredTasks || []) { if (!deferredIds.includes(d.taskId)) deferredIds.push(d.taskId); deferredTasks.push(d); }
      if (Array.isArray(r.executed) && !r.executed.length) break;
      results.push(r);
      if (r.deferred) { deferredIds.push(r.taskId); deferredTasks.push({ taskId: r.taskId, errorCode: r.errorCode, error: r.error }); }
      if (r.breakpoint?.stopBatch) { stopped = r.breakpoint; break; }
    }
    return { ok: results.every((r) => r.ok) && !deferredTasks.length && !stopped, account, batchId, results, deferredTasks, ...(stopped ? { stoppedByBreakpoint: stopped } : {}), summary: results.reduce((a, r) => ({ ...a, [r.state]: (a[r.state] || 0) + 1 }), {}) };
  }
  async repairCover({ packagePath = null, fromTask = null, account = null, noteId = null, cover = null, title = null, body = null, topics = null, declarations = null, video = null, images = null, batchId = null, force = false, allowRetry = true, dryRun = false, run = true, window, coverTimeout } = {}) {
    if (video || (Array.isArray(images) && images.length)) throw new Error('repair-cover is cover-only and never accepts video or images');
    let manifestInput = null, resolvedNoteId = null, resolvedAccount = account, tmpDir = null;
    try {
      if (packagePath) {
        const ins = await inspectPackage(packagePath);
        if (!isCoverOnlyEdit(ins)) throw new Error('repair-cover requires a cover-only edit package without video or images');
        manifestInput = ins.manifestPath; resolvedNoteId = ins.sourceNoteId; resolvedAccount = ins.account;
      } else {
        const src = fromTask ? this.show(fromTask).task : null;
        resolvedAccount = resolvedAccount || src?.account || null;
        if (!resolvedAccount) throw new Error('repair-cover requires --package, --from-task, or --account with --note-id and --cover');
        getAccount(resolvedAccount);
        resolvedNoteId = checkNoteId(noteId || src?.source_note_id || src?.platform_note_id);
        const covPath = cover || src?.cover?.path;
        if (!covPath) throw new Error('repair-cover requires --cover PATH or a source task with a cover asset');
        const rbTopics = Array.isArray(src?.readback?.topics) && src.readback.topics.length ? src.readback.topics.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : null;
        let rTitle = title ?? src?.title ?? null, rBody = body ?? src?.body ?? null, rTopics = topics != null ? topics : (rbTopics ?? src?.topics ?? null);
        const rDecl = declarations != null ? declarations : (src?.declarations && Object.keys(src.declarations).length ? src.declarations : null);
        if (rTitle == null || rBody == null || rTopics == null) {
          const live = await this.note(resolvedAccount, resolvedNoteId, 'video', { window });
          if (live.note?.mediaType !== 'video') throw new Error('Custom cover repair requires an existing video note');
          rTitle ??= live.note.title; rBody ??= live.note.body ?? ''; rTopics ??= (live.note.topics || []).map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
        }
        const pkgDir = path.join(this.root, 'repair-packages', `${resolvedAccount}-${resolvedNoteId}-${Date.now()}-${randomUUID().slice(0, 8)}`);
        if (dryRun) tmpDir = pkgDir;
        privateDirectory(pkgDir);
        const covFile = `cover${path.extname(path.resolve(covPath)).toLowerCase() || '.png'}`;
        await fs.copyFile(path.resolve(covPath), path.join(pkgDir, covFile));
        manifestInput = path.join(pkgDir, 'post.json');
        await fs.writeFile(manifestInput, `${JSON.stringify({ schemaVersion: 1, platform: 'xiaohongshu', kind: 'edit', account: resolvedAccount, sourceNoteId: resolvedNoteId, title: rTitle, body: rBody, topics: rTopics, cover: covFile, ...(rDecl ? { declarations: rDecl } : {}), ...(src?.series_id ? { seriesId: src.series_id } : {}), ...(src?.episode != null ? { episode: src.episode } : {}), ...(src?.content_type ? { contentType: src.content_type } : {}) }, null, 2)}\n`, { mode: 0o600 });
        await inspectPackage(manifestInput);
      }
      if (dryRun) return { ...(await this.ingest(manifestInput, { dryRun: true, batchId, allowCoverRetry: allowRetry })), noteId: resolvedNoteId };
      if (force && allowRetry) {
        const acct = getAccount(resolvedAccount);
        const cleared = this.withDatabase((db) => transaction(db, () => db.prepare("SELECT * FROM tasks WHERE account_user_id=? AND kind='edit' AND source_note_id=? AND (state IN ('needs_review','submitted') OR (state='running' AND write_started_at IS NULL))").all(acct.userId, resolvedNoteId).filter((raw) => {
          const p = rowToTask(raw); if (!isCoverOnlyEdit(p)) return false;
          if (activeProcess(p.runner_pid) || activeProcess(p.adapter_pid)) throw new Error(`Cover edit task ${p.id} is still running; wait before retrying`);
          db.prepare("UPDATE tasks SET state='superseded',runner_pid=NULL,adapter_pid=NULL,updated_at=? WHERE id=?").run(now(), p.id);
          addEvent(db, p.id, 'superseded', { reason: 'Superseded by forced cover-only repair retry', previousState: p.state, sourceNoteId: resolvedNoteId });
          return true;
        }).map((r) => r.id)));
        for (const oid of cleared) releaseOwnerSafe(this.root, { account_user_id: acct.userId, browser_profile: acct.profile }, oid, 'Superseded by forced cover-only repair retry');
      }
      const ingested = await this.ingest(manifestInput, { batchId, allowCoverRetry: allowRetry });
      const approved = this.approve(ingested.taskId, { force, authorization: 'Controlled cover-repair operator action' });
      if (!run) return { ok: true, executed: false, noteId: resolvedNoteId, taskId: ingested.taskId, state: approved.state, ingested, approved };
      return { ...(await this.execute(ingested.taskId, { window, coverTimeout })), noteId: resolvedNoteId, ingested, approved };
    } finally { if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
  }
  checkpoint({ account = null, batchId = null } = {}) {
    if (account) getAccount(account); if (batchId) batchIdentifier(batchId);
    const empty = { ok: true, account: account ?? null, batchId: batchId ?? null, paused: false, pauses: [], counts: {}, executableNow: 0, blockers: [], latestBreakpoint: null, nextActions: [] };
    return this.withReadDatabase((db) => {
      const where = ['1=1'], params = [];
      if (account) { where.push('account=?'); params.push(account); }
      if (batchId) { where.push('batch_id=?'); params.push(batchId); }
      const tasks = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`).all(...params).map(rowToTask);
      const counts = tasks.reduce((a, t) => ({ ...a, [t.state]: (a[t.state] || 0) + 1 }), {});
      const pauses = db.prepare('SELECT account,batch_id,reason,created_at FROM queue_pauses ORDER BY created_at DESC').all().filter((p) => (!account || p.account == null || p.account === account) && (!batchId || p.batch_id == null || p.batch_id === batchId)).map((p) => ({ account: p.account ?? null, batchId: p.batch_id ?? null, reason: p.reason, createdAt: p.created_at }));
      const blockers = tasks.filter((t) => ['running', 'submitted', 'needs_review'].includes(t.state)).map((t) => ({ id: t.id, account: t.account, kind: t.kind, title: t.title, state: t.state, phase: t.phase ?? null, sourceNoteId: t.source_note_id ?? null, platformNoteId: t.platform_note_id ?? null, lastError: t.last_error ?? null, lastErrorCode: t.last_error_code ?? null, breakpoint: t.last_error_detail?.breakpoint ?? null, updatedAt: t.updated_at }));
      const executableNow = tasks.filter((t) => t.state === 'queued' && (!t.scheduled_at || t.scheduled_at <= now()) && !blockers.some((b) => b.id !== t.id && b.account === t.account) && !pauses.some((p) => (p.account == null || p.account === t.account) && (p.batchId == null || p.batchId === t.batch_id))).length;
      const lb = tasks.find((t) => t.last_error_detail?.breakpoint);
      const nextActions = [...blockers.map((b) => `Reconcile ${b.state} task ${b.id} (${b.kind}) before starting further writes on ${b.account}.`), ...(pauses.length ? [`Queue is paused (${pauses.map((p) => p.account || p.batchId || 'global').join(', ')}); resume when ready with xhs-ops resume.`] : [])];
      return { ok: true, account: account ?? null, batchId: batchId ?? null, paused: pauses.length > 0, pauses, counts, executableNow, blockers, latestBreakpoint: lb ? { taskId: lb.id, account: lb.account, state: lb.state, updatedAt: lb.updated_at, ...lb.last_error_detail.breakpoint } : null, nextActions };
    }, empty);
  }
  draftsAudit(o = {}) { return auditDrafts(this, o); }
  draftsPrune(o = {}) { return pruneDrafts(this, o); }
  boardsList(a, o = {}) { return listBoards(a, { ...o, home: this.root }); }
  boardsNotes(a, o = {}) { return listBoardNotes(a, { ...o, home: this.root }); }
  boardsEnsure(a, o = {}) { return ensureBoards(a, { ...o, home: this.root }); }
  boardsAssign(a, o = {}) { return assignBoardNotes(a, { ...o, home: this.root }); }
  boardsReorder(a, o = {}) { return reorderBoards(a, { ...o, home: this.root }); }
  collectionsList(a, o = {}) { return listCollections(a, { ...o, home: this.root }); }
  collectionsNotes(a, o = {}) { return listCollectionNotes(a, { ...o, home: this.root }); }
  collectionsEnsure(a, o = {}) { return ensureCollections(a, { ...o, home: this.root }); }
  collectionsAssign(a, o = {}) { return assignCollectionNotes(a, { ...o, home: this.root }); }
  collectionsRemove(a, o = {}) { return removeCollectionNotes(a, { ...o, home: this.root }); }
  collectionsDelete(a, o = {}) { return deleteCollections(a, { ...o, home: this.root }); }
  collectionsSort(a, o = {}) { return sortCollectionNotes(a, { ...o, home: this.root }); }
  commentsMentions(a, o = {}) { return auditCommentMentions(a, { ...o, home: this.root }); }
  commentsVerify(a, o = {}) { return verifyCommentThreads(a, { ...o, home: this.root }); }
  commentsReply(a, o = {}) { return replyComments(a, { ...o, home: this.root }); }
  originalAudit(a, o = {}) { return auditOriginalDeclarations(a, { ...o, home: this.root }); }
  originalDeclare(a, o = {}) { return declareOriginalNotes(a, { ...o, home: this.root }); }
  profileShow(a, o = {}) { return showProfile(a, { ...o, home: this.root }); }
  browserEnsure(o = {}) { return ensureBrowserProfiles(o); }
  accountAutoBind(o = {}) { return autoBindAccounts(o); }
  async executeParallel({ accounts = null, batchId = null, limitPerAccount = 25, minIntervalMs = 48_000, autoHealBlockers = true, autoRepairCover = true, maxNoteFailures = 2, noteCooldownMs = 300_000, window, coverTimeout, pauseOnBreakpoint = true } = {}) {
    const bid = batchIdentifier(batchId);
    if (!Number.isInteger(limitPerAccount) || limitPerAccount < 1 || limitPerAccount > 1000) throw new Error('limitPerAccount must be an integer between 1 and 1000');
    const targets = [...new Set((Array.isArray(accounts) && accounts.length ? accounts : listAccounts().map((a) => a.alias)).map((a) => String(a || '').trim()).filter(Boolean))];
    for (const a of targets) getAccount(a);
    const perAccount = {}, pace = Math.max(0, Number(minIntervalMs) || 0);
    await Promise.all(targets.map(async (alias) => {
      const healed = autoHealBlockers ? this.healAccountBlockers({ account: alias }) : { healedCount: 0, healed: [] };
      const results = [], skipped = new Set(), nf = new Map(), quarantinedNotes = [];
      let stopped = null, lastMs = 0;
      for (let i = 0; i < limitPerAccount; i += 1) {
        const pt = this.plan({ account: alias, batchId: bid }).tasks;
        for (const c of pt) if (c.state === 'queued' && c.source_note_id && nf.get(c.source_note_id) && (nf.get(c.source_note_id).q || nf.get(c.source_note_id).until > Date.now())) skipped.add(c.id);
        if (!pt.some((t) => t.execution?.eligible && !skipped.has(t.id))) break;
        if (pace > 0 && lastMs > 0 && Date.now() - lastMs < pace) await new Promise((r) => setTimeout(r, pace - (Date.now() - lastMs)));
        lastMs = Date.now();
        let res; try { res = await this.execute(null, { account: alias, batchId: bid, excludeIds: [...skipped], window, coverTimeout, pauseOnBreakpoint, autoRepairCover }); } catch (e) { results.push({ ok: false, account: alias, state: 'blocked', error: e.message }); break; }
        if (Array.isArray(res.executed) && !res.executed.length) break;
        results.push(res); if (res.deferred && res.taskId) skipped.add(res.taskId);
        if (!res.ok && res.taskId && res.errorCode !== 'security_rate_limit_300013' && res.breakpoint?.kind !== 'security_rate_limit_300013') {
          const nid = this.show(res.taskId).task?.source_note_id;
          if (nid) {
            const fails = (nf.get(nid)?.fails || 0) + 1, q = ['deleted_manuscript_requires_republish', 'media_kind_mismatch', 'note_edit_cap_100024'].includes(res.errorCode) || fails >= Math.max(1, Number(maxNoteFailures) || 2);
            nf.set(nid, { fails, q, until: q ? Infinity : Date.now() + Math.max(0, Number(noteCooldownMs) || 0) });
            if (q && !quarantinedNotes.includes(nid)) quarantinedNotes.push(nid);
          }
        }
        if (res.breakpoint?.stopBatch) { stopped = res.breakpoint; break; }
      }
      perAccount[alias] = { account: alias, ok: results.every((r) => r.ok) && !stopped, healedBlockers: healed.healedCount, executedCount: results.length, quarantinedNotes, ...(stopped ? { stoppedByBreakpoint: stopped } : {}), summary: results.reduce((a, r) => ({ ...a, [r.state]: (a[r.state] || 0) + 1 }), {}), results };
    }));
    const reps = Object.values(perAccount);
    return { ok: reps.every((r) => r.ok), concurrencyMode: 'per_account_isolated_parallel', accounts: targets, batchId: bid, minIntervalMs: pace, perAccount, summary: { accountsDispatched: reps.filter((r) => r.executedCount > 0).length, totalExecuted: reps.reduce((s, r) => s + r.executedCount, 0), totalHealedBlockers: reps.reduce((s, r) => s + r.healedBlockers, 0) } };
  }
  async reconcile(id, { noteId, absent = false, reason, window } = {}) {
    const { task, events } = this.show(id);
    if (task.state === 'verified') { const a = this.frozenAccount(task); releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, 'Task already has verified same-note readback'); return { ok: true, taskId: id, state: 'verified', unchanged: true, verification: task.verification }; }
    const hard = HARD_TERMINAL_PLATFORM_CODES.has(String(task.last_error_code || '')) ? String(task.last_error_code) : (HARD_TERMINAL_PLATFORM_CODES.has(String(task.phase || '')) ? String(task.phase) : null);
    if (hard) {
      const a = this.frozenAccount(task);
      if (['running', 'submitted', 'needs_review'].includes(task.state)) this.update(id, 'failed', { last_error_code: hard, phase: hard, phase_at: now() }, hard, { preservedHardTerminal: true }, { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id });
      releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, `Preserved hard platform terminal state ${hard}`);
      return { ok: false, taskId: id, state: 'failed', errorCode: hard, phase: hard, preservedHardTerminal: true, error: task.last_error || hard };
    }
    if (!['running', 'submitted', 'needs_review'].includes(task.state)) throw new Error(`Task is ${task.state}; reconciliation applies to unresolved attempts`);
    if (activeProcess(task.runner_pid) || activeProcess(task.adapter_pid)) throw new Error('The task worker or browser writer is still running; wait for its result before reconciling');
    const a = this.frozenAccount(task), guards = { expectedStates: ['running', 'submitted', 'needs_review'], expectedAttemptId: task.attempt_id };
    if (task.state === 'running' && !task.write_started_at) {
      this.update(id, 'failed', { last_error: 'Worker exited before submission began' }, 'preflight_interrupted', {}, guards);
      releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, 'Worker ended before any adapter submission was started');
      return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
    }
    await verifiedIdentity(a, { window }); if (noteId) checkNoteId(noteId);
    const pub = stagedPublication(task, events);
    if (task.kind === 'edit') {
      if (noteId && noteId !== task.source_note_id) throw new Error('Reconcile an edit using its original note ID');
      if (absent) {
        if (!String(reason ?? '').trim()) throw new Error('--absent requires --reason describing the inspected note and composer');
        const cur = rowOf(resultData(await readNote(task.source_note_id, task.browser_profile, noteTypeOf(task), { window }), 'Unchanged edit target'));
        if (!unchangedNote(task.baseline_note, cur)) throw new Error('The edit target changed or its baseline is incomplete; inspect the saved note before retrying');
        this.update(id, 'failed', { last_error: `Operator confirmed no edit applied: ${reason}`, readback_json: serialize(cur) }, 'unchanged_edit_confirmed', { reason, noteId: task.source_note_id }, guards);
        releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, reason);
        return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
      }
      noteId = task.source_note_id;
    } else if (!noteId) {
      if (task.platform_note_id) noteId = task.platform_note_id;
      else if (task.baseline_ids) noteId = await this.findPublished(task, pub, 1, { window });
      else {
        const rows = resultData(await readInventory(100, task.browser_profile, { window }), 'Missing-baseline reconciliation inventory');
        if (!Array.isArray(rows)) throw new Error('Inventory did not return an array');
        const cands = rows.filter((r) => r.title === task.title).map((r) => ({ noteId: String(r.id), title: r.title }));
        if (cands.length) { this.update(id, 'needs_review', { last_error: 'No pre-submit baseline is available and title-matching notes exist; link the exact note ID' }, 'missing_baseline_candidates', { candidates: cands }, guards); return { ok: false, taskId: id, state: 'needs_review', candidates: cands, message: 'A title match cannot establish which note belongs to this attempt; reconcile or link the exact note ID' }; }
        if (!absent) { this.update(id, 'needs_review', { last_error: 'No pre-submit baseline is available; inspect the account and active composer before confirming absence' }, 'missing_baseline_unresolved', { inventoryRead: true, titleMatches: 0 }, guards); return { ok: false, taskId: id, state: 'needs_review', message: 'Missing baseline requires explicit inspected absence or an exact existing note ID' }; }
      }
    } else if ((task.baseline_ids ?? []).includes(noteId)) throw new Error('This note existed before the attempted publication');
    if (noteId) {
      if (absent) throw new Error('A candidate note exists; reconcile it before considering another submission');
      const done = await this.completeReadback(task, noteId, pub, { window });
      if (done.state === 'verified') releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, 'Same-note platform readback matched the frozen task');
      return done;
    }
    if (absent) {
      if (!String(reason ?? '').trim()) throw new Error('--absent requires --reason describing confirmation that no note or active composer remains');
      this.update(id, 'failed', { last_error: `Operator confirmed absent: ${reason}` }, 'absence_confirmed', { reason }, guards);
      releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, reason);
      return { ok: true, taskId: id, state: 'failed', retryRequiresAuthorization: true };
    }
    this.update(id, 'needs_review', { last_error: 'No matching note observed; this does not prove the submission was absent' }, 'reconciled_unresolved', {}, guards);
    return { ok: false, taskId: id, state: 'needs_review', message: 'No matching note observed; inspect the account and active composer before retrying' };
  }
  handoff(id) {
    const { task, events } = this.show(id), pub = stagedPublication(task, events);
    return { ok: true, taskId: id, fingerprint: task.fingerprint, revision: reviewRevision(task), account: task.account, accountUserId: task.account_user_id, browserProfile: task.browser_profile, title: task.title, body: task.body, topics: task.topics, images: task.images, video: task.video, cover: task.cover, phase: task.phase, phaseAt: task.phase_at, status: task.state, submitted: task.platform_note_id ? true : (task.write_started_at ? null : false), evidence: { platformNoteId: task.platform_note_id, verification: task.verification, phase: task.phase, source: 'local-task', composerReuse: 'requires-live-inspection', ...(pub?.cover ? { coverStage: pub.cover } : {}) }, next: (task.kind === 'edit' && task.cover && pub?.cover?.preCoverSource) ? `Inspect the cover on this same note and keep the saved video. Read back with xhs-ops reconcile ${id} before another submission. Without recorded selected-cover source evidence, the cover remains needs_review.` : `After completing this exact package manually, link its note ID with xhs-ops link-existing ${id} --note-id NOTE_ID --reason TEXT.` };
  }
  async linkExisting(id, { noteId, reason, coverEvidence = null, window } = {}) {
    checkNoteId(noteId); if (!String(reason || '').trim()) throw new Error('A reason describing the manual publication or existing-note match is required');
    const { task, events } = this.show(id);
    if (['cancelled', 'superseded'].includes(task.state)) throw new Error('A cancelled or superseded task cannot be linked; select the intended active task');
    if (activeProcess(task.runner_pid) || activeProcess(task.adapter_pid)) throw new Error('The task worker or browser writer is still running');
    if (task.kind === 'edit' && task.source_note_id !== noteId) throw new Error('An edit must link the original note ID');
    if (task.platform_note_id && task.platform_note_id !== noteId) throw new Error('This task is already linked to a different platform note');
    if (task.kind === 'publish' && (task.baseline_ids || []).includes(noteId)) throw new Error('This note existed before the attempted publication');
    const a = this.frozenAccount(task), resv = `manual_link_${randomUUID().replaceAll('-', '')}`;
    this.withDatabase((db) => transaction(db, () => {
      if (reviewRevision(rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(id))) !== reviewRevision(task)) throw new Error('Task changed before manual linkage; inspect the current task');
      db.prepare("UPDATE tasks SET state='needs_review',phase=?,phase_at=?,updated_at=? WHERE id=?").run(resv, now(), now(), id);
      addEvent(db, id, 'manual_link_reserved', { noteId, reservation: resv, previousState: task.state });
    }));
    try {
      await verifiedIdentity(a, { window });
      const pub = stagedPublication(task, events), row = rowOf(resultData(await readNote(noteId, task.browser_profile, noteTypeOf(task), { coverHash: Boolean(coverEvidence), window }), 'Manual publication readback'));
      const v = compareReadback({ ...task, platform_note_id: noteId }, row, pub);
      if (!v.checks.noteId || !v.checks.title || !v.checks.body || !v.checks.topics) throw new Error('The specified note does not match this account task’s frozen title, body and native topics');
      this.withDatabase((db) => addEvent(db, id, 'manual_publication_claimed', { noteId, reason: String(reason).trim(), source: 'operator', verifiedByReadback: false }));
      const cur = this.withDatabase((db) => db.prepare('SELECT state,phase FROM tasks WHERE id=?').get(id));
      if (cur.state !== 'needs_review' || cur.phase !== resv) throw new Error('Manual linkage reservation changed; inspect the current task');
      const done = await this.completeReadback(task, noteId, pub, { reservation: resv, coverEvidence, observedNote: row, window });
      if (done.state === 'verified') releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, 'Manually identified note matched by same-note platform readback');
      return { ...done, source: 'manual-link', publishedByThisCall: false };
    } catch (e) {
      this.withDatabase((db) => transaction(db, () => {
        if (db.prepare("UPDATE tasks SET state=?,phase=?,phase_at=?,updated_at=? WHERE id=? AND state='needs_review' AND phase=?").run(task.state, task.phase ?? null, task.phase_at ?? null, now(), id, resv).changes) addEvent(db, id, 'manual_link_failed', { error: e.message, reservation: resv });
      }));
      throw e;
    }
  }
  async coverEvidence(id, { noteId, platformCover } = {}) {
    noteId = checkNoteId(noteId); const { task } = this.show(id);
    if (['cancelled', 'superseded'].includes(task.state)) throw new Error('Select an active task for cover evidence');
    if ((task.kind === 'edit' && task.source_note_id !== noteId) || (task.platform_note_id && task.platform_note_id !== noteId)) throw new Error('Cover evidence must use the exact original note');
    const a = this.frozenAccount(task); await verifiedIdentity(a);
    const row = rowOf(resultData(await readNote(noteId, a.profile, 'video', { coverHash: true }), 'Cover evidence readback'));
    if (!row.coverContent?.sha256 || row.coverContent.bytes <= 0) throw new Error('Bound browser could not produce current cover bytes');
    const v = compareReadback({ ...task, platform_note_id: noteId }, row);
    if (!v.checks.noteId || !v.checks.title || !v.checks.body || !v.checks.topics) throw new Error('Cover evidence note does not match the frozen task');
    return createCoverEvidence({ ...task, platform_note_id: noteId }, row, platformCover);
  }
  async supersede(id, { replacementId, reason } = {}) {
    if (!replacementId || replacementId === id || !String(reason || '').trim()) throw new Error('An exact replacement task and supersession reason are required');
    const { task } = this.show(id), { task: rep } = this.show(replacementId);
    if (!['draft', 'queued', 'paused', 'failed', 'submitted', 'needs_review', 'superseded'].includes(task.state)) throw new Error('Active or verified tasks cannot be superseded');
    if ([task.runner_pid, task.adapter_pid, rep.runner_pid, rep.adapter_pid].some(activeProcess)) throw new Error('A task worker or browser writer is still running');
    const noteId = task.platform_note_id || task.source_note_id;
    if (!noteId || rep.platform_note_id !== noteId || rep.account_user_id !== task.account_user_id || rep.browser_profile !== task.browser_profile || rep.state !== 'verified' || rep.verification?.matched !== true || rep.readback?.noteId !== noteId) throw new Error('Supersession requires a verified replacement for the same account and exact note');
    const a = this.frozenAccount(task); this.frozenAccount(rep); await verifiedIdentity(a);
    if (!unchangedNote(rep.readback, rowOf(resultData(await readNote(noteId, a.profile, noteTypeOf(rep)), 'Replacement note readback')))) throw new Error('The replacement note changed or its saved readback is incomplete; reconcile it first');
    this.withDatabase((db) => transaction(db, () => {
      if (reviewRevision(rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(id))) !== reviewRevision(task) || reviewRevision(rowToTask(db.prepare('SELECT * FROM tasks WHERE id=?').get(replacementId))) !== reviewRevision(rep)) throw new Error('Task changed during supersession; inspect the current tasks');
      if (task.state === 'superseded') {
        const prev = db.prepare("SELECT payload_json FROM events WHERE task_id=? AND event='superseded' ORDER BY id DESC LIMIT 1").get(id);
        if (JSON.parse(prev?.payload_json || '{}').replacementId !== replacementId) throw new Error('This task has a different recorded replacement');
      } else { db.prepare("UPDATE tasks SET state='superseded',updated_at=? WHERE id=?").run(now(), id); addEvent(db, id, 'superseded', { replacementId, replacementFingerprint: rep.fingerprint, noteId, reason: String(reason).trim(), previousState: task.state, verified: false, currentNoteReadAt: now() }); }
    }));
    releaseOwnerSafe(this.root, { account_user_id: a.userId, browser_profile: a.profile }, id, `Exact note is owned by verified replacement ${replacementId}; original task is superseded, not verified`);
    return { ok: true, taskId: id, state: 'superseded', replacementId, platformNoteId: noteId, verified: false, publishedByThisCall: false };
  }
  async collect(alias, limit = 120, { window } = {}) {
    const a = getAccount(alias); await verifiedIdentity(a, { window });
    const rows = resultData(await readMetrics(limit, a.profile, { window }), 'Metrics');
    if (!Array.isArray(rows)) throw new Error('Metrics did not return an array');
    const capturedAt = now();
    const cur = this.withDatabase((db) => rows.map((row) => ({ row, task: db.prepare('SELECT id,fingerprint,state FROM tasks WHERE account_user_id=? AND (platform_note_id=? OR source_note_id=?) AND (write_started_at IS NOT NULL OR platform_note_id IS NOT NULL) ORDER BY updated_at DESC LIMIT 1').get(a.userId, String(row.id), String(row.id)) })));
    this.withDatabase((db) => transaction(db, () => {
      const f = ['note_id', 'account', 'account_user_id', 'title', 'published_at', 'views', 'likes', 'collects', 'comments', 'shares', 'avg_view_time', 'rise_fans', 'top_source', 'top_source_pct', 'top_interest', 'top_interest_pct', 'url', 'captured_at'];
      const st = db.prepare(`INSERT INTO metrics(${f.join(',')}) VALUES(${f.map(() => '?').join(',')}) ON CONFLICT(note_id) DO UPDATE SET ${f.slice(1).map((k) => `${k}=excluded.${k}`).join(',')}`);
      const ob = db.prepare(`INSERT INTO metric_observations(${f.slice(0, -1).join(',')},content_revision,captured_at,source) VALUES(${f.map(() => '?').join(',')},?,'collection')`);
      for (const { row, task } of cur) {
        const vals = [String(row.id), alias, a.userId, String(row.title ?? ''), String(row.published_at ?? row.date ?? ''), row.views ?? null, row.likes ?? null, row.collects ?? null, row.comments ?? null, row.shares ?? null, row.avg_view_time ?? null, row.rise_fans ?? null, row.top_source ?? null, row.top_source_pct ?? null, row.top_interest ?? null, row.top_interest_pct ?? null, row.url ?? null];
        st.run(...vals, capturedAt); ob.run(...vals, task?.state === 'verified' ? task.fingerprint : null, capturedAt);
      }
    }));
    return { ok: true, account: alias, capturedAt, notes: rows.length };
  }
  metricsHistory({ account, noteId, limit = 50 } = {}) {
    if (!account && !noteId) throw new Error('Metric history requires an account or note ID');
    if (noteId) checkNoteId(noteId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('History limit must be 1–1000');
    return this.withReadDatabase((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metric_observations'").get()) return { ok: true, account: account ?? null, noteId: noteId ?? null, observations: [], message: 'History is unavailable until the next explicit state migration or metrics collection' };
      const where = [], params = [];
      if (account) { where.push('account=?'); params.push(account); }
      if (noteId) { where.push('note_id=?'); params.push(noteId); }
      const rows = db.prepare(`SELECT * FROM metric_observations WHERE ${where.join(' AND ')} ORDER BY captured_at DESC LIMIT ?`).all(...params, limit);
      return { ok: true, account: account ?? null, noteId: noteId ?? null, observations: rows, coverage: { requested: rows.length, captured: rows.length, legacyLatest: rows.filter((r) => r.source === 'legacy-latest').length, missingIdentity: rows.filter((r) => !r.account_user_id).length, fields: Object.fromEntries(['views', 'likes', 'collects', 'comments', 'shares'].map((f) => [f, { observed: rows.filter((r) => r[f] != null).length, missing: rows.filter((r) => r[f] == null).length }])) } };
    }, { ok: true, account: account ?? null, noteId: noteId ?? null, observations: [] });
  }
  report({ account, limit = 50 } = {}) {
    return this.withDatabase((db) => {
      const w = account ? ' WHERE account=?' : '', p = account ? [account] : [];
      return { ok: true, generatedAt: now(), counts: db.prepare(`SELECT state,COUNT(*) AS count FROM tasks${w} GROUP BY state`).all(...p), tasks: db.prepare(`SELECT id,account,kind,title,state,platform_note_id,last_error FROM tasks${w} ORDER BY updated_at DESC LIMIT ?`).all(...p, limit), metrics: db.prepare(`SELECT * FROM metrics${w} ORDER BY captured_at DESC LIMIT ?`).all(...p, limit), metricObservations: db.prepare(`SELECT * FROM metric_observations${w} ORDER BY captured_at DESC LIMIT ?`).all(...p, limit) };
    });
  }
  _evaluateLocalGovernance(account, gov, { actionKind = 'publish_new', seriesId = '', nowMs = Date.now() } = {}) {
    const today = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
    const ctx = this.withReadDatabase((db) => ({
      pubRows: db.prepare("SELECT updated_at FROM tasks WHERE account_user_id=? AND kind='publish' AND state='verified' ORDER BY updated_at DESC LIMIT 60").all(account.userId),
      editRows: db.prepare("SELECT updated_at FROM tasks WHERE account_user_id=? AND kind='edit' AND state='verified' ORDER BY updated_at DESC LIMIT 60").all(account.userId),
      metRows: (() => { try { return db.prepare('SELECT note_id,published_at,views,likes,collects,comments FROM metrics WHERE account_user_id=? ORDER BY published_at DESC LIMIT 60').all(account.userId); } catch { return []; } })(),
    }), { pubRows: [], editRows: [], metRows: [] });
    let todayPub = 0, latestPubMs = null;
    for (const r of ctx.pubRows) { const ms = Date.parse(String(r.updated_at || '')); if (Number.isFinite(ms)) { if (new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) === today) todayPub += 1; if (latestPubMs === null || ms > latestPubMs) latestPubMs = ms; } }
    return evaluateGovernancePreflight({ accountConfig: gov, actionKind, ledgerDoc: { rows: ctx.editRows.map((r) => ({ upgraded_at: r.updated_at })) }, metricsDoc: ctx.metRows.length ? { rows: ctx.metRows } : null, localLedgerTodayCount: todayPub, latestPublishedMs: latestPubMs, candidateSeriesId: seriesId, nowMs });
  }
  governancePresets() { return { ok: true, presets: listGovernancePresets() }; }
  governanceShow(alias, { nowMs = Date.now() } = {}) { const a = getAccount(alias), g = this.withReadDatabase((db) => getStoredGovernancePolicy(db, { account: a.alias, accountUserId: a.userId }), null); return { ok: true, account: a.alias, accountUserId: a.userId, configured: Boolean(g), governance: g || buildGovernancePreset('unrestricted', { nowMs }) }; }
  governanceSet(alias, { preset = '', policy = null, cooldownDays = 7, allowActions = [], reason = '', nowMs = Date.now() } = {}) {
    const a = getAccount(alias), next = policy && typeof policy === 'object' ? policy : buildGovernancePreset(preset || 'steady_healthy', { nowMs, cooldownDays, allowActions, reason });
    return { ok: true, account: a.alias, accountUserId: a.userId, governance: this.withDatabase((db) => saveStoredGovernancePolicy(db, { account: a.alias, accountUserId: a.userId, governance: next })) };
  }
  governanceCooldown(alias, { days = 7, reason = '', allowActions = [], nowMs = Date.now() } = {}) {
    const a = getAccount(alias);
    return { ok: true, account: a.alias, accountUserId: a.userId, governance: this.withDatabase((db) => activateCooldownForAccount(db, { account: a.alias, accountUserId: a.userId, days: Number(days) || 7, reason, allowActions, nowMs })) };
  }
  governanceAudit(alias, { actionKind = 'publish_new', seriesId = '', nowMs = Date.now() } = {}) {
    const a = getAccount(alias), g = this.withReadDatabase((db) => getStoredGovernancePolicy(db, { account: a.alias, accountUserId: a.userId }), null);
    return { ok: true, account: a.alias, configured: Boolean(g), actionKind, evaluation: this._evaluateLocalGovernance(a, g || buildGovernancePreset('unrestricted', { nowMs }), { actionKind, seriesId, nowMs }) };
  }
}
