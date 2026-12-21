import * as path from 'node:path';
import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

function unwrapCommentResponse(response, label) {
  if (response.exitCode !== 0 || response.json == null) {
    const err = new Error(response.stderr?.trim() || `${label} failed`);
    err.code = response.timedOut ? 'adapter_timeout' : 'comments_command_failed';
    throw err;
  }
  return rowOf(response.json);
}

export async function auditCommentMentions(alias, { pages = 5, window = 'background', home } = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const clampedPages = Math.min(15, Math.max(1, Number(pages) || 5));
  const res = await runOpencli([
    'xiaohongshu', 'steward-comments', 'mentions',
    '--pages', String(clampedPages),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 180_000 });
  const payload = unwrapCommentResponse(res, 'Comments mentions audit');
  if (payload?.error) throw new Error(`Comment mentions audit failed: ${payload.error}`);
  return { ok: true, account: alias, ...payload };
}

export async function verifyCommentThreads(alias, {
  targets,
  creatorName = '',
  window = 'background',
  home,
} = {}) {
  if (targets == null || (typeof targets === 'string' && !targets.trim())) {
    throw new Error('targets (JSON array or file path) is required');
  }
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const resolvedCreator = String(creatorName || account.name || '').trim();
  const targetsArg = typeof targets === 'string' ? targets : JSON.stringify(targets);
  const res = await runOpencli([
    'xiaohongshu', 'steward-comments', 'verify',
    '--targets-file', targetsArg,
    ...(resolvedCreator ? ['--creator-name', resolvedCreator] : []),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 240_000 });
  const payload = unwrapCommentResponse(res, 'Comments verify');
  return { ok: true, account: alias, ...payload };
}

export async function replyComments(alias, {
  plan,
  outFile = '',
  creatorName = '',
  onlyLabel = '',
  window = 'foreground',
  home,
} = {}) {
  if (plan == null || (typeof plan === 'string' && !plan.trim())) {
    throw new Error('plan (JSON array/object or file path) is required');
  }
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const resolvedCreator = String(creatorName || account.name || '').trim();
  const planArg = typeof plan === 'string' ? plan : JSON.stringify(plan);
  const resolvedOut = outFile ? path.resolve(outFile) : '';
  const res = await runOpencli([
    'xiaohongshu', 'steward-comments', 'reply',
    '--plan-file', planArg,
    ...(resolvedOut ? ['--out-file', resolvedOut] : []),
    ...(resolvedCreator ? ['--creator-name', resolvedCreator] : []),
    ...(onlyLabel ? ['--only-label', String(onlyLabel)] : []),
    ...browserArgsFor({ mode: 'write', window }),
  ], { profile: account.profile, timeoutMs: 600_000 });
  const payload = unwrapCommentResponse(res, 'Comments reply');
  return {
    ok: payload?.ok !== false,
    account: alias,
    ...(resolvedOut ? { outFile: resolvedOut } : {}),
    ...payload,
  };
}
