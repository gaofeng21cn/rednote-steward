import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  captureOwnedTabFailureSnapshot,
  withOwnedTabCleanup,
} from '../adapters/opencli/xiaohongshu/owned-tab.mjs';
import {
  getWarmOpencliPoolStats,
  runOpencli,
  shutdownWarmOpencliPool,
} from '../src/lib/opencli.mjs';
import { runPrimaryMatrixHttpCycle } from '../src/lib/daemon/matrix_cycle.mjs';
import { AccountSoftBlockStateMachine } from '../src/lib/soft-block-cooldown.mjs';

test('warm opencli worker pool reuses warm worker across calls and isolates profile slots', async t => {
  const savedBin = process.env.XHS_OPS_OPENCLI_BIN;
  const savedWarm = process.env.XHS_OPS_WARM_OPENCLI;
  delete process.env.XHS_OPS_OPENCLI_BIN;
  process.env.XHS_OPS_WARM_OPENCLI = '1';
  t.after(async () => {
    await shutdownWarmOpencliPool();
    if (savedBin === undefined) delete process.env.XHS_OPS_OPENCLI_BIN;
    else process.env.XHS_OPS_OPENCLI_BIN = savedBin;
    if (savedWarm === undefined) delete process.env.XHS_OPS_WARM_OPENCLI;
    else process.env.XHS_OPS_WARM_OPENCLI = savedWarm;
  });

  await shutdownWarmOpencliPool();
  const before = getWarmOpencliPoolStats();

  const pidsSlotA = [];
  const r1 = await runOpencli(['--version'], {
    profile: 'slot-a',
    timeoutMs: 15_000,
    onSpawn: pid => pidsSlotA.push(pid),
  });
  assert.equal(r1.exitCode, 0);
  assert.match(r1.stdout.trim(), /^\d+\.\d+\.\d+/);

  const t0 = Date.now();
  const r2 = await runOpencli(['list', '-f', 'json'], {
    profile: 'slot-a',
    timeoutMs: 15_000,
    onSpawn: pid => pidsSlotA.push(pid),
  });
  const warmLatencyMs = Date.now() - t0;
  assert.equal(r2.exitCode, 0);
  assert.ok(Array.isArray(r2.json) && r2.json.length > 5, 'list -f json should return registered commands');
  assert.equal(pidsSlotA.length, 2);
  assert.equal(pidsSlotA[0], pidsSlotA[1], 'second call on same profile must reuse the same warm worker PID');
  assert.ok(warmLatencyMs < 1500, `warm call should be fast, observed ${warmLatencyMs}ms`);

  const pidsSlotB = [];
  const [parA, parB] = await Promise.all([
    runOpencli(['--version'], { profile: 'slot-a', timeoutMs: 15_000 }),
    runOpencli(['--version'], { profile: 'slot-b', timeoutMs: 15_000, onSpawn: pid => pidsSlotB.push(pid) }),
  ]);
  assert.equal(parA.exitCode, 0);
  assert.equal(parB.exitCode, 0);
  assert.notEqual(pidsSlotB[0], pidsSlotA[0], 'distinct profile gets its own isolated warm worker');

  const after = getWarmOpencliPoolStats();
  assert.ok(after.warmHits - before.warmHits >= 4);
  assert.equal(after.activeWorkers.length, 2);

  await shutdownWarmOpencliPool();
  assert.equal(getWarmOpencliPoolStats().activeWorkers.length, 0);
});

test('withOwnedTabCleanup archives JPEG + JSON failure snapshot before closing tab and prunes retention', async t => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rednote-fail-snap-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const events = [];
  const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const mockPage = {
    session: 'site:xiaohongshu:ctx-1',
    contextId: 'ctx-1',
    surface: 'adapter',
    _page: 'target-99',
    getCurrentUrl: async () => 'about:creator-editor',
    screenshot: async opts => {
      events.push(['screenshot', opts.format, opts.quality]);
      return fakeJpegBase64;
    },
  };

  const boom = new Error('custom cover preview timed out after 180s');
  const reports = [];
  const wrapped = withOwnedTabCleanup(async () => {
    throw boom;
  }, {
    env: { XHS_OPS_FAILURE_SNAPSHOT_DIR: tmpDir },
    report: msg => reports.push(String(msg)),
    close: async () => {
      events.push(['close']);
      return { closed: true };
    },
  });

  await assert.rejects(wrapped(mockPage, {}), err => err === boom);
  assert.deepEqual(events, [
    ['screenshot', 'jpeg', 72],
    ['close'],
  ], 'failure screenshot must be captured BEFORE closeOwnedTab blanks/closes the tab');

  const files = (await fsp.readdir(tmpDir)).sort();
  const jpgFiles = files.filter(f => f.endsWith('.jpg'));
  const jsonFiles = files.filter(f => f.endsWith('.json'));
  assert.equal(jpgFiles.length, 1);
  assert.equal(jsonFiles.length, 1);
  const meta = JSON.parse(await fsp.readFile(path.join(tmpDir, jsonFiles[0]), 'utf8'));
  assert.equal(meta.contextId, 'ctx-1');
  assert.equal(meta.pageTarget, 'target-99');
  assert.equal(meta.url, 'about:creator-editor');
  assert.match(meta.errorMessage, /custom cover preview timed out/);
  assert.ok(reports.some(r => r.includes('[failure-snapshot] archived')));

  for (let i = 0; i < 6; i += 1) {
    await captureOwnedTabFailureSnapshot(mockPage, new Error(`err-${i}`), {
      env: { XHS_OPS_FAILURE_SNAPSHOT_DIR: tmpDir },
      report: () => {},
      maxSnapshots: 4,
    });
  }
  const prunedJpgs = (await fsp.readdir(tmpDir)).filter(f => f.endsWith('.jpg'));
  assert.equal(prunedJpgs.length, 4, 'failure snapshots must stay bounded to maxSnapshots');
});

