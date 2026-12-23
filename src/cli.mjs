#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller } from './lib/controller.mjs';
import { addAccount, listAccounts, stateRoot, getAccount, transferAccountBinding } from './lib/config.mjs';
import { inspectPackage } from './lib/package.mjs';
import { readAccount, rowOf, runOpencli } from './lib/opencli.mjs';
import { createReviewWorkspace } from './lib/workspace.mjs';
import { diagnose, redactHealth } from './lib/health.mjs';
import { inspectAccountOwner } from './lib/owner.mjs';
import { createBackup, previewRestore, restoreBackup } from './lib/backup.mjs';
import { previewLegacyImport, applyLegacyImport } from './lib/migration.mjs';
import { inspectMediaMetadata } from './lib/lineage.mjs';

const REPEATABLE_OPTIONS = new Set(['keep-id', 'keep-title', 'topic']);
const STATUS_FLAG_COMMANDS = new Set(['setup', 'collection-sync', 'collection_sync', 'board-sync', 'board_sync']);

function parseArgs(argv, command) {
  const positionals = [], options = {};
  const flags = new Set([
    'json','help','dry-run','now','all','absent','repair','skill','mcp','skip-integrations','skip-browser-setup',
    'status','uninstall','browser-extension','redact','prepare-only','apply','ffprobe',
    'force','allow-retry','allow-cover-retry','retry','no-retry','no-run',
    'keep-untitled','no-keep-active-tasks','pause-on-breakpoint','no-pause-on-breakpoint',
    'parallel','open','no-creator-tabs','no-auto-heal','auto-repair-cover','no-auto-repair-cover',
    'live','reconcile-running','reconcile-quota','privatize-unlisted','delete-empty-unlisted','with-notes',
    'once','shadow-reconcile','open-profiles','skip-post-hooks',
    'audit-only','include-older','180d-only','no-verify-live',
    'ensure-collections','migrate-and-backfill','backfill','prune-empty-legacy','continuous','if-unassigned',
    'ensure-boards','reorder-touch',
  ]);
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === '--') { positionals.push(...argv.slice(index + 1)); break; }
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const separator = token.indexOf('=');
    const key = token.slice(2, separator < 0 ? undefined : separator);
    const assign = value => {
      if (REPEATABLE_OPTIONS.has(key)) {
        options[key] = [...(options[key] || []), value];
      } else {
        options[key] = value;
      }
    };
    if (separator >= 0) { assign(token.slice(separator + 1)); continue; }
    if (flags.has(key) && !(key === 'status' && !STATUS_FLAG_COMMANDS.has(command)) && !(key === 'ffprobe' && command === 'media-compare')) { options[key] = true; continue; }
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) throw new Error(`--${key} requires a value`);
    assign(next); index++;
  }
  return { positionals, options };
}
function listValues(raw) {
  if (raw == null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items.map(value => String(value).trim()).filter(Boolean);
}
function listIds(raw) {
  return listValues(raw).flatMap(value => value.split(',').map(part => part.trim()).filter(Boolean));
}
function integer(value, fallback, max = 10000) {
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`Expected an integer between 1 and ${max}`);
  return number;
}
function requireValue(value, usage) { if (!value) throw new Error(`Usage: xhs-ops ${usage}`); return value; }
async function jsonOption(value, label, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { /* A file path is also accepted. */ }
  try { return JSON.parse(await fs.readFile(path.resolve(value), 'utf8')); }
  catch (error) { throw new Error(`${label} must be JSON or a readable JSON file: ${error.message}`); }
}
function help() {
  return `RedNote Steward — Xiaohongshu publishing and account operations

Usage:
  xhs-ops setup [--repair] [--skip-integrations] [--skip-browser-setup]
  xhs-ops installation status --json
  xhs-ops init
  xhs-ops doctor [--account ALIAS] [--redact]
  xhs-ops opencli <args...>
  xhs-ops account probe --profile PROFILE
  xhs-ops account add ALIAS --user-id ID --profile PROFILE [--name NAME]
  xhs-ops account auto-bind [--specs JSON_OR_FILE] [--window background|foreground]
  xhs-ops account list
  xhs-ops account status [ALIAS]
  xhs-ops account takeover ALIAS --user-id ID --profile PROFILE --from-home DIRECTORY --reason TEXT
  xhs-ops browser-profiles ensure [--accounts a,b] [--profiles-root DIR] [--open] [--no-creator-tabs]
  xhs-ops inventory --account ALIAS [--limit 100] [--window background|foreground]
  xhs-ops note NOTE_ID --account ALIAS [--note-type video] [--window background|foreground]
  xhs-ops inspect PACKAGE
  xhs-ops preflight PACKAGE [--compliance general|medical-science|humanities-editorial|off]
  xhs-ops ingest PACKAGE [--dry-run] [--allow-retry] [--compliance general|medical-science|humanities-editorial|off]
  xhs-ops ingest-batch PACKAGE... [--batch BATCH_ID] [--dry-run] [--allow-retry] [--compliance general|medical-science|humanities-editorial|off]
  xhs-ops approve TASK_ID [--authorization TEXT] [--at ISO8601|--now] [--force]
  xhs-ops approve-batch BATCH_ID [--authorization TEXT] [--at ISO8601|--now] [--force]
  xhs-ops repair-cover [NOTE_ID] [--package PATH | --from-task TASK_ID | --account ALIAS --note-id NOTE_ID --cover FILE] [--force] [--no-retry] [--no-run] [--dry-run] [--window background|foreground] [--cover-timeout SECONDS]
  xhs-ops plan [--account ALIAS] [--all]
  xhs-ops checkpoint [--account ALIAS] [--batch BATCH_ID]
  xhs-ops review [TASK_ID] [--account ALIAS] [--fingerprint HASH] [--revision REVISION]
  xhs-ops show TASK_ID
  xhs-ops heal [--account ALIAS] [--live|--reconcile-running] [--reconcile-quota]
  xhs-ops run [TASK_ID] [--dry-run] [--window background|foreground] [--cover-timeout SECONDS] [--no-pause-on-breakpoint] [--parallel --accounts a,b]
  xhs-ops run-parallel [--accounts a,b] [--batch BATCH_ID] [--limit N] [--min-interval-sec 48] [--window background|foreground] [--cover-timeout SECONDS] [--no-auto-heal] [--no-pause-on-breakpoint]
  xhs-ops daemon [--provider local-queue|matrix-http] [--queue-file FILE] [--accounts-config FILE] [--account ID_OR_ALIAS] [--action-kinds swap_cover,swap_video] [--shadow-reconcile] [--open-profiles] [--dry-run] [--once] [--interval-sec 12]
  xhs-ops patient-comments audit|diagnose-note|validate-plan|apply [--account ID_OR_ALIAS] [--pages 6] [--plan FILE] [--receipts FILE] [--out FILE] [--dry-run]
  xhs-ops original-backfill [--accounts a,b,c] [--batch-size 4] [--audit-only] [--include-older|--180d-only] [--delay-ms 2200] [--dry-run] [--once]
  xhs-ops collection-sync [--account ID_OR_ALIAS|all] [--status [--with-notes]] [--ensure-collections] [--migrate-and-backfill] [--prune-empty-legacy] [--assign-note NOTE_ID --series-id SERIES_ID] [--taxonomy FILE] [--continuous]
  xhs-ops board-sync [--account ID_OR_ALIAS|all] [--status] [--ensure-boards] [--backfill] [--reorder-touch] [--assign-note NOTE_ID --series-id SERIES_ID] [--taxonomy FILE] [--continuous]
  xhs-ops creator-metrics --account ID_OR_ALIAS [--limit 0] [--snapshot FILE] [--min-age-seconds 18000] [--window background|foreground]
  xhs-ops prepare TASK_ID [--window background|foreground] [--cover-timeout SECONDS]
  xhs-ops run-batch BATCH_ID [--account ALIAS] [--limit N] [--window background|foreground] [--cover-timeout SECONDS] [--no-pause-on-breakpoint]
  xhs-ops boards list|notes|ensure|assign|reorder --account ALIAS [--board ID_OR_TITLE] [--title TEXT] [--specs JSON] [--notes ID,...] [--order ID,...]
  xhs-ops collections list|notes|ensure|assign|remove|delete|sort --account ALIAS [--collection ID_OR_TITLE] [--title TEXT] [--desc TEXT] [--specs JSON] [--plan JSON] [--notes ID,...] [--with-notes] [--delete-empty-unlisted]
  xhs-ops original audit|declare --account ALIAS [--days 180|--all] [--notes ID[:video|normal],...] [--plan FILE] [--limit 20] [--delay-ms 2200] [--dry-run] [--out FILE]
  xhs-ops profile show|update --account ALIAS [--nickname TEXT] [--desc TEXT] [--red-id ID] [--gender 1|2] [--avatar FILE]
  xhs-ops comments mentions|verify|reply --account ALIAS [--pages 5] [--targets JSON_OR_FILE] [--plan JSON_OR_FILE] [--out FILE]
  xhs-ops cancel TASK_ID [--reason TEXT]
  xhs-ops supersede TASK_ID --replacement-task TASK_ID --reason TEXT
  xhs-ops pause [--account ALIAS] [--batch BATCH_ID] [--reason TEXT]
  xhs-ops resume [--account ALIAS] [--batch BATCH_ID]
  xhs-ops drafts audit --account ALIAS [--type all|video|image|article|audio] [--keep-id ID]... [--keep-title TITLE]... [--keep-recent-hours N] [--keep-untitled] [--no-keep-active-tasks] [--window background|foreground]
  xhs-ops drafts prune --account ALIAS [--type all|video|image|article|audio] [--keep-id ID]... [--keep-title TITLE]... [--keep-recent-hours N] [--keep-untitled] [--no-keep-active-tasks] [--max-delete N] [--receipt FILE] [--apply] [--window background|foreground]
  xhs-ops reconcile TASK_ID [--note-id ID] [--absent --reason TEXT] [--window background|foreground]
  xhs-ops handoff TASK_ID
  xhs-ops link-existing TASK_ID --note-id NOTE_ID --reason TEXT [--cover-evidence FILE] [--window background|foreground]
  xhs-ops cover-evidence TASK_ID --note-id NOTE_ID --platform-cover FILE --output FILE
  xhs-ops collect --account ALIAS [--limit 120]
  xhs-ops metrics-history --account ALIAS [--note-id NOTE_ID] [--limit 50]
  xhs-ops catalog [--account ALIAS] [--series SERIES_ID] [--status STATUS] [--limit 100]
  xhs-ops catalog sync --account ALIAS [--limit 100]
  xhs-ops catalog set NOTE_ID --account ALIAS [--series ID] [--episode LABEL] [--content-type TYPE] [--maintenance-status STATUS] [--reason TEXT]
  xhs-ops catalog consolidate CANONICAL_NOTE_ID --account ALIAS --superseded-note-id NOTE_ID --reason TEXT [--series ID] [--episode LABEL] [--content-type TYPE] [--source PATH]
  xhs-ops catalog receipts --account ALIAS [--limit 100]
  xhs-ops catalog series --account ALIAS [--series ID] [--title TEXT --episodes 01,02]
  xhs-ops catalog policy --account ALIAS [--file POLICY_JSON]
  xhs-ops catalog cursor --account ALIAS [--watermark ISO8601 --boundary NOTE_ID,...]
  xhs-ops catalog inspection --account ALIAS [--limit 6]
  xhs-ops backup --out DIRECTORY
  xhs-ops restore BACKUP_DIRECTORY [--target EMPTY_DIRECTORY] [--path-mappings JSON] [--apply]
  xhs-ops import-legacy SOURCE --account ALIAS [--source-account OLD_ALIAS] [--target DIRECTORY] [--path-mappings JSON] [--expected-digest HASH --apply]
  xhs-ops media-info FILE [--ffprobe]
  xhs-ops media-compare LOCAL_APPROVED PLATFORM_READBACK [--output FILE]
  xhs-ops qualify --account ALIAS [--backend-label LABEL] [--repeats N] [--limit N]
  xhs-ops compare-qualifications FILE...
  xhs-ops audit --account ALIAS [--limit 120]
  xhs-ops scaffold AUDIT_JSON --out DIRECTORY [--limit 4]
  xhs-ops report [--account ALIAS] [--limit 50]

Commands return JSON. The host may record an existing batch or standing
publication authorization; approval does not require a new user interaction.
Unknown submissions must be reconciled before another account write.
XHS_OPS_HOME selects the private data directory (default ~/.local/share/rednote-steward).
`;
}
export async function main(argv = process.argv.slice(2)) {
  const [command = 'help', ...rest] = argv;
  if (command === 'opencli' || (command === 'browser' && rest[0] !== 'ensure')) {
    const result = await runOpencli(command === 'browser' ? ['browser', ...rest] : rest, { timeoutMs: 1_200_000 });
    process.stdout.write(result.stdout); process.stderr.write(result.stderr);
    process.exitCode = result.exitCode === 0 ? 0 : 1;
    return;
  }
  if (command === '--version' || command === 'version') {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`); return;
  }
  const { positionals, options } = parseArgs(rest, command);
  if (command === 'help' || command === '--help' || options.help) { process.stdout.write(help()); return; }
  if (command === 'installation') {
    if ((positionals[0] || 'status') !== 'status' || positionals.length > 1
      || Object.keys(options).some(key => key !== 'json')) throw new Error('Usage: xhs-ops installation status --json');
    const { installationStatus } = await import('./lib/installation.mjs');
    const result = await installationStatus();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  const controller = new Controller();
  let result;
  if (command === 'setup') {
    const { setup } = await import('./setup.mjs'); result = await setup(options);
  } else if (command === 'init') result = controller.init();
  else if (command === 'account') {
    const [subcommand = 'list', alias] = positionals;
    if (subcommand === 'list') result = { ok: true, accounts: listAccounts() };
    else if (subcommand === 'status') {
      const accounts = alias ? [getAccount(alias)] : listAccounts();
      result = { ok: true, accounts: accounts.map(item => ({ ...item, owner: inspectAccountOwner(item) })) };
    }
    else if (subcommand === 'takeover') {
      const existing = listAccounts().find(item => item.alias === alias);
      const binding = { alias, userId: options['user-id'] ?? existing?.userId,
        profile: options.profile ?? existing?.profile, name: options.name ?? existing?.name ?? '' };
      result = { ok: true, ...transferAccountBinding(binding, {
        fromHome: requireValue(options['from-home'], 'account takeover ALIAS --from-home DIRECTORY --reason TEXT'),
        reason: requireValue(options.reason, 'account takeover ALIAS --from-home DIRECTORY --reason TEXT') }) };
    }
    else if (subcommand === 'add') result = { ok: true, account: addAccount({ alias, userId: options['user-id'], profile: options.profile, name: options.name }) };
    else if (subcommand === 'auto-bind') {
      const specs = await jsonOption(options.specs, '--specs', []);
      result = await controller.accountAutoBind({ specs, window: options.window || 'background' });
    }
    else if (['probe', 'discover'].includes(subcommand)) {
      const profile = requireValue(options.profile, 'account probe --profile PROFILE');
      const response = await readAccount(profile, { window: options.window });
      const identity = rowOf(response.json);
      result = { ok: response.exitCode === 0 && identity?.logged_in === true && Boolean(identity.userId), profile, identity, error: response.exitCode === 0 ? undefined : response.stderr.trim() };
    } else throw new Error(`Unknown account command: ${subcommand}`);
  } else if (command === 'browser-profiles' || (command === 'browser' && positionals[0] === 'ensure')) {
    const sub = positionals[0] || 'ensure';
    if (sub !== 'ensure') throw new Error(`Unknown browser-profiles command: ${sub}`);
    const slots = options.accounts ? listIds(options.accounts) : (options.account ? listIds(options.account) : null);
    result = controller.browserEnsure({
      slots,
      ...(options['profiles-root'] ? { profilesRoot: path.resolve(options['profiles-root']) } : {}),
      open: Boolean(options.open),
      creatorTabs: !options['no-creator-tabs'],
    });
  } else if (command === 'doctor') {
    const report = await diagnose({ accountAlias: options.account });
    result = options.redact ? redactHealth(report) : report;
  } else if (command === 'inventory') result = await controller.inventory(requireValue(options.account, 'inventory --account ALIAS'), integer(options.limit, 100), { window: options.window });
  else if (command === 'note') result = await controller.note(requireValue(options.account, 'note NOTE_ID --account ALIAS'), requireValue(positionals[0], 'note NOTE_ID --account ALIAS'), options['note-type'] || 'normal', { window: options.window });
  else if (command === 'inspect') result = { ok: true, package: await inspectPackage(requireValue(positionals[0], 'inspect PACKAGE')) };
  else if (command === 'preflight') result = await controller.preflight(requireValue(positionals[0], 'preflight PACKAGE'), { compliance: options.compliance || 'general' });
  else if (command === 'ingest') result = await controller.ingest(requireValue(positionals[0], 'ingest PACKAGE'), { dryRun: Boolean(options['dry-run']), batchId: options.batch, allowCoverRetry: Boolean(options['allow-retry'] || options['allow-cover-retry']), compliance: options.compliance });
  else if (command === 'ingest-batch') {
    if (!positionals.length) throw new Error('Usage: xhs-ops ingest-batch PACKAGE...');
    result = await controller.ingestBatch(positionals, { batchId: options.batch, dryRun: Boolean(options['dry-run']), allowCoverRetry: Boolean(options['allow-retry'] || options['allow-cover-retry']), compliance: options.compliance });
  }
  else if (['approve', 'authorize'].includes(command)) result = controller.approve(requireValue(positionals[0], 'approve TASK_ID'), { at: options.now ? new Date().toISOString() : options.at, authorization: options.authorization, fingerprint: options.fingerprint, revision: options.revision, force: Boolean(options.force) });
  else if (command === 'approve-batch') result = controller.approveBatch(requireValue(positionals[0], 'approve-batch BATCH_ID'), { at: options.now ? new Date().toISOString() : options.at, authorization: options.authorization, force: Boolean(options.force) });
  else if (command === 'repair-cover') {
    if (options.video || options.images || options.image) {
      throw new Error('repair-cover is cover-only and never accepts video or images');
    }
    const topics = options.topic != null ? listValues(options.topic) : null;
    result = await controller.repairCover({
      packagePath: options.package || null,
      fromTask: options['from-task'] || null,
      account: options.account || null,
      noteId: options['note-id'] || positionals[0] || null,
      cover: options.cover || null,
      title: options.title ?? null,
      body: options.body ?? null,
      topics,
      declarations: await jsonOption(options.declarations, '--declarations', null),
      batchId: options.batch || null,
      force: Boolean(options.force),
      allowRetry: options['no-retry'] ? false : true,
      dryRun: Boolean(options['dry-run']),
      run: !options['no-run'],
      window: options.window,
      coverTimeout: options['cover-timeout'],
    });
  }
  else if (command === 'plan') result = controller.plan({ account: options.account, batchId: options.batch, all: Boolean(options.all) });
  else if (command === 'checkpoint') result = controller.checkpoint({ account: options.account || null, batchId: options.batch || null });
  else if (command === 'review') result = await controller.review({ taskId: positionals[0], account: options.account, fingerprint: options.fingerprint, revision: options.revision });
  else if (command === 'show') result = controller.show(requireValue(positionals[0], 'show TASK_ID'));
  else if (command === 'heal') result = (options.live || options['reconcile-running'] || options['reconcile-quota'])
    ? await controller.healAccountBlockersLive({
        account: options.account || null,
        reconcileQuotaBlockers: Boolean(options.live || options['reconcile-quota']),
        reconcileDeadRunning: Boolean(options.live || options['reconcile-running'] || options['reconcile-quota']),
        window: options.window || 'background',
      })
    : controller.healAccountBlockers({ account: options.account || null });
  else if (command === 'run' && !options.parallel) result = await controller.execute(positionals[0], {
    dryRun: Boolean(options['dry-run']),
    account: options.account,
    batchId: options.batch,
    window: options.window,
    coverTimeout: options['cover-timeout'],
    pauseOnBreakpoint: !options['no-pause-on-breakpoint'],
    autoRepairCover: Boolean(options['auto-repair-cover']),
  });
  else if (command === 'run-parallel' || (command === 'run' && options.parallel)) {
    const accounts = options.accounts ? listIds(options.accounts) : (options.account ? listIds(options.account) : null);
    const minIntervalSec = options['min-interval-sec'] != null ? Number(options['min-interval-sec']) : 48;
    if (!Number.isFinite(minIntervalSec) || minIntervalSec < 0 || minIntervalSec > 3600) {
      throw new Error('--min-interval-sec must be between 0 and 3600');
    }
    result = await controller.executeParallel({
      accounts,
      batchId: options.batch || null,
      limitPerAccount: integer(options.limit, 25, 1000),
      minIntervalMs: Math.round(minIntervalSec * 1000),
      autoHealBlockers: !options['no-auto-heal'],
      autoRepairCover: !options['no-auto-repair-cover'],
      window: options.window,
      coverTimeout: options['cover-timeout'],
      pauseOnBreakpoint: !options['no-pause-on-breakpoint'],
    });
  }
  else if (command === 'prepare') result = await controller.prepare(requireValue(positionals[0], 'prepare TASK_ID'), {
    window: options.window,
    coverTimeout: options['cover-timeout'],
  });
  else if (command === 'worker-run') {
    const id = requireValue(positionals[0], 'worker-run TASK_ID');
    try {
      result = options['prepare-only']
        ? await controller.prepare(id, { window: options.window, coverTimeout: options['cover-timeout'] })
        : await controller.execute(id, { window: options.window, coverTimeout: options['cover-timeout'], pauseOnBreakpoint: !options['no-pause-on-breakpoint'] });
      controller.recordWorkerLaunch(id, { pid: process.pid, log: options.log, status: result.ok ? 'finished' : 'failed', error: result.error });
    } catch (error) {
      controller.recordWorkerLaunch(id, { pid: process.pid, log: options.log, status: 'failed', error: error.message });
      throw error;
    }
  }
  else if (command === 'run-batch') result = await controller.executeBatch({
    account: options.account,
    batchId: positionals[0] || options.batch,
    limit: integer(options.limit, 10, 1000),
    window: options.window,
    coverTimeout: options['cover-timeout'],
    pauseOnBreakpoint: !options['no-pause-on-breakpoint'],
  });
  else if (command === 'worker-batch') {
    result = await controller.executeBatch({
      account: options.account,
      batchId: options.batch,
      limit: integer(options.limit, 10, 1000),
      window: options.window,
      coverTimeout: options['cover-timeout'],
      pauseOnBreakpoint: !options['no-pause-on-breakpoint'],
    });
    for (const item of result.results || []) if (item.taskId) controller.recordWorkerLaunch(item.taskId,
      { pid: process.pid, log: options.log, status: item.ok ? 'finished' : 'failed', error: item.error });
  }
  else if (command === 'cancel') result = controller.cancel(requireValue(positionals[0], 'cancel TASK_ID'), { reason: options.reason });
  else if (command === 'pause') result = controller.pause({ account: options.account, batchId: options.batch, reason: options.reason });
  else if (command === 'resume') result = controller.resume({ account: options.account, batchId: options.batch });
  else if (command === 'drafts') {
    const [subcommand = 'audit'] = positionals;
    const keepRecentHours = options['keep-recent-hours'] != null ? Number(options['keep-recent-hours']) : null;
    if (keepRecentHours != null && (!Number.isFinite(keepRecentHours) || keepRecentHours < 0)) {
      throw new Error('--keep-recent-hours must be a non-negative number');
    }
    const baseOpts = {
      account: requireValue(options.account, `drafts ${subcommand} --account ALIAS`),
      type: options.type || 'all',
      keepIds: listIds(options['keep-id']),
      keepTitles: listValues(options['keep-title']),
      keepActiveTasks: !options['no-keep-active-tasks'],
      keepUntitled: Boolean(options['keep-untitled']),
      keepRecentHours,
      window: options.window,
    };
    if (subcommand === 'audit') {
      result = await controller.draftsAudit(baseOpts);
    } else if (subcommand === 'prune') {
      result = await controller.draftsPrune({
        ...baseOpts,
        maxDelete: integer(options['max-delete'], 200, 1000),
        apply: Boolean(options.apply),
        receiptPath: options.receipt || null,
      });
    } else {
      throw new Error(`Unknown drafts command: ${subcommand}`);
    }
  }
  else if (['reconcile', 'recover'].includes(command)) result = await controller.reconcile(requireValue(positionals[0], 'reconcile TASK_ID'), { noteId: options['note-id'], absent: Boolean(options.absent), reason: options.reason, window: options.window });
  else if (command === 'handoff') result = controller.handoff(requireValue(positionals[0], 'handoff TASK_ID'));
  else if (command === 'link-existing') result = await controller.linkExisting(requireValue(positionals[0], 'link-existing TASK_ID'), {
    noteId: requireValue(options['note-id'], 'link-existing TASK_ID --note-id NOTE_ID'),
    reason: options.reason, coverEvidence: options['cover-evidence'], window: options.window,
  });
  else if (command === 'cover-evidence') {
    result = await controller.coverEvidence(requireValue(positionals[0], 'cover-evidence TASK_ID'), {
      noteId: requireValue(options['note-id'], 'cover-evidence --note-id NOTE_ID'),
      platformCover: path.resolve(requireValue(options['platform-cover'], 'cover-evidence --platform-cover FILE')),
    });
    const output = path.resolve(requireValue(options.output, 'cover-evidence --output FILE'));
    await fs.writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    result = { ...result, output };
  }
  else if (command === 'supersede') result = await controller.supersede(requireValue(positionals[0], 'supersede TASK_ID'), {
    replacementId: requireValue(options['replacement-task'], 'supersede --replacement-task TASK_ID'), reason: requireValue(options.reason, 'supersede --reason TEXT'),
  });
  else if (['collect', 'audit'].includes(command)) result = await controller.collect(requireValue(options.account, `${command} --account ALIAS`), integer(options.limit, 120), { audit: command === 'audit', window: options.window });
  else if (command === 'metrics-history') result = controller.metricsHistory({ account: requireValue(options.account, 'metrics-history --account ALIAS'), noteId: options['note-id'], limit: integer(options.limit, 50) });
  else if (command === 'catalog') {
    const [subcommand = 'list', id] = positionals;
    if (subcommand === 'list') result = controller.catalog({ account: options.account, seriesId: options.series, contentType: options['content-type'], status: options.status, limit: integer(options.limit, 100) });
    else if (subcommand === 'sync') result = await controller.catalogSync(requireValue(options.account, 'catalog sync --account ALIAS'), { limit: integer(options.limit, 100), window: options.window });
    else if (subcommand === 'receipts') result = controller.catalogReceipts({ account: requireValue(options.account, 'catalog receipts --account ALIAS'), limit: integer(options.limit, 100) });
    else if (subcommand === 'set') {
      const changes = {};
      for (const [option, field] of [['series','seriesId'],['episode','episode'],['content-type','contentType'],['maintenance-status','maintenanceStatus'],['reason','reason'],['source','sourcePath']]) if (options[option] != null) changes[field] = options[option];
      if (!Object.keys(changes).length) throw new Error('catalog set requires at least one local metadata change');
      result = controller.catalogUpdate(requireValue(options.account, 'catalog set NOTE_ID --account ALIAS'), requireValue(id, 'catalog set NOTE_ID --account ALIAS'), changes);
    } else if (subcommand === 'consolidate') {
      result = controller.catalogConsolidate(requireValue(options.account, 'catalog consolidate CANONICAL_NOTE_ID --account ALIAS'), requireValue(id, 'catalog consolidate CANONICAL_NOTE_ID --account ALIAS'), {
        supersededNoteId: requireValue(options['superseded-note-id'], 'catalog consolidate --superseded-note-id NOTE_ID'),
        seriesId: options.series, episode: options.episode, contentType: options['content-type'], sourcePath: options.source,
        reason: requireValue(options.reason, 'catalog consolidate --reason TEXT'),
      });
    } else if (subcommand === 'series') {
      const alias = requireValue(options.account, 'catalog series --account ALIAS');
      result = options.title ? controller.seriesUpsert(alias, { seriesId: requireValue(options.series, 'catalog series --series ID --title TEXT'), title: options.title,
        description: options.description || '', expectedEpisodes: options.episodes ? options.episodes.split(',').map(value => value.trim()).filter(Boolean) : [] })
        : controller.series({ account: alias, seriesId: options.series });
    } else if (subcommand === 'policy') result = controller.policy(requireValue(options.account, 'catalog policy --account ALIAS'), { policy: await jsonOption(options.file, '--file') });
    else if (subcommand === 'cursor') result = controller.cursor(requireValue(options.account, 'catalog cursor --account ALIAS'), { watermark: options.watermark, boundaryNoteIds: options.boundary ? options.boundary.split(',').filter(Boolean) : [] });
    else if (subcommand === 'inspection') result = controller.inspection(requireValue(options.account, 'catalog inspection --account ALIAS'), { limit: integer(options.limit, 6, 100) });
    else throw new Error(`Unknown catalog command: ${subcommand}`);
  }
  else if (command === 'backup') result = await createBackup({ stateRoot: controller.root, destination: path.resolve(requireValue(options.out, 'backup --out DIRECTORY')) });
  else if (command === 'restore') {
    const input = { backupRoot: path.resolve(requireValue(positionals[0], 'restore BACKUP_DIRECTORY')), stateRoot: path.resolve(options.target || controller.root), pathMappings: await jsonOption(options['path-mappings'], '--path-mappings', []) };
    result = options.apply ? await restoreBackup(input) : await previewRestore(input);
  }
  else if (command === 'import-legacy') {
    const alias = requireValue(options.account, 'import-legacy SOURCE --account ALIAS');
    const account = options['user-id'] || options.profile ? { alias, userId: requireValue(options['user-id'], 'import-legacy SOURCE --account ALIAS --user-id ID --profile PROFILE'), profile: requireValue(options.profile, 'import-legacy SOURCE --account ALIAS --user-id ID --profile PROFILE') } : getAccount(alias);
    const input = { source: path.resolve(requireValue(positionals[0], 'import-legacy SOURCE --account ALIAS')), stateRoot: path.resolve(options.target || controller.root), account,
      sourceAccount: options['source-account'], pathMappings: await jsonOption(options['path-mappings'], '--path-mappings', []),
      ...(options.apply ? { apply: true, expectedSourceDigest: requireValue(options['expected-digest'], 'import-legacy SOURCE --expected-digest HASH --apply') } : {}) };
    result = options.apply ? await applyLegacyImport(input) : await previewLegacyImport(input);
  }
  else if (command === 'media-info') result = { ok: true, metadata: await inspectMediaMetadata(path.resolve(requireValue(positionals[0], 'media-info FILE')), { ffprobe: Boolean(options.ffprobe) }) };
  else if (command === 'media-compare') {
    if (positionals.length < 2) {
      throw new Error('Usage: xhs-ops media-compare LOCAL_APPROVED PLATFORM_READBACK');
    }
    const { compareVideoFiles } = await import('./lib/video-compare.mjs');
    result = await compareVideoFiles(
      path.resolve(positionals[0]),
      path.resolve(positionals[1]),
      {
        ssimThreshold: options['ssim-threshold'],
        audioPsnrThreshold: options['audio-psnr-threshold'],
        durationTolerance: options['duration-tolerance'],
        ffmpeg: options.ffmpeg,
        ffprobe: options.ffprobe,
        evidenceDirectory: options['evidence-dir'] || (options.output ? `${path.resolve(options.output)}.frames` : undefined),
      },
    );
    if (options.output) {
      const output = path.resolve(options.output);
      result = { ...result, output };
      await fs.writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
  }
  else if (command === 'qualify') {
    const { qualifyBackend } = await import('./lib/qualification.mjs');
    result = await qualifyBackend({ accountAlias: requireValue(options.account, 'qualify --account ALIAS'), backendLabel: options['backend-label'] || 'bundled', repeats: integer(options.repeats, 3, 20), limit: integer(options.limit, 30, 1000) });
  }
  else if (command === 'compare-qualifications') {
    if (!positionals.length) throw new Error('Usage: xhs-ops compare-qualifications FILE...');
    const { compareQualifications } = await import('./lib/qualification.mjs');
    result = await compareQualifications({ paths: positionals.map(value => path.resolve(value)) });
  }
  else if (command === 'boards') {
    const [subcommand = 'list'] = positionals;
    const alias = requireValue(options.account, `boards ${subcommand} --account ALIAS`);
    if (subcommand === 'list') result = await controller.boardsList(alias, { window: options.window || 'background' });
    else if (subcommand === 'notes') result = await controller.boardsNotes(alias, { board: requireValue(options.board, 'boards notes --account ALIAS --board ID_OR_TITLE'), window: options.window || 'background' });
    else if (subcommand === 'ensure') result = await controller.boardsEnsure(alias, {
      title: options.title || '',
      desc: options.desc || '',
      privacy: options.privacy || 'public',
      specs: options.specs ? await jsonOption(options.specs, '--specs') : null,
      privatizeUnlisted: Boolean(options['privatize-unlisted']),
      deleteEmptyUnlisted: Boolean(options['delete-empty-unlisted']),
      window: options.window || 'background',
    });
    else if (subcommand === 'assign') result = await controller.boardsAssign(alias, {
      board: requireValue(options.board, 'boards assign --account ALIAS --board ID_OR_TITLE --notes ID,...'),
      notes: listIds(requireValue(options.notes, 'boards assign --account ALIAS --board ID_OR_TITLE --notes ID,...')),
      delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 1000,
      window: options.window || 'background',
    });
    else if (subcommand === 'reorder') result = await controller.boardsReorder(alias, {
      order: listIds(requireValue(options.order, 'boards reorder --account ALIAS --order ID_OR_TITLE,...')),
      window: options.window || 'background',
    });
    else throw new Error(`Unknown boards command: ${subcommand}`);
  }
  else if (command === 'collections') {
    const [subcommand = 'list'] = positionals;
    const alias = requireValue(options.account, `collections ${subcommand} --account ALIAS`);
    if (subcommand === 'list') result = await controller.collectionsList(alias, {
      withNotes: Boolean(options['with-notes']),
      window: options.window || 'background',
    });
    else if (subcommand === 'notes') result = await controller.collectionsNotes(alias, {
      collection: requireValue(options.collection, 'collections notes --account ALIAS --collection ID_OR_TITLE'),
      window: options.window || 'background',
    });
    else if (subcommand === 'ensure') result = await controller.collectionsEnsure(alias, {
      title: options.title || '',
      desc: options.desc || '',
      collectionId: options['collection-id'] || '',
      legacyCollectionId: options['legacy-collection-id'] || '',
      specs: options.specs ? await jsonOption(options.specs, '--specs') : null,
      deleteEmptyUnlisted: Boolean(options['delete-empty-unlisted']),
      window: options.window || 'background',
    });
    else if (subcommand === 'assign') result = await controller.collectionsAssign(alias, {
      collection: options.collection || '',
      notes: options.notes ? listIds(options.notes) : [],
      plan: options.plan ? await jsonOption(options.plan, '--plan') : null,
      batchSize: options['batch-size'] != null ? Number(options['batch-size']) : 20,
      delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 600,
      window: options.window || 'background',
    });
    else if (subcommand === 'remove') result = await controller.collectionsRemove(alias, {
      collection: options.collection || '',
      notes: options.notes ? listIds(options.notes) : [],
      plan: options.plan ? await jsonOption(options.plan, '--plan') : null,
      batchSize: options['batch-size'] != null ? Number(options['batch-size']) : 20,
      delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 600,
      window: options.window || 'background',
    });
    else if (subcommand === 'delete') result = await controller.collectionsDelete(alias, {
      collections: listIds(requireValue(options.collection, 'collections delete --account ALIAS --collection ID_OR_TITLE[,...]')),
      force: Boolean(options.force),
      window: options.window || 'background',
    });
    else if (subcommand === 'sort') result = await controller.collectionsSort(alias, {
      collection: requireValue(options.collection, 'collections sort --account ALIAS --collection ID_OR_TITLE --notes ID,...'),
      notes: listIds(requireValue(options.notes, 'collections sort --account ALIAS --collection ID_OR_TITLE --notes ID,...')),
      window: options.window || 'background',
    });
    else throw new Error(`Unknown collections command: ${subcommand}`);
  }
  else if (command === 'comments') {
    const [subcommand = 'mentions'] = positionals;
    const alias = requireValue(options.account, `comments ${subcommand} --account ALIAS`);
    if (subcommand === 'mentions') result = await controller.commentsMentions(alias, { pages: integer(options.pages, 5, 15), window: options.window || 'background' });
    else if (subcommand === 'verify') result = await controller.commentsVerify(alias, {
      targets: requireValue(options.targets || options['targets-file'], 'comments verify --account ALIAS --targets JSON_OR_FILE'),
      creatorName: options['creator-name'] || '',
      window: options.window || 'background',
    });
    else if (subcommand === 'reply') result = await controller.commentsReply(alias, {
      plan: requireValue(options.plan || options['plan-file'], 'comments reply --account ALIAS --plan JSON_OR_FILE'),
      outFile: options.out || options['out-file'] || '',
      creatorName: options['creator-name'] || '',
      onlyLabel: options['only-label'] || '',
      window: options.window || 'foreground',
    });
    else throw new Error(`Unknown comments command: ${subcommand}`);
  }
  else if (command === 'original') {
    const [subcommand = 'audit'] = positionals;
    const alias = requireValue(options.account, `original ${subcommand} --account ALIAS`);
    if (subcommand === 'audit') {
      result = await controller.originalAudit(alias, {
        days: options.days != null ? Number(options.days) : 180,
        all: Boolean(options.all),
        notes: options.notes ? listIds(options.notes) : [],
        outFile: options.out || options['out-file'] || '',
        window: options.window || 'background',
      });
    } else if (subcommand === 'declare' || subcommand === 'backfill') {
      result = await controller.originalDeclare(alias, {
        notes: options.notes ? listIds(options.notes) : [],
        plan: options.plan ? await jsonOption(options.plan, '--plan') : null,
        days: options.days != null ? Number(options.days) : 180,
        all: Boolean(options.all),
        limit: integer(options.limit, 20, 200),
        delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 2200,
        dryRun: Boolean(options['dry-run']),
        outFile: options.out || options['out-file'] || '',
        window: options.window || 'foreground',
      });
    } else {
      throw new Error(`Unknown original command: ${subcommand}`);
    }
  }
  else if (command === 'profile') {
    const [subcommand = 'show'] = positionals;
    const alias = requireValue(options.account, `profile ${subcommand} --account ALIAS`);
    if (subcommand === 'show' || subcommand === 'read') {
      result = await controller.profileShow(alias, { window: options.window || 'background' });
    } else if (command === 'profile' && subcommand === 'update') {
      result = await controller.profileUpdate(alias, {
        nickname: options.nickname || '',
        desc: options.desc ?? null,
        redId: options['red-id'] || '',
        gender: options.gender || '',
        avatar: options.avatar ? path.resolve(options.avatar) : '',
        window: options.window || 'background',
      });
    } else {
      throw new Error(`Unknown profile command: ${subcommand}`);
    }
  }
  else if (command === 'report') result = controller.report({ account: options.account, limit: integer(options.limit, 50) });
  else if (command === 'scaffold') {
    const input = requireValue(positionals[0], 'scaffold AUDIT_JSON --out DIRECTORY');
    const audit = JSON.parse(await fs.readFile(input, 'utf8'));
    if (!Array.isArray(audit.candidates)) throw new Error('Audit JSON must contain candidates');
    const root = path.resolve(requireValue(options.out, 'scaffold AUDIT_JSON --out DIRECTORY'));
    const created = [];
    for (const row of audit.candidates.slice(0, integer(options.limit, 4))) created.push(await createReviewWorkspace({ root, row, existingNoteId: row.id }));
    result = { ok: true, root, created };
  }
  else if (command === 'daemon') {
    const { runDaemon } = await import('./lib/daemon.mjs');
    result = await runDaemon(options);
  }
  else if (['patient-comments', 'patient_comment'].includes(command)) {
    const [subcommand = 'audit'] = positionals;
    const {
      diagnoseEpisodeProsodyAndTypos,
      runPatientCommentApply,
      runPatientCommentAudit,
      validateReplyPlan,
    } = await import('./lib/patient_comment.mjs');
    const defaultAccount = options.account || listAccounts()[0]?.alias || '';
    if (subcommand === 'audit') {
      result = await runPatientCommentAudit(controller, {
        account: requireValue(defaultAccount, 'patient-comments audit --account ALIAS'),
        pages: options.pages != null ? Number(options.pages) : 6,
        sinceHours: options['since-hours'] != null ? Number(options['since-hours']) : 0,
        verifyLive: !options['no-verify-live'],
        outFile: options.out || '',
        window: options.window || 'background',
      });
    } else if (subcommand === 'diagnose-note') {
      result = await diagnoseEpisodeProsodyAndTypos({
        account: defaultAccount || 'general',
        noteId: options['note-id'] || '',
        noteTitle: options['note-title'] || '',
        bundleDir: options['bundle-dir'] || '',
        srtPath: options.srt || '',
        copyPath: options.copy || '',
        narrationPath: options.narration || '',
      });
    } else if (subcommand === 'validate-plan') {
      const planDoc = await jsonOption(requireValue(options.plan, 'patient-comments validate-plan --plan JSON_OR_FILE'), '--plan');
      const validated = validateReplyPlan(planDoc, { account: options.account || '' });
      result = { ok: true, kind: 'patient_comment', validated_count: validated.length };
    } else if (subcommand === 'apply') {
      result = await runPatientCommentApply(controller, {
        account: requireValue(defaultAccount, 'patient-comments apply --account ALIAS --plan JSON_OR_FILE'),
        plan: requireValue(options.plan, 'patient-comments apply --plan JSON_OR_FILE'),
        receiptsFile: options.receipts || '',
        onlyLabel: options['only-label'] || '',
        dryRun: Boolean(options['dry-run']),
        window: options.window || 'foreground',
      });
    } else {
      throw new Error(`Unknown patient-comments command: ${subcommand}`);
    }
  }
  else if (['original-backfill', 'original_backfill'].includes(command)) {
    const { runOriginalBackfill } = await import('./lib/original_backfill.mjs');
    result = await runOriginalBackfill(controller, options);
  }
  else if (['collection-sync', 'collection_sync'].includes(command)) {
    const { runCollectionSync } = await import('./lib/collection_sync.mjs');
    result = await runCollectionSync(controller, {
      account: options.account || 'all',
      status: Boolean(options.status),
      withNotes: Boolean(options['with-notes']),
      ensureCollections: Boolean(options['ensure-collections']),
      migrateAndBackfill: Boolean(options['migrate-and-backfill'] || options.backfill),
      pruneEmptyLegacy: Boolean(options['prune-empty-legacy']),
      continuous: Boolean(options.continuous),
      ifUnassigned: Boolean(options['if-unassigned']),
      assignNote: options['assign-note'] || '',
      seriesId: options['series-id'] || '',
      domainId: options['domain-id'] || '',
      taxonomyPath: options.taxonomy || null,
      ledgerPath: options.ledger || null,
      stateFile: options['state-file'] || null,
      batchSize: options['batch-size'] != null ? Number(options['batch-size']) : 20,
      maxNotes: options['max-notes'] != null ? Number(options['max-notes']) : 5000,
      delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 550,
      dryRun: Boolean(options['dry-run']),
      window: options.window || 'background',
    });
  }
  else if (['board-sync', 'board_sync'].includes(command)) {
    const { runBoardSync } = await import('./lib/board_sync.mjs');
    result = await runBoardSync(controller, {
      account: options.account || 'all',
      status: Boolean(options.status),
      ensureBoards: Boolean(options['ensure-boards']),
      backfill: Boolean(options.backfill),
      reorderTouch: Boolean(options['reorder-touch']),
      continuous: Boolean(options.continuous),
      assignNote: options['assign-note'] || '',
      seriesId: options['series-id'] || '',
      domainId: options['domain-id'] || '',
      taxonomyPath: options.taxonomy || null,
      ledgerPath: options.ledger || null,
      stateFile: options['state-file'] || null,
      perBoardSeed: options['per-board-seed'] != null ? Number(options['per-board-seed']) : 0,
      maxNotes: options['max-notes'] != null ? Number(options['max-notes']) : 200,
      delayMs: options['delay-ms'] != null ? Number(options['delay-ms']) : 1100,
      dryRun: Boolean(options['dry-run']),
      window: options.window || 'background',
    });
  }
  else if (['creator-metrics', 'creator_card_metrics'].includes(command)) {
    const { runCreatorCardMetrics } = await import('./lib/creator_card_metrics.mjs');
    result = await runCreatorCardMetrics(controller, {
      account: requireValue(options.account, 'creator-metrics --account ID_OR_ALIAS'),
      limit: options.limit != null ? Number(options.limit) : 0,
      snapshotPath: options.snapshot || null,
      ledgerPath: options.ledger || null,
      minAgeSeconds: options['min-age-seconds'] != null ? Number(options['min-age-seconds']) : 0,
      expectAccount: options['expect-account'] || '',
      dryRun: Boolean(options['dry-run']),
      window: options.window || 'background',
    });
  }
  else throw new Error(`Unknown command: ${command}; run xhs-ops help`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result?.ok === false) process.exitCode = 1;
  return result;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { process.stderr.write(`${JSON.stringify({ ok: false, error: error.message })}\n`); process.exitCode = 1; });
}
