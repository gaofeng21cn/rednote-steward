import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AccountSoftBlockStateMachine, buildQuarantineGuardDigest } from '../src/lib/soft-block-cooldown.mjs';
import { executeClaimedMatrixLease } from '../src/lib/daemon.mjs';

test('v3 hub wire contract: manifest_epoch bump advances guard digest and unquarantines non-100024 only', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-v3-wire-'));
  try {
    const guardMachine = new AccountSoftBlockStateMachine({
      dbPath: path.join(tmp, 'daemon-guard.sqlite'),
      maxContentFailures: 1,
    });
    const epKey = 'demo-creator:demo_s01:01_ep';
    const vSha = 'a'.repeat(64);
    const leaseR2 = {
      lease_id: 'lease_r2',
      claim_token: 'tok_r2',
      episode_key: epKey,
      action_kind: 'publish_new',
      manifest_epoch: 2,
      input_payload: { stages: { video: { artifact_sha256: vSha }, cover: { artifact_sha256: 'b'.repeat(64) } } },
    };
    const leaseR3 = { ...leaseR2, lease_id: 'lease_r3', claim_token: 'tok_r3', manifest_epoch: 3 };
    const q2 = buildQuarantineGuardDigest(leaseR2, vSha);
    const q3 = buildQuarantineGuardDigest(leaseR3, vSha);
    assert.notEqual(q2, q3);

    guardMachine.quarantineEpisode(epKey, 'demo-creator', {
      inputDigest: q2,
      reason: 'publish_sm_r3_digest_mismatch',
    });
    assert.equal(
      guardMachine.getEpisodeState(epKey, 'demo-creator', {
        inputDigest: vSha,
        quarantineDigest: q2,
        actionKind: 'publish_new',
      }).eligible,
      false,
    );
    assert.equal(
      guardMachine.getEpisodeState(epKey, 'demo-creator', {
        inputDigest: vSha,
        quarantineDigest: q3,
        actionKind: 'publish_new',
      }).eligible,
      true,
    );

    const capKey = 'demo-creator:demo_s01:02_cap';
    guardMachine.quarantineEpisode(capKey, 'demo-creator', {
      inputDigest: vSha,
      reason: 'note_edit_cap_100024_preserve',
    });
    assert.equal(
      guardMachine.getEpisodeState(capKey, 'demo-creator', {
        inputDigest: vSha,
        quarantineDigest: q3,
        actionKind: 'swap_video',
      }).eligible,
      false,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v3 hub wire contract: executeClaimedMatrixLease delegates quarantine to Hub and preserves offline fallback', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-v3-delegate-'));
  try {
    const guardMachine = new AccountSoftBlockStateMachine({
      dbPath: path.join(tmp, 'daemon-guard.sqlite'),
      maxContentFailures: 1,
    });
    const reported = [];
    let hubResponse = { ok: true, status: 200, body: { ok: true, state: 'quarantined', quarantined: true } };
    const provider = {
      artifacts: {
        stageRoot: tmp,
        async stageLeaseBundle() {
          throw new Error('SM-R3 video SHA-256 mismatch vs bundle.json (aaa !== bbb)');
        },
        async cleanupStageDir() {},
      },
      async heartbeatLease() { return { ok: true }; },
      async releaseLease() { return { ok: true }; },
      async reportPublishFailure(leaseId, claimToken, opts) {
        reported.push({ leaseId, claimToken, ...opts });
        return hubResponse;
      },
    };
    const baseArgs = {
      accountMeta: { account_id: 'demo-creator', alias: 'demo' },
      matrixProvider: provider,
      guardMachine,
      controller: {},
      stateDir: tmp,
      lockDir: tmp,
      sessionState: { liveEditsVerified: {}, publishesVerified: {}, prefetchHits: {} },
    };

    const epAcked = 'demo-creator:demo_s01:01_acked';
    await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        lease_id: 'l_ack',
        claim_token: 't_ack',
        episode_key: epAcked,
        action_kind: 'publish_new',
        manifest_epoch: 2,
        input_payload: { stages: { video: { artifact_sha256: '1'.repeat(64) } } },
      },
    });
    assert.equal(reported.length, 1);
    assert.equal(
      guardMachine.getEpisodeState(epAcked, 'demo-creator', { inputDigest: '1'.repeat(64), actionKind: 'publish_new' }).state,
      'eligible',
    );

    // Hub transient_deferred also clears local shadow quarantine
    const epDef = 'demo-creator:demo_s01:02_deferred';
    hubResponse = { ok: true, status: 200, body: { ok: true, transient_deferred: true, quarantined: false } };
    await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        lease_id: 'l_def',
        claim_token: 't_def',
        episode_key: epDef,
        action_kind: 'publish_new',
        manifest_epoch: 2,
        input_payload: { stages: { video: { artifact_sha256: '2'.repeat(64) } } },
      },
    });
    assert.equal(
      guardMachine.getEpisodeState(epDef, 'demo-creator', { inputDigest: '2'.repeat(64), actionKind: 'publish_new' }).state,
      'eligible',
    );

    // Pre-guard resets stale local non-100024 quarantine when Hub dispatches manifest_epoch > 0
    const epStale = 'demo-creator:demo_s01:03_stale';
    guardMachine.quarantineEpisode(epStale, 'demo-creator', {
      inputDigest: '3'.repeat(64),
      reason: 'legacy_local_shadow_defect',
    });
    hubResponse = { ok: true, status: 200, body: { ok: true, state: 'quarantined', quarantined: true } };
    await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        lease_id: 'l_stale',
        claim_token: 't_stale',
        episode_key: epStale,
        action_kind: 'publish_new',
        manifest_epoch: 4,
        input_payload: { stages: { video: { artifact_sha256: '3'.repeat(64) } } },
      },
    });
    assert.equal(reported.length, 3);
    assert.equal(
      guardMachine.getEpisodeState(epStale, 'demo-creator', { inputDigest: '3'.repeat(64), actionKind: 'publish_new' }).state,
      'eligible',
    );

    // Offline Hub fallback retains local quarantine until Hub recovers
    const epOffline = 'demo-creator:demo_s01:04_offline';
    hubResponse = { ok: false, status: 503 };
    await executeClaimedMatrixLease({
      ...baseArgs,
      lease: {
        lease_id: 'l_off',
        claim_token: 't_off',
        episode_key: epOffline,
        action_kind: 'publish_new',
        manifest_epoch: 0,
        input_payload: { stages: { video: { artifact_sha256: '4'.repeat(64) } } },
      },
    });
    assert.equal(
      guardMachine.getEpisodeState(epOffline, 'demo-creator', { inputDigest: '4'.repeat(64), actionKind: 'publish_new' }).state,
      'quarantined',
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