test('runPrimaryMatrixHttpCycle recycles bloated idle Chromium slot and honors shouldStop SIGTERM drain', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'rednote-watchdog-cycle-'));
  const prevHome = process.env.XHS_OPS_HOME;
  process.env.XHS_OPS_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.XHS_OPS_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XHS_OPS_HOME, 'accounts.json'), JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { alias: 'medical', userId: 'u_drmie', profile: 'ctx_med', name: 'Dr.咩' },
    ],
  }));

  t.after(async () => {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    await fsp.rm(root, { recursive: true, force: true });
  });

  const accountsCfgPath = path.join(root, 'accounts-meta.json');
  await fsp.writeFile(accountsCfgPath, JSON.stringify({
    'dr-mie': {
      account_id: 'dr-mie',
      alias: 'medical',
      display_name: 'Dr.咩',
      status: 'active',
      publish_station_id: 'PUB-03',
      userId: 'u_drmie',
    },
  }));

  const runtimeDir = path.join(root, 'runtime');
  const stateDir = path.join(root, 'state');
  const lockDir = path.join(root, 'locks');
  const profilesRoot = path.join(root, 'profiles');
  await fsp.mkdir(lockDir, { recursive: true });
  const guardMachine = new AccountSoftBlockStateMachine({ dbPath: path.join(root, 'guard.sqlite') });

  let claimCalls = 0;
  const mockProvider = {
    client: {
      configured: true,
      sendNodeHeartbeat: async () => true,
    },
    outbox: {
      flushPending: async () => ({ checked: 0, delivered: 0, deferred: 0, rejected: 0 }),
      pendingCount: () => 0,
    },
    fetchDashboardSnapshot: async () => ({ invariants_ok: true, accounts: {} }),
    claimNextPublishLease: async () => {
      claimCalls += 1;
      return null;
    },
  };
  const mockController = {
    browserEnsure: () => ({ ok: true, profiles: [{ slot: 'medical', running: true }] }),
    accountAutoBind: async () => ({ ok: true }),
  };

  let recycledCalls = 0;
  const sessionState = {
    liveEditsVerified: {},
    publishesVerified: { 'dr-mie': 3 },
  };
  const idleRes = await runPrimaryMatrixHttpCycle({
    matrixProvider: mockProvider,
    guardMachine,
    controller: mockController,
    runtimeDir,
    stateDir,
    lockDir,
    accountsConfigPath: accountsCfgPath,
    useSharedPub03Locks: false,
    skipOpencliHealthCheck: true,
    enableMetricsAutoSync: false,
    enableBrowserWatchdog: true,
    browserMaxRssMb: 900,
    browserMaxExecsBeforeRecycle: 40,
    profilesRoot,
    probeProfileUsageFn: () => ({ running: true, pidCount: 8, rssKb: 1024 * 1050, rssMb: 1050 }),
    recycleProfileSlotFn: async ({ slot }) => {
      recycledCalls += 1;
      assert.equal(slot, 'medical');
      return {
        ok: true,
        slot,
        afterUsage: { running: true, pidCount: 5, rssKb: 1024 * 240, rssMb: 240 },
      };
    },
    sessionState,
  });

  assert.equal(claimCalls, 1);
  assert.equal(recycledCalls, 1);
  assert.equal(idleRes.accounts['dr-mie'].dispatch_state, 'queue_idle');
  assert.equal(idleRes.accounts['dr-mie'].browser_recycles_in_session, 1);
  assert.equal(idleRes.accounts['dr-mie'].chrome_rss_mb, 240);
  assert.match(idleRes.accounts['dr-mie'].last_browser_recycle_reason, /rss_1050mb_ge_900mb/);

  // Now simulate SIGTERM draining: must not claim any new lease!
  const beforeDrainingClaims = claimCalls;
  const drainRes = await runPrimaryMatrixHttpCycle({
    matrixProvider: mockProvider,
    guardMachine,
    controller: mockController,
    runtimeDir,
    stateDir,
    lockDir,
    accountsConfigPath: accountsCfgPath,
    useSharedPub03Locks: false,
    skipOpencliHealthCheck: true,
    enableMetricsAutoSync: false,
    shouldStop: () => true,
    sessionState,
  });
  assert.equal(claimCalls, beforeDrainingClaims, 'must not claim leases once shouldStop() is true');
  assert.equal(drainRes.accounts['dr-mie'].dispatch_state, 'draining_sigterm');
});
