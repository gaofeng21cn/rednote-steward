import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_SCREEN_GEOMETRY,
  DEFAULT_SIDE_BY_SIDE_VIEWPORTS,
  autoBindAccounts,
  buildChromeLaunchSpec,
  cleanupStaleProfileLocks,
  ensureBrowserProfiles,
  probeProfileResourceUsage,
  recycleBrowserProfileSlot,
  resolveChromeGlMode,
  resolveExtensionDir,
  resolveLinuxChromeBinary,
} from '../src/lib/browser-profiles.mjs';
import { addAccount, listAccounts, stateRoot } from '../src/lib/config.mjs';

test('resolveLinuxChromeBinary prefers XHS_OPS_CHROME_BIN then standard paths', () => {
  const bin = resolveLinuxChromeBinary({
    env: { XHS_OPS_CHROME_BIN: '/custom/chromium' },
    exists: p => p === '/custom/chromium',
  });
  assert.equal(bin, '/custom/chromium');

  const fallback = resolveLinuxChromeBinary({
    env: {},
    exists: p => p === '/usr/bin/chromium',
  });
  assert.equal(fallback, '/usr/bin/chromium');

  assert.equal(resolveLinuxChromeBinary({ env: {}, exists: () => false }), null);
});

test('2280x960x24 default viewports place 3 side-by-side columns with zero overlap', () => {
  assert.equal(DEFAULT_SCREEN_GEOMETRY, '2280x960x24');
  const [v0, v1, v2] = DEFAULT_SIDE_BY_SIDE_VIEWPORTS;
  assert.ok(v0.x + v0.width < v1.x, 'slot 0 and slot 1 must not overlap');
  assert.ok(v1.x + v1.width < v2.x, 'slot 1 and slot 2 must not overlap');
  assert.ok(v2.x + v2.width <= 2280, 'slot 2 must fit inside 2280px screen width');
  assert.ok(v2.y + v2.height <= 960, 'slots must fit inside 960px screen height');
});

test('buildChromeLaunchSpec handles linux container SwiftShader WebGL, anti-occlusion, locale, and macOS open command', () => {
  const creatorUrl = ['https', '://', 'creator.example.test/publish'].join('');
  const storeUrl = ['https', '://', 'chromewebstore.example.test/ext'].join('');
  const proxyAddr = ['socks5', '://', '100.64.0.10:1080'].join('');

  const linuxSpec = buildChromeLaunchSpec({
    platform: 'linux',
    profileDir: '/var/lib/rednote-steward/chrome-profiles/acct1',
    viewport: { x: 20, y: 45, width: 730, height: 870 },
    extInstalled: false,
    creatorTabs: true,
    webstoreTarget: storeUrl,
    creatorTarget: creatorUrl,
    env: { XHS_OPS_CHROME_BIN: '/usr/bin/chromium', XHS_OPS_CHROME_NO_SANDBOX: '1' },
    exists: p => p === '/usr/bin/chromium',
  });
  assert.equal(linuxSpec.command, '/usr/bin/chromium');
  assert.equal(linuxSpec.detached, true);
  assert.ok(linuxSpec.args.includes('--no-sandbox'));
  assert.ok(linuxSpec.args.includes('--disable-dev-shm-usage'));
  assert.ok(linuxSpec.args.includes('--password-store=basic'));
  assert.ok(linuxSpec.args.includes('--user-data-dir=/var/lib/rednote-steward/chrome-profiles/acct1'));
  assert.ok(linuxSpec.args.includes(creatorUrl));

  const tunedSpec = buildChromeLaunchSpec({
    platform: 'linux',
    profileDir: '/var/lib/rednote-steward/chrome-profiles/acct2',
    viewport: { x: 20, y: 45, width: 730, height: 870 },
    extInstalled: false,
    creatorTabs: true,
    webstoreTarget: storeUrl,
    creatorTarget: creatorUrl,
    env: {
      XHS_OPS_CHROME_BIN: '/usr/bin/chromium',
      XHS_OPS_CHROME_NO_SANDBOX: '1',
      XHS_OPS_CHROME_USE_SHM: '1',
      XHS_OPS_CHROME_EXTENSION_DIR: '/opt/opencli-extension',
      XHS_OPS_CHROME_CONTAINER_TUNING: '1',
      XHS_OPS_CHROME_PROXY: proxyAddr,
    },
    exists: p => p === '/usr/bin/chromium' || p === '/opt/opencli-extension/manifest.json',
  });
  assert.ok(tunedSpec.args.includes('--no-sandbox'));
  assert.ok(!tunedSpec.args.includes('--disable-dev-shm-usage'));
  assert.ok(tunedSpec.args.includes('--load-extension=/opt/opencli-extension'));
  assert.ok(tunedSpec.args.includes('--disable-extensions-except=/opt/opencli-extension'));
  assert.ok(!tunedSpec.args.includes(storeUrl));
  assert.ok(tunedSpec.args.includes('--disable-backgrounding-occluded-windows'));
  assert.ok(tunedSpec.args.includes('--disable-renderer-backgrounding'));
  assert.ok(tunedSpec.args.includes('--disable-background-timer-throttling'));
  assert.ok(tunedSpec.args.includes('--disable-ipc-flooding-protection'));
  assert.ok(tunedSpec.args.includes('--lang=zh-CN'));
  assert.ok(tunedSpec.args.includes('--accept-lang=zh-CN,zh'));
  assert.ok(tunedSpec.args.includes('--force-color-profile=srgb'));
  assert.equal(tunedSpec.env.LANGUAGE, 'zh_CN:zh');
  assert.ok(tunedSpec.args.includes('--use-gl=angle'));
  assert.ok(tunedSpec.args.includes('--use-angle=swiftshader'));
  assert.ok(tunedSpec.args.includes('--enable-unsafe-swiftshader'));
  assert.ok(!tunedSpec.args.includes('--disable-gpu'));
  assert.ok(tunedSpec.args.includes('--mute-audio'));
  assert.ok(tunedSpec.args.includes(`--proxy-server=${proxyAddr}`));

  assert.equal(resolveChromeGlMode({}), 'swiftshader');
  assert.equal(resolveChromeGlMode({ XHS_OPS_CHROME_DISABLE_GPU: '1' }), 'disabled');
  assert.equal(resolveChromeGlMode({ XHS_OPS_CHROME_GL_MODE: 'disabled' }), 'disabled');
  assert.equal(resolveChromeGlMode({ XHS_OPS_CHROME_GL_MODE: 'swiftshader', XHS_OPS_CHROME_DISABLE_GPU: '1' }), 'swiftshader');

  const disabledGlSpec = buildChromeLaunchSpec({
    platform: 'linux',
    profileDir: '/var/lib/rednote-steward/chrome-profiles/acct3',
    viewport: { x: 20, y: 45, width: 730, height: 870 },
    extInstalled: true,
    creatorTabs: false,
    env: {
      XHS_OPS_CHROME_BIN: '/usr/bin/chromium',
      XHS_OPS_CHROME_CONTAINER_TUNING: '1',
      XHS_OPS_CHROME_DISABLE_GPU: '1',
    },
    exists: p => p === '/usr/bin/chromium',
  });
  assert.ok(disabledGlSpec.args.includes('--disable-gpu'));
  assert.ok(!disabledGlSpec.args.includes('--use-angle=swiftshader'));

  const macSpec = buildChromeLaunchSpec({
    platform: 'darwin',
    profileDir: '/tmp/mac-profile',
    viewport: { x: 20, y: 45, width: 730, height: 870 },
    extInstalled: true,
    creatorTabs: false,
  });
  assert.equal(macSpec.command, 'open');
  assert.equal(macSpec.detached, false);
  assert.deepEqual(macSpec.args.slice(0, 3), ['-na', 'Google Chrome', '--args']);
});

