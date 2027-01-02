#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { Controller } from './lib/controller.mjs';
import { addAccount, listAccounts, getAccount, transferAccountBinding } from './lib/config.mjs';
import { inspectPackage } from './lib/package.mjs';
import { readAccount, rowOf, runOpencli } from './lib/opencli.mjs';
import { diagnose, redactHealth } from './lib/health.mjs';
import { inspectAccountOwner } from './lib/owner.mjs';
import { createBackup, previewRestore, restoreBackup } from './lib/backup.mjs';
import { inspectMediaMetadata } from './lib/lineage.mjs';

const REPEATABLE = new Set(['keep-id', 'keep-title', 'topic']);
const STATUS_BOOL_CMDS = new Set(['setup', 'collection-sync', 'collection_sync', 'board-sync', 'board_sync']);
const BOOL_FLAGS = 'json help dry-run now all absent repair skill mcp skip-integrations skip-browser-setup uninstall browser-extension redact prepare-only apply ffprobe force allow-retry allow-cover-retry retry no-retry no-run keep-untitled no-keep-active-tasks pause-on-breakpoint no-pause-on-breakpoint parallel open no-creator-tabs no-auto-heal auto-repair-cover no-auto-repair-cover live reconcile-running reconcile-quota privatize-unlisted delete-empty-unlisted with-notes once shadow-reconcile open-profiles skip-post-hooks audit-only include-older 180d-only no-verify-live ensure-collections migrate-and-backfill backfill prune-empty-legacy continuous if-unassigned ensure-boards reorder-touch'.split(' ');
const VALUE_FLAGS = 'account account-policy accounts accounts-config action action-kinds allow-actions assign-note at authorization batch batch-size bearer-token board body boundary bundle-dir collection collection-id compliance content-type copy cover cover-evidence cover-timeout creator-name days declarations deferred-backlog delay-ms desc description domain-id episode episodes expect-account file fingerprint from-home from-task interval-sec keep-recent-hours ledger legacy-collection-id limit log maintenance-status max-delete max-notes max-seconds min-age-seconds min-interval-sec name narration note-id note-title note-type notes only-label order out out-file outbox-db output package pages path-mappings per-board-seed plan plan-file platform-cover preset privacy profile profiles-root provider queue-file reason receipt receipts receipts-file replacement-task revision runtime-dir series series-id since-hours snapshot source specs srt stage-root state-api-url state-dir state-file superseded-note-id target targets targets-file taxonomy title type user-id video images image watermark window artifact-gateway-url'.split(' ');

function parseArgs(argv, command) {
  const cmd = new Command(command || 'xhs-ops').allowUnknownOption(false).allowExcessArguments(true).helpOption(false);
  for (const f of BOOL_FLAGS) cmd.option(`--${f}`);
  cmd.option(STATUS_BOOL_CMDS.has(command) ? '--status' : '--status <value>');
  for (const r of REPEATABLE) cmd.option(`--${r} <value>`, '', (v, prev = []) => [...prev, v]);
  for (const v of VALUE_FLAGS) cmd.option(`--${v} <value>`);
  cmd.exitOverride();
  const tail = [], norm = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') { tail.push(...argv.slice(i + 1)); break; }
    norm.push(argv[i]);
  }
  cmd.parse(norm, { from: 'user' });
  const raw = cmd.optsWithGlobals(), options = {};
  for (const opt of cmd.options) {
    const src = cmd.getOptionValueSource(opt.attributeName());
    if (src && src !== 'default') options[opt.long.replace(/^--/, '')] = opt.negate ? true : raw[opt.attributeName()];
  }
  return { positionals: [...cmd.args, ...tail], options };
}

const listValues = (raw) => (raw == null ? [] : (Array.isArray(raw) ? raw : [raw])).map((v) => String(v).trim()).filter(Boolean);
const listIds = (raw) => listValues(raw).flatMap((v) => v.split(',').map((p) => p.trim()).filter(Boolean));
const integer = (val, fb, max = 10000) => {
  if (val == null) return fb;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`Expected an integer between 1 and ${max}`);
  return n;
};
const reqVal = (v, usage) => { if (!v) throw new Error(`Usage: xhs-ops ${usage}`); return v; };
async function jsonOpt(val, label, fb) {
  if (val == null) return fb;
  try { return JSON.parse(val); } catch {}
  try { return JSON.parse(await fs.readFile(path.resolve(val), 'utf8')); } catch (e) { throw new Error(`${label} must be JSON or a readable JSON file: ${e.message}`); }
}

