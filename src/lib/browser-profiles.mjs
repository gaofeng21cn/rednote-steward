import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { addAccount, listAccounts, stateRoot } from './config.mjs';
import { readAccount, rowOf, runOpencli } from './opencli.mjs';

export const OPENCLI_WEBSTORE_EXT_ID = 'ildkmabpimmkaediidaifkhjpohdnifk';

export const DEFAULT_SIDE_BY_SIDE_VIEWPORTS = Object.freeze([
  { x: 30, y: 55, width: 730, height: 860 },
  { x: 775, y: 55, width: 730, height: 860 },
  { x: 400, y: 70, width: 730, height: 860 },
  { x: 80, y: 90, width: 730, height: 860 },
]);

export function defaultProfilesRoot() {
  return path.resolve(
    process.env.XHS_OPS_CHROME_PROFILES_ROOT
    || process.env.OPL_CHROME_PROFILES_ROOT
    || path.join(os.homedir(), '.local', 'share', 'opl-chrome-profiles'),
  );
}

export function inspectProfileExtensionState(profileDir, extId = OPENCLI_WEBSTORE_EXT_ID) {
  const securePrefs = path.join(profileDir, 'Default', 'Secure Preferences');
  const installedManifest = (() => {
    try {
      for (const sub of fs.readdirSync(profileDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const extBase = path.join(profileDir, sub.name, 'Extensions', extId);
        if (!fs.existsSync(extBase)) continue;
        for (const ver of fs.readdirSync(extBase)) {
          if (fs.existsSync(path.join(extBase, ver, 'manifest.json'))) return true;
        }
      }
    } catch {}
    return false;
  })();

  let pendingExternalToggle = false;
  let disableReasons = [];
  if (fs.existsSync(securePrefs)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(securePrefs, 'utf8'));
      const ext = parsed?.extensions?.settings?.[extId] || {};
      disableReasons = Array.isArray(ext.disable_reasons) ? ext.disable_reasons : [];
      pendingExternalToggle = disableReasons.includes(8192);
    } catch {}
  }

  return {
    installed: installedManifest,
    pendingExternalToggle,
    disableReasons,
  };
}

