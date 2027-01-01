import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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

export function listProfilePids(profileDir, { execFileSyncFn = execFileSync } = {}) {
  try {
    const out = execFileSyncFn('pgrep', ['-f', `user-data-dir=${profileDir}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return [];
    return out
      .split(/\s+/)
      .map(s => Number(s))
      .filter(n => Number.isInteger(n) && n > 1 && n !== process.pid);
  } catch {
    return [];
  }
}

function defaultProcessProbe(profileDir) {
  return listProfilePids(profileDir).length > 0;
}

export function probeProfileResourceUsage(profileDir, {
  pidsFn = listProfilePids,
  execFileSyncFn = execFileSync,
  readFileSyncFn = fs.readFileSync,
} = {}) {
  const pids = pidsFn(profileDir);
  if (!Array.isArray(pids) || pids.length === 0) {
    return { running: false, pidCount: 0, rssKb: 0, rssMb: 0, metric: 'none', pids: [] };
  }
  let pssKb = 0;
  let pssHits = 0;
  for (const pid of pids) {
    try {
      const rollup = String(readFileSyncFn(`/proc/${pid}/smaps_rollup`, 'utf8') || '');
      for (const line of rollup.split('\n')) {
        if (line.startsWith('Pss:')) {
          const val = Number(line.trim().split(/\s+/)[1]);
          if (Number.isFinite(val) && val >= 0) {
            pssKb += val;
            pssHits += 1;
          }
          break;
        }
      }
    } catch {}
  }
  if (pssHits > 0) {
    const rssMb = Math.round((pssKb / 1024) * 10) / 10;
    return {
      running: true,
      pidCount: pids.length,
      rssKb: pssKb,
      rssMb,
      metric: 'pss',
      pids,
    };
  }

  let rssKb = 0;
  try {
    const out = execFileSyncFn('ps', ['-o', 'rss=', '-p', pids.join(',')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const token of String(out || '').trim().split(/\s+/)) {
      const val = Number(token);
      if (Number.isFinite(val) && val > 0) rssKb += val;
    }
  } catch {}
  const rssMb = Math.round((rssKb / 1024) * 10) / 10;
  return {
    running: true,
    pidCount: pids.length,
    rssKb,
    rssMb,
    metric: 'rss',
    pids,
  };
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

export function resolveChromeGlMode(env = process.env) {
  const explicit = String(env.XHS_OPS_CHROME_GL_MODE || '').trim().toLowerCase();
  if (explicit) {
    if (['disabled', 'off', 'none', '0'].includes(explicit)) return 'disabled';
    if (['native', 'hardware', 'hw'].includes(explicit)) return 'native';
    return 'swiftshader';
  }
  if (env.XHS_OPS_CHROME_DISABLE_GPU === '1') return 'disabled';
  return 'swiftshader';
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
    return { command: 'open', args: ['-na', 'Google Chrome', '--args', ...baseArgs, ...targetUrls], detached: false, env };
  }
  if (platform === 'linux') {
    const chromeBin = resolveLinuxChromeBinary({ env, exists });
    const extraFlags = [];
    const childEnv = { ...env };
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
      const chromeLang = String(env.XHS_OPS_CHROME_LANG || 'zh-CN').trim() || 'zh-CN';
      const acceptLang = String(
        env.XHS_OPS_CHROME_ACCEPT_LANG || (chromeLang.toLowerCase().startsWith('zh') ? 'zh-CN,zh' : chromeLang),
      ).trim();
      if (!childEnv.LANGUAGE && chromeLang.toLowerCase().startsWith('zh')) {
        childEnv.LANGUAGE = 'zh_CN:zh';
      }
      extraFlags.push(
        '--disable-background-networking',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--disable-ipc-flooding-protection',
        '--disable-component-update',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-translate',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-pings',
        `--lang=${chromeLang}`,
        `--accept-lang=${acceptLang}`,
        '--force-color-profile=srgb',
        `--disk-cache-size=${diskCacheBytes}`,
        `--renderer-process-limit=${rendererLimit}`,
      );
      const glMode = resolveChromeGlMode(env);
      if (glMode === 'disabled') {
        extraFlags.push('--disable-gpu');
      } else if (glMode === 'swiftshader') {
        extraFlags.push(
          '--use-gl=angle',
          '--use-angle=swiftshader',
          '--enable-unsafe-swiftshader',
          '--ignore-gpu-blocklist',
        );
      }
    }
    const proxyServer = String(env.XHS_OPS_CHROME_PROXY || '').trim();
    if (proxyServer) {
      extraFlags.push(`--proxy-server=${proxyServer}`);
    }
    return { command: chromeBin, args: [...extraFlags, ...baseArgs, ...targetUrls], detached: true, env: childEnv };
  }
  return { command: null, args: [...baseArgs, ...targetUrls], detached: false, env };
}

function resolveSlotViewportIndex({
  slot,
  idx,
  targetSlotsLength,
  viewportOrder = null,
  boundSlots = [],
  env = process.env,
}) {
  if (Array.isArray(viewportOrder) && viewportOrder.length > 0) {
    const explicitOrder = viewportOrder.map(s => String(s || '').trim()).filter(Boolean);
    const explicitIdx = explicitOrder.indexOf(slot);
    if (explicitIdx >= 0) return explicitIdx;
  }
  if (targetSlotsLength === 1) {
    const autoSlots = String(env.XHS_OPS_AUTO_LAUNCH_SLOTS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const fallbackOrder = [...new Set([...autoSlots, ...boundSlots])];
    const foundIdx = fallbackOrder.indexOf(slot);
    if (foundIdx >= 0) return foundIdx;
  }
  return idx;
}

export function ensureBrowserProfiles({
  slots = null,
  viewportOrder = null,
  profilesRoot = defaultProfilesRoot(),
  open = false,
  creatorTabs = true,
  platform = process.platform,
  processProbe = defaultProcessProbe,
  launcher = null,
  exists = fs.existsSync,
  env = process.env,
} = {}) {
  const boundSlots = listAccounts().map(a => a.alias);
  const targetSlots = [...new Set(
    (Array.isArray(slots) && slots.length ? slots : boundSlots)
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )];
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
  for (const [idx, slot] of targetSlots.entries()) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slot)) {
      throw new Error(`Invalid browser profile slot "${slot}"`);
    }
    const profileDir = path.join(profilesRoot, slot);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const extDir = platform === 'linux' ? resolveExtensionDir({ env, exists }) : null;
    if (!extDir) {
      const extMetaDir = path.join(profileDir, 'External Extensions');
      fs.mkdirSync(extMetaDir, { recursive: true, mode: 0o700 });
      const extJsonPath = path.join(extMetaDir, `${OPENCLI_WEBSTORE_EXT_ID}.json`);
      if (!fs.existsSync(extJsonPath)) {
        fs.writeFileSync(extJsonPath, `${JSON.stringify({ external_update_url: extUpdateTarget }, null, 2)}\n`, { mode: 0o600 });
      }
    }

    const viewportIdx = resolveSlotViewportIndex({
      slot,
      idx,
      targetSlotsLength: targetSlots.length,
      viewportOrder,
      boundSlots,
      env,
    });
    const viewport = DEFAULT_SIDE_BY_SIDE_VIEWPORTS[viewportIdx % DEFAULT_SIDE_BY_SIDE_VIEWPORTS.length];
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
        env,
        exists,
      });

      if (typeof launcher === 'function') {
        launcher(spec.command || 'chrome', spec.args, { slot, profileDir, viewport, platform, env: spec.env });
        launched = true;
        running = true;
      } else if (platform === 'darwin') {
        const res = spawnSync(spec.command, spec.args, { timeout: 15_000, env: spec.env });
        launched = res.status === 0;
        running = launched || Boolean(processProbe(profileDir));
      } else if (platform === 'linux' && spec.command) {
        const child = spawn(spec.command, spec.args, { detached: true, stdio: 'ignore', env: spec.env });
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

export async function terminateBrowserProfileSlot(profileDir, {
  pidsFn = listProfilePids,
  killFn = (pid, sig) => process.kill(pid, sig),
  graceTimeoutMs = 3000,
  pollMs = 150,
} = {}) {
  const initialPids = pidsFn(profileDir);
  for (const pid of initialPids) {
    try { killFn(pid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + Math.max(0, graceTimeoutMs);
  let remaining = pidsFn(profileDir);
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollMs));
    remaining = pidsFn(profileDir);
  }
  const forceKilled = [];
  if (remaining.length > 0) {
    for (const pid of remaining) {
      try {
        killFn(pid, 'SIGKILL');
        forceKilled.push(pid);
      } catch {}
    }
    await new Promise(r => setTimeout(r, Math.min(200, pollMs)));
    remaining = pidsFn(profileDir);
  }
  const clearedLocks = cleanupStaleProfileLocks(profileDir);
  return {
    terminatedPids: initialPids,
    forceKilledPids: forceKilled,
    stillRunningPids: remaining,
    clearedLocks,
  };
}

export async function recycleBrowserProfileSlot({
  slot,
  viewportOrder = null,
  profilesRoot = defaultProfilesRoot(),
  creatorTabs = process.env.XHS_OPS_NO_CREATOR_TABS !== '1',
  platform = process.platform,
  pidsFn = listProfilePids,
  killFn = (pid, sig) => process.kill(pid, sig),
  usageProbeFn = probeProfileResourceUsage,
  ensureFn = ensureBrowserProfiles,
  autoBindSpecs = null,
  autoBindFn = autoBindAccounts,
  settleMs = 1200,
  graceTimeoutMs = 3000,
} = {}) {
  const normalizedSlot = String(slot || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(normalizedSlot)) {
    throw new Error(`Invalid browser profile slot "${normalizedSlot}"`);
  }
  const profileDir = path.join(profilesRoot, normalizedSlot);
  const beforeUsage = usageProbeFn(profileDir);
  const existingAccount = listAccounts().find(a => a.alias === normalizedSlot);
  if (existingAccount?.profile) {
    await invalidateVerifiedIdentity(existingAccount.profile).catch(() => {});
  }
  const termination = await terminateBrowserProfileSlot(profileDir, {
    pidsFn,
    killFn,
    graceTimeoutMs,
  });
  const ensureRes = ensureFn({
    slots: [normalizedSlot],
    viewportOrder,
    profilesRoot,
    open: true,
    creatorTabs,
    platform,
  });
  if (settleMs > 0) {
    await new Promise(r => setTimeout(r, settleMs));
  }
  let rebindResult = null;
  if (Array.isArray(autoBindSpecs) && autoBindSpecs.length > 0 && typeof autoBindFn === 'function') {
    try {
      rebindResult = await autoBindFn({ specs: autoBindSpecs, window: 'background' });
    } catch {}
  }
  const afterUsage = usageProbeFn(profileDir);
  return {
    ok: Boolean(ensureRes?.ok),
    slot: normalizedSlot,
    profileDir,
    beforeUsage,
    afterUsage,
    termination,
    launched: Boolean(ensureRes?.profiles?.[0]?.launched),
    viewport: ensureRes?.profiles?.[0]?.viewport || null,
    rebindResult,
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