const HELP = `RedNote Steward — Xiaohongshu publishing and account operations

Usage: xhs-ops <command> [options] (all commands return JSON)
Setup & Status: setup | installation status --json | init | doctor [--account A] [--redact] | opencli <args...> | backup --out DIR | restore DIR [--apply] | media-info FILE [--ffprobe] | report [--account A]
Accounts & Profiles: account list|status|add|auto-bind|probe|takeover | browser-profiles ensure [--accounts a,b] [--open] [--no-creator-tabs] | profile show --account A
Read & Catalog: inventory | note ID | collect | metrics-history | creator-metrics | catalog [list|sync|set|consolidate|receipts|series|policy|cursor|inspection]
Packages & Queue: inspect | preflight [--compliance ...] | ingest | ingest-batch | approve | approve-batch | repair-cover | plan | checkpoint | review | show | heal [--live] | run [--parallel] | run-parallel | prepare | run-batch | cancel | pause | resume | reconcile | handoff | link-existing | cover-evidence | supersede
Ops & Governance: daemon [--provider local-queue|matrix-http] | drafts audit|prune | boards list|notes|ensure|assign|reorder | collections list|notes|ensure|assign|remove|delete|sort | comments mentions|verify|reply | patient-comments audit|diagnose-note|validate-plan|apply | original audit|declare | original-backfill | collection-sync | board-sync | governance presets|show|set|cooldown|audit
XHS_OPS_HOME selects the private data directory (default ~/.local/share/rednote-steward).
`;

