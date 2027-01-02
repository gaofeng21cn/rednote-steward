import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import writeFileAtomic from 'write-file-atomic';
import { addAccount, listAccounts, stateRoot } from './config.mjs';
import { invalidateVerifiedIdentity, readAccount, rowOf, runOpencli } from './opencli.mjs';

export const OPENCLI_WEBSTORE_EXT_ID = 'ildkmabpimmkaediidaifkhjpohdnifk';
export const DEFAULT_SCREEN_GEOMETRY = '2280x960x24';
export const DEFAULT_SIDE_BY_SIDE_VIEWPORTS = Object.freeze([
  { x: 20, y: 45, width: 730, height: 870 },
  { x: 775, y: 45, width: 730, height: 870 },
  { x: 1530, y: 45, width: 730, height: 870 },
  { x: 395, y: 60, width: 730, height: 870 },
]);

export const defaultProfilesRoot = () => path.resolve(process.env.XHS_OPS_CHROME_PROFILES_ROOT || process.env.OPL_CHROME_PROFILES_ROOT || path.join(os.homedir(), '.local', 'share', 'opl-chrome-profiles'));

export function inspectProfileExtensionState(profileDir, extId = OPENCLI_WEBSTORE_EXT_ID) {
  let installed = false;
  try {
    for (const sub of fs.readdirSync(profileDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const base = path.join(profileDir, sub.name, 'Extensions', extId);
      if (fs.existsSync(base) && fs.readdirSync(base).some((v) => fs.existsSync(path.join(base, v, 'manifest.json')))) { installed = true; break; }
    }
  } catch {}
  let disableReasons = [];
  const securePrefs = path.join(profileDir, 'Default', 'Secure Preferences');
  if (fs.existsSync(securePrefs)) try {
    const ext = JSON.parse(fs.readFileSync(securePrefs, 'utf8'))?.extensions?.settings?.[extId];
    if (Array.isArray(ext?.disable_reasons)) disableReasons = ext.disable_reasons;
  } catch {}
  return { installed, pendingExternalToggle: disableReasons.includes(8192), disableReasons };
}

export function listProfilePids(profileDir, { execFileSyncFn = execFileSync } = {}) {
  try {
    const out = execFileSyncFn('pgrep', ['-f', `user-data-dir=${profileDir}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out ? out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid) : [];
  } catch { return []; }
}

export function probeProfileResourceUsage(profileDir, { pidsFn = listProfilePids, execFileSyncFn = execFileSync, readFileSyncFn = fs.readFileSync } = {}) {
  const pids = pidsFn(profileDir);
  if (!Array.isArray(pids) || !pids.length) return { running: false, pidCount: 0, rssKb: 0, rssMb: 0, metric: 'none', pids: [] };
  let pssKb = 0, pssHits = 0;
  for (const pid of pids) try {
    const line = String(readFileSyncFn(`/proc/${pid}/smaps_rollup`, 'utf8') || '').split('\n').find((l) => l.startsWith('Pss:'));
    const v = line ? Number(line.trim().split(/\s+/)[1]) : NaN;
    if (Number.isFinite(v) && v >= 0) { pssKb += v; pssHits += 1; }
  } catch {}
  if (pssHits > 0) return { running: true, pidCount: pids.length, rssKb: pssKb, rssMb: Math.round((pssKb / 1024) * 10) / 10, metric: 'pss', pids };
  let rssKb = 0;
  try {
    const out = execFileSyncFn('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const tok of String(out || '').trim().split(/\s+/)) { const v = Number(tok); if (Number.isFinite(v) && v > 0) rssKb += v; }
  } catch {}
  return { running: true, pidCount: pids.length, rssKb, rssMb: Math.round((rssKb / 1024) * 10) / 10, metric: 'rss', pids };
}

export function cleanupStaleProfileLocks(profileDir) {
  const removed = [];
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const t = path.join(profileDir, name);
    try { fs.lstatSync(t); fs.rmSync(t, { force: true }); removed.push(name); } catch {}
  }
  return removed;
}

export function resolveExtensionDir({ env = process.env, exists = fs.existsSync } = {}) {
  const raw = String(env.XHS_OPS_CHROME_EXTENSION_DIR || '').trim();
  if (!raw) return null;
  const abs = path.resolve(raw);
  return exists(path.join(abs, 'manifest.json')) ? abs : null;
}

export function resolveLinuxChromeBinary({ env = process.env, exists = fs.existsSync } = {}) {
  return [env.XHS_OPS_CHROME_BIN, '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((c) => c && exists(c)) || null;
}

export function resolveChromeGlMode(env = process.env) {
  const exp = String(env.XHS_OPS_CHROME_GL_MODE || '').trim().toLowerCase();
  if (exp) return ['disabled', 'off', 'none', '0'].includes(exp) ? 'disabled' : ['native', 'hardware', 'hw'].includes(exp) ? 'native' : 'swiftshader';
  return env.XHS_OPS_CHROME_DISABLE_GPU === '1' ? 'disabled' : 'swiftshader';
}

export function buildChromeLaunchSpec({ platform = process.platform, profileDir, viewport, extInstalled = false, creatorTabs = true, webstoreTarget, creatorTarget, env = process.env, exists = fs.existsSync }) {
  const baseArgs = [`--user-data-dir=${profileDir}`, `--window-position=${viewport.x},${viewport.y}`, `--window-size=${viewport.width},${viewport.height}`, '--no-first-run', '--no-default-browser-check'];
  const extDir = platform === 'linux' ? resolveExtensionDir({ env, exists }) : null;
  const targetUrls = [...((!(extInstalled || extDir) && webstoreTarget) ? [webstoreTarget] : []), ...(creatorTabs && creatorTarget ? [creatorTarget] : [])];
  if (platform === 'darwin') return { command: 'open', args: ['-na', 'Google Chrome', '--args', ...baseArgs, ...targetUrls], detached: false, env };
  if (platform !== 'linux') return { command: null, args: [...baseArgs, ...targetUrls], detached: false, env };
  const extra = [], childEnv = { ...env };
  if (env.XHS_OPS_CHROME_NO_SANDBOX === '1') { extra.push('--no-sandbox'); if (env.XHS_OPS_CHROME_USE_SHM !== '1') extra.push('--disable-dev-shm-usage'); }
  if (env.XHS_OPS_CHROME_PASSWORD_STORE !== 'none') extra.push(`--password-store=${String(env.XHS_OPS_CHROME_PASSWORD_STORE || 'basic').trim() || 'basic'}`);
  if (extDir) extra.push(`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`);
  if (env.XHS_OPS_CHROME_CONTAINER_TUNING === '1') {
    const lang = String(env.XHS_OPS_CHROME_LANG || 'zh-CN').trim() || 'zh-CN';
    const accept = String(env.XHS_OPS_CHROME_ACCEPT_LANG || (lang.toLowerCase().startsWith('zh') ? 'zh-CN,zh' : lang)).trim();
    if (!childEnv.LANGUAGE && lang.toLowerCase().startsWith('zh')) childEnv.LANGUAGE = 'zh_CN:zh';
    extra.push(
      '--disable-background-networking', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling', '--disable-ipc-flooding-protection', '--disable-component-update',
      '--disable-sync', '--disable-default-apps', '--disable-translate', '--metrics-recording-only', '--mute-audio', '--no-pings',
      `--lang=${lang}`, `--accept-lang=${accept}`, '--force-color-profile=srgb',
      `--disk-cache-size=${Number(env.XHS_OPS_CHROME_DISK_CACHE_BYTES) || 67_108_864}`,
      `--renderer-process-limit=${Number(env.XHS_OPS_CHROME_RENDERER_LIMIT) || 4}`,
    );
    const gl = resolveChromeGlMode(env);
    if (gl === 'disabled') extra.push('--disable-gpu');
    else if (gl === 'swiftshader') extra.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist');
  }
  const proxy = String(env.XHS_OPS_CHROME_PROXY || '').trim();
  if (proxy) extra.push(`--proxy-server=${proxy}`);
  return { command: resolveLinuxChromeBinary({ env, exists }), args: [...extra, ...baseArgs, ...targetUrls], detached: true, env: childEnv };
}

function viewportIdxFor(slot, idx, count, viewportOrder, boundSlots, env) {
  if (Array.isArray(viewportOrder) && viewportOrder.length) {
    const i = viewportOrder.map((s) => String(s || '').trim()).filter(Boolean).indexOf(slot);
    if (i >= 0) return i;
  }
  if (count === 1) {
    const auto = String(env.XHS_OPS_AUTO_LAUNCH_SLOTS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const i = [...new Set([...auto, ...boundSlots])].indexOf(slot);
    if (i >= 0) return i;
  }
  return idx;
}

export function ensureBrowserProfiles({ slots = null, viewportOrder = null, profilesRoot = defaultProfilesRoot(), open = false, creatorTabs = true, platform = process.platform, processProbe = (d) => listProfilePids(d).length > 0, launcher = null, exists = fs.existsSync, env = process.env } = {}) {
  const boundSlots = listAccounts().map((a) => a.alias);
  const targetSlots = [...new Set((Array.isArray(slots) && slots.length ? slots : boundSlots).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!targetSlots.length) return { ok: true, profilesRoot, profiles: [], message: 'No account slots specified or bound yet' };
  fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  const creatorTarget = `https://${['creator', 'xiaohongshu', 'com'].join('.')}/publish/publish`;
  const extUpdateTarget = `https://${['clients2', 'google', 'com'].join('.')}/service/update2/crx`;
  const webstoreTarget = `https://${['chromewebstore', 'google', 'com'].join('.')}/detail/${OPENCLI_WEBSTORE_EXT_ID}`;
  const profiles = [];
  for (const [idx, slot] of targetSlots.entries()) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slot)) throw new Error(`Invalid browser profile slot "${slot}"`);
    const profileDir = path.join(profilesRoot, slot);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const extDir = platform === 'linux' ? resolveExtensionDir({ env, exists }) : null;
    if (!extDir) {
      const meta = path.join(profileDir, 'External Extensions');
      fs.mkdirSync(meta, { recursive: true, mode: 0o700 });
      const jf = path.join(meta, `${OPENCLI_WEBSTORE_EXT_ID}.json`);
      if (!fs.existsSync(jf)) fs.writeFileSync(jf, `${JSON.stringify({ external_update_url: extUpdateTarget }, null, 2)}\n`, { mode: 0o600 });
    }
    const viewport = DEFAULT_SIDE_BY_SIDE_VIEWPORTS[viewportIdxFor(slot, idx, targetSlots.length, viewportOrder, boundSlots, env) % DEFAULT_SIDE_BY_SIDE_VIEWPORTS.length];
    const ext = extDir ? { installed: true, offlineDir: extDir, pendingExternalToggle: false, disableReasons: [] } : inspectProfileExtensionState(profileDir);
    let running = Boolean(processProbe(profileDir)), launched = false, clearedLocks = [];
    if (open && !running) {
      if (platform === 'linux') clearedLocks = cleanupStaleProfileLocks(profileDir);
      const spec = buildChromeLaunchSpec({ platform, profileDir, viewport, extInstalled: ext.installed, creatorTabs, webstoreTarget, creatorTarget, env, exists });
      if (typeof launcher === 'function') { launcher(spec.command || 'chrome', spec.args, { slot, profileDir, viewport, platform, env: spec.env }); launched = true; running = true; }
      else if (platform === 'darwin') { launched = spawnSync(spec.command, spec.args, { timeout: 15_000, env: spec.env }).status === 0; running = launched || Boolean(processProbe(profileDir)); }
      else if (platform === 'linux' && spec.command) { const ch = spawn(spec.command, spec.args, { detached: true, stdio: 'ignore', env: spec.env }); ch.unref(); launched = Boolean(ch.pid); running = launched || Boolean(processProbe(profileDir)); }
    }
    profiles.push({ slot, profileDir, viewport, running, launched, clearedLocks, extension: ext });
  }
  return { ok: true, profilesRoot, profiles, pendingExtensionToggles: profiles.filter((p) => p.extension.pendingExternalToggle).map((p) => p.slot) };
}

export async function terminateBrowserProfileSlot(profileDir, { pidsFn = listProfilePids, killFn = (pid, sig) => process.kill(pid, sig), graceTimeoutMs = 3000, pollMs = 150 } = {}) {
  const initialPids = pidsFn(profileDir);
  for (const pid of initialPids) try { killFn(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + Math.max(0, graceTimeoutMs);
  let remaining = pidsFn(profileDir);
  while (remaining.length && Date.now() < deadline) { await new Promise((r) => setTimeout(r, pollMs)); remaining = pidsFn(profileDir); }
  const forceKilledPids = [];
  if (remaining.length) {
    for (const pid of remaining) try { killFn(pid, 'SIGKILL'); forceKilledPids.push(pid); } catch {}
    await new Promise((r) => setTimeout(r, Math.min(200, pollMs)));
    remaining = pidsFn(profileDir);
  }
  return { terminatedPids: initialPids, forceKilledPids, stillRunningPids: remaining, clearedLocks: cleanupStaleProfileLocks(profileDir) };
}

export async function recycleBrowserProfileSlot({ slot, viewportOrder = null, profilesRoot = defaultProfilesRoot(), creatorTabs = process.env.XHS_OPS_NO_CREATOR_TABS !== '1', platform = process.platform, pidsFn = listProfilePids, killFn = (pid, sig) => process.kill(pid, sig), usageProbeFn = probeProfileResourceUsage, ensureFn = ensureBrowserProfiles, autoBindSpecs = null, autoBindFn = autoBindAccounts, settleMs = 1200, graceTimeoutMs = 3000 } = {}) {
  const normalizedSlot = String(slot || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(normalizedSlot)) throw new Error(`Invalid browser profile slot "${normalizedSlot}"`);
  const profileDir = path.join(profilesRoot, normalizedSlot);
  const beforeUsage = usageProbeFn(profileDir);
  const existing = listAccounts().find((a) => a.alias === normalizedSlot);
  if (existing?.profile) await invalidateVerifiedIdentity(existing.profile).catch(() => {});
  const termination = await terminateBrowserProfileSlot(profileDir, { pidsFn, killFn, graceTimeoutMs });
  const ensureRes = ensureFn({ slots: [normalizedSlot], viewportOrder, profilesRoot, open: true, creatorTabs, platform });
  if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
  let rebindResult = null;
  if (Array.isArray(autoBindSpecs) && autoBindSpecs.length && typeof autoBindFn === 'function') try { rebindResult = await autoBindFn({ specs: autoBindSpecs, window: 'background' }); } catch {}
  return { ok: Boolean(ensureRes?.ok), slot: normalizedSlot, profileDir, beforeUsage, afterUsage: usageProbeFn(profileDir), termination, launched: Boolean(ensureRes?.profiles?.[0]?.launched), viewport: ensureRes?.profiles?.[0]?.viewport || null, rebindResult };
}

export async function listConnectedOpencliProfiles() {
  const res = await runOpencli(['profile', 'list'], { timeoutMs: 25_000 });
  if (Array.isArray(res.json?.profiles)) return res.json.profiles.filter((p) => p && p.connected !== false).map((p) => String(p.contextId || p.profile || p.id || '').trim()).filter(Boolean);
  return [...new Set(String(res.stdout || '').split(/\r?\n/).map((l) => /^\s*([a-zA-Z0-9_-]{3,40})\s+(?:—|--|-)\s+connected\b/.exec(l)?.[1]).filter(Boolean))];
}

export async function autoBindAccounts({ specs = [], window = 'background', probeFn = null, listProfilesFn = listConnectedOpencliProfiles } = {}) {
  const current = listAccounts(), connectedProfiles = await listProfilesFn();
  const normalized = (Array.isArray(specs) ? specs : []).map((s) => ({ alias: String(s.alias || '').trim(), userId: s.userId ? String(s.userId).trim() : '', name: String(s.name || s.displayName || s.alias || '').trim() })).filter((s) => s.alias);
  for (const ex of current) if (!normalized.some((s) => s.alias === ex.alias)) normalized.push({ alias: ex.alias, userId: ex.userId, name: ex.name || ex.alias });
  const byUserId = new Map(normalized.filter((s) => s.userId).map((s) => [s.userId, s]));
  const wildcard = normalized.find((s) => !s.userId) || null;
  const knownIds = new Set(byUserId.keys());
  const satisfied = new Set(current.filter((a) => connectedProfiles.includes(a.profile) && a.userId && byUserId.get(a.userId)?.alias === a.alias).map((a) => a.profile));
  const bound = [], probed = [], skipped = [];
  for (const profile of connectedProfiles) {
    if (satisfied.has(profile)) {
      const ex = current.find((a) => a.profile === profile);
      probed.push({ profile, status: 'already_bound', alias: ex?.alias, userId: ex?.userId });
      continue;
    }
    let id = null;
    try { id = typeof probeFn === 'function' ? await probeFn(profile, { window }) : rowOf((await readAccount(profile, { window })).json); }
    catch (err) { skipped.push({ profile, reason: err.message }); continue; }
    if (!id?.logged_in || !id?.userId) { skipped.push({ profile, reason: 'not_logged_in' }); continue; }
    const uid = String(id.userId).trim();
    const spec = byUserId.get(uid) || (!knownIds.has(uid) ? wildcard : null);
    if (!spec) { skipped.push({ profile, userId: uid, reason: 'unmatched_user_id' }); continue; }
    const prev = listAccounts().find((a) => a.alias === spec.alias);
    if (prev?.userId === uid && prev.profile === profile) { probed.push({ profile, status: 'already_bound', alias: prev.alias, userId: uid }); continue; }
    if (prev) {
      if (prev.userId === uid) {
        const all = listAccounts().map((a) => (a.alias === prev.alias ? { ...a, profile, name: spec.name || a.name } : a));
        await writeFileAtomic(path.join(stateRoot(), 'accounts.json'), `${JSON.stringify({ schemaVersion: 1, accounts: all }, null, 2)}\n`, { mode: 0o600 });
        bound.push({ alias: prev.alias, userId: uid, profile, previousProfile: prev.profile, rotatedProfile: true });
      } else skipped.push({ profile, alias: spec.alias, userId: uid, reason: 'existing_alias_user_id_conflict' });
      continue;
    }
    bound.push({ ...addAccount({ alias: spec.alias, userId: uid, profile, name: spec.name || id.nickname || spec.alias }), rotatedProfile: false });
    knownIds.add(uid);
  }
  return { ok: true, connectedProfiles, bound, probed, skipped, accounts: listAccounts() };
}
