const DAILY_QUOTA_PATTERN = /daily_quota_exceeded|-14000|今日发布数达到上限|发布数达到上限|发布次数已达上限|明天再试/i;
const SECURITY_RATE_LIMIT_PATTERN = /security_rate_limit_300013|error_code=300013|website-login\/error|(?<![0-9])300013(?![0-9])|由于安全限制|检测到异常访问|访问频次异常/i;
const VERIFICATION_PATTERN = /verification_required|captcha|x-verify|human verification|security verification|人机验证|安全验证|滑块验证|验证码/i;
const AUTH_PATTERN = /auth_required|login_required|login_expired|not logged in|login (?:is )?required|login (?:has )?expired|登录失效|登录过期|请先登录/i;

export function nextLocalMidnightIso(from = new Date()) {
  const next = new Date(from.getTime());
  next.setHours(24, 5, 0, 0);
  return next.toISOString();
}

function collectSignals(error, response = null) {
  const parts = [];
  if (error) {
    if (error.code) parts.push(String(error.code));
    if (error.message) parts.push(String(error.message));
    if (error.detail) parts.push(JSON.stringify(error.detail));
  }
  if (response) {
    if (response.stderr) parts.push(String(response.stderr));
    if (response.stdout) parts.push(String(response.stdout));
    if (response.json) parts.push(JSON.stringify(response.json));
  }
  return parts.join('\n');
}

export function classifyExecutionBreakpoint(error, response = null, { now = new Date() } = {}) {
  const haystack = collectSignals(error, response);
  if (!haystack.trim()) return null;

  if (DAILY_QUOTA_PATTERN.test(haystack)) {
    return {
      kind: 'daily_quota_exceeded',
      platformCode: -14000,
      stopBatch: true,
      pauseQueue: true,
      retryAfter: nextLocalMidnightIso(now),
      summary: 'Platform daily publication quota reached; queue paused until quota resets.',
    };
  }
  if (SECURITY_RATE_LIMIT_PATTERN.test(haystack)) {
    return {
      kind: 'security_rate_limit_300013',
      platformCode: 300013,
      stopBatch: true,
      pauseQueue: true,
      retryAfter: new Date(now.getTime() + 90 * 60 * 1000).toISOString(),
      summary: 'Platform security rate-limit (300013) detected; account paused for 90-minute cooldown.',
    };
  }
  if (VERIFICATION_PATTERN.test(haystack)) {
    return {
      kind: 'verification_required',
      stopBatch: true,
      pauseQueue: true,
      retryAfter: null,
      summary: 'Platform verification or captcha gate detected; complete verification in Chrome before resuming.',
    };
  }
  if (AUTH_PATTERN.test(haystack)) {
    return {
      kind: 'auth_required',
      stopBatch: true,
      pauseQueue: true,
      retryAfter: null,
      summary: 'Creator session expired or login is required; sign in again in Chrome before resuming.',
    };
  }
  return null;
}
