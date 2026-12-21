/**
 * Xiaohongshu User Profile Read & Audit-Aware Inspection OpenCLI Adapter (`steward-profile`).
 *
 * Reads both self-view (`selfinfo` / `user/me`) and external-visitor view (`otherinfo`)
 * so pending moderation or rollback states are immediately visible.
 *
 * NOTE: Direct PC Web profile mutations (`/api/sns/web/v1/user/info`) are fail-closed
 * by default because Xiaohongshu deprecated web profile editing UI and async risk/medical
 * bundle re-audits can reset uncertified account profiles to default placeholders.
 */
import * as fs from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { resolveXhsUserId } from '../../../node_modules/@jackwener/opencli/clis/xiaohongshu/collection-helpers.js';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

export async function runStewardProfile(page, kwargs) {
  const action = String(kwargs.action || 'show').trim().toLowerCase();
  if (!['show', 'read', 'update'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-profile action "${action}"; expected show or update`);
  }

  if (action === 'update' && String(kwargs['allow-unsafe-web-write'] || '') !== 'true') {
    throw new CommandExecutionError(
      'PC Web profile mutation (/api/sns/web/v1/user/info) is disabled by safety policy: Xiaohongshu async risk/compliance review can reset avatar, nickname, and bio on uncertified accounts. Perform profile edits in the Xiaohongshu Mobile App (我 → 编辑资料).'
    );
  }

  const targetUserId = String(kwargs['target-user-id'] ?? '').trim();
  const userId = await resolveXhsUserId(page);
  await ensureLockFreePage(page, { force: true });
  await pumpCompositorFrame(page);

  const result = await page.evaluate(`(async (input) => {
    if (!Array.isArray(window.webpackChunkxhs_pc_web)) {
      return { ok: false, error: 'webpackChunkxhs_pc_web unavailable on page' };
    }
    let modUser = null;
    window.webpackChunkxhs_pc_web.push([[Symbol()], {}, (req) => {
      try { modUser = req(25717); } catch {}
      if (!modUser && req && req.m) {
        for (const id of Object.keys(req.m)) {
          try {
            const m = req(id);
            if (m && typeof m.gB === 'function' && typeof m.fs === 'function') {
              modUser = m;
              break;
            }
          } catch {}
        }
      }
    }]);

    if (!modUser || typeof modUser.gB !== 'function' || typeof modUser.fs !== 'function') {
      return { ok: false, error: 'Unable to locate signed Xiaohongshu user profile module' };
    }

    const queryUid = input.targetUserId || '';
    if (queryUid && typeof modUser.fg === 'function') {
      const other = await modUser.fg({ targetUserId: queryUid });
      return {
        ok: true,
        view: 'external_visitor',
        profile: {
          userId: queryUid,
          nickname: String(other?.basicInfo?.nickname ?? ''),
          redId: String(other?.basicInfo?.redId ?? ''),
          desc: String(other?.basicInfo?.desc ?? ''),
          gender: Number(other?.basicInfo?.gender ?? 0),
          avatar: String(other?.basicInfo?.imageb || other?.basicInfo?.images || ''),
        },
      };
    }

    const selfData = await modUser.gB();
    const meData = await modUser.fs();
    const uid = String(meData?.userId || '');
    const selfProfile = {
      userId: uid,
      nickname: String(selfData?.basicInfo?.nickname ?? meData?.nickname ?? ''),
      redId: String(selfData?.basicInfo?.redId ?? meData?.redId ?? ''),
      desc: String(selfData?.basicInfo?.desc ?? meData?.desc ?? ''),
      gender: Number(selfData?.basicInfo?.gender ?? meData?.gender ?? 0),
      avatar: String(selfData?.basicInfo?.imageb || selfData?.basicInfo?.images || meData?.imageb || ''),
    };
    let publicProfile = null;
    if (uid && typeof modUser.fg === 'function') {
      try {
        const other = await modUser.fg({ targetUserId: uid });
        publicProfile = {
          nickname: String(other?.basicInfo?.nickname ?? ''),
          redId: String(other?.basicInfo?.redId ?? ''),
          desc: String(other?.basicInfo?.desc ?? ''),
          avatar: String(other?.basicInfo?.imageb || other?.basicInfo?.images || ''),
        };
      } catch {}
    }
    return {
      ok: true,
      view: 'self_and_public',
      profile: selfProfile,
      publicProfile,
      moderationPendingOrDiverged: Boolean(
        publicProfile && (
          publicProfile.nickname !== selfProfile.nickname ||
          publicProfile.desc !== selfProfile.desc
        )
      ),
    };
  })(${JSON.stringify({ targetUserId })})`);

  if (!result || result.ok === false) {
    throw new CommandExecutionError(result?.error || 'steward-profile read failed');
  }
  return [{ userId, ...result }];
}

cli({
  site: 'xiaohongshu',
  name: 'steward-profile',
  description: 'Read Xiaohongshu self and external-visitor profile state (PC Web writes fail-closed for account safety)',
  access: 'read',
  strategy: Strategy.COOKIE,
  navigateBefore: false,
  browser: true,
  args: [
    { name: 'action', positional: true, default: 'show', help: 'Action: show' },
    { name: 'target-user-id', default: '', help: 'Optional target userId to inspect from external visitor view' },
    { name: 'allow-unsafe-web-write', default: 'false', help: 'Fail-closed safety lock against legacy PC Web profile writes' },
  ],
  columns: ['ok', 'userId', 'view', 'profile', 'publicProfile', 'moderationPendingOrDiverged'],
  func: withOwnedTabCleanup(runStewardProfile),
});
