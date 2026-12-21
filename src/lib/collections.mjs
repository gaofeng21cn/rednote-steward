import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

function unwrapCollectionResponse(response, label) {
  if (response.exitCode !== 0 || response.json == null) {
    const err = new Error(response.stderr?.trim() || `${label} failed`);
    err.code = response.timedOut ? 'adapter_timeout' : 'collections_command_failed';
    throw err;
  }
  return rowOf(response.json);
}

function normalizeNoteIds(notes) {
  const noteList = (Array.isArray(notes) ? notes : String(notes || '').split(','))
    .map(s => String(s).trim())
    .filter(Boolean);
  if (!noteList.length) throw new Error('At least one 24-character note ID is required');
  for (const id of noteList) {
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error(`Invalid 24-character note ID: ${id}`);
  }
  return noteList.map(id => id.toLowerCase());
}

export async function listCollections(alias, { withNotes = false, window = 'background', home } = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-collections', 'list',
    '--user-id', account.userId,
    ...(withNotes ? ['--with-notes', 'true'] : []),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: withNotes ? 240_000 : 120_000 });
  return { ok: true, account: alias, ...unwrapCollectionResponse(res, 'Collections list') };
}

export async function listCollectionNotes(alias, { collection, window = 'background', home } = {}) {
  if (!String(collection || '').trim()) throw new Error('A collection ID or title is required');
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-collections', 'notes',
    '--user-id', account.userId,
    '--collection', String(collection).trim(),
    ...browserArgsFor({ mode: 'read', window }),
  ], { profile: account.profile, timeoutMs: 180_000 });
  return { ok: true, account: alias, ...unwrapCollectionResponse(res, 'Collection notes') };
}

