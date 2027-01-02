import * as path from 'node:path';
import { listAccounts, stateRoot } from './config.mjs';
import { collectEligibleDomainNotes, inferDomainFromChineseHint, loadTaxonomyForAccount, readJsonFileSafe, resolveAccountIdentity } from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

const stateFilePath = (alias, explicit) => explicit ? path.resolve(explicit) : path.join(stateRoot(), 'taxonomy-state', `${alias}-boards.json`);

export async function runBoardSyncForAccount(controller, accountInput, options = {}) {
  const ident = resolveAccountIdentity(accountInput);
  if (!ident.bound && !options.dryRun) return { accountId: ident.accountId, alias: ident.alias, ok: false, skipped: `No bound account in rednote-steward for ${ident.alias}` };
  const lockPath = path.join(stateRoot(), 'locks', `board-sync-${ident.alias.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  return withKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 30_000, ownerTag: `board_sync:${ident.alias}` }, async () => {
    const tax = await loadTaxonomyForAccount(ident.accountId, ident.alias, { taxonomyPath: options.taxonomyPath });
    const statePath = stateFilePath(ident.alias, options.stateFile);
    const stateDoc = (await readJsonFileSafe(statePath, null)) || { schema: 'rednote.board_sync.state.v1', account_id: ident.accountId, alias: ident.alias, uid: ident.userId, updated_at: '', domain_boards: {}, assigned_notes: {}, personal_private_boards: [] };
    stateDoc.domain_boards ||= {}; stateDoc.assigned_notes ||= {};
    const saveState = async () => { stateDoc.updated_at = new Date().toISOString(); await atomicWriteJsonFile(statePath, stateDoc); };
    const assignNote = String(options.assignNote || '').trim().toLowerCase(), seriesId = String(options.seriesId || '').trim(), domainIdOpt = String(options.domainId || '').trim();
    const delayMs = Math.max(300, Number(options.delayMs) || 1100), maxNotes = Math.max(1, Number(options.maxNotes) || 200), perBoardSeed = Math.max(0, Number(options.perBoardSeed) || 0), windowMode = options.window || 'background';
    const collect = () => collectEligibleDomainNotes({ accountId: ident.accountId, alias: ident.alias, tax, controller, ledgerPath: options.ledgerPath, stateDir: options.stateDir });
    const pickDom = (desired) => domainIdOpt || desired.noteToDomain.get(assignNote) || tax.inferDomainFromTopicOrSeries('', seriesId) || inferDomainFromChineseHint(ident.accountId, options.noteTitle || '', seriesId);

    if (options.dryRun) {
      const desired = await collect();
      return { ok: true, kind: 'board_sync', dryRun: true, accountId: ident.accountId, alias: ident.alias, domainCount: tax.domains.length, eligibleNotes: desired.noteToDomain.size, ...(assignNote ? { assignNote, mappedDomain: pickDom(desired) } : {}) };
    }
    if (options.status && !options.ensureBoards && !options.backfill && !assignNote && !options.reorderTouch) {
      const liveBoards = (await controller.boardsList(ident.alias, { window: windowMode }))?.boards || [];
      const desired = await collect();
      return { ok: true, kind: 'board_sync', accountId: ident.accountId, alias: ident.alias, liveBoardCount: liveBoards.length, publicBoards: liveBoards.filter((b) => Number(b.privacy || 0) === 0), privateBoards: liveBoards.filter((b) => Number(b.privacy || 0) === 1), trackedAssignedNotes: Object.keys(stateDoc.assigned_notes).length, totalEligibleNotes: desired.noteToDomain.size };
    }
    let liveBoards = [];
    if (options.ensureBoards || options.backfill || (assignNote && tax.domains.some((d) => !stateDoc.domain_boards[d.domain_id]?.board_id))) {
      const ensured = await controller.boardsEnsure(ident.alias, {
        specs: tax.domains.map((d) => ({ key: d.domain_id, domainId: d.domain_id, boardId: stateDoc.domain_boards[d.domain_id]?.board_id || '', title: d.xhs_board_title, desc: d.xhs_board_desc, privacy: 'public', order: Number(d.xhs_board_order || 99) })),
        privatizeUnlisted: true, deleteEmptyUnlisted: Boolean(options.deleteEmptyUnlisted), window: windowMode,
      });
      liveBoards = ensured?.boards || [];
      for (const item of (ensured?.ensured || [])) {
        const d = tax.domains.find((x) => x.domain_id === item.key || x.xhs_board_title === item.title);
        if (d && item.boardId) stateDoc.domain_boards[d.domain_id] = { domain_id: d.domain_id, board_id: item.boardId, xhs_board_order: d.xhs_board_order, xhs_board_title: d.xhs_board_title, xhs_board_desc: d.xhs_board_desc };
      }
      await saveState();
    }
    const desired = await collect();
    if (assignNote) {
      const domId = pickDom(desired), bRec = domId ? stateDoc.domain_boards[domId] : null;
      if (!bRec?.board_id) return { ok: false, kind: 'board_sync', accountId: ident.accountId, noteId: assignNote, error: `No mapped domain board for series=${seriesId} domain=${domainIdOpt}` };
      const res = await controller.boardsAssign(ident.alias, { board: bRec.board_id, notes: [assignNote], delayMs, window: windowMode });
      if ((res?.assigned || []).includes(assignNote)) { stateDoc.assigned_notes[assignNote] = bRec.board_id; await saveState(); }
      return { ok: res?.ok !== false, kind: 'board_sync', accountId: ident.accountId, alias: ident.alias, assignedNote: assignNote, domainId: domId, boardId: bRec.board_id, boardTitle: bRec.xhs_board_title, rateLimited: res?.rateLimited || null };
    }
    let addedCount = 0, rateLimited = null;
    if (options.backfill) {
      if (!liveBoards.length) liveBoards = (await controller.boardsList(ident.alias, { window: windowMode }))?.boards || [];
      for (const d of tax.domains) {
        const bId = stateDoc.domain_boards[d.domain_id]?.board_id;
        if (!bId) continue;
        const liveB = liveBoards.find((x) => x.id === bId);
        const tracked = Object.values(stateDoc.assigned_notes).filter((v) => v === bId).length;
        if (liveB && Number(liveB.total || 0) > tracked) for (const rnid of ((await controller.boardsNotes(ident.alias, { board: bId, window: windowMode }))?.noteIds || [])) stateDoc.assigned_notes[String(rnid).toLowerCase()] = bId;
      }
      let budget = maxNotes;
      for (const d of [...tax.domains].sort((a, b) => Number(b.xhs_board_order || 99) - Number(a.xhs_board_order || 99))) {
        if (budget <= 0 || rateLimited) break;
        const bId = stateDoc.domain_boards[d.domain_id]?.board_id;
        if (!bId) continue;
        const all = desired.byDomain.get(d.domain_id) || [];
        const assignedHere = all.filter((n) => stateDoc.assigned_notes[n.noteId] === bId).length;
        let pending = all.filter((n) => stateDoc.assigned_notes[n.noteId] !== bId && stateDoc.assigned_notes[n.noteId] !== 'unavailable_on_platform');
        if (perBoardSeed > 0) pending = pending.slice(0, Math.max(0, perBoardSeed - assignedHere));
        const batch = pending.slice(0, budget).map((n) => n.noteId);
        if (!batch.length) continue;
        const res = await controller.boardsAssign(ident.alias, { board: bId, notes: batch, delayMs, window: windowMode });
        for (const nid of (res?.assigned || [])) { stateDoc.assigned_notes[String(nid).toLowerCase()] = bId; addedCount += 1; budget -= 1; }
        for (const sk of (res?.skipped || [])) if (sk?.noteId) stateDoc.assigned_notes[String(sk.noteId).toLowerCase()] = 'unavailable_on_platform';
        await saveState();
        if (res?.rateLimited) { rateLimited = res.rateLimited; break; }
      }
    }
    if (options.reorderTouch) {
      const order = tax.domains.map((d) => stateDoc.domain_boards[d.domain_id]?.board_id).filter(Boolean);
      if (order.length) liveBoards = (await controller.boardsReorder(ident.alias, { order, window: windowMode }))?.boards || liveBoards;
    }
    let remainingUnassigned = 0;
    for (const [did, arr] of desired.byDomain.entries()) {
      const bId = stateDoc.domain_boards[did]?.board_id;
      for (const n of arr) if (stateDoc.assigned_notes[n.noteId] !== bId && stateDoc.assigned_notes[n.noteId] !== 'unavailable_on_platform') remainingUnassigned += 1;
    }
    await saveState();
    return { ok: !rateLimited, kind: 'board_sync', accountId: ident.accountId, alias: ident.alias, addedCount, remainingUnassigned, rateLimited };
  });
}

export async function runBoardSync(controller, options = {}) {
  const raw = String(options.account || 'all').trim();
  const targets = raw === 'all' ? listAccounts().map((a) => a.alias) : raw.split(',').map((s) => s.trim()).filter(Boolean);
  const runOnce = async (override = {}) => {
    const results = [];
    for (const t of targets) results.push(await runBoardSyncForAccount(controller, t, { ...options, ...override }));
    return { ok: results.every((r) => r.ok !== false), kind: 'board_sync', results };
  };
  if (!options.continuous) return runOnce();
  let last = null;
  for (let i = 0; i < Number(options.maxCycles || 50); i += 1) {
    last = await runOnce({ reorderTouch: false });
    const hitRate = last.results.some((r) => r.rateLimited);
    if (!last.results.reduce((s, r) => s + Number(r.remainingUnassigned || 0), 0) && !hitRate) { await runOnce({ ensureBoards: false, backfill: false, reorderTouch: true }); break; }
    await new Promise((r) => setTimeout(r, hitRate ? 240_000 : 10_000));
  }
  return last;
}
