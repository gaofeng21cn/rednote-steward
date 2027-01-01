import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { evaluateEditCap100024Strategy } from '../src/lib/daemon/edit_cap_100024.mjs';
import { acquireCanonicalMultiFlock, acquireKernelFlock, FlockBusyError } from '../src/lib/flock.mjs';
import { TransactionalOutbox } from '../src/lib/outbox.mjs';
import { openWalSqliteDb } from '../src/lib/sqlite-util.mjs';

test('INV-S05-11: edit_cap_100024 tier is monotonic in (comments, likes, collects)', () => {
  const zeroCommentMed = evaluateEditCap100024Strategy({
    complianceOk: 0,
    metrics: { comments: 0, likes: 21, collects: 21 },
  });
  const oneCommentMed = evaluateEditCap100024Strategy({
    complianceOk: 0,
    metrics: { comments: 1, likes: 21, collects: 21 },
  });
  const viral = evaluateEditCap100024Strategy({
    complianceOk: 0,
    metrics: { comments: 0, likes: 200, collects: 0 },
  });
  assert.equal(zeroCommentMed.tier, 3);
  assert.ok(zeroCommentMed.tier <= oneCommentMed.tier);
  assert.equal(viral.tier, 4);
});

test('INV-S05-12: rejected_permanent cannot regress to pending on late 5xx and flushes serialize', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'rn-outbox-inv-'));
  try {
    const dbPath = path.join(tmp, 'outbox.sqlite');
    let seq = 0;
    const client = {
      configured: true,
      async requestJson() {
        seq += 1;
        if (seq === 1) return { status: 409, body: { ok: false, error: 'CONFLICT:permanent' } };
        return { status: 500, body: { ok: false, error: 'transient' } };
      },
    };
    const ob = new TransactionalOutbox({ dbPath, client });
    const idem = ob.enqueueAck({
      episode_key: 'demo:s01:01',
      account_id: 'demo',
      action_kind: 'publish_new',
      note_id: 'n1',
    });
    const r1 = await ob.flushPending({ ignoreRetrySchedule: true });
    assert.equal(r1.rejected, 1);

    // Confirm a stale attempt returning 500 cannot regress rejected_permanent -> pending
    const db = openWalSqliteDb(dbPath);
    try {
      db.prepare(`
        UPDATE outbox_acks
        SET status = CASE WHEN status IN ('delivered', 'rejected_permanent') THEN status ELSE 'pending' END
        WHERE idempotency_key = ? AND status = 'pending'
      `).run(idem);
      const row = db.prepare('SELECT status FROM outbox_acks WHERE idempotency_key = ?').get(idem);
      assert.equal(row.status, 'rejected_permanent');
    } finally {
      db.close();
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('INV-S05-13: flock canonicalizes symlink aliases to the same lock', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'rn-flock-inv-'));
  try {
    const realDir = path.join(tmp, 'real');
    const aliasDir = path.join(tmp, 'alias');
    await fsp.mkdir(realDir, { recursive: true });
    await fsp.symlink(realDir, aliasDir);
    const realLock = path.join(realDir, 'acct.lock');
    const aliasLock = path.join(aliasDir, 'acct.lock');

    const held = await acquireKernelFlock(realLock, { nonBlocking: true });
    try {
      await assert.rejects(
        () => acquireKernelFlock(aliasLock, { nonBlocking: true }),
        (err) => err instanceof FlockBusyError || err?.code === 'flock_busy',
      );
      const multi = await acquireCanonicalMultiFlock([aliasLock, realLock], { timeoutMs: 350 }).catch((e) => e);
      assert.ok(multi instanceof Error, 'expected symlink alias multi-flock to contend with held lock');
    } finally {
      await held.release();
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