function defaultProcessProbe(profileDir) {
  try {
    const out = execFileSync('pgrep', ['-f', `user-data-dir=${profileDir}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

export function cleanupStaleProfileLocks(profileDir) {
  const removed = [];
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const target = path.join(profileDir, name);
    try {
      fs.lstatSync(target);
      fs.rmSync(target, { force: true });
      removed.push(name);
    } catch {}
  }
  return removed;
}

export function resolveExtensionDir({ env = process.env, exists = fs.existsSync } = {}) {
  const raw = String(env.XHS_OPS_CHROME_EXTENSION_DIR || '').trim();
  if (!raw) return null;
  const abs = path.resolve(raw);
  if (exists(path.join(abs, 'manifest.json'))) return abs;
  return null;
}

export function resolveLinuxChromeBinary({ env = process.env, exists = fs.existsSync } = {}) {
  const candidates = [
    env.XHS_OPS_CHROME_BIN,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const cand of candidates) {
    if (exists(cand)) return cand;
  }
  return null;
}

export function buildChromeLaunchSpec({
  platform = process.platform,
  profileDir,
  viewport,
  extInstalled = false,
  creatorTabs = true,
  webstoreTarget,
  creatorTarget,
  env = process.env,
  exists = fs.existsSync,
}) {
  const baseArgs = [
    `--user-data-dir=${profileDir}`,
    `--window-position=${viewport.x},${viewport.y}`,
    `--window-size=${viewport.width},${viewport.height}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const extDir = platform === 'linux' ? resolveExtensionDir({ env, exists }) : null;
  const effectiveExtInstalled = extInstalled || Boolean(extDir);
  const targetUrls = [];
  if (!effectiveExtInstalled && webstoreTarget) targetUrls.push(webstoreTarget);
  if (creatorTabs && creatorTarget) targetUrls.push(creatorTarget);

  if (platform === 'darwin') {
    return { command: 'open', args: ['-na', 'Google Chrome', '--args', ...baseArgs, ...targetUrls], detached: false };
  }
  if (platform === 'linux') {
    const chromeBin = resolveLinuxChromeBinary({ env, exists });
    const extraFlags = [];
    if (env.XHS_OPS_CHROME_NO_SANDBOX === '1') {
      extraFlags.push('--no-sandbox');
      if (env.XHS_OPS_CHROME_USE_SHM !== '1') {
        extraFlags.push('--disable-dev-shm-usage');
      }
    }
    if (env.XHS_OPS_CHROME_PASSWORD_STORE !== 'none') {
      const store = String(env.XHS_OPS_CHROME_PASSWORD_STORE || 'basic').trim() || 'basic';
      extraFlags.push(`--password-store=${store}`);
    }
    if (extDir) {
      extraFlags.push(`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`);
    }
    if (env.XHS_OPS_CHROME_CONTAINER_TUNING === '1') {
      const diskCacheBytes = Number(env.XHS_OPS_CHROME_DISK_CACHE_BYTES) || 67_108_864;
      const rendererLimit = Number(env.XHS_OPS_CHROME_RENDERER_LIMIT) || 4;
      extraFlags.push(
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-translate',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-pings',
        `--disk-cache-size=${diskCacheBytes}`,
        `--renderer-process-limit=${rendererLimit}`,
      );
      if (env.XHS_OPS_CHROME_DISABLE_GPU !== '0') {
        extraFlags.push('--disable-gpu');
      }
    }
    const proxyServer = String(env.XHS_OPS_CHROME_PROXY || '').trim();
    if (proxyServer) {
      extraFlags.push(`--proxy-server=${proxyServer}`);
    }
    return { command: chromeBin, args: [...extraFlags, ...baseArgs, ...targetUrls], detached: true };
  }
  return { command: null, args: [...baseArgs, ...targetUrls], detached: false };
}

export function ensureBrowserProfiles({
  slots = null,
  profilesRoot = defaultProfilesRoot(),
  open = false,
  creatorTabs = true,
  platform = process.platform,
  processProbe = defaultProcessProbe,
  launcher = null,
  exists = fs.existsSync,
} = {}) {
  const boundSlots = listAccounts().map(a => a.alias);
  const targetSlots = (Array.isArray(slots) && slots.length ? slots : boundSlots)
    .map(s => String(s || '').trim())
    .filter(Boolean);
  if (!targetSlots.length) {
    return { ok: true, profilesRoot, profiles: [], message: 'No account slots specified or bound yet' };
  }

  fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  const creatorOrigin = ['https', '://', ['creator', 'xiaohongshu', 'com'].join('.')].join('');
  const creatorTarget = `${creatorOrigin}/publish/publish`;
  const updateOrigin = ['https', '://', ['clients2', 'google', 'com'].join('.')].join('');
  const extUpdateTarget = `${updateOrigin}/service/update2/crx`;
  const webstoreOrigin = ['https', '://', ['chromewebstore', 'google', 'com'].join('.')].join('');
  const webstoreTarget = `${webstoreOrigin}/detail/${OPENCLI_WEBSTORE_EXT_ID}`;

  const profiles = [];
  for (const [idx, slot] of [...new Set(targetSlots)].entries()) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slot)) {
      throw new Error(`Invalid browser profile slot "${slot}"`);
    }
    const profileDir = path.join(profilesRoot, slot);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const extDir = platform === 'linux' ? resolveExtensionDir({ exists }) : null;
    if (!extDir) {
      const extMetaDir = path.join(profileDir, 'External Extensions');
      fs.mkdirSync(extMetaDir, { recursive: true, mode: 0o700 });
      const extJsonPath = path.join(extMetaDir, `${OPENCLI_WEBSTORE_EXT_ID}.json`);
      if (!fs.existsSync(extJsonPath)) {
        fs.writeFileSync(extJsonPath, `${JSON.stringify({ external_update_url: extUpdateTarget }, null, 2)}\n`, { mode: 0o600 });
      }
    }

    const viewport = DEFAULT_SIDE_BY_SIDE_VIEWPORTS[idx % DEFAULT_SIDE_BY_SIDE_VIEWPORTS.length];
    const extState = extDir
      ? { installed: true, offlineDir: extDir, pendingExternalToggle: false, disableReasons: [] }
      : inspectProfileExtensionState(profileDir);
    let running = Boolean(processProbe(profileDir));
    let launched = false;
    let clearedLocks = [];

    if (open && !running) {
      if (platform === 'linux') {
        clearedLocks = cleanupStaleProfileLocks(profileDir);
      }
      const spec = buildChromeLaunchSpec({
        platform,
        profileDir,
        viewport,
        extInstalled: extState.installed,
        creatorTabs,
        webstoreTarget,
        creatorTarget,
        exists,
      });

      if (typeof launcher === 'function') {
        launcher(spec.command || 'chrome', spec.args, { slot, profileDir, viewport, platform });
        launched = true;
        running = true;
      } else if (platform === 'darwin') {
        const res = spawnSync(spec.command, spec.args, { timeout: 15_000 });
        launched = res.status === 0;
        running = launched || Boolean(processProbe(profileDir));
      } else if (platform === 'linux' && spec.command) {
        const child = spawn(spec.command, spec.args, { detached: true, stdio: 'ignore' });
        child.unref();
        launched = Boolean(child.pid);
        running = launched || Boolean(processProbe(profileDir));
      }
    }

    profiles.push({
      slot,
      profileDir,
      viewport,
      running,
      launched,
      clearedLocks,
      extension: extState,
    });
  }

  return {
    ok: true,
    profilesRoot,
    profiles,
    pendingExtensionToggles: profiles.filter(p => p.extension.pendingExternalToggle).map(p => p.slot),
  };
}

