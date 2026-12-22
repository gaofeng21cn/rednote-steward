import { AuthRequiredError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';

/** Detect Xiaohongshu security rate-limit error redirects (e.g. website-login/error?error_code=300013). */
export function detectSecurityRateLimitUrl(value) {
  let url;
  try { url = new URL(String(value)); }
  catch { return null; }
  const isXhsHost = url.hostname === 'xiaohongshu.com' || url.hostname.endsWith('.xiaohongshu.com');
  if (!isXhsHost) return null;
  const isErrorRoute = /(?:^|\/)website-login\/error(?:\/|$)/i.test(url.pathname);
  const errorCode = url.searchParams.get('error_code');
  if (!isErrorRoute && errorCode !== '300013') return null;
  return {
    code: errorCode || '300013',
    httpStatus: url.searchParams.get('httpStatus') || null,
    errorMsg: url.searchParams.get('error_msg') || '',
    url: url.href,
  };
}

/** Classify the observed route only; redirect query values are not page state. */
export function assertCreatorLocation(value) {
  let url;
  try { url = new URL(String(value)); }
  catch { throw new CommandExecutionError('The browser did not expose a valid creator URL'); }
  const rateLimit = detectSecurityRateLimitUrl(url.href);
  if (rateLimit) {
    throw new CliError(
      'SECURITY_RATE_LIMIT_300013',
      `security_rate_limit_300013: Xiaohongshu security rate-limit (code=${rateLimit.code}${rateLimit.errorMsg ? `, ${rateLimit.errorMsg}` : ''}) at ${url.origin}${url.pathname}`,
      'Pause this account for security cooldown before retrying.',
      78,
    );
  }
  const trustedHost = url.hostname === 'creator.xiaohongshu.com' || url.hostname === 'passport.xiaohongshu.com';
  if (trustedHost && /(?:^|\/)(captcha|verify|verification|risk-control|security-check)(?:\/|$)/i.test(url.pathname)) {
    throw new CliError('VERIFICATION_REQUIRED', 'Xiaohongshu requires account verification in this Chrome profile',
      'Complete the visible platform verification, then inspect the current task before continuing.', 77);
  }
  if (url.hostname === 'passport.xiaohongshu.com' ||
      (url.origin === 'https://creator.xiaohongshu.com' && /(?:^|\/)(login|passport|website-login)(?:\/|$)/i.test(url.pathname))) {
    throw new AuthRequiredError('creator.xiaohongshu.com');
  }
  if (url.origin !== 'https://creator.xiaohongshu.com') {
    throw new CommandExecutionError('The browser left the Xiaohongshu creator origin');
  }
  return { origin: url.origin, pathname: url.pathname };
}