export async function ensureCollections(alias, {
  title = '',
  desc = '',
  collectionId = '',
  legacyCollectionId = '',
  specs = null,
  deleteEmptyUnlisted = false,
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const args = [
    'xiaohongshu', 'steward-collections', 'ensure',
    '--user-id', account.userId,
    ...(specs != null ? ['--specs', typeof specs === 'string' ? specs : JSON.stringify(specs)] : []),
    ...(title ? ['--title', String(title)] : []),
    ...(desc ? ['--desc', String(desc)] : []),
    ...(collectionId ? ['--collection-id', String(collectionId)] : []),
    ...(legacyCollectionId ? ['--legacy-collection-id', String(legacyCollectionId)] : []),
    ...(deleteEmptyUnlisted ? ['--delete-empty-unlisted', 'true'] : []),
    ...browserArgsFor({ mode: 'write', window }),
  ];
  const res = await runOpencli(args, { profile: account.profile, timeoutMs: 240_000 });
  return { ok: true, account: alias, ...unwrapCollectionResponse(res, 'Collections ensure') };
}

export async function assignCollectionNotes(alias, {
  collection = '',
  notes = [],
  plan = null,
  batchSize = 20,
  delayMs = 600,
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  let args;
  let totalNotes = 0;
  if (plan != null) {
    const steps = typeof plan === 'string' ? JSON.parse(plan) : plan;
    const list = Array.isArray(steps) ? steps : (steps.steps || steps.items || []);
    if (!list.length) throw new Error('Collection assign plan must contain at least one step');
    const normalizedPlan = list.map(item => ({
      collection: String(item.collection || item.collectionId || '').trim(),
      notes: normalizeNoteIds(item.notes),
    }));
    totalNotes = normalizedPlan.reduce((sum, s) => sum + s.notes.length, 0);
    args = [
      'xiaohongshu', 'steward-collections', 'assign',
      '--user-id', account.userId,
      '--plan', JSON.stringify(normalizedPlan),
      '--batch-size', String(Math.max(1, Math.min(50, Number(batchSize) || 20))),
      '--delay-ms', String(Math.max(200, Number(delayMs) || 600)),
      ...browserArgsFor({ mode: 'write', window }),
    ];
  } else {
    if (!String(collection || '').trim()) throw new Error('A target collection ID or title is required');
    const noteList = normalizeNoteIds(notes);
    totalNotes = noteList.length;
    args = [
      'xiaohongshu', 'steward-collections', 'assign',
      '--user-id', account.userId,
      '--collection', String(collection).trim(),
      '--notes', noteList.join(','),
      '--batch-size', String(Math.max(1, Math.min(50, Number(batchSize) || 20))),
      '--delay-ms', String(Math.max(200, Number(delayMs) || 600)),
      ...browserArgsFor({ mode: 'write', window }),
    ];
  }
  const batches = Math.max(1, Math.ceil(totalNotes / Math.max(1, Number(batchSize) || 20)));
  const res = await runOpencli(args, {
    profile: account.profile,
    timeoutMs: Math.max(120_000, batches * (Number(delayMs) + 6000)),
  });
  const payload = unwrapCollectionResponse(res, 'Collections assign');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}

export async function removeCollectionNotes(alias, {
  collection = '',
  notes = [],
  plan = null,
  batchSize = 20,
  delayMs = 600,
  window = 'background',
  home,
} = {}) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  let args;
  let totalNotes = 0;
  if (plan != null) {
    const steps = typeof plan === 'string' ? JSON.parse(plan) : plan;
    const list = Array.isArray(steps) ? steps : (steps.steps || steps.items || []);
    if (!list.length) throw new Error('Collection remove plan must contain at least one step');
    const normalizedPlan = list.map(item => ({
      collection: String(item.collection || item.collectionId || '').trim(),
      notes: normalizeNoteIds(item.notes),
    }));
    totalNotes = normalizedPlan.reduce((sum, s) => sum + s.notes.length, 0);
    args = [
      'xiaohongshu', 'steward-collections', 'remove',
      '--user-id', account.userId,
      '--plan', JSON.stringify(normalizedPlan),
      '--batch-size', String(Math.max(1, Math.min(50, Number(batchSize) || 20))),
      '--delay-ms', String(Math.max(200, Number(delayMs) || 600)),
      ...browserArgsFor({ mode: 'write', window }),
    ];
  } else {
    if (!String(collection || '').trim()) throw new Error('A target collection ID or title is required');
    const noteList = normalizeNoteIds(notes);
    totalNotes = noteList.length;
    args = [
      'xiaohongshu', 'steward-collections', 'remove',
      '--user-id', account.userId,
      '--collection', String(collection).trim(),
      '--notes', noteList.join(','),
      '--batch-size', String(Math.max(1, Math.min(50, Number(batchSize) || 20))),
      '--delay-ms', String(Math.max(200, Number(delayMs) || 600)),
      ...browserArgsFor({ mode: 'write', window }),
    ];
  }
  const batches = Math.max(1, Math.ceil(totalNotes / Math.max(1, Number(batchSize) || 20)));
  const res = await runOpencli(args, {
    profile: account.profile,
    timeoutMs: Math.max(120_000, batches * (Number(delayMs) + 6000)),
  });
  const payload = unwrapCollectionResponse(res, 'Collections remove');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}

export async function deleteCollections(alias, {
  collections = [],
  force = false,
  window = 'background',
  home,
} = {}) {
  const list = (Array.isArray(collections) ? collections : String(collections || '').split(','))
    .map(s => String(s).trim())
    .filter(Boolean);
  if (!list.length) throw new Error('At least one collection ID or title is required for delete');
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-collections', 'delete',
    '--user-id', account.userId,
    '--collection', list.join(','),
    ...(force ? ['--force', 'true'] : []),
    ...browserArgsFor({ mode: 'write', window }),
  ], { profile: account.profile, timeoutMs: 240_000 });
  const payload = unwrapCollectionResponse(res, 'Collections delete');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}

export async function sortCollectionNotes(alias, {
  collection,
  notes = [],
  window = 'background',
  home,
} = {}) {
  if (!String(collection || '').trim()) throw new Error('A target collection ID or title is required');
  const noteList = normalizeNoteIds(notes);
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const res = await runOpencli([
    'xiaohongshu', 'steward-collections', 'sort',
    '--user-id', account.userId,
    '--collection', String(collection).trim(),
    '--notes', noteList.join(','),
    ...browserArgsFor({ mode: 'write', window }),
  ], { profile: account.profile, timeoutMs: 180_000 });
  const payload = unwrapCollectionResponse(res, 'Collections sort');
  return { ok: payload?.ok !== false, account: alias, ...payload };
}