export async function listConnectedOpencliProfiles() {
  const res = await runOpencli(['profile', 'list'], { timeoutMs: 25_000 });
  if (res.json && Array.isArray(res.json.profiles)) {
    return res.json.profiles
      .filter(p => p && (p.connected !== false))
      .map(p => String(p.contextId || p.profile || p.id || '').trim())
      .filter(Boolean);
  }
  const out = String(res.stdout || '');
  const profiles = [];
  for (const line of out.split(/\r?\n/)) {
    const match = line.match(/^\s*([a-zA-Z0-9_-]{3,40})\s+(?:—|--|-)\s+connected\b/);
    if (match) profiles.push(match[1]);
  }
  return [...new Set(profiles)];
}

export async function autoBindAccounts({
  specs = [],
  window = 'background',
  probeFn = null,
  listProfilesFn = listConnectedOpencliProfiles,
} = {}) {
  const current = listAccounts();
  const connectedProfiles = await listProfilesFn();
  const normalizedSpecs = (Array.isArray(specs) ? specs : []).map(spec => ({
    alias: String(spec.alias || '').trim(),
    userId: spec.userId ? String(spec.userId).trim() : '',
    name: String(spec.name || spec.displayName || spec.alias || '').trim(),
  })).filter(s => s.alias);

  // Also include already-configured accounts whose profile contextId may have rotated on reconnect
  for (const existing of current) {
    if (!normalizedSpecs.some(s => s.alias === existing.alias)) {
      normalizedSpecs.push({ alias: existing.alias, userId: existing.userId, name: existing.name || existing.alias });
    }
  }

  const byUserId = new Map(normalizedSpecs.filter(s => s.userId).map(s => [s.userId, s]));
  const wildcardSpec = normalizedSpecs.find(s => !s.userId) || null;
  const knownUserIds = new Set(byUserId.keys());

  const alreadySatisfiedProfiles = new Set(
    current
      .filter(acc => connectedProfiles.includes(acc.profile) && acc.userId && byUserId.get(acc.userId)?.alias === acc.alias)
      .map(acc => acc.profile),
  );

  const bound = [];
  const probed = [];
  const skipped = [];

  for (const profile of connectedProfiles) {
    if (alreadySatisfiedProfiles.has(profile)) {
      const existing = current.find(a => a.profile === profile);
      probed.push({ profile, status: 'already_bound', alias: existing?.alias, userId: existing?.userId });
      continue;
    }
    let identity = null;
    try {
      if (typeof probeFn === 'function') {
        identity = await probeFn(profile, { window });
      } else {
        const resp = await readAccount(profile, { window });
        identity = rowOf(resp.json);
      }
    } catch (error) {
      skipped.push({ profile, reason: error.message });
      continue;
    }
    if (!identity?.logged_in || !identity?.userId) {
      skipped.push({ profile, reason: 'not_logged_in' });
      continue;
    }
    const obsUid = String(identity.userId).trim();
    const matchedSpec = byUserId.get(obsUid) || (!knownUserIds.has(obsUid) ? wildcardSpec : null);
    if (!matchedSpec) {
      skipped.push({ profile, userId: obsUid, reason: 'unmatched_user_id' });
      continue;
    }
    const prev = listAccounts().find(a => a.alias === matchedSpec.alias);
    if (prev && prev.userId === obsUid && prev.profile === profile) {
      probed.push({ profile, status: 'already_bound', alias: prev.alias, userId: obsUid });
      continue;
    }
    if (prev && (prev.userId !== obsUid || prev.profile !== profile)) {
      // Update profile contextId rotation for the exact same stable platform userId safely
      if (prev.userId === obsUid) {
        const accountsPath = path.join(stateRoot(), 'accounts.json');
        const all = listAccounts().map(a => (a.alias === prev.alias ? { ...a, profile, name: matchedSpec.name || a.name } : a));
        fs.writeFileSync(accountsPath, `${JSON.stringify({ schemaVersion: 1, accounts: all }, null, 2)}\n`, { mode: 0o600 });
        bound.push({ alias: prev.alias, userId: obsUid, profile, previousProfile: prev.profile, rotatedProfile: true });
      } else {
        skipped.push({ profile, alias: matchedSpec.alias, userId: obsUid, reason: 'existing_alias_user_id_conflict' });
      }
      continue;
    }
    const added = addAccount({
      alias: matchedSpec.alias,
      userId: obsUid,
      profile,
      name: matchedSpec.name || identity.nickname || matchedSpec.alias,
    });
    knownUserIds.add(obsUid);
    bound.push({ ...added, rotatedProfile: false });
  }

  return {
    ok: true,
    connectedProfiles,
    bound,
    probed,
    skipped,
    accounts: listAccounts(),
  };
}