test('ensureBrowserProfiles preserves canonical slot column order during single-slot recycle', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-linux-prof-'));
  const calls = [];
  try {
    const res = ensureBrowserProfiles({
      slots: ['clinician'],
      viewportOrder: ['medical', 'anthropologist', 'clinician'],
      profilesRoot: tmpRoot,
      open: true,
      platform: 'linux',
      env: { XHS_OPS_CHROME_NO_SANDBOX: '1' },
      processProbe: () => false,
      exists: p => p === '/usr/bin/chromium',
      launcher: (cmd, args, meta) => { calls.push({ cmd, args, meta }); },
    });
    assert.equal(res.ok, true);
    assert.equal(res.profiles.length, 1);
    assert.deepEqual(res.profiles[0].viewport, DEFAULT_SIDE_BY_SIDE_VIEWPORTS[2]);
    assert.equal(calls[0].meta.viewport.x, 1530);

    const profDir = path.join(tmpRoot, 'clinician');
    fs.writeFileSync(path.join(profDir, 'Cookies'), 'keep-cookie-db');
    fs.writeFileSync(path.join(profDir, 'SingletonLock'), 'stale-host-999');

    let alive = true;
    const signals = [];
    const rec = await recycleBrowserProfileSlot({
      slot: 'clinician',
      viewportOrder: ['medical', 'anthropologist', 'clinician'],
      profilesRoot: tmpRoot,
      platform: 'linux',
      pidsFn: () => (alive ? [4242, 4243] : []),
      killFn: (pid, sig) => {
        signals.push([pid, sig]);
        alive = false;
      },
      usageProbeFn: () => (alive
        ? { running: true, pidCount: 2, rssKb: 1024 * 1020, rssMb: 1020, pids: [4242, 4243] }
        : { running: true, pidCount: 2, rssKb: 1024 * 260, rssMb: 260, pids: [5100, 5101] }),
      ensureFn: opts => ensureBrowserProfiles({
        ...opts,
        env: { XHS_OPS_CHROME_NO_SANDBOX: '1' },
        processProbe: () => false,
        exists: p => p === '/usr/bin/chromium',
        launcher: (cmd, args, meta) => { calls.push({ cmd, args, meta }); },
      }),
      settleMs: 0,
      graceTimeoutMs: 500,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.launched, true);
    assert.equal(rec.viewport.x, 1530);
    assert.equal(rec.beforeUsage.rssMb, 1020);
    assert.equal(rec.afterUsage.rssMb, 260);
    assert.deepEqual(signals, [[4242, 'SIGTERM'], [4243, 'SIGTERM']]);
    assert.equal(fs.existsSync(path.join(profDir, 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(profDir, 'SingletonLock')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('probeProfileResourceUsage prefers Linux smaps_rollup Pss and falls back to ps rss', () => {
  const pssUsage = probeProfileResourceUsage('/tmp/fake-prof-linux', {
    pidsFn: () => [101, 102],
    readFileSyncFn: p => (p.includes('/101/') ? 'Rss: 600000 kB\nPss: 153600 kB\n' : 'Rss: 600000 kB\nPss: 153600 kB\n'),
    execFileSyncFn: () => { throw new Error('must not spawn ps when /proc smaps_rollup succeeds'); },
  });
  assert.equal(pssUsage.running, true);
  assert.equal(pssUsage.metric, 'pss');
  assert.equal(pssUsage.rssMb, 300);

  const usage = probeProfileResourceUsage('/tmp/fake-prof', {
    pidsFn: () => [101, 102, 103],
    readFileSyncFn: () => { throw new Error('ENOENT'); },
    execFileSyncFn: () => ' 204800\n 307200\n 512000\n',
  });
  assert.equal(usage.running, true);
  assert.equal(usage.metric, 'rss');
  assert.equal(usage.pidCount, 3);
  assert.equal(usage.rssKb, 1024000);
  assert.equal(usage.rssMb, 1000);
});

test('cleanupStaleProfileLocks removes Singleton lock files and resolves offline extension dir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-lock-clean-'));
  try {
    const prof = path.join(tmpRoot, 'acct1');
    fs.mkdirSync(prof, { recursive: true });
    fs.writeFileSync(path.join(prof, 'SingletonLock'), 'old-host-123');
    fs.symlinkSync('/tmp/nonexistent-socket', path.join(prof, 'SingletonSocket'));
    fs.writeFileSync(path.join(prof, 'Preferences'), '{}');
    const removed = cleanupStaleProfileLocks(prof).sort();
    assert.deepEqual(removed, ['SingletonLock', 'SingletonSocket']);
    assert.equal(fs.existsSync(path.join(prof, 'Preferences')), true);

    assert.equal(
      resolveExtensionDir({
        env: { XHS_OPS_CHROME_EXTENSION_DIR: '/opt/opencli-ext' },
        exists: p => p === '/opt/opencli-ext/manifest.json',
      }),
      '/opt/opencli-ext',
    );
    assert.equal(resolveExtensionDir({ env: {}, exists: () => true }), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('stateRoot falls back to XHS_OPS_STATE_ROOT when XHS_OPS_HOME is unset', () => {
  const prevHome = process.env.XHS_OPS_HOME;
  const prevRoot = process.env.XHS_OPS_STATE_ROOT;
  try {
    delete process.env.XHS_OPS_HOME;
    process.env.XHS_OPS_STATE_ROOT = '/var/lib/rednote-steward';
    assert.equal(stateRoot(), path.resolve('/var/lib/rednote-steward'));
    process.env.XHS_OPS_HOME = '/var/lib/custom-home';
    assert.equal(stateRoot(), path.resolve('/var/lib/custom-home'));
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.XHS_OPS_STATE_ROOT;
    else process.env.XHS_OPS_STATE_ROOT = prevRoot;
  }
});

test('autoBindAccounts rotates existing profile via atomic accounts.json write without temp leftovers', async () => {
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-autobind-atomic-'));
  const tmpHome = path.join(tmpRoot, 'state');
  const tmpOwnerHome = path.join(tmpRoot, 'owners');
  try {
    process.env.XHS_OPS_HOME = tmpHome;
    process.env.XHS_OPS_OWNER_HOME = tmpOwnerHome;
    addAccount({ alias: 'acct_a', userId: 'uid_123456', profile: 'prof_old', name: 'Old Name' });

    const res = await autoBindAccounts({
      specs: [{ alias: 'acct_a', userId: 'uid_123456', name: 'Rotated Name' }],
      listProfilesFn: async () => ['prof_new'],
      probeFn: async () => ({ logged_in: true, userId: 'uid_123456', nickname: 'Rotated Name' }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.bound.length, 1);
    assert.equal(res.bound[0].rotatedProfile, true);
    assert.equal(res.bound[0].previousProfile, 'prof_old');
    assert.equal(res.bound[0].profile, 'prof_new');

    const accounts = listAccounts();
    assert.equal(accounts.length, 1);
    assert.deepEqual(accounts[0], {
      alias: 'acct_a',
      userId: 'uid_123456',
      profile: 'prof_new',
      name: 'Rotated Name',
    });

    const acctFile = path.join(tmpHome, 'accounts.json');
    const mode = fs.statSync(acctFile).mode & 0o777;
    assert.equal(mode, 0o600);
    const leftovers = fs.readdirSync(tmpHome).filter(name => name.startsWith('accounts.json.') || name.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME;
    else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
