import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getAccount, stateRoot } from './config.mjs';
import { readJsonFileSafe, resolveAccountIdentity } from './collection_sync.mjs';
import { withKernelFlock } from './flock.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';
import { atomicWriteJsonFile, StateHubHttpClient } from './outbox.mjs';

const METRIC_FIELDS = ['views', 'likes', 'collects', 'comments', 'shares'];

async function resolveHubAccountId(ident, explicit = '') {
  if (String(explicit || '').trim()) return String(explicit).trim();
  const map = (await readJsonFileSafe(path.join(stateRoot(), 'daemon-accounts.json'), null))?.accounts || {};
  for (const [aid, doc] of Object.entries(map)) {
    if (doc && (aid === ident.accountId || aid === ident.alias || String(doc.alias || '').trim() === ident.alias)) return String(doc.account_id || aid).trim();
  }
  return String(ident.accountId || ident.alias || '').trim();
}

async function pushSnapshot(hubAccountId, snapshot, matrixProvider = null) {
  if (!hubAccountId || !snapshot || typeof snapshot !== 'object') return false;
  try {
    if (typeof matrixProvider?.pushMetricsSnapshot === 'function') return Boolean((await matrixProvider.pushMetricsSnapshot({ accountId: hubAccountId, platform: 'xiaohongshu', snapshot }))?.ok);
    const client = new StateHubHttpClient({ timeoutMs: 15_000 });
    if (!client.configured) return false;
    const res = await client.requestJson('POST', '/v1/metrics/snapshot', { account_id: hubAccountId, platform: 'xiaohongshu', snapshot });
    return res.status === 200 && Boolean(res.body?.ok);
  } catch { return false; }
}

export function parseCompactCount(raw) {
  if (raw == null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : null;
  let s = String(raw).trim().replace(/[,+]/g, '');
  if (!s || ['-', '--', 'None', 'null'].includes(s) || /^[\u4e00-\u9fa5]+$/.test(s)) return 0;
  let mult = 1;
  if (/[万wW]$/.test(s)) { mult = 10_000; s = s.slice(0, -1).trim(); }
  else if (s.endsWith('亿')) { mult = 100_000_000; s = s.slice(0, -1).trim(); }
  else if (/[kK]$/.test(s)) { mult = 1_000; s = s.slice(0, -1).trim(); }
  const num = Number(s);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * mult) : null;
}

const nonNeg = (v) => Math.max(0, parseCompactCount(v) ?? 0);

export function mergeMetricsSnapshotMonotonic(existingDoc, liveNotes, { ledgerRows = [], advertisedTotal = 0, nowIso = new Date().toISOString() } = {}) {
  const cur = existingDoc && typeof existingDoc === 'object' ? structuredClone(existingDoc) : { rows: [] };
  const rows = cur.rows = Array.isArray(cur.rows) ? cur.rows : [];
  const ledger = new Map((ledgerRows || []).filter((r) => r?.note_id).map((r) => [String(r.note_id).trim(), { series: String(r.series || '').trim(), episode: String(r.episode || '').trim(), style_id: String(r.style_id || '').trim(), title: String(r.title || '').trim() }]));
  const live = new Map();
  for (const n of (liveNotes || [])) {
    const nid = String(n?.id || n?.note_id || n?.noteId || '').trim();
    if (!nid) continue;
    const m = n?.metrics && typeof n.metrics === 'object' ? n.metrics : n;
    live.set(nid, { id: nid, title: String(n.title || '').trim(), date: String(n.date || n.published_at || '').trim(), ...Object.fromEntries(METRIC_FIELDS.map((f) => [f, nonNeg(m[f])])) });
  }
  const known = new Set(rows.map((r) => String(r?.note_id || '')).filter(Boolean));
  let matched = 0, added = 0;
  for (const r of rows) {
    const nid = String(r?.note_id || ''), lm = ledger.get(nid), hit = live.get(nid);
    if (lm) {
      if (lm.series && (!r.series || String(r.episode || '').startsWith('new_'))) r.series = lm.series;
      if (lm.episode && (!r.episode || String(r.episode || '').startsWith('new_'))) r.episode = lm.episode;
      if (lm.style_id && !r.style_id) r.style_id = lm.style_id;
    }
    if (hit) {
      matched += 1;
      for (const f of METRIC_FIELDS) r[f] = Math.max(nonNeg(r[f]), hit[f]);
      if (hit.title && !r.title) r.title = hit.title;
    }
  }
  for (const [nid, hit] of live.entries()) {
    if (known.has(nid)) continue;
    added += 1; matched += 1;
    const lm = ledger.get(nid) || {};
    rows.push({ note_id: nid, series: lm.series || 'creator_notes', episode: lm.episode || `new_${nid.slice(0, 8)}`, title: hit.title || lm.title || nid, published_at: hit.date || '', ...Object.fromEntries(METRIC_FIELDS.map((f) => [f, hit[f]])), rise_fans: 0, ...(lm.style_id ? { style_id: lm.style_id } : {}) });
  }
  const prev = cur.summary || {};
  const totals = Object.fromEntries(METRIC_FIELDS.map((f) => [f, Math.max(nonNeg(prev[`total_${f}`]), rows.reduce((s, r) => s + nonNeg(r[f]), 0))]));
  cur.captured_at = nowIso; cur.snapshot_refreshed_at = nowIso; cur.metrics_session_state = 'live_synced';
  cur.summary = {
    account_inventory_total: Math.max(nonNeg(prev.account_inventory_total), Number(advertisedTotal) || 0, rows.length),
    published_notes_exported: rows.length, matched_live_cards: live.size, added_new_notes: added,
    total_views: totals.views, total_likes: totals.likes, total_collects: totals.collects, total_comments: totals.comments, total_shares: totals.shares,
    total_rise_fans: Math.max(nonNeg(prev.total_rise_fans), rows.reduce((s, r) => s + nonNeg(r.rise_fans), 0)),
  };
  return { snapshot: cur, stats: { matched, liveCardsScrolled: live.size, addedNewNotes: added, totalViews: totals.views, totalLikes: totals.likes, totalCollects: totals.collects, totalComments: totals.comments, totalShares: totals.shares } };
}

