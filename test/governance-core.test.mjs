import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { Controller } from '../src/lib/controller.mjs';
import {
  buildGovernancePreset,
  evaluateGovernancePreflight,
  evaluatePublishDiversityGuard,
  listGovernancePresets,
} from '../src/lib/governance.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(new URL('../src/cli.mjs', import.meta.url).pathname);

test('governance presets cover warmup, steady_healthy, post_warning_cooldown and diversity guards', () => {
  const presets = listGovernancePresets();
  assert.ok(presets.length >= 4);

  const nowMs = Date.parse('2026-12-26T10:00:00+08:00');
  const warm = buildGovernancePreset('new_account_warmup', { nowMs });
  assert.equal(warm.enabled, true);
  assert.equal(warm.warmup_policy.ramp_stages[0].daily_cap, 0);

  const cool = buildGovernancePreset('post_warning_cooldown', { nowMs, cooldownDays: 7, allowActions: ['swap_video'] });
  assert.ok(cool.cooldown_policy.action_holds.publish_new);
  assert.ok(cool.cooldown_policy.action_holds.swap_copy);
  assert.equal(cool.cooldown_policy.action_holds.swap_video, undefined);

  const steady = buildGovernancePreset('steady_healthy', { nowMs });
  assert.equal(
    evaluatePublishDiversityGuard({
      candidateSeriesId: 'topic_a_papercut_theatre',
      todaySameSeriesCount: 1,
      cooldownPolicy: steady.cooldown_policy,
      nowMs,
    }).code,
    'diversity_same_series_daily_cap',
  );
  assert.equal(
    evaluatePublishDiversityGuard({
      candidateSeriesId: 'topic_a_papercut_theatre',
      recentSeries: ['topic_b', 'topic_a_papercut_theatre', 'topic_c'],
      cooldownPolicy: steady.cooldown_policy,
      nowMs,
    }).code,
    'diversity_min_series_gap',
  );
  assert.equal(
    evaluatePublishDiversityGuard({
      candidateSeriesId: 'topic_a_papercut_theatre',
      recentPublished: [{ series_id: 'topic_a_paper_theatre', published_at: '2026-12-20T10:00:00+08:00' }],
      cooldownPolicy: steady.cooldown_policy,
      nowMs,
    }).code,
    'diversity_twin_series_cooldown',
  );
  assert.equal(
    evaluatePublishDiversityGuard({
      candidateSeriesId: 'topic_z_papercut_theatre',
      recentSeries: ['topic_b', 'topic_c', 'topic_d', 'topic_e', 'topic_f'],
      recentPublished: [{ series_id: 'topic_a_paper_theatre', published_at: '2026-12-20T10:00:00+08:00' }],
      cooldownPolicy: steady.cooldown_policy,
      nowMs,
    }).blocked,
    false,
  );

  // Quiet hours block at 02:00 CST under steady_healthy
  const nightMs = Date.parse('2026-12-26T02:00:00+08:00');
  const nightEval = evaluateGovernancePreflight({ accountConfig: steady, actionKind: 'publish_new', nowMs: nightMs });
  assert.equal(nightEval.allowed, false);
  assert.match(nightEval.code, /^warmup_quiet_hours/);
});

test('controller governance persists in SQLite, blocks standalone execute() during cooldown, and CLI works end-to-end', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-gov-'));
  const prevHome = process.env.XHS_OPS_HOME;
  const prevOwnerHome = process.env.XHS_OPS_OWNER_HOME;
  try {
    process.env.XHS_OPS_HOME = tmp;
    process.env.XHS_OPS_OWNER_HOME = path.join(tmp, 'owners');
    await fs.writeFile(path.join(tmp, 'accounts.json'), JSON.stringify({
      schemaVersion: 1,
      accounts: [{ alias: 'demo-gov', userId: 'uid-demo-gov', profile: 'prof-demo-gov', name: 'Demo Gov' }],
    }));

    const controller = new Controller();
    controller.init();

    const show0 = controller.governanceShow('demo-gov');
    assert.equal(show0.configured, false);
    assert.equal(show0.governance.enabled, false);

    controller.governanceCooldown('demo-gov', { days: 7, reason: 'warning_test', allowActions: ['swap_video'] });
    const show1 = controller.governanceShow('demo-gov');
    assert.equal(show1.configured, true);
    assert.equal(show1.governance.preset, 'post_warning_cooldown');

    const auditPub = controller.governanceAudit('demo-gov', { actionKind: 'publish_new' });
    assert.equal(auditPub.evaluation.allowed, false);
    assert.equal(auditPub.evaluation.code, 'cooldown_action_held');

    const auditVid = controller.governanceAudit('demo-gov', { actionKind: 'swap_video' });
    assert.equal(auditVid.evaluation.allowed, true);

    // Build a valid tiny package and confirm execute() is deferred cleanly without browser calls
    const pkgDir = path.join(tmp, 'pkg');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.writeFile(path.join(pkgDir, '01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const manifestPath = path.join(pkgDir, 'post.json');
    await fs.writeFile(manifestPath, JSON.stringify({
      schemaVersion: 1,
      platform: 'xiaohongshu',
      account: 'demo-gov',
      kind: 'publish',
      title: '测试帖子',
      body: '内容测试',
      topics: [],
      images: ['01.jpg'],
    }));
    const ing = await controller.ingest(manifestPath);
    controller.approve(ing.taskId, { authorization: 'test gov', at: new Date(Date.now() - 1000).toISOString() });
    const execRes = await controller.execute(ing.taskId);
    assert.equal(execRes.ok, false);
    assert.equal(execRes.blocked, true);
    assert.equal(execRes.errorCode, 'governance_blocked');
    assert.equal(execRes.state, 'queued');

    // CLI governance presets & show smoke
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'governance', 'show', '--account', 'demo-gov'], {
      env: { ...process.env, XHS_OPS_HOME: tmp, XHS_OPS_OWNER_HOME: path.join(tmp, 'owners') },
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.governance.preset, 'post_warning_cooldown');
  } finally {
    if (prevHome === undefined) delete process.env.XHS_OPS_HOME;
    else process.env.XHS_OPS_HOME = prevHome;
    if (prevOwnerHome === undefined) delete process.env.XHS_OPS_OWNER_HOME;
    else process.env.XHS_OPS_OWNER_HOME = prevOwnerHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
