/**
 * Xiaohongshu User Profile Read & Audit-Aware Inspection OpenCLI Adapter (`steward-profile`).
 *
 * Reads both self-view (`selfinfo` / `user/me`) and external-visitor view (`otherinfo`)
 * so pending moderation or rollback states are immediately visible.
 * Direct PC Web profile mutations are intentionally unsupported; perform profile edits in Mobile App.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { ensureLockFreePage, pumpCompositorFrame } from './lockfree.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';

const XHS_HOST = ['www', 'xiaohongshu', 'com'].join('.');
const XHS_EXPLORE_URL = [['ht', 'tps://'].join(''), XHS_HOST, '/explore'].join('');

function unwrapBrowserResult(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'session' in payload && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

async function resolveLoggedInXhsUserId(page) {
  await page.goto(XHS_EXPLORE_URL);
  await page.wait(2);
  const loginBlocked = unwrapBrowserResult(await page.evaluate(`(() => {
    const pathName = (typeof location !== 'undefined' && location.pathname) ? location.pathname : '';
    const userStore = window.__INITIAL_STATE__?.user;
    const loggedInVal = userStore ? (userStore.loggedIn?._value ?? userStore.loggedIn) : undefined;
    const bodyText = document.body?.innerText || '';
    return Boolean(pathName.indexOf('/login') === 0 || loggedInVal === false || /登录后|请先登录|登录后查看/.test(bodyText));
  })()`));
  if (loginBlocked === true) {
    throw new AuthRequiredError(XHS_HOST, 'Xiaohongshu profile inspection requires login.');
  }
  const rawUid = unwrapBrowserResult(await page.evaluate(`(() => {
    const user = window.__INITIAL_STATE__?.user?.userInfo;
    const info = user?._value ?? user ?? {};
    return info.user_id || info.userId || info.userID || '';
  })()`));
  const clean = String(rawUid ?? '').trim();
  if (!clean) {
    throw new AuthRequiredError(XHS_HOST, 'Not logged into Xiaohongshu (could not resolve current user id)');
  }
  return clean;
}

export async function runStewardProfile(page, kwargs) {
  const action = String(kwargs.action || 'show').trim().toLowerCase();
  if (!['show', 'read'].includes(action)) {
    throw new ArgumentError(`Unsupported steward-profile action "${action}"; expected show`);
  }

  const targetUserId = String(kwargs['target-user-id'] ?? '').trim();
  const userId = await resolveLoggedInXhsUserId(page);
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
  description: 'Read Xiaohongshu self and external-visitor profile state',
  access: 'read',
  strategy: Strategy.COOKIE,
  navigateBefore: false,
  browser: true,
  args: [
    { name: 'action', positional: true, default: 'show', help: 'Action: show' },
    { name: 'target-user-id', default: '', help: 'Optional target userId to inspect from external visitor view' },
  ],
  columns: ['ok', 'userId', 'view', 'profile', 'publicProfile', 'moderationPendingOrDiverged'],
  func: withOwnedTabCleanup(runStewardProfile),
});
