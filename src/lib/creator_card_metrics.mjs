/**
 * Lock-Free Creator Card Metrics Collector & Monotonic Snapshot Merger
 * (`creator_card_metrics`, SSOT Rev 1.3 M-WP4).
 *
 * Consolidates `creator_card_metrics.mjs` + `refresh_local_xhs_metrics.py` natively inside
 * `rednote-steward`:
 * - `parseCompactCount`: parses compact Chinese/English unit suffixes (`万`, `亿`, `w`, `k`)
 * - `mergeMetricsSnapshotMonotonic`: non-regressing (`Math.max`) counter updates (`SM-R1`)
 * - Atomic write + post-write readback verification (`SM-R2`, `SM-R3`) under OS `flock()`
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getAccount, stateRoot } from './config.mjs';
import { readJsonFileSafe, resolveAccountIdentity } from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';
import { atomicWriteJsonFile, StateHubHttpClient } from './outbox.mjs';

async function resolveHubAccountIdForMetrics(ident, explicitHubAccountId = '') {
  const explicit = String(explicitHubAccountId || '').trim();
  if (explicit) return explicit;
  const daemonAccounts = await readJsonFileSafe(path.join(stateRoot(), 'daemon-accounts.json'), null);
  const accountsMap = daemonAccounts && typeof daemonAccounts.accounts === 'object' ? daemonAccounts.accounts : {};
  for (const [aid, adoc] of Object.entries(accountsMap)) {
    if (!adoc || typeof adoc !== 'object') continue;
    if (aid === ident.accountId || aid === ident.alias || String(adoc.alias || '').trim() === ident.alias) {
      return String(adoc.account_id || aid).trim();
    }
  }
  return String(ident.accountId || ident.alias || '').trim();
}

async function pushSnapshotToHubIfConfigured({ hubAccountId, snapshot, matrixProvider = null }) {
  if (!hubAccountId || !snapshot || typeof snapshot !== 'object') return false;
  try {
    if (matrixProvider && typeof matrixProvider.pushMetricsSnapshot === 'function') {
      const res = await matrixProvider.pushMetricsSnapshot({
        accountId: hubAccountId,
        platform: 'xiaohongshu',
        snapshot,
      });
      return Boolean(res?.ok);
    }
    const client = new StateHubHttpClient({ timeoutMs: 15_000 });
    if (!client.configured) return false;
    const res = await client.requestJson('POST', '/v1/metrics/snapshot', {
      account_id: hubAccountId,
      platform: 'xiaohongshu',
      snapshot,
    });
    return res.status === 200 && Boolean(res.body?.ok);
  } catch {
    return false;
  }
}

export function parseCompactCount(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : null;
  let s = String(raw).trim().replace(/,/g, '').replace(/\+/g, '');
  if (!s || s === '-' || s === '--' || s === 'None' || s === 'null') return 0;
  if (/^[\u4e00-\u9fa5]+$/.test(s)) return 0;
  let mult = 1;
  if (s.endsWith('万') || s.endsWith('w') || s.endsWith('W')) {
    mult = 10_000;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith('亿')) {
    mult = 100_000_000;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith('k') || s.endsWith('K')) {
    mult = 1_000;
    s = s.slice(0, -1).trim();
  }
  const num = Number(s);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * mult);
}

function asNonNegInt(val) {
  const parsed = parseCompactCount(val);
  return parsed == null ? 0 : Math.max(0, parsed);
}

export function mergeMetricsSnapshotMonotonic(existingDoc, liveNotes, { ledgerRows = [], advertisedTotal = 0, nowIso = new Date().toISOString() } = {}) {
  const curDoc = existingDoc && typeof existingDoc === 'object' ? structuredClone(existingDoc) : { rows: [] };
  const rows = Array.isArray(curDoc.rows) ? curDoc.rows : [];
  curDoc.rows = rows;

  const ledgerMap = new Map();
  for (const lr of (ledgerRows || [])) {
    if (lr?.note_id) {
      ledgerMap.set(String(lr.note_id).trim(), {
        series: String(lr.series || '').trim(),
        episode: String(lr.episode || '').trim(),
        style_id: String(lr.style_id || '').trim(),
        title: String(lr.title || '').trim(),
      });
    }
  }

  const liveById = new Map();
  for (const n of (liveNotes || [])) {
    const nid = String(n?.id || n?.note_id || n?.noteId || '').trim();
    if (!nid) continue;
    const m = n?.metrics && typeof n.metrics === 'object' ? n.metrics : n;
    liveById.set(nid, {
      id: nid,
      title: String(n.title || '').trim(),
      date: String(n.date || n.published_at || '').trim(),
      views: asNonNegInt(m.views),
      likes: asNonNegInt(m.likes),
      collects: asNonNegInt(m.collects),
      comments: asNonNegInt(m.comments),
      shares: asNonNegInt(m.shares),
    });
  }

  const knownIds = new Set(rows.map((r) => String(r?.note_id || '')).filter(Boolean));
  let updatedCount = 0;

  for (const r of rows) {
    const nid = String(r?.note_id || '');
    const lmeta = ledgerMap.get(nid);
    if (lmeta) {
      if (lmeta.series && (!r.series || String(r.episode || '').startsWith('new_'))) r.series = lmeta.series;
      if (lmeta.episode && (!r.episode || String(r.episode || '').startsWith('new_'))) r.episode = lmeta.episode;
      if (lmeta.style_id && !r.style_id) r.style_id = lmeta.style_id;
    }
    const hit = liveById.get(nid);
    if (hit) {
      updatedCount += 1;
      r.views = Math.max(asNonNegInt(r.views), hit.views);
      r.likes = Math.max(asNonNegInt(r.likes), hit.likes);
      r.collects = Math.max(asNonNegInt(r.collects), hit.collects);
      r.comments = Math.max(asNonNegInt(r.comments), hit.comments);
      r.shares = Math.max(asNonNegInt(r.shares), hit.shares);
      if (hit.title && !r.title) r.title = hit.title;
    }
  }

  let addedNew = 0;
  for (const [nid, hit] of liveById.entries()) {
    if (!knownIds.has(nid)) {
      addedNew += 1;
      updatedCount += 1;
      const lmeta = ledgerMap.get(nid) || {};
      rows.push({
        note_id: nid,
        series: lmeta.series || 'creator_notes',
        episode: lmeta.episode || `new_${nid.slice(0, 8)}`,
        title: hit.title || lmeta.title || nid,
        published_at: hit.date || '',
        views: hit.views,
        likes: hit.likes,
        collects: hit.collects,
        comments: hit.comments,
        shares: hit.shares,
        rise_fans: 0,
        ...(lmeta.style_id ? { style_id: lmeta.style_id } : {}),
      });
    }
  }

  const prevSummary = curDoc.summary && typeof curDoc.summary === 'object' ? curDoc.summary : {};
  const totalViews = Math.max(asNonNegInt(prevSummary.total_views), rows.reduce((s, r) => s + asNonNegInt(r.views), 0));
  const totalLikes = Math.max(asNonNegInt(prevSummary.total_likes), rows.reduce((s, r) => s + asNonNegInt(r.likes), 0));
  const totalCollects = Math.max(asNonNegInt(prevSummary.total_collects), rows.reduce((s, r) => s + asNonNegInt(r.collects), 0));
  const totalComments = Math.max(asNonNegInt(prevSummary.total_comments), rows.reduce((s, r) => s + asNonNegInt(r.comments), 0));
  const totalShares = Math.max(asNonNegInt(prevSummary.total_shares), rows.reduce((s, r) => s + asNonNegInt(r.shares), 0));
  const totalFans = Math.max(asNonNegInt(prevSummary.total_rise_fans), rows.reduce((s, r) => s + asNonNegInt(r.rise_fans), 0));

  curDoc.captured_at = nowIso;
  curDoc.snapshot_refreshed_at = nowIso;
  curDoc.metrics_session_state = 'live_synced';
  curDoc.summary = {
    account_inventory_total: Math.max(asNonNegInt(prevSummary.account_inventory_total), Number(advertisedTotal) || 0, rows.length),
    published_notes_exported: rows.length,
    matched_live_cards: liveById.size,
    added_new_notes: addedNew,
    total_views: totalViews,
    total_likes: totalLikes,
    total_collects: totalCollects,
    total_comments: totalComments,
    total_shares: totalShares,
    total_rise_fans: totalFans,
  };

  return {
    snapshot: curDoc,
    stats: {
      matched: updatedCount,
      liveCardsScrolled: liveById.size,
      addedNewNotes: addedNew,
      totalViews,
      totalLikes,
      totalCollects,
      totalComments,
      totalShares,
    },
  };
}

export async function runCreatorCardMetrics(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || 'anthropologist');
  const limit = Math.max(0, Number(options.limit || 0) || 0);
  const minAgeSeconds = Math.max(0, Number(options.minAgeSeconds ?? options['min-age-seconds'] ?? 0) || 0);
  const windowMode = options.window || 'background';
  const snapshotPath = options.snapshotPath || options.snapshot
    ? path.resolve(options.snapshotPath || options.snapshot)
    : path.join(stateRoot(), 'metrics', `${ident.alias}-xhs-metrics-snapshot.json`);

  const lockPath = path.join(stateRoot(), 'locks', `creator-metrics-${ident.alias}.flock`);
  return withKernelFlock(lockPath, { nonBlocking: true, ownerTag: `creator_metrics:${ident.alias}` }, async () => {
    const hubAccountId = await resolveHubAccountIdForMetrics(ident, options.hubAccountId || options['hub-account-id']);
    const shouldPushHub = options.pushToStateHub !== false && !(options.dryRun || options['dry-run']) && typeof options.collectLiveFn !== 'function';
    const existingDoc = await readJsonFileSafe(snapshotPath, { rows: [] });
    if (minAgeSeconds > 0 && existingDoc?.snapshot_refreshed_at) {
      const ageSec = (Date.now() - Date.parse(existingDoc.snapshot_refreshed_at)) / 1000;
      if (Number.isFinite(ageSec) && ageSec >= 0 && ageSec < minAgeSeconds) {
        const hubSynced = shouldPushHub && options.pushOnFreshSkip === true
          ? await pushSnapshotToHubIfConfigured({ hubAccountId, snapshot: existingDoc, matrixProvider: options.matrixProvider })
          : false;
        return {
          ok: true,
          kind: 'creator_card_metrics',
          status: 'fresh_skip',
          accountId: ident.accountId,
          hubAccountId,
          alias: ident.alias,
          ageSec: Math.round(ageSec),
          snapshotPath,
          hubSynced,
        };
      }
    }

    if (options.dryRun || options['dry-run']) {
      return {
        ok: true,
        kind: 'creator_card_metrics',
        dryRun: true,
        accountId: ident.accountId,
        alias: ident.alias,
        snapshotPath,
        existingRows: Array.isArray(existingDoc?.rows) ? existingDoc.rows.length : 0,
      };
    }

    let liveNotes = [];
    let advertisedTotal = 0;

    if (typeof options.collectLiveFn === 'function') {
      const injected = await options.collectLiveFn(ident);
      liveNotes = injected.notes || [];
      advertisedTotal = Number(injected.total || liveNotes.length);
    } else {
      const account = getAccount(ident.alias);
      await verifiedIdentity(account, { window: windowMode, home: controller.root });
      const expectName = String(options.expectAccount || options['expect-account'] || '').trim();
      const res = await runOpencli([
        'xiaohongshu', 'steward-card-metrics',
        '--limit', String(limit),
        ...(expectName ? ['--expect-account', expectName] : []),
        ...browserArgsFor({ mode: 'read', window: windowMode }),
      ], { profile: account.profile, timeoutMs: 480_000 });
      const payload = res.exitCode === 0 && res.json != null ? rowOf(res.json) : null;
      if (payload && Array.isArray(payload.notes) && payload.notes.length > 0) {
        liveNotes = payload.notes;
        advertisedTotal = Number(payload.total || liveNotes.length);
      } else {
        await controller.collect(ident.alias, Math.max(1, Math.min(1000, limit || 600)), { window: windowMode });
        const rep = controller.report({ account: ident.alias, limit: Math.max(1, Math.min(1000, limit || 600)) });
        liveNotes = (rep?.metrics || []).map((m) => ({
          id: m.note_id,
          title: m.title,
          date: m.published_at,
          metrics: {
            views: m.views,
            likes: m.likes,
            collects: m.collects,
            comments: m.comments,
            shares: m.shares,
          },
        }));
        advertisedTotal = liveNotes.length;
      }
    }

    const ledgerDoc = options.ledgerPath
      ? await readJsonFileSafe(path.resolve(options.ledgerPath), { rows: [] })
      : { rows: [] };
    const merged = mergeMetricsSnapshotMonotonic(existingDoc, liveNotes, {
      ledgerRows: ledgerDoc?.rows || [],
      advertisedTotal,
    });

    await atomicWriteJsonFile(snapshotPath, merged.snapshot);
    // SM-R3 post-write readback check
    const readback = JSON.parse(await fsp.readFile(snapshotPath, 'utf8'));
    if (readback?.summary?.total_views !== merged.stats.totalViews) {
      throw new Error('SM-R3 post-write readback mismatch on creator metrics snapshot');
    }
    const hubSynced = shouldPushHub
      ? await pushSnapshotToHubIfConfigured({ hubAccountId, snapshot: readback, matrixProvider: options.matrixProvider })
      : false;

    return {
      ok: true,
      kind: 'creator_card_metrics',
      status: 'refreshed',
      accountId: ident.accountId,
      hubAccountId,
      alias: ident.alias,
      snapshotPath,
      hubSynced,
      ...merged.stats,
    };
  });
}
