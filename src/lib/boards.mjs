import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

function unwrapBoardResponse(response, label) {
  if (response.exitCode !== 0 || response.json == null) {
    const err = new Error(response.stderr?.trim() || `${label} failed`);
    err.code = response.timedOut ? 'adapter_timeout' : 'boards_command_failed';
    throw err;
  }
  return rowOf(response.json);
}

export async function listBoards(alias, { window = 'background', home } = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-boards', 'list',
    '--user-id', account.userId,
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 120_000 });
  return { ok: true, account: alias, ...unwrapBoardResponse(res, 'Boards list') };
}

export async function listBoardNotes(alias, { board, window = 'background', home } = {}) {
  if (!String(board || '').trim()) throw new Error('A board ID or title is required');
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-boards', 'notes',
    '--user-id', account.userId,
    '--board', String(board).trim(),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 180_000 });
  return { ok: true, account: alias, ...unwrapBoardResponse(res, 'Board notes') };
}

export async function ensureBoards(alias, {
  title = '',
  desc = '',
  privacy = 'public',
  specs = null,
  privatizeUnlisted = false,
  deleteEmptyUnlisted = false,
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const args = [
    'xiaohongshu', 'steward-boards', 'ensure',
    '--user-id', account.userId,
    ...(specs != null ? ['--specs', typeof specs === 'string' ? specs : JSON.stringify(specs)] : []),
    ...(title ? ['--title', String(title)] : []),
    ...(desc ? ['--desc', String(desc)] : []),
    ...(privacy ? ['--privacy', String(privacy)] : []),
    ...(privatizeUnlisted ? ['--privatize-unlisted', 'true'] : []),
    ...(deleteEmptyUnlisted ? ['--delete-empty-unlisted', 'true'] : []),
    ...browserArgsFor({ mode: 'write', window }),
  ];
  const res = await runOpencli(args, { profile: account.profile, timeoutMs: 240_000 });
  return { ok: true, account: alias, ...unwrapBoardResponse(res, 'Boards ensure') };
}

export async function assignBoardNotes(alias, {
  board,
  notes = [],
  delayMs = 1000,
  window = 'background',
  home,
} = {}) {
  if (!String(board || '').trim()) throw new Error('A target board ID or title is required');
  const noteList = (Array.isArray(notes) ? notes : String(notes || '').split(','))
    .map(s => String(s).trim())
    .filter(Boolean);
  if (!noteList.length) throw new Error('At least one 24-character note ID is required');
  for (const id of noteList) {
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error(`Invalid 24-character note ID: ${id}`);
  }
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-boards', 'assign',
    '--user-id', account.userId,
    '--board', String(board).trim(),
    '--notes', noteList.join(','),
    '--delay-ms', String(Math.max(250, Number(delayMs) || 1000)),
    ...browserArgsFor({ mode: 'write', window }),
  ], { profile: account.profile, timeoutMs: Math.max(120_000, noteList.length * (Number(delayMs) + 3000)) });
  const payload = unwrapBoardResponse(res, 'Boards assign');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}

export async function reorderBoards(alias, { order = [], window = 'background', home } = {}) {
  const list = (Array.isArray(order) ? order : String(order || '').split(','))
    .map(s => String(s).trim())
    .filter(Boolean);
  if (!list.length) throw new Error('A nonempty board order list is required');
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-boards', 'reorder',
    '--user-id', account.userId,
    '--order', list.join(','),
    ...browserArgsFor({ mode: 'write', window }),
  ], { profile: account.profile, timeoutMs: 180_000 });
  return { ok: true, account: alias, ...unwrapBoardResponse(res, 'Boards reorder') };
}
