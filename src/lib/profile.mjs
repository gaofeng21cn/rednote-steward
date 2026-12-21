import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

function prepareCompactAvatarIfNeeded(avatarPath) {
  if (!avatarPath) return { resolvedPath: '', cleanup: () => {} };
  const abs = path.resolve(avatarPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Avatar file does not exist: ${abs}`);
  }
  const stat = fs.statSync(abs);
  if (process.platform === 'darwin' && (abs.toLowerCase().endsWith('.png') || stat.size > 350_000)) {
    const tmpJpg = path.join(os.tmpdir(), `xhs-avatar-${process.pid}-${Date.now()}.jpg`);
    try {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '94', abs, '--out', tmpJpg], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      if (fs.existsSync(tmpJpg)) {
        return {
          resolvedPath: tmpJpg,
          cleanup: () => {
            try { fs.unlinkSync(tmpJpg); } catch {}
          },
        };
      }
    } catch {}
  }
  return { resolvedPath: abs, cleanup: () => {} };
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

export async function updateProfile(alias, {
  nickname = '',
  desc = null,
  redId = '',
  gender = '',
  avatar = '',
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const prepared = prepareCompactAvatarIfNeeded(avatar);
  try {
    const args = [
      'xiaohongshu', 'steward-profile', 'update',
      ...(nickname ? ['--nickname', String(nickname)] : []),
      ...(desc !== null && desc !== undefined ? ['--desc', String(desc)] : []),
      ...(redId ? ['--red-id', String(redId)] : []),
      ...(gender ? ['--gender', String(gender)] : []),
      ...(prepared.resolvedPath ? ['--avatar', prepared.resolvedPath] : []),
      ...browserArgsFor({ mode: 'write', window }),
    ];
    const res = await runOpencli(args, { profile: account.profile, timeoutMs: 180_000 });
    return { ok: true, account: alias, ...unwrapProfileResponse(res, 'Profile update') };
  } finally {
    prepared.cleanup();
  }
}
