import * as path from 'node:path';
import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

function unwrapOriginalResponse(response, label) {
  if (response.exitCode !== 0 || response.json == null) {
    const err = new Error(response.stderr?.trim() || `${label} failed`);
    err.code = response.timedOut ? 'adapter_timeout' : 'original_command_failed';
    throw err;
  }
  return rowOf(response.json);
}

function normalizeNoteTokens(notes) {
  const list = (Array.isArray(notes) ? notes : String(notes || '').split(','))
    .map(s => String(s).trim())
    .filter(Boolean);
  for (const token of list) {
    const [id, kind] = token.split(':');
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error(`Invalid 24-character note ID: ${token}`);
    if (kind && !['video', 'normal', 'image'].includes(kind)) {
      throw new Error(`Invalid note type suffix in "${token}"; expected :video or :normal`);
    }
  }
  return list.map(token => {
    const [id, kind] = token.split(':');
    const normKind = kind === 'image' ? 'normal' : kind;
    return normKind ? `${id.toLowerCase()}:${normKind}` : id.toLowerCase();
  });
}

export async function auditOriginalDeclarations(alias, {
  days = 180,
  all = false,
  notes = [],
  outFile = '',
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const noteTokens = normalizeNoteTokens(notes);
  const args = [
    'xiaohongshu', 'steward-original', 'audit',
    '--user-id', account.userId,
    '--days', String(all ? 0 : Math.max(0, Number(days) ?? 180)),
    ...(all ? ['--all', 'true'] : []),
    ...(noteTokens.length ? ['--notes', noteTokens.join(',')] : []),
    ...(outFile ? ['--out-file', path.resolve(String(outFile))] : []),
    ...browserArgsFor({ mode: 'read', window }),
  ];
  const res = await runOpencli(args, { profile: account.profile, timeoutMs: 360_000 });
  const payload = unwrapOriginalResponse(res, 'Original audit');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}

export async function declareOriginalNotes(alias, {
  notes = [],
  plan = null,
  days = 180,
  all = false,
  limit = 20,
  delayMs = 2200,
  dryRun = false,
  outFile = '',
  window = 'foreground',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });

  let resolvedPlan = plan;
  const noteTokens = normalizeNoteTokens(notes);
  if (!resolvedPlan && !noteTokens.length) {
    const audit = await auditOriginalDeclarations(alias, {
      days,
      all,
      window: 'background',
      home,
    });
    const candidates = Array.isArray(audit.eligibleNotes) ? audit.eligibleNotes : [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    if (!candidates.length) {
      return {
        ok: true,
        account: alias,
        action: 'declare',
        dryRun,
        requestedCount: 0,
        processedCount: 0,
        declaredVerifiedCount: 0,
        alreadyDeclaredCount: audit.declaredCount || 0,
        remainingEligibleCount: 0,
        auditSummary: {
          scope: audit.scope,
          inScopeCount: audit.inScopeCount,
          declaredCount: audit.declaredCount,
          eligibleBackfillCount: 0,
          ineligibleShortVideoCount: audit.ineligibleShortVideoCount,
        },
        results: [],
      };
    }
    resolvedPlan = candidates.slice(0, cap).map(item => ({
      id: item.id,
      type: item.type,
      title: item.title,
    }));
  }

  let targetCount = noteTokens.length;
  const args = [
    'xiaohongshu', 'steward-original', 'declare',
    '--user-id', account.userId,
    '--delay-ms', String(Math.max(400, Number(delayMs) || 2200)),
    ...(dryRun ? ['--dry-run', 'true'] : []),
    ...(outFile ? ['--out-file', path.resolve(String(outFile))] : []),
  ];
  if (resolvedPlan != null) {
    const parsed = typeof resolvedPlan === 'string' ? JSON.parse(resolvedPlan) : resolvedPlan;
    const arr = Array.isArray(parsed) ? parsed : (parsed.notes || parsed.items || []);
    targetCount = arr.length;
    args.push('--plan', JSON.stringify(arr));
  } else {
    args.push('--notes', noteTokens.join(','));
  }
  args.push(...browserArgsFor({ mode: dryRun ? 'read' : 'write', window }));

  const perNoteBudgetMs = Math.max(25_000, Number(delayMs || 2200) + 22_000);
  const timeoutMs = Math.max(120_000, Math.min(1_800_000, targetCount * perNoteBudgetMs));
  const res = await runOpencli(args, { profile: account.profile, timeoutMs });
  const payload = unwrapOriginalResponse(res, 'Original declare');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}
