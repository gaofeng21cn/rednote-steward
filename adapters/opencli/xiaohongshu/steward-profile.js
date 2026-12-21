/**
 * Xiaohongshu User Profile Read & Edit OpenCLI Adapter (`steward-profile`).
 *
 * Reads and updates creator public profile fields (avatar, nickname, RedNote ID,
 * bio description, and gender) through the logged-in web session's signed Webpack
 * client (`postApiSnsWebV1UserInfo` & `useUploader({ bizName: 'sns', scene: 'avatar' })`),
 * with lock-screen immunity (`lockfree.mjs`) and deterministic tab cleanup (`owned-tab.mjs`).
 */
import * as fs from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { resolveXhsUserId } from '../../../node_modules/@jackwener/opencli/clis/xiaohongshu/collection-helpers.js';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

function unicodeLength(value) {
  return [...String(value ?? '')].length;
}

function normalizeBioText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').trim();
}

function normalizeGenderValue(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s === '1' || s === 'male' || s === '男') return '1';
  if (s === '2' || s === 'female' || s === '女') return '2';
  throw new ArgumentError(`Unsupported --gender value "${raw}"; expected 1|male|男 or 2|female|女`);
}

export async function runStewardProfile(page, kwargs) {
  const action = String(kwargs.action || 'show').trim().toLowerCase();
  if (!['show', 'read', 'update'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-profile action "${action}"; expected show or update`);
  }

  const nickname = String(kwargs.nickname ?? '').trim();
  const redId = String(kwargs['red-id'] ?? '').trim();
  const hasDesc = kwargs.desc !== undefined && kwargs.desc !== null && String(kwargs.desc) !== '';
  const desc = hasDesc ? normalizeBioText(kwargs.desc) : '';
  const gender = normalizeGenderValue(kwargs.gender);
  const avatarPath = String(kwargs.avatar ?? '').trim();

  if (nickname && unicodeLength(nickname) > 24) {
    throw new ArgumentError(`Nickname "${nickname}" exceeds 24 characters`);
  }
  if (hasDesc && unicodeLength(desc) > 100) {
    throw new ArgumentError(`Profile description exceeds 100 characters (${unicodeLength(desc)})`);
  }
  if (redId && !/^[A-Za-z0-9_]{6,15}$/.test(redId)) {
    throw new ArgumentError(`RedNote ID "${redId}" must be 6-15 letters, numbers, or underscores`);
  }

  let avatarDataUri = '';
  if (avatarPath) {
    if (!fs.existsSync(avatarPath)) {
      throw new ArgumentError(`Avatar image file not found: ${avatarPath}`);
    }
    const buf = fs.readFileSync(avatarPath);
    const mime = avatarPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    avatarDataUri = `data:${mime};base64,${buf.toString('base64')}`;
  }

  if (action === 'update' && !nickname && !redId && !hasDesc && !gender && !avatarDataUri) {
    throw new ArgumentError('steward-profile update requires at least one of --nickname, --desc, --avatar, --red-id, or --gender');
  }

  const userId = await resolveXhsUserId(page);
  await ensureLockFreePage(page, { force: true });
  await pumpCompositorFrame(page);

  const payload = {
    action,
    nickname,
    redId,
    hasDesc,
    desc,
    gender,
    avatarDataUri,
  };

  const result = await page.evaluate(`(async (input) => {
    if (!Array.isArray(window.webpackChunkxhs_pc_web)) {
      return { ok: false, error: 'webpackChunkxhs_pc_web unavailable on page' };
    }
    let modUser = null;
    let modUpload = null;
    window.webpackChunkxhs_pc_web.push([[Symbol()], {}, (req) => {
      try { modUser = req(25717); } catch {}
      try { modUpload = req(23041); } catch {}
      if ((!modUser || !modUpload) && req && req.m) {
        for (const id of Object.keys(req.m)) {
          try {
            const m = req(id);
            if (!modUser && m && typeof m.R6 === 'function' && typeof m.gB === 'function' && typeof m.fs === 'function') {
              modUser = m;
            }
            if (!modUpload && m && typeof m.ZP === 'function' && String(req.m[id]).includes('upload/permit')) {
              modUpload = m;
            }
            if (modUser && modUpload) break;
          } catch {}
        }
      }
    }]);

    if (!modUser || typeof modUser.gB !== 'function' || typeof modUser.fs !== 'function') {
      return { ok: false, error: 'Unable to locate signed Xiaohongshu user profile module' };
    }

    const beforeSelf = await modUser.gB();
    const beforeMe = await modUser.fs();
    const before = {
      userId: String(beforeMe?.userId || ''),
      nickname: String(beforeSelf?.basicInfo?.nickname ?? beforeMe?.nickname ?? ''),
      redId: String(beforeSelf?.basicInfo?.redId ?? beforeMe?.redId ?? ''),
      desc: String(beforeSelf?.basicInfo?.desc ?? beforeMe?.desc ?? ''),
      gender: Number(beforeSelf?.basicInfo?.gender ?? beforeMe?.gender ?? 0),
      avatar: String(beforeSelf?.basicInfo?.imageb || beforeSelf?.basicInfo?.images || beforeMe?.imageb || ''),
    };

    if (input.action !== 'update') {
      return { ok: true, profile: before };
    }

    const applied = {};
    const skippedUnchanged = [];

    if (input.avatarDataUri) {
      if (!modUpload || typeof modUpload.ZP !== 'function') {
        return { ok: false, error: 'Unable to locate signed Xiaohongshu ROS image uploader module' };
      }
      const { uploadImage } = await modUpload.ZP({ bizName: 'sns', scene: 'avatar' });
      const upRes = await uploadImage(input.avatarDataUri, true);
      const fileId = String(upRes?.fileId || '').trim();
      if (!fileId) {
        return { ok: false, error: 'Avatar upload succeeded without returning a valid ROS fileId' };
      }
      await modUser.R6({ key: 'image', value: fileId });
      applied.avatarFileId = fileId;
    }

    if (input.nickname) {
      if (input.nickname === before.nickname) {
        skippedUnchanged.push('nickname');
      } else {
        await modUser.R6({ key: 'nickname', value: input.nickname });
        applied.nickname = input.nickname;
      }
    }

    if (input.redId) {
      if (input.redId === before.redId) {
        skippedUnchanged.push('redId');
      } else {
        await modUser.R6({ key: 'red_id', value: input.redId });
        applied.redId = input.redId;
      }
    }

    if (input.gender) {
      if (Number(input.gender) === before.gender) {
        skippedUnchanged.push('gender');
      } else {
        await modUser.R6({ key: 'web_gender', value: input.gender });
        applied.gender = Number(input.gender);
      }
    }

    if (input.hasDesc) {
      if (input.desc === before.desc) {
        skippedUnchanged.push('desc');
      } else {
        await modUser.R6({ key: 'desc', value: input.desc });
        applied.desc = input.desc;
      }
    }

    const afterSelf = await modUser.gB();
    const afterMe = await modUser.fs();
    const after = {
      userId: String(afterMe?.userId || before.userId),
      nickname: String(afterSelf?.basicInfo?.nickname ?? afterMe?.nickname ?? ''),
      redId: String(afterSelf?.basicInfo?.redId ?? afterMe?.redId ?? ''),
      desc: String(afterSelf?.basicInfo?.desc ?? afterMe?.desc ?? ''),
      gender: Number(afterSelf?.basicInfo?.gender ?? afterMe?.gender ?? 0),
      avatar: String(afterSelf?.basicInfo?.imageb || afterSelf?.basicInfo?.images || afterMe?.imageb || ''),
    };

    const checks = {};
    if (input.nickname) checks.nickname = after.nickname === input.nickname;
    if (input.redId) checks.redId = after.redId === input.redId;
    if (input.hasDesc) checks.desc = after.desc.replace(/\\r\\n/g, '\\n').trim() === input.desc;
    if (input.gender) checks.gender = after.gender === Number(input.gender);
    if (input.avatarDataUri) checks.avatar = Boolean(after.avatar) && after.avatar !== before.avatar;

    const allVerified = Object.values(checks).every(Boolean);
    return {
      ok: allVerified,
      before,
      after,
      applied,
      skippedUnchanged,
      checks,
    };
  })(${JSON.stringify(payload)})`);

  if (!result || result.ok === false) {
    throw new CommandExecutionError(
      result?.error
        ? `steward-profile failed: ${result.error}`
        : `steward-profile readback verification failed: ${JSON.stringify(result?.checks || result)}`
    );
  }
  return [{ userId, ...result }];
}

cli({
  site: 'xiaohongshu',
  name: 'steward-profile',
  description: 'Read or update Xiaohongshu user profile (avatar, nickname, RedNote ID, bio, gender)',
  access: 'write',
  strategy: Strategy.COOKIE,
  navigateBefore: false,
  browser: true,
  args: [
    { name: 'action', positional: true, default: 'show', help: 'Action: show or update' },
    { name: 'nickname', default: '', help: 'New public nickname (<= 24 chars)' },
    { name: 'desc', default: '', help: 'New profile bio description (<= 100 chars)' },
    { name: 'red-id', default: '', help: 'New RedNote ID (6-15 alphanumeric/underscore chars)' },
    { name: 'gender', default: '', help: 'Gender: 1|male|男 or 2|female|女' },
    { name: 'avatar', default: '', help: 'Local image path (.png/.jpg) to upload as profile avatar' },
  ],
  columns: ['ok', 'userId', 'profile', 'before', 'after', 'applied', 'skippedUnchanged', 'checks'],
  func: withOwnedTabCleanup(runStewardProfile),
});
