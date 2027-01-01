/**
 * Public Profile Boards Taxonomy Sync (`board_sync`, SSOT Rev 1.3 M-WP4).
 *
 * Maps a declarative topic-domain taxonomy (`assets/topic-domains.v1.json` or `--taxonomy`)
 * + `rednote-steward` SQLite catalog + optional local runtime ledger to Xiaohongshu Public
 * Profile Albums/Boards, with zero reverse dependency on `opl-ops-content-matrix`.
 */
import * as path from 'node:path';
import { listAccounts, stateRoot } from './config.mjs';
import {
  collectEligibleDomainNotes,
  inferDomainFromChineseHint,
  loadTaxonomyForAccount,
  readJsonFileSafe,
  resolveAccountIdentity,
} from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

function defaultBoardStatePath(alias, stateFile = null) {
  if (stateFile) return path.resolve(stateFile);
  return path.join(stateRoot(), 'taxonomy-state', `${alias}-boards.json`);
}

export async function runBoardSyncForAccount(controller, accountInput, options = {}) {
  const ident = resolveAccountIdentity(accountInput);
  if (!ident.bound && !options.dryRun) {
    return {
      accountId: ident.accountId,
      alias: ident.alias,
      ok: false,
      skipped: `No bound account in rednote-steward for ${ident.alias}`,
    };
  }
  const syncLockPath = path.join(stateRoot(), 'locks', `board-sync-${ident.alias.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  return withKernelFlock(syncLockPath, { nonBlocking: false, timeoutMs: 30_000, ownerTag: `board_sync:${ident.alias}` }, async () => {
  const tax = await loadTaxonomyForAccount(ident.accountId, ident.alias, { taxonomyPath: options.taxonomyPath });
  const statePath = defaultBoardStatePath(ident.alias, options.stateFile);
  const stateDoc = (await readJsonFileSafe(statePath, null)) || {
    schema: 'rednote.board_sync.state.v1',
    account_id: ident.accountId,
    alias: ident.alias,
    uid: ident.userId,
    updated_at: '',
    domain_boards: {},
    assigned_notes: {},
    personal_private_boards: [],
  };
  stateDoc.domain_boards = stateDoc.domain_boards || {};
  stateDoc.assigned_notes = stateDoc.assigned_notes || {};

  const assignNote = String(options.assignNote || '').trim().toLowerCase();
  const seriesId = String(options.seriesId || '').trim();
  const domainIdOpt = String(options.domainId || '').trim();
  const delayMs = Math.max(300, Number(options.delayMs) || 1100);
  const maxNotes = Math.max(1, Number(options.maxNotes) || 200);
  const perBoardSeed = Math.max(0, Number(options.perBoardSeed) || 0);
  const windowMode = options.window || 'background';

  if (options.dryRun) {
    const desired = await collectEligibleDomainNotes({
      accountId: ident.accountId,
      alias: ident.alias,
      tax,
      controller,
      ledgerPath: options.ledgerPath,
      stateDir: options.stateDir,
    });
    const mappedDomain = assignNote
      ? (domainIdOpt || desired.noteToDomain.get(assignNote) || tax.inferDomainFromTopicOrSeries('', seriesId) || inferDomainFromChineseHint(ident.accountId, options.noteTitle || '', seriesId))
      : null;
    return {
      ok: true,
      kind: 'board_sync',
      dryRun: true,
      accountId: ident.accountId,
      alias: ident.alias,
      domainCount: tax.domains.length,
      eligibleNotes: desired.noteToDomain.size,
      ...(assignNote ? { assignNote, mappedDomain } : {}),
    };
  }

  if (options.status && !options.ensureBoards && !options.backfill && !assignNote && !options.reorderTouch) {
    const listed = await controller.boardsList(ident.alias, { window: windowMode });
    const liveBoards = listed?.boards || [];
    const desired = await collectEligibleDomainNotes({
      accountId: ident.accountId,
      alias: ident.alias,
      tax,
      controller,
      ledgerPath: options.ledgerPath,
      stateDir: options.stateDir,
    });
    return {
      ok: true,
      kind: 'board_sync',
      accountId: ident.accountId,
      alias: ident.alias,
      liveBoardCount: liveBoards.length,
      publicBoards: liveBoards.filter((b) => Number(b.privacy || 0) === 0),
      privateBoards: liveBoards.filter((b) => Number(b.privacy || 0) === 1),
      trackedAssignedNotes: Object.keys(stateDoc.assigned_notes).length,
      totalEligibleNotes: desired.noteToDomain.size,
    };
  }

  let liveBoards = [];
  const missingAny = tax.domains.some((d) => !stateDoc.domain_boards?.[d.domain_id]?.board_id);
  if (options.ensureBoards || options.backfill || (assignNote && missingAny)) {
    const specs = tax.domains.map((d) => ({
      key: d.domain_id,
      domainId: d.domain_id,
      boardId: stateDoc.domain_boards?.[d.domain_id]?.board_id || '',
      title: d.xhs_board_title,
      desc: d.xhs_board_desc,
      privacy: 'public',
      order: Number(d.xhs_board_order || 99),
    }));
    const ensuredRes = await controller.boardsEnsure(ident.alias, {
      specs,
      privatizeUnlisted: true,
      deleteEmptyUnlisted: Boolean(options.deleteEmptyUnlisted),
      window: windowMode,
    });
    liveBoards = ensuredRes?.boards || [];
    for (const item of (ensuredRes?.ensured || [])) {
      const d = tax.domains.find((x) => x.domain_id === item.key || x.xhs_board_title === item.title);
      if (d && item.boardId) {
        stateDoc.domain_boards[d.domain_id] = {
          domain_id: d.domain_id,
          board_id: item.boardId,
          xhs_board_order: d.xhs_board_order,
          xhs_board_title: d.xhs_board_title,
          xhs_board_desc: d.xhs_board_desc,
        };
      }
    }
    stateDoc.updated_at = new Date().toISOString();
    await atomicWriteJsonFile(statePath, stateDoc);
  }

  if (assignNote) {
    const desired = await collectEligibleDomainNotes({
      accountId: ident.accountId,
      alias: ident.alias,
      tax,
      controller,
      ledgerPath: options.ledgerPath,
      stateDir: options.stateDir,
    });
    const domId = domainIdOpt
      || desired.noteToDomain.get(assignNote)
      || tax.inferDomainFromTopicOrSeries('', seriesId)
      || inferDomainFromChineseHint(ident.accountId, options.noteTitle || '', seriesId);
    const bRec = domId ? stateDoc.domain_boards?.[domId] : null;
    if (!bRec?.board_id) {
      return {
        ok: false,
        kind: 'board_sync',
        accountId: ident.accountId,
        noteId: assignNote,
        error: `No mapped domain board for series=${seriesId} domain=${domainIdOpt}`,
      };
    }
    const assignRes = await controller.boardsAssign(ident.alias, {
      board: bRec.board_id,
      notes: [assignNote],
      delayMs,
      window: windowMode,
    });
    if ((assignRes?.assigned || []).includes(assignNote)) {
      stateDoc.assigned_notes[assignNote] = bRec.board_id;
      stateDoc.updated_at = new Date().toISOString();
      await atomicWriteJsonFile(statePath, stateDoc);
    }
    return {
      ok: assignRes?.ok !== false,
      kind: 'board_sync',
      accountId: ident.accountId,
      alias: ident.alias,
      assignedNote: assignNote,
      domainId: domId,
      boardId: bRec.board_id,
      boardTitle: bRec.xhs_board_title,
      rateLimited: assignRes?.rateLimited || null,
    };
  }

  let addedCount = 0;
  let rateLimited = null;
  const desired = await collectEligibleDomainNotes({
    accountId: ident.accountId,
    alias: ident.alias,
    tax,
    controller,
    ledgerPath: options.ledgerPath,
    stateDir: options.stateDir,
  });

  if (options.backfill) {
    if (!liveBoards.length) {
      liveBoards = (await controller.boardsList(ident.alias, { window: windowMode }))?.boards || [];
    }
    for (const d of tax.domains) {
      const bRec = stateDoc.domain_boards?.[d.domain_id];
      if (!bRec?.board_id) continue;
      const liveB = liveBoards.find((x) => x.id === bRec.board_id);
      const tracked = Object.values(stateDoc.assigned_notes).filter((v) => v === bRec.board_id).length;
      if (liveB && Number(liveB.total || 0) > tracked) {
        const notesRes = await controller.boardsNotes(ident.alias, { board: bRec.board_id, window: windowMode });
        for (const rnid of (notesRes?.noteIds || [])) {
          stateDoc.assigned_notes[String(rnid).toLowerCase()] = bRec.board_id;
        }
      }
    }

    const domainsRev = [...tax.domains].sort((a, b) => Number(b.xhs_board_order || 99) - Number(a.xhs_board_order || 99));
    let budgetLeft = maxNotes;
    for (const d of domainsRev) {
      if (budgetLeft <= 0 || rateLimited) break;
      const bId = stateDoc.domain_boards?.[d.domain_id]?.board_id;
      if (!bId) continue;
      const allForDom = desired.byDomain.get(d.domain_id) || [];
      const assignedHere = allForDom.filter((n) => stateDoc.assigned_notes[n.noteId] === bId).length;
      let pending = allForDom.filter((n) => stateDoc.assigned_notes[n.noteId] !== bId && stateDoc.assigned_notes[n.noteId] !== 'unavailable_on_platform');
      if (perBoardSeed > 0) {
        pending = pending.slice(0, Math.max(0, perBoardSeed - assignedHere));
      }
      const batchNotes = pending.slice(0, budgetLeft).map((n) => n.noteId);
      if (!batchNotes.length) continue;

      const assignRes = await controller.boardsAssign(ident.alias, {
        board: bId,
        notes: batchNotes,
        delayMs,
        window: windowMode,
      });
      for (const nid of (assignRes?.assigned || [])) {
        stateDoc.assigned_notes[String(nid).toLowerCase()] = bId;
        addedCount += 1;
        budgetLeft -= 1;
      }
      for (const sk of (assignRes?.skipped || [])) {
        if (sk?.noteId) stateDoc.assigned_notes[String(sk.noteId).toLowerCase()] = 'unavailable_on_platform';
      }
      stateDoc.updated_at = new Date().toISOString();
      await atomicWriteJsonFile(statePath, stateDoc);
      if (assignRes?.rateLimited) {
        rateLimited = assignRes.rateLimited;
        break;
      }
    }
    stateDoc.updated_at = new Date().toISOString();
    await atomicWriteJsonFile(statePath, stateDoc);
  }

  if (options.reorderTouch) {
    const orderedIds = tax.domains
      .map((d) => stateDoc.domain_boards?.[d.domain_id]?.board_id)
      .filter(Boolean);
    if (orderedIds.length) {
      const reorderRes = await controller.boardsReorder(ident.alias, { order: orderedIds, window: windowMode });
      liveBoards = reorderRes?.boards || liveBoards;
    }
  }

  let remainingUnassigned = 0;
  for (const [did, arr] of desired.byDomain.entries()) {
    const bId = stateDoc.domain_boards?.[did]?.board_id;
    for (const n of arr) {
      const cur = stateDoc.assigned_notes?.[n.noteId];
      if (cur !== bId && cur !== 'unavailable_on_platform') remainingUnassigned += 1;
    }
  }
  stateDoc.updated_at = new Date().toISOString();
  await atomicWriteJsonFile(statePath, stateDoc);

  return {
    ok: !rateLimited,
    kind: 'board_sync',
    accountId: ident.accountId,
    alias: ident.alias,
    addedCount,
    remainingUnassigned,
    rateLimited,
  };
  });
}

export async function runBoardSync(controller, options = {}) {
  const rawAcct = String(options.account || 'all').trim();
  const targets = rawAcct === 'all'
    ? listAccounts().map((a) => a.alias)
    : rawAcct.split(',').map((s) => s.trim()).filter(Boolean);

  const runOnce = async (override = {}) => {
    const results = [];
    for (const target of targets) {
      results.push(await runBoardSyncForAccount(controller, target, { ...options, ...override }));
    }
    return { ok: results.every((r) => r.ok !== false), kind: 'board_sync', results };
  };

  if (!options.continuous) {
    return runOnce();
  }
  let lastReport = null;
  const maxCycles = Number(options.maxCycles || 50);
  for (let i = 0; i < maxCycles; i += 1) {
    lastReport = await runOnce({ reorderTouch: false });
    const anyRem = lastReport.results.reduce((s, r) => s + Number(r.remainingUnassigned || 0), 0);
    const hitRate = lastReport.results.some((r) => r.rateLimited);
    if (anyRem === 0 && !hitRate) {
      await runOnce({ ensureBoards: false, backfill: false, reorderTouch: true });
      break;
    }
    await new Promise((r) => setTimeout(r, hitRate ? 240_000 : 10_000));
  }
  return lastReport;
}
