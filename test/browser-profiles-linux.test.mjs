import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildChromeLaunchSpec,
  ensureBrowserProfiles,
  resolveLinuxChromeBinary,
} from '../src/lib/browser-profiles.mjs';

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
  assert.ok(linuxSpec.args.includes('--user-data-dir=/var/lib/rednote-steward/chrome-profiles/acct1'));
  assert.ok(linuxSpec.args.includes('https://creator.example.test/publish'));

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
  } finally {
    if (prevNoSandbox === undefined) delete process.env.XHS_OPS_CHROME_NO_SANDBOX;
    else process.env.XHS_OPS_CHROME_NO_SANDBOX = prevNoSandbox;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