export async function main(argv = process.argv.slice(2)) {
  const [command = 'help', ...rest] = argv;
  if (command === 'opencli' || (command === 'browser' && rest[0] !== 'ensure')) {
    const r = await runOpencli(command === 'browser' ? ['browser', ...rest] : rest, { timeoutMs: 1_200_000 });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.exitCode === 0 ? 0 : 1; return;
  }
  if (command === '--version' || command === 'version') {
    process.stdout.write(`${JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version}\n`); return;
  }
  const { positionals: pos, options: opt } = parseArgs(rest, command);
  if (command === 'help' || command === '--help' || opt.help) { process.stdout.write(HELP); return; }
  if (command === 'installation') {
    if ((pos[0] || 'status') !== 'status' || pos.length > 1 || Object.keys(opt).some((k) => k !== 'json')) throw new Error('Usage: xhs-ops installation status --json');
    const result = await (await import('./lib/installation.mjs')).installationStatus();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); return result;
  }
  const ctrl = new Controller();
  const win = opt.window, bg = win || 'background', fg = win || 'foreground';
  const runBatchLike = (batchId) => ctrl.executeBatch({ account: opt.account, batchId, limit: integer(opt.limit, 10, 1000), window: win, coverTimeout: opt['cover-timeout'], pauseOnBreakpoint: !opt['no-pause-on-breakpoint'] });
  const runParallel = () => {
    const sec = opt['min-interval-sec'] != null ? Number(opt['min-interval-sec']) : 48;
    if (!Number.isFinite(sec) || sec < 0 || sec > 3600) throw new Error('--min-interval-sec must be between 0 and 3600');
    return ctrl.executeParallel({ accounts: opt.accounts ? listIds(opt.accounts) : (opt.account ? listIds(opt.account) : null), batchId: opt.batch || null, limitPerAccount: integer(opt.limit, 25, 1000), minIntervalMs: Math.round(sec * 1000), autoHealBlockers: !opt['no-auto-heal'], autoRepairCover: !opt['no-auto-repair-cover'], window: win, coverTimeout: opt['cover-timeout'], pauseOnBreakpoint: !opt['no-pause-on-breakpoint'] });
  };

  let result;
  switch (command) {
    case 'setup': result = await (await import('./setup.mjs')).setup(opt); break;
    case 'init': result = ctrl.init(); break;
    case 'doctor': { const r = await diagnose({ accountAlias: opt.account }); result = opt.redact ? redactHealth(r) : r; break; }
    case 'account': {
      const [sub = 'list', alias] = pos;
      if (sub === 'list') result = { ok: true, accounts: listAccounts() };
      else if (sub === 'status') result = { ok: true, accounts: (alias ? [getAccount(alias)] : listAccounts()).map((a) => ({ ...a, owner: inspectAccountOwner(a) })) };
      else if (sub === 'takeover') {
        const ex = listAccounts().find((a) => a.alias === alias);
        result = { ok: true, ...transferAccountBinding({ alias, userId: opt['user-id'] ?? ex?.userId, profile: opt.profile ?? ex?.profile, name: opt.name ?? ex?.name ?? '' }, { fromHome: reqVal(opt['from-home'], 'account takeover ALIAS --from-home DIRECTORY --reason TEXT'), reason: reqVal(opt.reason, 'account takeover ALIAS --from-home DIRECTORY --reason TEXT') }) };
      } else if (sub === 'add') result = { ok: true, account: addAccount({ alias, userId: opt['user-id'], profile: opt.profile, name: opt.name }) };
      else if (sub === 'auto-bind') result = await ctrl.accountAutoBind({ specs: await jsonOpt(opt.specs, '--specs', []), window: bg });
      else if (sub === 'probe' || sub === 'discover') {
        const profile = reqVal(opt.profile, 'account probe --profile PROFILE'), res = await readAccount(profile, { window: win }), identity = rowOf(res.json);
        result = { ok: res.exitCode === 0 && identity?.logged_in === true && Boolean(identity.userId), profile, identity, error: res.exitCode === 0 ? undefined : res.stderr.trim() };
      } else throw new Error(`Unknown account command: ${sub}`);
      break;
    }
    case 'browser-profiles':
    case 'browser':
      if ((pos[0] || 'ensure') !== 'ensure') throw new Error(`Unknown browser-profiles command: ${pos[0]}`);
      result = ctrl.browserEnsure({ slots: opt.accounts ? listIds(opt.accounts) : (opt.account ? listIds(opt.account) : null), ...(opt['profiles-root'] ? { profilesRoot: path.resolve(opt['profiles-root']) } : {}), open: Boolean(opt.open), creatorTabs: !opt['no-creator-tabs'] });
      break;
    case 'inventory': result = await ctrl.inventory(reqVal(opt.account, 'inventory --account ALIAS'), integer(opt.limit, 100), { window: win }); break;
    case 'note': result = await ctrl.note(reqVal(opt.account, 'note NOTE_ID --account ALIAS'), reqVal(pos[0], 'note NOTE_ID --account ALIAS'), opt['note-type'] || 'normal', { window: win }); break;
    case 'inspect': result = { ok: true, package: await inspectPackage(reqVal(pos[0], 'inspect PACKAGE')) }; break;
    case 'preflight': result = await ctrl.preflight(reqVal(pos[0], 'preflight PACKAGE'), { compliance: opt.compliance || 'general' }); break;
    case 'ingest': result = await ctrl.ingest(reqVal(pos[0], 'ingest PACKAGE'), { dryRun: Boolean(opt['dry-run']), batchId: opt.batch, allowCoverRetry: Boolean(opt['allow-retry'] || opt['allow-cover-retry']), compliance: opt.compliance }); break;
    case 'ingest-batch':
      if (!pos.length) throw new Error('Usage: xhs-ops ingest-batch PACKAGE...');
      result = await ctrl.ingestBatch(pos, { batchId: opt.batch, dryRun: Boolean(opt['dry-run']), allowCoverRetry: Boolean(opt['allow-retry'] || opt['allow-cover-retry']), compliance: opt.compliance }); break;
    case 'approve':
    case 'authorize': result = ctrl.approve(reqVal(pos[0], 'approve TASK_ID'), { at: opt.now ? new Date().toISOString() : opt.at, authorization: opt.authorization, fingerprint: opt.fingerprint, revision: opt.revision, force: Boolean(opt.force) }); break;
    case 'approve-batch': result = ctrl.approveBatch(reqVal(pos[0], 'approve-batch BATCH_ID'), { at: opt.now ? new Date().toISOString() : opt.at, authorization: opt.authorization, force: Boolean(opt.force) }); break;
    case 'repair-cover':
      if (opt.video || opt.images || opt.image) throw new Error('repair-cover is cover-only and never accepts video or images');
      result = await ctrl.repairCover({ packagePath: opt.package || null, fromTask: opt['from-task'] || null, account: opt.account || null, noteId: opt['note-id'] || pos[0] || null, cover: opt.cover || null, title: opt.title ?? null, body: opt.body ?? null, topics: opt.topic != null ? listValues(opt.topic) : null, declarations: await jsonOpt(opt.declarations, '--declarations', null), batchId: opt.batch || null, force: Boolean(opt.force), allowRetry: !opt['no-retry'], dryRun: Boolean(opt['dry-run']), run: !opt['no-run'], window: win, coverTimeout: opt['cover-timeout'] }); break;
    case 'plan': result = ctrl.plan({ account: opt.account, batchId: opt.batch, all: Boolean(opt.all) }); break;
    case 'checkpoint': result = ctrl.checkpoint({ account: opt.account || null, batchId: opt.batch || null }); break;
    case 'review': result = await ctrl.review({ taskId: pos[0], account: opt.account, fingerprint: opt.fingerprint, revision: opt.revision }); break;
    case 'show': result = ctrl.show(reqVal(pos[0], 'show TASK_ID')); break;
    case 'heal': result = (opt.live || opt['reconcile-running'] || opt['reconcile-quota']) ? await ctrl.healAccountBlockersLive({ account: opt.account || null, reconcileQuotaBlockers: Boolean(opt.live || opt['reconcile-quota']), reconcileDeadRunning: Boolean(opt.live || opt['reconcile-running'] || opt['reconcile-quota']), window: bg }) : ctrl.healAccountBlockers({ account: opt.account || null }); break;
    case 'run': result = opt.parallel ? await runParallel() : await ctrl.execute(pos[0], { dryRun: Boolean(opt['dry-run']), account: opt.account, batchId: opt.batch, window: win, coverTimeout: opt['cover-timeout'], pauseOnBreakpoint: !opt['no-pause-on-breakpoint'], autoRepairCover: Boolean(opt['auto-repair-cover']) }); break;
    case 'run-parallel': result = await runParallel(); break;
    case 'prepare': result = await ctrl.prepare(reqVal(pos[0], 'prepare TASK_ID'), { window: win, coverTimeout: opt['cover-timeout'] }); break;
    case 'worker-run': {
      const id = reqVal(pos[0], 'worker-run TASK_ID');
      try {
        result = await (opt['prepare-only'] ? ctrl.prepare(id, { window: win, coverTimeout: opt['cover-timeout'] }) : ctrl.execute(id, { window: win, coverTimeout: opt['cover-timeout'], pauseOnBreakpoint: !opt['no-pause-on-breakpoint'] }));
        ctrl.recordWorkerLaunch(id, { pid: process.pid, log: opt.log, status: result.ok ? 'finished' : 'failed', error: result.error });
      } catch (e) { ctrl.recordWorkerLaunch(id, { pid: process.pid, log: opt.log, status: 'failed', error: e.message }); throw e; }
      break;
    }
    case 'run-batch': result = await runBatchLike(pos[0] || opt.batch); break;
    case 'worker-batch':
      result = await runBatchLike(opt.batch);
      for (const it of result.results || []) if (it.taskId) ctrl.recordWorkerLaunch(it.taskId, { pid: process.pid, log: opt.log, status: it.ok ? 'finished' : 'failed', error: it.error });
      break;
    case 'cancel': result = ctrl.cancel(reqVal(pos[0], 'cancel TASK_ID'), { reason: opt.reason }); break;
    case 'pause': result = ctrl.pause({ account: opt.account, batchId: opt.batch, reason: opt.reason }); break;
    case 'resume': result = ctrl.resume({ account: opt.account, batchId: opt.batch }); break;
    case 'drafts': {
      const sub = pos[0] || 'audit', krh = opt['keep-recent-hours'] != null ? Number(opt['keep-recent-hours']) : null;
      if (krh != null && (!Number.isFinite(krh) || krh < 0)) throw new Error('--keep-recent-hours must be a non-negative number');
      const base = { account: reqVal(opt.account, `drafts ${sub} --account ALIAS`), type: opt.type || 'all', keepIds: listIds(opt['keep-id']), keepTitles: listValues(opt['keep-title']), keepActiveTasks: !opt['no-keep-active-tasks'], keepUntitled: Boolean(opt['keep-untitled']), keepRecentHours: krh, window: win };
      if (sub === 'audit') result = await ctrl.draftsAudit(base);
      else if (sub === 'prune') result = await ctrl.draftsPrune({ ...base, maxDelete: integer(opt['max-delete'], 200, 1000), apply: Boolean(opt.apply), receiptPath: opt.receipt || null });
      else throw new Error(`Unknown drafts command: ${sub}`);
      break;
    }
    case 'reconcile':
    case 'recover': result = await ctrl.reconcile(reqVal(pos[0], 'reconcile TASK_ID'), { noteId: opt['note-id'], absent: Boolean(opt.absent), reason: opt.reason, window: win }); break;
    case 'handoff': result = ctrl.handoff(reqVal(pos[0], 'handoff TASK_ID')); break;
    case 'link-existing': result = await ctrl.linkExisting(reqVal(pos[0], 'link-existing TASK_ID'), { noteId: reqVal(opt['note-id'], 'link-existing TASK_ID --note-id NOTE_ID'), reason: opt.reason, coverEvidence: opt['cover-evidence'], window: win }); break;
    case 'cover-evidence': {
      const ev = await ctrl.coverEvidence(reqVal(pos[0], 'cover-evidence TASK_ID'), { noteId: reqVal(opt['note-id'], 'cover-evidence --note-id NOTE_ID'), platformCover: path.resolve(reqVal(opt['platform-cover'], 'cover-evidence --platform-cover FILE')) });
      const output = path.resolve(reqVal(opt.output, 'cover-evidence --output FILE'));
      await fs.writeFile(output, `${JSON.stringify(ev, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      result = { ...ev, output }; break;
    }
    case 'supersede': result = await ctrl.supersede(reqVal(pos[0], 'supersede TASK_ID'), { replacementId: reqVal(opt['replacement-task'], 'supersede --replacement-task TASK_ID'), reason: reqVal(opt.reason, 'supersede --reason TEXT') }); break;
    case 'collect': result = await ctrl.collect(reqVal(opt.account, 'collect --account ALIAS'), integer(opt.limit, 120), { window: win }); break;
    case 'metrics-history': result = ctrl.metricsHistory({ account: reqVal(opt.account, 'metrics-history --account ALIAS'), noteId: opt['note-id'], limit: integer(opt.limit, 50) }); break;
    case 'catalog': {
      const [sub = 'list', id] = pos;
      if (sub === 'list') result = ctrl.catalog({ account: opt.account, seriesId: opt.series, contentType: opt['content-type'], status: opt.status, limit: integer(opt.limit, 100) });
      else if (sub === 'sync') result = await ctrl.catalogSync(reqVal(opt.account, 'catalog sync --account ALIAS'), { limit: integer(opt.limit, 100), window: win });
      else if (sub === 'receipts') result = ctrl.catalogReceipts({ account: reqVal(opt.account, 'catalog receipts --account ALIAS'), limit: integer(opt.limit, 100) });
      else if (sub === 'set') {
        const changes = Object.fromEntries([['series', 'seriesId'], ['episode', 'episode'], ['content-type', 'contentType'], ['maintenance-status', 'maintenanceStatus'], ['reason', 'reason'], ['source', 'sourcePath']].filter(([k]) => opt[k] != null).map(([k, f]) => [f, opt[k]]));
        if (!Object.keys(changes).length) throw new Error('catalog set requires at least one local metadata change');
        result = ctrl.catalogUpdate(reqVal(opt.account, 'catalog set NOTE_ID --account ALIAS'), reqVal(id, 'catalog set NOTE_ID --account ALIAS'), changes);
      } else if (sub === 'consolidate') result = ctrl.catalogConsolidate(reqVal(opt.account, 'catalog consolidate CANONICAL_NOTE_ID --account ALIAS'), reqVal(id, 'catalog consolidate CANONICAL_NOTE_ID --account ALIAS'), { supersededNoteId: reqVal(opt['superseded-note-id'], 'catalog consolidate --superseded-note-id NOTE_ID'), seriesId: opt.series, episode: opt.episode, contentType: opt['content-type'], sourcePath: opt.source, reason: reqVal(opt.reason, 'catalog consolidate --reason TEXT') });
      else if (sub === 'series') {
        const a = reqVal(opt.account, 'catalog series --account ALIAS');
        result = opt.title ? ctrl.seriesUpsert(a, { seriesId: reqVal(opt.series, 'catalog series --series ID --title TEXT'), title: opt.title, description: opt.description || '', expectedEpisodes: opt.episodes ? listIds(opt.episodes) : [] }) : ctrl.series({ account: a, seriesId: opt.series });
      } else if (sub === 'policy') result = ctrl.policy(reqVal(opt.account, 'catalog policy --account ALIAS'), { policy: await jsonOpt(opt.file, '--file') });
      else if (sub === 'cursor') result = ctrl.cursor(reqVal(opt.account, 'catalog cursor --account ALIAS'), { watermark: opt.watermark, boundaryNoteIds: opt.boundary ? opt.boundary.split(',').filter(Boolean) : [] });
      else if (sub === 'inspection') result = ctrl.inspection(reqVal(opt.account, 'catalog inspection --account ALIAS'), { limit: integer(opt.limit, 6, 100) });
      else throw new Error(`Unknown catalog command: ${sub}`);
      break;
    }
    case 'backup': result = await createBackup({ stateRoot: ctrl.root, destination: path.resolve(reqVal(opt.out, 'backup --out DIRECTORY')) }); break;
    case 'restore': { const inp = { backupRoot: path.resolve(reqVal(pos[0], 'restore BACKUP_DIRECTORY')), stateRoot: path.resolve(opt.target || ctrl.root), pathMappings: await jsonOpt(opt['path-mappings'], '--path-mappings', []) }; result = opt.apply ? await restoreBackup(inp) : await previewRestore(inp); break; }
    case 'media-info': result = { ok: true, metadata: await inspectMediaMetadata(path.resolve(reqVal(pos[0], 'media-info FILE')), { ffprobe: Boolean(opt.ffprobe) }) }; break;
    case 'boards': {
      const sub = pos[0] || 'list', a = reqVal(opt.account, `boards ${sub} --account ALIAS`);
      const handlers = {
        list: () => ctrl.boardsList(a, { window: bg }),
        notes: () => ctrl.boardsNotes(a, { board: reqVal(opt.board, 'boards notes --account ALIAS --board ID_OR_TITLE'), window: bg }),
        ensure: async () => ctrl.boardsEnsure(a, { title: opt.title || '', desc: opt.desc || '', privacy: opt.privacy || 'public', specs: opt.specs ? await jsonOpt(opt.specs, '--specs') : null, privatizeUnlisted: Boolean(opt['privatize-unlisted']), deleteEmptyUnlisted: Boolean(opt['delete-empty-unlisted']), window: bg }),
        assign: () => ctrl.boardsAssign(a, { board: reqVal(opt.board, 'boards assign --account ALIAS --board ID_OR_TITLE --notes ID,...'), notes: listIds(reqVal(opt.notes, 'boards assign --account ALIAS --board ID_OR_TITLE --notes ID,...')), delayMs: opt['delay-ms'] != null ? Number(opt['delay-ms']) : 1000, window: bg }),
        reorder: () => ctrl.boardsReorder(a, { order: listIds(reqVal(opt.order, 'boards reorder --account ALIAS --order ID_OR_TITLE,...')), window: bg }),
      };
      if (!handlers[sub]) throw new Error(`Unknown boards command: ${sub}`);
      result = await handlers[sub](); break;
    }
    case 'collections': {
      const sub = pos[0] || 'list', a = reqVal(opt.account, `collections ${sub} --account ALIAS`);
      const batch = async () => ({ collection: opt.collection || '', notes: opt.notes ? listIds(opt.notes) : [], plan: opt.plan ? await jsonOpt(opt.plan, '--plan') : null, batchSize: opt['batch-size'] != null ? Number(opt['batch-size']) : 20, delayMs: opt['delay-ms'] != null ? Number(opt['delay-ms']) : 600, window: bg });
      const handlers = {
        list: () => ctrl.collectionsList(a, { withNotes: Boolean(opt['with-notes']), window: bg }),
        notes: () => ctrl.collectionsNotes(a, { collection: reqVal(opt.collection, 'collections notes --account ALIAS --collection ID_OR_TITLE'), window: bg }),
        ensure: async () => ctrl.collectionsEnsure(a, { title: opt.title || '', desc: opt.desc || '', collectionId: opt['collection-id'] || '', legacyCollectionId: opt['legacy-collection-id'] || '', specs: opt.specs ? await jsonOpt(opt.specs, '--specs') : null, deleteEmptyUnlisted: Boolean(opt['delete-empty-unlisted']), window: bg }),
        assign: async () => ctrl.collectionsAssign(a, await batch()),
        remove: async () => ctrl.collectionsRemove(a, await batch()),
        delete: () => ctrl.collectionsDelete(a, { collections: listIds(reqVal(opt.collection, 'collections delete --account ALIAS --collection ID_OR_TITLE[,...]')), force: Boolean(opt.force), window: bg }),
        sort: () => ctrl.collectionsSort(a, { collection: reqVal(opt.collection, 'collections sort --account ALIAS --collection ID_OR_TITLE --notes ID,...'), notes: listIds(reqVal(opt.notes, 'collections sort --account ALIAS --collection ID_OR_TITLE --notes ID,...')), window: bg }),
      };
      if (!handlers[sub]) throw new Error(`Unknown collections command: ${sub}`);
      result = await handlers[sub](); break;
    }
    case 'comments': {
      const sub = pos[0] || 'mentions', a = reqVal(opt.account, `comments ${sub} --account ALIAS`);
      if (sub === 'mentions') result = await ctrl.commentsMentions(a, { pages: integer(opt.pages, 5, 15), window: bg });
      else if (sub === 'verify') result = await ctrl.commentsVerify(a, { targets: reqVal(opt.targets || opt['targets-file'], 'comments verify --account ALIAS --targets JSON_OR_FILE'), creatorName: opt['creator-name'] || '', window: bg });
      else if (sub === 'reply') result = await ctrl.commentsReply(a, { plan: reqVal(opt.plan || opt['plan-file'], 'comments reply --account ALIAS --plan JSON_OR_FILE'), outFile: opt.out || opt['out-file'] || '', creatorName: opt['creator-name'] || '', onlyLabel: opt['only-label'] || '', window: fg });
      else throw new Error(`Unknown comments command: ${sub}`);
      break;
    }
    case 'original': {
      const sub = pos[0] || 'audit', a = reqVal(opt.account, `original ${sub} --account ALIAS`);
      if (sub === 'audit') result = await ctrl.originalAudit(a, { days: opt.days != null ? Number(opt.days) : 180, all: Boolean(opt.all), notes: opt.notes ? listIds(opt.notes) : [], outFile: opt.out || opt['out-file'] || '', window: bg });
      else if (sub === 'declare' || sub === 'backfill') result = await ctrl.originalDeclare(a, { notes: opt.notes ? listIds(opt.notes) : [], plan: opt.plan ? await jsonOpt(opt.plan, '--plan') : null, days: opt.days != null ? Number(opt.days) : 180, all: Boolean(opt.all), limit: integer(opt.limit, 20, 200), delayMs: opt['delay-ms'] != null ? Number(opt['delay-ms']) : 2200, dryRun: Boolean(opt['dry-run']), outFile: opt.out || opt['out-file'] || '', window: fg });
      else throw new Error(`Unknown original command: ${sub}`);
      break;
    }
    case 'profile': {
      const sub = pos[0] || 'show', a = reqVal(opt.account, `profile ${sub} --account ALIAS`);
      if (sub === 'show' || sub === 'read') result = await ctrl.profileShow(a, { window: bg });
      else throw new Error(`Unknown profile command: ${sub}; expected show`);
      break;
    }
    case 'report': result = ctrl.report({ account: opt.account, limit: integer(opt.limit, 50) }); break;
    case 'daemon': result = await (await import('./lib/daemon.mjs')).runDaemon(opt); break;
    case 'patient-comments':
    case 'patient_comment': {
      const sub = pos[0] || 'audit', pc = await import('./lib/patient_comment.mjs'), defAcct = opt.account || listAccounts()[0]?.alias || '';
      if (sub === 'audit') result = await pc.runPatientCommentAudit(ctrl, { account: reqVal(defAcct, 'patient-comments audit --account ALIAS'), pages: opt.pages != null ? Number(opt.pages) : 6, sinceHours: opt['since-hours'] != null ? Number(opt['since-hours']) : 0, verifyLive: !opt['no-verify-live'], outFile: opt.out || '', window: bg });
      else if (sub === 'diagnose-note') result = await pc.diagnoseEpisodeProsodyAndTypos({ account: defAcct || 'general', noteId: opt['note-id'] || '', noteTitle: opt['note-title'] || '', bundleDir: opt['bundle-dir'] || '', srtPath: opt.srt || '', copyPath: opt.copy || '', narrationPath: opt.narration || '' });
      else if (sub === 'validate-plan') result = { ok: true, kind: 'patient_comment', validated_count: pc.validateReplyPlan(await jsonOpt(reqVal(opt.plan, 'patient-comments validate-plan --plan JSON_OR_FILE'), '--plan'), { account: opt.account || '' }).length };
      else if (sub === 'apply') result = await pc.runPatientCommentApply(ctrl, { account: reqVal(defAcct, 'patient-comments apply --account ALIAS --plan JSON_OR_FILE'), accountPolicy: opt['account-policy'] ? await jsonOpt(opt['account-policy'], '--account-policy') : undefined, deferredBacklogPath: opt['deferred-backlog'] || '', plan: reqVal(opt.plan, 'patient-comments apply --plan JSON_OR_FILE'), receiptsFile: opt.receipts || '', onlyLabel: opt['only-label'] || '', dryRun: Boolean(opt['dry-run']), window: fg });
      else throw new Error(`Unknown patient-comments command: ${sub}`);
      break;
    }
    case 'original-backfill':
    case 'original_backfill': result = await (await import('./lib/original_backfill.mjs')).runOriginalBackfill(ctrl, opt); break;
    case 'collection-sync':
    case 'collection_sync': result = await (await import('./lib/collection_sync.mjs')).runCollectionSync(ctrl, { account: opt.account || 'all', status: Boolean(opt.status), withNotes: Boolean(opt['with-notes']), ensureCollections: Boolean(opt['ensure-collections']), migrateAndBackfill: Boolean(opt['migrate-and-backfill'] || opt.backfill), pruneEmptyLegacy: Boolean(opt['prune-empty-legacy']), continuous: Boolean(opt.continuous), ifUnassigned: Boolean(opt['if-unassigned']), assignNote: opt['assign-note'] || '', seriesId: opt['series-id'] || '', domainId: opt['domain-id'] || '', taxonomyPath: opt.taxonomy || null, ledgerPath: opt.ledger || null, stateFile: opt['state-file'] || null, batchSize: opt['batch-size'] != null ? Number(opt['batch-size']) : 20, maxNotes: opt['max-notes'] != null ? Number(opt['max-notes']) : 5000, delayMs: opt['delay-ms'] != null ? Number(opt['delay-ms']) : 550, dryRun: Boolean(opt['dry-run']), window: bg }); break;
    case 'board-sync':
    case 'board_sync': result = await (await import('./lib/board_sync.mjs')).runBoardSync(ctrl, { account: opt.account || 'all', status: Boolean(opt.status), ensureBoards: Boolean(opt['ensure-boards']), backfill: Boolean(opt.backfill), reorderTouch: Boolean(opt['reorder-touch']), continuous: Boolean(opt.continuous), assignNote: opt['assign-note'] || '', seriesId: opt['series-id'] || '', domainId: opt['domain-id'] || '', taxonomyPath: opt.taxonomy || null, ledgerPath: opt.ledger || null, stateFile: opt['state-file'] || null, perBoardSeed: opt['per-board-seed'] != null ? Number(opt['per-board-seed']) : 0, maxNotes: opt['max-notes'] != null ? Number(opt['max-notes']) : 200, delayMs: opt['delay-ms'] != null ? Number(opt['delay-ms']) : 1100, dryRun: Boolean(opt['dry-run']), window: bg }); break;
    case 'creator-metrics':
    case 'creator_card_metrics': result = await (await import('./lib/creator_card_metrics.mjs')).runCreatorCardMetrics(ctrl, { account: reqVal(opt.account, 'creator-metrics --account ID_OR_ALIAS'), limit: opt.limit != null ? Number(opt.limit) : 0, snapshotPath: opt.snapshot || null, ledgerPath: opt.ledger || null, minAgeSeconds: opt['min-age-seconds'] != null ? Number(opt['min-age-seconds']) : 0, expectAccount: opt['expect-account'] || '', dryRun: Boolean(opt['dry-run']), window: bg }); break;
    case 'governance': {
      const sub = String(pos[0] || 'presets').trim().toLowerCase();
      if (sub === 'presets') result = ctrl.governancePresets();
      else if (sub === 'show' || sub === 'status') result = ctrl.governanceShow(reqVal(opt.account, 'governance show --account ALIAS'));
      else if (sub === 'set') result = ctrl.governanceSet(reqVal(opt.account, 'governance set --account ALIAS [--preset NAME|--file JSON|--json JSON]'), { preset: opt.preset || '', policy: (opt.file || opt.json) ? await jsonOpt(opt.file || opt.json, 'governance policy', null) : null, cooldownDays: opt.days != null ? Number(opt.days) : 7, allowActions: listValues(opt['allow-actions']), reason: opt.reason || '' });
      else if (sub === 'cooldown') result = ctrl.governanceCooldown(reqVal(opt.account, 'governance cooldown --account ALIAS [--days 7] [--reason TEXT] [--allow-actions swap_video]'), { days: opt.days != null ? Number(opt.days) : 7, reason: opt.reason || '', allowActions: listValues(opt['allow-actions']) });
      else if (sub === 'audit') result = ctrl.governanceAudit(reqVal(opt.account, 'governance audit --account ALIAS [--action publish_new]'), { actionKind: opt.action || 'publish_new', seriesId: opt['series-id'] || '' });
      else throw new Error(`Unknown governance subcommand: ${sub}; expected presets, show, set, cooldown, or audit`);
      break;
    }
    default: throw new Error(`Unknown command: ${command}; run xhs-ops help`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result?.ok === false) process.exitCode = 1;
  return result;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => { process.stderr.write(`${JSON.stringify({ ok: false, error: e.message })}\n`); process.exitCode = 1; });
}
