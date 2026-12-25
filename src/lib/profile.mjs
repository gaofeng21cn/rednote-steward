import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

function unwrapProfileResponse(response, label) {
  if (response.exitCode !== 0 || response.json == null) {
    const err = new Error(response.stderr?.trim() || `${label} failed`);
    err.code = response.timedOut ? 'adapter_timeout' : 'profile_command_failed';
    throw err;
  }
  return rowOf(response.json);
}

export async function showProfile(alias, { window = 'background', home } = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-profile', 'show',
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 120_000 });
  return { ok: true, account: alias, ...unwrapProfileResponse(res, 'Profile show') };
}
