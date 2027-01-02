import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, CREATOR_ORIGIN } from './shared-dom.mjs';

export const creatorIdentityScript = () => `async () => {
  const response = await fetch('/api/galaxy/creator/home/personal_info', { credentials: 'include' });
  const result = await response.json();
  if (!response.ok || !result?.data) return { logged_in: false, status: response.status };
  const d = result.data;
  const cand = d.user_id || d.userId || d.userid || d.id || '';
  let userId = /^[a-f0-9]{24}$/i.test(String(cand)) ? String(cand) : '';
  const username = String(d.name || d.nickname || '');
  let identitySource = userId ? 'creator-personal-info' : 'unresolved';
  if (!userId && d.red_num) {
    let c = null; try { c = JSON.parse(localStorage.getItem('USER_INFO_FOR_BIZ') || 'null'); } catch {}
    if (c && String(c.redId) === String(d.red_num) && String(c.userName) === username && /^[a-f0-9]{24}$/i.test(String(c.userId))) {
      userId = String(c.userId); identitySource = 'creator-profile-linked-state';
    }
  }
  return { logged_in: true, userId, username, identitySource };
}`;

export async function readCreatorIdentity(page) {
  await page.goto(`${CREATOR_ORIGIN}/new/home`);
  const row = await page.evaluate(creatorIdentityScript());
  if (!row?.logged_in) throw new AuthRequiredError(CREATOR_HOST);
  if (!row.userId) throw new CommandExecutionError('Creator login is present, but its stable user ID is unavailable. Account binding needs a stable ID from the creator session.');
  return row;
}

cli({
  site: 'xiaohongshu', name: 'steward-account', description: 'Read the creator session account name and stable user ID',
  access: 'read', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false, args: [],
  columns: ['logged_in', 'userId', 'username', 'identitySource'],
  func: withOwnedTabCleanup(async (page) => [await readCreatorIdentity(page)]),
});
