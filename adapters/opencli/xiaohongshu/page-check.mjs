import { AuthRequiredError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';

export function detectSecurityRateLimitUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  if (url.hostname !== 'xiaohongshu.com' && !url.hostname.endsWith('.xiaohongshu.com')) return null;
  const errorCode = url.searchParams.get('error_code');
  if (!/(?:^|\/)website-login\/error(?:\/|$)/i.test(url.pathname) && errorCode !== '300013') return null;
  return { code: errorCode || '300013', httpStatus: url.searchParams.get('httpStatus') || null, errorMsg: url.searchParams.get('error_msg') || '', url: url.href };
}

export function assertCreatorLocation(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new CommandExecutionError('The browser did not expose a valid creator URL'); }
  const rl = detectSecurityRateLimitUrl(url.href);
  if (rl) throw new CliError('SECURITY_RATE_LIMIT_300013', `security_rate_limit_300013: Xiaohongshu security rate-limit (code=${rl.code}${rl.errorMsg ? `, ${rl.errorMsg}` : ''}) at ${url.origin}${url.pathname}`, 'Pause this account for security cooldown before retrying.', 78);
  const trusted = url.hostname === 'creator.xiaohongshu.com' || url.hostname === 'passport.xiaohongshu.com';
  if (trusted && /(?:^|\/)(captcha|verify|verification|risk-control|security-check)(?:\/|$)/i.test(url.pathname)) {
    throw new CliError('VERIFICATION_REQUIRED', 'Xiaohongshu requires account verification in this Chrome profile', 'Complete the visible platform verification, then inspect the current task before continuing.', 77);
  }
  if (url.hostname === 'passport.xiaohongshu.com' || (url.origin === 'https://creator.xiaohongshu.com' && /(?:^|\/)(login|passport|website-login)(?:\/|$)/i.test(url.pathname))) {
    throw new AuthRequiredError('creator.xiaohongshu.com');
  }
  if (url.origin !== 'https://creator.xiaohongshu.com') throw new CommandExecutionError('The browser left the Xiaohongshu creator origin');
  return { origin: url.origin, pathname: url.pathname };
}
