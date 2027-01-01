import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildChromeLaunchSpec,
  cleanupStaleProfileLocks,
  ensureBrowserProfiles,
  resolveExtensionDir,
  resolveLinuxChromeBinary,
} from '../src/lib/browser-profiles.mjs';
import { stateRoot } from '../src/lib/config.mjs';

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

test('buildChromeLaunchSpec handles linux container flags and macOS open command', () => {
  const linuxSpec = buildChromeLaunchSpec({
    platform: 'linux',
    profileDir: '/var/lib/rednote-steward/chrome-profiles/acct1',
    viewport: { x: 30, y: 55, width: 730, height: 860 },
    extInstalled: false,
    creatorTabs: true,
    webstoreTarget: 'https://chromewebstore.example.test/ext',
    creatorTarget: 'https://creator.example.test/publish',
    env: { XHS_OPS_CHROME_BIN: '/usr/bin/chromium', XHS_OPS_CHROME_NO_SANDBOX: '1' },
    exists: p => p === '/usr/bin/chromium',
  });
  assert.equal(linuxSpec.command, '/usr/bin/chromium');
  assert.equal(linuxSpec.detached, true);
  assert.ok(linuxSpec.args.includes('--no-sandbox'));
  assert.ok(linuxSpec.args.includes('--disable-dev-shm-usage'));
  assert.ok(linuxSpec.args.includes('--password-store=basic'));
  assert.ok(linuxSpec.args.includes('--user-data-dir=/var/lib/rednote-steward/chrome-profiles/acct1'));
  assert.ok(linuxSpec.args.includes('https://creator.example.test/publish'));

  const tunedSpec = buildChromeLaunchSpec({
    platform: 'linux',
    profileDir: '/var/lib/rednote-steward/chrome-profiles/acct2',
    viewport: { x: 30, y: 55, width: 730, height: 860 },
    extInstalled: false,
    creatorTabs: true,
    webstoreTarget: 'https://chromewebstore.example.test/ext',
    creatorTarget: 'https://creator.example.test/publish',
    env: {
      XHS_OPS_CHROME_BIN: '/usr/bin/chromium',
      XHS_OPS_CHROME_NO_SANDBOX: '1',
      XHS_OPS_CHROME_USE_SHM: '1',
      XHS_OPS_CHROME_EXTENSION_DIR: '/opt/opencli-extension',
      XHS_OPS_CHROME_CONTAINER_TUNING: '1',
      XHS_OPS_CHROME_PROXY: 'socks5://100.64.0.10:1080',
    },
    exists: p => p === '/usr/bin/chromium' || p === '/opt/opencli-extension/manifest.json',
  });
  assert.ok(tunedSpec.args.includes('--no-sandbox'));
  assert.ok(!tunedSpec.args.includes('--disable-dev-shm-usage'));
  assert.ok(tunedSpec.args.includes('--load-extension=/opt/opencli-extension'));
  assert.ok(tunedSpec.args.includes('--disable-extensions-except=/opt/opencli-extension'));
  assert.ok(!tunedSpec.args.includes('https://chromewebstore.example.test/ext'));
  assert.ok(tunedSpec.args.includes('--disable-gpu'));
  assert.ok(tunedSpec.args.includes('--mute-audio'));
  assert.ok(tunedSpec.args.includes('--proxy-server=socks5://100.64.0.10:1080'));

  const macSpec = buildChromeLaunchSpec({
    platform: 'darwin',
    profileDir: '/tmp/mac-profile',
    viewport: { x: 30, y: 55, width: 730, height: 860 },
    extInstalled: true,
    creatorTabs: false,
  });
  assert.equal(macSpec.command, 'open');
  assert.equal(macSpec.detached, false);
  assert.deepEqual(macSpec.args.slice(0, 3), ['-na', 'Google Chrome', '--args']);
});

test('ensureBrowserProfiles dispatches linux launcher callback deterministically', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-linux-prof-'));
  const prevNoSandbox = process.env.XHS_OPS_CHROME_NO_SANDBOX;
  process.env.XHS_OPS_CHROME_NO_SANDBOX = '1';
  const calls = [];
  try {
    const res = ensureBrowserProfiles({
      slots: ['demo_slot'],
      profilesRoot: tmpRoot,
      open: true,
      platform: 'linux',
      processProbe: () => false,
      exists: p => p === '/usr/bin/chromium',
      launcher: (cmd, args, meta) => { calls.push({ cmd, args, meta }); },
    });
    assert.equal(res.ok, true);
    assert.equal(res.profiles.length, 1);
    assert.equal(res.profiles[0].launched, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, '/usr/bin/chromium');
    assert.ok(calls[0].args.includes('--no-sandbox'));
    assert.ok(calls[0].args.includes('--password-store=basic'));
  } finally {
    if (prevNoSandbox === undefined) delete process.env.XHS_OPS_CHROME_NO_SANDBOX;
    else process.env.XHS_OPS_CHROME_NO_SANDBOX = prevNoSandbox;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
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
