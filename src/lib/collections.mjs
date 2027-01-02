import { getAccount } from './config.mjs';
import { browserArgsFor, rowOf, runOpencli, verifiedIdentity } from './opencli.mjs';

const unwrap = (res, label) => {
  if (res.exitCode !== 0 || res.json == null) throw Object.assign(new Error(res.stderr?.trim() || `${label} failed`), { code: res.timedOut ? 'adapter_timeout' : 'collections_command_failed' });
  return rowOf(res.json);
};
const normalizeNoteIds = (notes) => {
  const list = (Array.isArray(notes) ? notes : String(notes || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) throw new Error('At least one 24-character note ID is required');
  for (const id of list) if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error(`Invalid 24-character note ID: ${id}`);
  return list.map((id) => id.toLowerCase());
};
async function callCollections(alias, cmd, extraArgs, { mode = 'write', window = 'background', home, timeoutMs = 180_000, label, checkOk = false }) {
  const account = getAccount(alias);
  await verifiedIdentity(account, { window, home });
  const payload = unwrap(await runOpencli(['xiaohongshu', 'steward-collections', cmd, '--user-id', account.userId, ...extraArgs, ...browserArgsFor({ mode, window })], { profile: account.profile, timeoutMs }), label);
  return { ok: checkOk ? payload?.ok !== false : true, account: alias, ...payload };
}
async function mutateCollectionNotes(alias, cmd, { collection = '', notes = [], plan = null, batchSize = 20, delayMs = 600, window = 'background', home } = {}) {
  const bs = Math.max(1, Math.min(50, Number(batchSize) || 20)), dm = Math.max(200, Number(delayMs) || 600);
  let targetArgs, totalNotes;
  if (plan != null) {
    const raw = typeof plan === 'string' ? JSON.parse(plan) : plan;
    const list = Array.isArray(raw) ? raw : (raw.steps || raw.items || []);
    if (!list.length) throw new Error(`Collection ${cmd} plan must contain at least one step`);
    const norm = list.map((it) => ({ collection: String(it.collection || it.collectionId || '').trim(), notes: normalizeNoteIds(it.notes) }));
    totalNotes = norm.reduce((s, it) => s + it.notes.length, 0);
    targetArgs = ['--plan', JSON.stringify(norm)];
  } else {
    if (!String(collection || '').trim()) throw new Error('A target collection ID or title is required');
    const noteList = normalizeNoteIds(notes);
    totalNotes = noteList.length;
    targetArgs = ['--collection', String(collection).trim(), '--notes', noteList.join(',')];
  }
  const batches = Math.max(1, Math.ceil(totalNotes / bs));
  return callCollections(alias, cmd, [...targetArgs, '--batch-size', String(bs), '--delay-ms', String(dm)], { window, home, timeoutMs: Math.max(120_000, batches * (dm + 6000)), label: `Collections ${cmd}`, checkOk: true });
}

export const listCollections = (alias, { withNotes = false, window = 'background', home } = {}) =>
  callCollections(alias, 'list', withNotes ? ['--with-notes', 'true'] : [], { mode: 'read', window, home, timeoutMs: withNotes ? 240_000 : 120_000, label: 'Collections list' });

export const listCollectionNotes = (alias, { collection, window = 'background', home } = {}) => {
  if (!String(collection || '').trim()) throw new Error('A collection ID or title is required');
  return callCollections(alias, 'notes', ['--collection', String(collection).trim()], { mode: 'read', window, home, timeoutMs: 180_000, label: 'Collection notes' });
};

export const ensureCollections = (alias, { title = '', desc = '', collectionId = '', legacyCollectionId = '', specs = null, deleteEmptyUnlisted = false, window = 'background', home } = {}) =>
  callCollections(alias, 'ensure', [
    ...(specs != null ? ['--specs', typeof specs === 'string' ? specs : JSON.stringify(specs)] : []),
    ...(title ? ['--title', String(title)] : []), ...(desc ? ['--desc', String(desc)] : []),
    ...(collectionId ? ['--collection-id', String(collectionId)] : []),
    ...(legacyCollectionId ? ['--legacy-collection-id', String(legacyCollectionId)] : []),
    ...(deleteEmptyUnlisted ? ['--delete-empty-unlisted', 'true'] : []),
  ], { window, home, timeoutMs: 240_000, label: 'Collections ensure' });

export const assignCollectionNotes = (alias, opts = {}) => mutateCollectionNotes(alias, 'assign', opts);
export const removeCollectionNotes = (alias, opts = {}) => mutateCollectionNotes(alias, 'remove', opts);

export const deleteCollections = (alias, { collections = [], force = false, window = 'background', home } = {}) => {
  const list = (Array.isArray(collections) ? collections : String(collections || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) throw new Error('At least one collection ID or title is required for delete');
  return callCollections(alias, 'delete', ['--collection', list.join(','), ...(force ? ['--force', 'true'] : [])], { window, home, timeoutMs: 240_000, label: 'Collections delete', checkOk: true });
};

export const sortCollectionNotes = (alias, { collection, notes = [], window = 'background', home } = {}) => {
  if (!String(collection || '').trim()) throw new Error('A target collection ID or title is required');
  return callCollections(alias, 'sort', ['--collection', String(collection).trim(), '--notes', normalizeNoteIds(notes).join(',')], { window, home, timeoutMs: 180_000, label: 'Collections sort', checkOk: true });
};