export async function runCreatorCardMetrics(controller, options = {}) {
  const ident = resolveAccountIdentity(options.account || 'anthropologist');
  const limit = Math.max(0, Number(options.limit || 0) || 0), minAge = Math.max(0, Number(options.minAgeSeconds ?? options['min-age-seconds'] ?? 0) || 0);
  const windowMode = options.window || 'background';
  const snapshotPath = path.resolve(options.snapshotPath || options.snapshot || path.join(stateRoot(), 'metrics', `${ident.alias}-xhs-metrics-snapshot.json`));
  return withKernelFlock(path.join(stateRoot(), 'locks', `creator-metrics-${ident.alias}.flock`), { nonBlocking: true, ownerTag: `creator_metrics:${ident.alias}` }, async () => {
    const hubAccountId = await resolveHubAccountId(ident, options.hubAccountId || options['hub-account-id']);
    const shouldPush = options.pushToStateHub !== false && !(options.dryRun || options['dry-run']) && typeof options.collectLiveFn !== 'function';
    const existing = await readJsonFileSafe(snapshotPath, { rows: [] });
    if (minAge > 0 && existing?.snapshot_refreshed_at) {
      const age = (Date.now() - Date.parse(existing.snapshot_refreshed_at)) / 1000;
      if (Number.isFinite(age) && age >= 0 && age < minAge) {
        return { ok: true, kind: 'creator_card_metrics', status: 'fresh_skip', accountId: ident.accountId, hubAccountId, alias: ident.alias, ageSec: Math.round(age), snapshotPath, hubSynced: shouldPush && options.pushOnFreshSkip === true ? await pushSnapshot(hubAccountId, existing, options.matrixProvider) : false };
      }
    }
    if (options.dryRun || options['dry-run']) return { ok: true, kind: 'creator_card_metrics', dryRun: true, accountId: ident.accountId, alias: ident.alias, snapshotPath, existingRows: Array.isArray(existing?.rows) ? existing.rows.length : 0 };
    let liveNotes = [], total = 0;
    if (typeof options.collectLiveFn === 'function') {
      const inj = await options.collectLiveFn(ident);
      liveNotes = inj.notes || []; total = Number(inj.total || liveNotes.length);
    } else {
      const account = getAccount(ident.alias);
      await verifiedIdentity(account, { window: windowMode, home: controller.root });
      const expectName = String(options.expectAccount || options['expect-account'] || '').trim();
      const res = await runOpencli(['xiaohongshu', 'steward-card-metrics', '--limit', String(limit), ...(expectName ? ['--expect-account', expectName] : []), ...browserArgsFor({ mode: 'read', window: windowMode })], { profile: account.profile, timeoutMs: 480_000 });
      const payload = res.exitCode === 0 && res.json != null ? rowOf(res.json) : null;
      if (payload?.notes?.length) { liveNotes = payload.notes; total = Number(payload.total || liveNotes.length); }
      else {
        const cap = Math.max(1, Math.min(1000, limit || 600));
        await controller.collect(ident.alias, cap, { window: windowMode });
        liveNotes = (controller.report({ account: ident.alias, limit: cap })?.metrics || []).map((m) => ({ id: m.note_id, title: m.title, date: m.published_at, metrics: Object.fromEntries(METRIC_FIELDS.map((f) => [f, m[f]])) }));
        total = liveNotes.length;
      }
    }
    const ledger = options.ledgerPath ? await readJsonFileSafe(path.resolve(options.ledgerPath), { rows: [] }) : { rows: [] };
    const merged = mergeMetricsSnapshotMonotonic(existing, liveNotes, { ledgerRows: ledger?.rows || [], advertisedTotal: total });
    await atomicWriteJsonFile(snapshotPath, merged.snapshot);
    const readback = JSON.parse(await fsp.readFile(snapshotPath, 'utf8'));
    if (readback?.summary?.total_views !== merged.stats.totalViews) throw new Error('SM-R3 post-write readback mismatch on creator metrics snapshot');
    return { ok: true, kind: 'creator_card_metrics', status: 'refreshed', accountId: ident.accountId, hubAccountId, alias: ident.alias, snapshotPath, hubSynced: shouldPush ? await pushSnapshot(hubAccountId, readback, options.matrixProvider) : false, ...merged.stats };
  });
}
